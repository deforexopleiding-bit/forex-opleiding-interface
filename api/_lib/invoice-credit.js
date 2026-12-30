// api/_lib/invoice-credit.js
//
// creditInvoiceCore(invoiceId, { description, userId }) → {
//   invoice, tl_credit_note_id, synced, description
// }
//
// Gedeelde TL-credit-core. Roept /invoices.credit met MINIMAL parameters
// (TL default-mapping — geen grootboek/BTW overrides), doet daarna een
// creditnota-resync (creditNotes.info → credit_notes upsert →
// credited_amount herberekenen op invoices) + re-upsert van de originele
// factuur zodat status/payable weer klopt.
//
// Wordt gebruikt door:
//   - api/finance-invoice-credit.js  (handmatige TL-knop, per factuur)
//   - api/crediteer-ronde-execute.js (bulk crediteerronde, N facturen per klant)
//
// Gooit typed errors met `.code`:
//   - 'NOT_FOUND'              — factuur bestaat niet
//   - 'NO_TL_ID'               — factuur heeft geen tl_invoice_id
//   - 'CONCEPT_NOT_CREDITABLE' — status = 'concept'
//   - 'TL_NETWORK'             — netwerkfout richting TL
//   - 'TL_REFUSED'             — TL gaf non-2xx (details in .tlStatus / .tlText)
// De HTTP-caller mapt code → status; deze helper doet zelf géén audit-log,
// géén RBAC — dat is caller-verantwoordelijkheid.
//
// Belangrijk: gedrag moet identiek blijven aan de originele
// finance-invoice-credit.js (Combidesk → e-boekhouden flow ongewijzigd).

import { supabaseAdmin } from '../supabase.js';
import { tlFetch } from './teamleader-token.js';
import { upsertInvoiceFromTl } from './invoice-upsert.js';
import { recomputeCreditedAmount } from './creditnote-upsert.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tlCall(path, body, attempt = 0, timeoutMs = null) {
  await sleep(150);
  const r = await tlFetch(path, { method: 'POST', body: JSON.stringify(body), ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
  if (r.status === 429 && attempt < 3) {
    await sleep(2000 * Math.pow(2, attempt));
    return tlCall(path, body, attempt + 1, timeoutMs);
  }
  return r;
}

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function amt(o) {
  if (o == null) return null;
  if (typeof o === 'number') return Number.isFinite(o) ? o : null;
  if (typeof o === 'object') { const n = Number(o.amount); return Number.isFinite(n) ? n : null; }
  const n = Number(o); return Number.isFinite(n) ? n : null;
}

function isoDate(v) { if (!v) return null; const s = String(v); return s.length >= 10 ? s.slice(0, 10) : null; }

function typedError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

export async function creditInvoiceCore(invoiceId, opts = {}) {
  const description = opts.description ? String(opts.description) : null;

  // 1) Factuur ophalen (server-side, geen RBAC hier).
  const { data: inv, error: invErr } = await supabaseAdmin
    .from('invoices')
    .select('id, customer_id, deal_id, tl_subscription_id, tl_invoice_id, invoice_number, amount_total, status')
    .eq('id', invoiceId).maybeSingle();
  if (invErr) throw typedError('DB_ERROR', 'invoices lookup: ' + invErr.message);
  if (!inv) throw typedError('NOT_FOUND', 'Factuur niet gevonden');
  if (!inv.tl_invoice_id) throw typedError('NO_TL_ID', 'Factuur heeft geen Teamleader-id');
  if (inv.status === 'concept') {
    throw typedError('CONCEPT_NOT_CREDITABLE', 'Conceptfacturen kunnen niet gecrediteerd worden (verwijder ze).');
  }

  // 2) TL-credit call — MINIMAL body zoals in de handmatige flow.
  const body = { id: inv.tl_invoice_id };
  if (description) body.description = description;
  // Optioneel (crediteerronde): expliciete creditnotadatum. Zonder = Teamleader kiest.
  if (opts.creditNoteDate) body.credit_note_date = String(opts.creditNoteDate).slice(0, 10);
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : null;
  console.log('[invoice-credit-core] payload', JSON.stringify(body));

  let pr, prText = '';
  try {
    pr = await tlCall('/invoices.credit', body, 0, timeoutMs);
    prText = await pr.text().catch(() => '');
  } catch (netErr) {
    console.error('[invoice-credit-core] netwerk', netErr.message);
    throw typedError('TL_NETWORK', 'Kon Teamleader niet bereiken: ' + netErr.message);
  }
  if (!pr.ok) {
    console.error('[invoice-credit-core] GEWEIGERD | HTTP', pr.status, '| payload=', JSON.stringify(body), '| response=', prText);
    throw typedError('TL_REFUSED', `Teamleader weigerde de creditnota (HTTP ${pr.status}).`, {
      tlStatus: pr.status,
      tlText: prText,
    });
  }
  let creditId = null;
  try { creditId = JSON.parse(prText)?.data?.id || null; } catch (_) {}
  console.log('[invoice-credit-core] OK | HTTP', pr.status, '| credit_note_id', creditId);

  // 3) Re-sync deze ene creditnota — zelfde patroon als de originele
  //    finance-invoice-credit.js. Fail-soft: DB kan lagen achter, maar de
  //    TL-credit is al gebeurd, dus we blokkeren de caller niet.
  let synced = false;
  let nota = null;
  try {
    if (creditId) {
      const cr = await tlCall('/creditNotes.info', { id: creditId }, 0, timeoutMs);
      if (cr.ok) {
        const cn = (await cr.json()).data || {};
        const incl = r2(amt(cn.total?.tax_inclusive) ?? amt(cn.total?.payable) ?? 0);
        const tlInv = cn.invoice?.id || inv.tl_invoice_id;
        const row = {
          tl_credit_note_id: cn.id,
          credit_note_number: cn.invoice_number || cn.number || cn.credit_note_number || null,
          tl_invoice_id: tlInv,
          invoice_id: inv.id,
          department_id: cn.department?.id || null,
          amount_total: incl,
          credit_note_date: isoDate(cn.credit_note_date || cn.date || cn.booked_on),
          status: cn.status || null,
          updated_at: new Date().toISOString(),
        };
        nota = { tl_credit_note_id: cn.id, nummer: row.credit_note_number, datum: row.credit_note_date, incl, excl: amt(cn.total?.tax_exclusive) };
        const { data: ex } = await supabaseAdmin.from('credit_notes')
          .select('id').eq('tl_credit_note_id', cn.id).maybeSingle();
        const { error: cnErr } = ex
          ? await supabaseAdmin.from('credit_notes').update(row).eq('id', ex.id)
          : await supabaseAdmin.from('credit_notes').insert(row);
        // 23505: de uurlijkse sync was net eerder; de rij staat er al.
        if (cnErr && cnErr.code !== '23505') throw new Error('credit_notes opslaan: ' + cnErr.message);

        // credited_amount op de factuur herberekenen. Hier stond dezelfde som
        // nog een derde keer uitgeschreven; hij loopt nu via de gedeelde
        // versie, die ook de LMS-factuurstand-spiegel bijwerkt. Een
        // creditering verlaagt het restbedrag en kan een factuur uit de
        // mentoropvolging halen — dat hoort niet van welk endpoint de
        // creditnota binnenkwam af te hangen.
        await recomputeCreditedAmount([inv.id]);
        synced = true;
      } else {
        console.error('[invoice-credit-core] creditNotes.info HTTP', cr.status);
      }
    }
  } catch (e) {
    console.error('[invoice-credit-core] sync', e.message);
  }

  // 4) Re-upsert originele factuur — status/payable kan gewijzigd zijn.
  try {
    await upsertInvoiceFromTl(inv.tl_invoice_id);
  } catch (e) {
    console.error('[invoice-credit-core] invoice resync', e.message);
  }

  // 5) Sales-bonus clawback: is de gecrediteerde factuur de aanbetaling van de
  //    deal → void de actieve bonus (was 'ie al 'paid' → clawback_pending +
  //    finance-notificatie, in de helper). Fail-soft: de TL-credit is al gebeurd,
  //    dit mag de caller nooit alsnog laten falen.
  try {
    const { voidBonusForCreditedInvoice } = await import('./sales-bonus.js');
    await voidBonusForCreditedInvoice(
      { id: inv.id, deal_id: inv.deal_id, tl_subscription_id: inv.tl_subscription_id, invoice_number: inv.invoice_number },
      { source: 'invoice-credit' },
    );
  } catch (e) {
    console.error('[invoice-credit-core] sales-bonus clawback (credit):', e.message);
  }

  return {
    invoice: inv,
    tl_credit_note_id: creditId,
    synced,
    nota,
    description,
  };
}

// api/_lib/crediteer-veilig.js
//
// Eén factuur VEILIG crediteren (crediteerronde, modus credit_only; 30 dec 2026).
//
// Een creditnota is in Teamleader niet terug te draaien en /invoices.credit is
// niet idempotent. Daarom staat er rond creditInvoiceCore:
//   1. VOORAF kijken in Teamleader: bestaat er al een creditnota, en staat de
//      factuur daar nog volledig open voor hetzelfde bedrag?
//   2. NA een fout (verbinding weg, time-out, 5xx, geen id) opnieuw kijken: is
//      hij er toch, dan telt hij als gelukt. Er wordt NOOIT vanzelf opnieuw
//      gecrediteerd. Weten we het niet, dan is de uitkomst 'onzeker'.
// Lukt de controle zelf niet, dan wordt er niets gecrediteerd (fail-closed).
//
// laadIncassoBlokkades(): klanten en facturen die bij incasso horen. Gooit bij
// een leesfout: liever geen ronde dan een bureaufactuur crediteren.

import { tlFetch } from './teamleader-token.js';
import { creditInvoiceCore } from './invoice-credit.js';
import { upsertCreditNoteFromTl, recomputeCreditedAmount } from './creditnote-upsert.js';

const TL_TIMEOUT_MS = 30000;
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const bedrag = (o) => {
  const v = o && typeof o === 'object' ? o.amount : o;
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const slaap = (ms) => new Promise((r) => setTimeout(r, ms));
// Tests zetten de wachttijden op 0.
export const wacht = { tussenCalls: 350, naFout: [3000, 8000] };

async function tlLees(path, body) {
  for (let poging = 0; ; poging++) {
    await slaap(wacht.tussenCalls);
    const r = await tlFetch(path, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(TL_TIMEOUT_MS) });
    if (r.status === 429 && poging < 3) { await slaap(wacht.tussenCalls * 10 * 2 ** poging); continue; }
    if (!r.ok) throw new Error(`Teamleader ${path} HTTP ${r.status}`);
    const j = await r.json();
    if (!j || j.data == null) throw new Error(`Teamleader ${path} gaf geen data`);
    return j.data;
  }
}

/** Creditnota's die Teamleader op deze factuur kent. Gooit als kijken niet lukt. */
export async function creditnotasInTl(tlInvoiceId) {
  const lijst = await tlLees('/creditNotes.list', { filter: { invoice_id: tlInvoiceId }, page: { size: 20, number: 1 } });
  if (!Array.isArray(lijst)) throw new Error('Teamleader creditNotes.list gaf geen lijst');
  // Het filter nooit blind vertrouwen: alleen wat echt naar deze factuur wijst.
  return lijst.filter((c) => c?.invoice?.id === tlInvoiceId);
}

/**
 * Mag deze factuur volgens TEAMLEADER gecrediteerd worden?
 * @returns {{ ok: true } | { ok: false, reden: string, creditnotas?: object[] }}
 */
export async function controleerInTl(iv) {
  const creditnotas = await creditnotasInTl(iv.tl_invoice_id);
  if (creditnotas.length) return { ok: false, reden: 'heeft in Teamleader al een creditnota', creditnotas };
  const inv = await tlLees('/invoices.info', { id: iv.tl_invoice_id });
  if (String(inv.status || '').toLowerCase() === 'draft') return { ok: false, reden: 'concept in Teamleader' };
  const totaal = bedrag(inv.total?.tax_inclusive) ?? bedrag(inv.total?.payable);
  const open = bedrag(inv.total?.due);
  if (totaal == null || open == null) throw new Error('Teamleader gaf geen bedrag of openstaand saldo');
  if (Math.abs(totaal - Number(iv.amount_total)) > 0.005) return { ok: false, reden: `bedrag in Teamleader is ${r2(totaal)}, in het CRM ${r2(iv.amount_total)}` };
  if (inv.paid === true || open <= 0.005) return { ok: false, reden: 'staat in Teamleader al op betaald' };
  if (Math.abs(totaal - open) > 0.005) return { ok: false, reden: `deels betaald in Teamleader (open ${r2(open)} van ${r2(totaal)})` };
  return { ok: true };
}

const vormNota = (c) => ({
  tl_credit_note_id: c?.id || null,
  nummer: c?.credit_note_number || c?.invoice_number || c?.number || null,
  datum: String(c?.credit_note_date || c?.date || '').slice(0, 10) || null,
  incl: bedrag(c?.total?.tax_inclusive) ?? bedrag(c?.total?.payable),
  excl: bedrag(c?.total?.tax_exclusive),
});

async function zetInCrm(notas, invoiceId) {
  for (const c of notas) await upsertCreditNoteFromTl(c.id);
  await recomputeCreditedAmount([invoiceId]);
}

/**
 * @returns {Promise<{ status: 'gecrediteerd'|'overgeslagen'|'mislukt'|'onzeker',
 *   reden: string|null, hersteld?: boolean, nota?: object, crm_bijgewerkt?: boolean }>}
 */
export async function crediteerVeilig(iv, { reden, datum, userId }) {
  let vooraf;
  try { vooraf = await controleerInTl(iv); } catch (e) {
    return { status: 'mislukt', reden: `Controle in Teamleader lukte niet, dus niets gecrediteerd: ${e?.message || e}` };
  }
  if (!vooraf.ok) {
    if (vooraf.creditnotas?.length) {
      try { await zetInCrm(vooraf.creditnotas, iv.id); } catch (e) { console.error('[crediteer-veilig] sync bestaande', iv.id, e?.message || e); }
      return { status: 'overgeslagen', reden: vooraf.reden, nota: vormNota(vooraf.creditnotas[0]) };
    }
    return { status: 'overgeslagen', reden: vooraf.reden };
  }

  let kern = null;
  let fout = null;
  try {
    kern = await creditInvoiceCore(iv.id, { description: reden, userId, creditNoteDate: datum, timeoutMs: TL_TIMEOUT_MS });
  } catch (e) { fout = e; }

  // Een duidelijke weigering (4xx) of een fout vóór de aanroep: niets geboekt.
  const zekerNiets = fout && (['NOT_FOUND', 'NO_TL_ID', 'CONCEPT_NOT_CREDITABLE', 'DB_ERROR'].includes(fout.code)
    || (fout.code === 'TL_REFUSED' && fout.tlStatus >= 400 && fout.tlStatus < 500 && fout.tlStatus !== 408));
  if (zekerNiets) return { status: 'mislukt', reden: `${fout.message}${fout.tlText ? ' ' + String(fout.tlText).slice(0, 200) : ''}` };
  if (kern?.tl_credit_note_id && kern.synced && kern.nota?.nummer) {
    return { status: 'gecrediteerd', reden: null, nota: kern.nota, crm_bijgewerkt: true };
  }

  // Onduidelijk, of gelukt maar zonder nummer/sync: kijken in Teamleader.
  let laatste = fout?.message || 'geen creditnota-id ontvangen';
  for (const ms of wacht.naFout) {
    await slaap(ms);
    try {
      const notas = await creditnotasInTl(iv.tl_invoice_id);
      if (!notas.length) continue;
      let bij = true;
      try { await zetInCrm(notas, iv.id); } catch (e) { bij = false; console.error('[crediteer-veilig] sync', iv.id, e?.message || e); }
      return { status: 'gecrediteerd', reden: bij ? null : 'Creditnota staat in Teamleader; het CRM volgt bij de uurlijkse sync', hersteld: !!fout, nota: vormNota(notas[0]), crm_bijgewerkt: bij };
    } catch (e) { laatste = `${laatste}; controle: ${e?.message || e}`; }
  }
  if (kern?.tl_credit_note_id) {
    return { status: 'gecrediteerd', reden: 'Creditnotanummer nog niet opgehaald', nota: { ...vormNota(null), tl_credit_note_id: kern.tl_credit_note_id }, crm_bijgewerkt: false };
  }
  return { status: 'onzeker', reden: `Niet zeker of de creditnota bestaat. Kijk in Teamleader vóór je verdergaat (${laatste})` };
}

// ── Incasso ────────────────────────────────────────────────────────────────

const FACTUURNR = /(\d{4})\s*\/\s*(\d+)/g;
export const normNummer = (s) => String(s || '').replace(/\s+/g, '');

/**
 * @returns {Promise<{ klanten: Map<string,string>, factuurIds: Set<string>, nummers: Set<string> }>}
 */
export async function laadIncassoBlokkades(db, customerIds) {
  const ids = [...new Set((customerIds || []).filter(Boolean))];
  const uit = { klanten: new Map(), factuurIds: new Set(), nummers: new Set() };
  if (!ids.length) return uit;
  const lees = async (tabel, kolommen) => {
    const rijen = [];
    for (let k = 0; k < ids.length; k += 100) {
      const { data, error } = await db.from(tabel).select(kolommen).in('customer_id', ids.slice(k, k + 100));
      if (error) throw new Error(`incassocontrole (${tabel}): ${error.message}`);
      rijen.push(...(data || []));
    }
    return rijen;
  };
  const zet = (cid, reden) => { if (cid && !uit.klanten.has(cid)) uit.klanten.set(cid, reden); };
  const [status, trajecten, dossiers, onboardings, pijplijn] = await Promise.all([
    lees('mentor_commissie_incasso', 'customer_id, status, reden, opgeheven_op'),
    lees('incasso_trajecten', 'customer_id, checklist, gesloten_op'),
    lees('dunning_incasso_dossiers', 'customer_id, status'),
    lees('onboardings', 'customer_id, incasso_op, incasso_terug_op'),
    lees('dunning_pipeline_customers', 'customer_id, stage_slug'),
  ]);
  const LABEL = { bij_incasso: 'bij incasso', incasso_regeling: 'incassoregeling', afgesloten: 'incasso afgesloten' };
  for (const r of status) {
    if (!r.opgeheven_op) zet(r.customer_id, LABEL[r.status] || 'bij incasso');
    // De bureaufactuur staat in de reden ("factuur 2026/2149"), ook in de historiek.
    for (const m of String(r.reden || '').matchAll(FACTUURNR)) uit.nummers.add(`${m[1]}/${m[2]}`);
  }
  for (const r of trajecten) {
    if (!r.gesloten_op) zet(r.customer_id, 'op de incassolijst');
    if (r.checklist?.restfactuur?.invoice_id) uit.factuurIds.add(r.checklist.restfactuur.invoice_id);
  }
  for (const r of dossiers) if (['aangemeld', 'lopend'].includes(r.status)) zet(r.customer_id, 'dossier bij incassobureau');
  for (const r of onboardings) if (r.incasso_op && (!r.incasso_terug_op || r.incasso_terug_op < r.incasso_op)) zet(r.customer_id, 'onboarding op incasso');
  for (const r of pijplijn) if (r.stage_slug === 'incasso') zet(r.customer_id, 'wanbetalersfase incasso');
  return uit;
}

/**
 * Signaal, geen blokkade: een grote factuur zonder offerte en zonder abonnement,
 * of een losse factuur van 19 okt 2026 (de dag van de bundeling voor de bureaus,
 * zie bundelFactuur in incasso-klaarmaken.js). Een mens beslist.
 */
export function lijktBureaufactuur(iv) {
  if (!iv || iv.deal_id || iv.tl_subscription_id) return false;
  return String(iv.issue_date || '').slice(0, 10) === '2026-10-19' || Number(iv.amount_total) >= 2500;
}

/**
 * EENMALIGE UITZONDERING (besluit Jeffrey, 30 dec 2026, kwartaaleinde Q4): deze
 * 40 facturen mogen ondanks incasso gecrediteerd worden. Alleen in de lijst-modus,
 * alleen met het vinkje en bij live de bevestiging INCASSO. Een vaste lijst: elke
 * andere factuur van een klant bij incasso blijft geblokkeerd. Na de ronde leegmaken.
 */
export const INCASSO_UITZONDERING = new Set([
  // Verzamelfacturen van 19 okt 2026 voor het incassobureau (20).
  2130, 2131, 2133, 2134, 2136, 2137, 2138, 2139, 2140, 2141, 2142, 2143, 2144, 2145, 2146, 2147, 2148, 2149, 2150, 2151,
  // Klanten met een onboarding op incasso (11).
  1519, 1769, 1968, 2236, 2486, 2016, 2247, 2465, 2079, 2329, 2540,
  // Klanten op de incassolijst, toegevoegd na de droogloop van 30 dec (9).
  2052, 2069, 2359, 2413, 2570, 5031, 5039, 5056, 5058,
].map((n) => `2026/${n}`));
export const INCASSO_WOORD = 'INCASSO';
export const isIncassoUitzondering = (iv) => INCASSO_UITZONDERING.has(normNummer(iv?.invoice_number));

/** Reden waarom deze factuur door incasso niet gecrediteerd wordt, anders null. */
export function incassoReden(iv, blok) {
  if (!blok) return null;
  if (blok.factuurIds.has(iv.id) || blok.nummers.has(normNummer(iv.invoice_number))) return 'factuur voor het incassobureau';
  const k = blok.klanten.get(iv.customer_id);
  return k ? `klant: ${k}` : null;
}

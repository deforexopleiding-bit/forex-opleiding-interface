// api/crediteer-ronde-preview.js
// POST → per klant een read-only preview van de crediteerronde.
//
// Body (nieuw, voorkeur):
//   { items: [{ customer_id, invoice_ids?: uuid[] }], only_overdue?: boolean }
// Body (legacy, blijft werken):
//   { customer_ids: uuid[], only_overdue?: boolean }
// Body (vaste scope-lijst, alleen met mode 'credit_only'):
//   { mode: 'credit_only', scope: { invoice_ids: uuid[], fingerprint }, only_overdue? }
//   → de server groepeert de ids zelf per klant; response.scope_check =
//     { count, fingerprint, creditable, rejected_count, complete,
//       rejected:[{ invoice_id, invoice_number, customer_id, customer_name, reden, categorie }] }
//     categorie: betaald | al_gecrediteerd | geen_tl_id | niet_gevonden |
//                niet_vervallen | test | klant_uitgesloten | andere
//
// Body (lijst op factuurnummer, 30 dec 2026):
//   { mode: 'credit_only', only_overdue?, lijst: [{ factuurnummer, bedrag? }] }
//   → de server zoekt de ids (exact nummer; nooit gokken), rekent de vingerafdruk
//     en geeft die terug in scope_check, met per nummer een regel in `lijst`
//     (status 'kan' | 'valt_af' | 'eerder_gecrediteerd' + creditnotagegevens).
//
// Scope: met invoice_ids en/of only_overdue=true toont de preview EXACT de
// facturen die crediteer-ronde-execute met dezelfde scope zou crediteren
// (gedeelde selectCreditable). Zonder scope (legacy-aanroep) toont 'ie alle
// open facturen zoals voorheen — de execute accepteert dat niet meer.
//
// Read-only: alleen DB-lezen, GEEN TL-calls. Permission: finance.invoice.credit.
//
// Response:
// {
//   dry_run: boolean,               // app_settings.crediteer_ronde_dry_run (default AAN)
//   scope: { only_overdue, per_customer_invoice_ids: boolean },
//   items: [{
//     customer_id, customer_name, email,
//     invoices:[{ id, invoice_number, issue_date, due_date, amount_total, amount_paid,
//                 credited_amount, open_amount, vat_amount, days_overdue, has_tl_id }],
//     rejected:[{ invoice_id, invoice_number, reden }],     // alleen bij invoice_ids
//     totals: { count, open_incl, open_vat },
//     subscriptions: [{ id, description, amount, term_count, start_date, end_date,
//                       teamleader_subscription_id, status, postponed_months,
//                       billing_cycle, usable, extension_plan: { months, basis, error, cycle } }],
//   }]
// }

import { createUserClient, supabaseAdmin } from './supabase.js';
import { requirePermission } from './_lib/requirePermission.js';
import { customerDisplayName } from './_lib/customer-name.js';
import { laadIncassoBlokkades, incassoReden, isIncassoUitzondering, normNummer, lijktBureaufactuur } from './_lib/crediteer-veilig.js';
import { getEffectiveRoles } from './_lib/roles.js';
import {
  isCrediteerRondeDryRun, selectCreditable, openAmountEur, daysOverdue, hasScope,
  todayAmsterdam, planExtension, isUsableSubscription, OPEN_STATUSES, MODE_CREDIT_ONLY,
  parseScope, rejectCategory, scopeFingerprint, MAX_SCOPE_IDS,
} from './_lib/crediteer-ronde-core.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'POST only' }); }

  const supabase = createUserClient(req);
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Niet geauthenticeerd' });
  if (!(await requirePermission(req, 'finance.invoice.credit'))) {
    return res.status(403).json({ error: 'Geen rechten (finance.invoice.credit)' });
  }

  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const onlyOverdue = body.only_overdue === true;
  const creditOnly = body.mode === MODE_CREDIT_ONLY;
  // Normaliseer alle body-vormen naar Map<customer_id, invoice_ids|null>.
  const scopeByCustomer = new Map();
  // Vaste scope-lijst: de server groepeert de ids zelf per klant.
  let scope = null;
  const scopeNotFound = [];
  // Lijst op factuurnummer → ids. Twee facturen met hetzelfde nummer = valt af.
  let lijst = null;
  let bedragen = null;
  if (body.lijst != null) {
    if (!creditOnly || body.scope != null) return res.status(400).json({ error: 'lijst kan alleen met mode credit_only en zonder scope' });
    if (!Array.isArray(body.lijst) || !body.lijst.length) return res.status(400).json({ error: 'lijst is leeg' });
    if (body.lijst.length > MAX_SCOPE_IDS) return res.status(400).json({ error: `lijst te groot (max ${MAX_SCOPE_IDS})` });
    lijst = body.lijst.map((r) => ({ factuurnummer: String(r?.factuurnummer || '').trim().replace(/^(\d{4})\s*\/\s*(\d+)$/, '$1 / $2'), bedrag: r?.bedrag == null || r.bedrag === '' ? null : Number(r.bedrag), invoice_id: null }));
    if (lijst.some((r) => !r.factuurnummer || (r.bedrag != null && !Number.isFinite(r.bedrag)))) return res.status(400).json({ error: 'lijst bevat een regel zonder geldig factuurnummer of bedrag' });
    if (new Set(lijst.map((r) => normNummer(r.factuurnummer))).size !== lijst.length) return res.status(400).json({ error: 'lijst bevat dubbele factuurnummers' });
    try {
      const perNummer = new Map();
      for (let k = 0; k < lijst.length; k += 100) {
        const { data, error } = await supabaseAdmin.from('invoices').select('id, invoice_number').in('invoice_number', lijst.slice(k, k + 100).map((r) => r.factuurnummer));
        if (error) throw new Error('factuurnummers: ' + error.message);
        for (const r of data || []) (perNummer.get(r.invoice_number) || perNummer.set(r.invoice_number, []).get(r.invoice_number)).push(r.id);
      }
      bedragen = {};
      for (const r of lijst) {
        const ids = perNummer.get(r.factuurnummer) || [];
        if (ids.length === 1) { r.invoice_id = ids[0]; if (r.bedrag != null) bedragen[ids[0]] = r.bedrag; }
        else r.reden = ids.length ? `${ids.length} facturen met dit nummer` : 'factuurnummer niet gevonden in het CRM';
      }
    } catch (e) {
      console.error('[crediteer-ronde-preview] lijst', e?.message || e);
      return res.status(500).json({ error: e?.message || 'Interne fout' });
    }
    const ids = lijst.map((r) => r.invoice_id).filter(Boolean);
    if (!ids.length) return res.status(400).json({ error: 'Geen enkel factuurnummer uit de lijst gevonden' });
    body.scope = { invoice_ids: ids, fingerprint: scopeFingerprint(ids) };
  }
  if (body.scope != null) {
    if (!creditOnly) return res.status(400).json({ error: 'scope-lijst kan alleen met mode credit_only' });
    scope = parseScope(body.scope);
    if (!scope.ok) return res.status(400).json({ error: scope.error });
    try {
      const found = new Set();
      for (let k = 0; k < scope.ids.length; k += 150) {
        const { data, error } = await supabaseAdmin.from('invoices').select('id, customer_id').in('id', scope.ids.slice(k, k + 150));
        if (error) throw new Error('scope lookup: ' + error.message);
        for (const r of data || []) {
          found.add(r.id);
          (scopeByCustomer.get(r.customer_id) || scopeByCustomer.set(r.customer_id, []).get(r.customer_id)).push(r.id);
        }
      }
      for (const id of scope.ids) if (!found.has(id)) scopeNotFound.push(id);
    } catch (e) {
      console.error('[crediteer-ronde-preview] scope', e?.message || e);
      return res.status(500).json({ error: e?.message || 'Interne fout' });
    }
    if (scopeByCustomer.size === 0) return res.status(400).json({ error: 'Geen enkele factuur uit de scope-lijst gevonden' });
  } else if (Array.isArray(body.items)) {
    for (const it of body.items) {
      const cid = typeof it?.customer_id === 'string' && UUID_RE.test(it.customer_id) ? it.customer_id : null;
      if (!cid) continue;
      const ids = Array.isArray(it.invoice_ids) ? it.invoice_ids.filter((x) => typeof x === 'string' && UUID_RE.test(x)) : null;
      scopeByCustomer.set(cid, ids && ids.length ? ids : null);
    }
  } else if (Array.isArray(body.customer_ids)) {
    for (const cid of body.customer_ids) if (typeof cid === 'string' && UUID_RE.test(cid)) scopeByCustomer.set(cid, null);
  } else {
    return res.status(400).json({ error: 'items (array) of customer_ids (array) verplicht' });
  }
  const customerIds = [...scopeByCustomer.keys()];
  if (customerIds.length === 0) return res.status(400).json({ error: 'Geen geldige customer_ids' });
  if (customerIds.length > 200) return res.status(400).json({ error: 'Te veel klanten in één preview (max 200)' });
  if (creditOnly) {
    const zonderScope = customerIds.filter((cid) => !hasScope({ invoiceIds: scopeByCustomer.get(cid), onlyOverdue }));
    if (zonderScope.length) {
      return res.status(400).json({ error: `credit_only: scope verplicht (invoice_ids of only_overdue) — ontbreekt voor ${zonderScope.length} klant(en)` });
    }
  }

  try {
    const dryRun = await isCrediteerRondeDryRun();
    const today = todayAmsterdam();

    // 1) Klanten (archived/anonymized/test eruit — execute weigert die ook).
    const { data: customers, error: cErr } = await supabaseAdmin
      .from('customers')
      .select('id, first_name, last_name, company_name, is_company, email, archived_at, anonymized_at, is_test')
      .in('id', customerIds);
    if (cErr) throw new Error('customers lookup: ' + cErr.message);
    const custMap = new Map();
    const skippedCustomers = [];
    const seenCust = new Set((customers || []).map((c) => c.id));
    for (const cid of customerIds) if (!seenCust.has(cid)) skippedCustomers.push({ customer_id: cid, reden: 'klant niet gevonden' });
    for (const c of customers || []) {
      if (c.archived_at || c.anonymized_at || c.is_test) {
        skippedCustomers.push({ customer_id: c.id, customer_name: customerDisplayName(c, '(zonder naam)'), reden: c.is_test ? 'test-klant' : 'gearchiveerd/geanonimiseerd' });
        continue;
      }
      custMap.set(c.id, c);
    }
    if (custMap.size === 0) {
      return res.status(200).json({ dry_run: dryRun, mode: creditOnly ? MODE_CREDIT_ONLY : 'extend_and_credit', scope: { only_overdue: onlyOverdue }, items: [], skipped_customers: skippedCustomers });
    }
    const activeIds = Array.from(custMap.keys());

    // 2) Open facturen van deze klanten.
    const { data: invRows, error: invErr } = await supabaseAdmin
      .from('invoices')
      .select('id, customer_id, invoice_number, amount_total, amount_paid, credited_amount, vat_amount, issue_date, due_date, status, tl_invoice_id, is_test, deal_id, tl_subscription_id')
      .in('customer_id', activeIds)
      .in('status', OPEN_STATUSES)
      .order('due_date', { ascending: true });
    if (invErr) throw new Error('invoices lookup: ' + invErr.message);
    // Expliciet gevraagde ids ook ophalen als ze niet (meer) open zijn, zodat
    // de afwijsreden klopt ("status paid" i.p.v. "bestaat niet").
    const invList = [...(invRows || [])];
    const wantedIds = [...scopeByCustomer.values()].flat().filter(Boolean);
    const haveIds = new Set(invList.map((r) => r.id));
    const missing = wantedIds.filter((id) => !haveIds.has(id));
    for (let k = 0; k < missing.length; k += 150) {
      const { data: extra, error: exErr } = await supabaseAdmin.from('invoices')
        .select('id, customer_id, invoice_number, amount_total, amount_paid, credited_amount, vat_amount, issue_date, due_date, status, tl_invoice_id, is_test, deal_id, tl_subscription_id')
        .in('id', missing.slice(k, k + 150));
      if (exErr) throw new Error('invoices lookup (ids): ' + exErr.message);
      invList.push(...(extra || []));
    }

    // credit_only: dezelfde blokkades als de execute (gooit bij een leesfout).
    const incasso = creditOnly ? await laadIncassoBlokkades(supabaseAdmin, activeIds) : null;
    // Lijst-modus: de vaste uitzonderingen vallen niet af maar krijgen `incasso`
    // mee; het scherm vraagt dan om het vinkje en INCASSO, de execute eist dat ook.
    const uitzondering = (iv) => (lijst && isIncassoUitzondering(iv) ? incassoReden(iv, incasso) : null);
    const selectie = creditOnly ? { strikt: true, blokkeer: (iv) => (uitzondering(iv) ? null : incassoReden(iv, incasso)), bedragen } : {};

    // 3) Deals + subscriptions per klant.
    // credit_only: abonnementen zijn niet relevant — niet eens ophalen.
    const { data: deals } = creditOnly ? { data: [] } : await supabaseAdmin
      .from('deals').select('id, customer_id').in('customer_id', activeIds).is('archived_at', null);
    const dealToCustomer = new Map((deals || []).map((d) => [d.id, d.customer_id]));
    let subs = [];
    if (dealToCustomer.size) {
      const { data: subRows, error: sErr } = await supabaseAdmin
        .from('subscriptions')
        .select('id, deal_id, description, amount, term_count, start_date, end_date, teamleader_subscription_id, status, postponed_months, billing_cycle')
        .in('deal_id', [...dealToCustomer.keys()])
        .order('start_date', { ascending: false });
      if (sErr) throw new Error('subscriptions lookup: ' + sErr.message);
      subs = subRows || [];
    }
    const subsByCustomer = new Map();
    for (const s of subs) {
      const cid = dealToCustomer.get(s.deal_id);
      if (!cid) continue;
      (subsByCustomer.get(cid) || subsByCustomer.set(cid, []).get(cid)).push(s);
    }

    // 4) Per klant: exact dezelfde selectie als de execute.
    const items = [];
    for (const cid of activeIds) {
      const cust = custMap.get(cid);
      const invs = invList.filter((iv) => iv.customer_id === cid);
      const { creditable, rejected } = selectCreditable(invs, {
        invoiceIds: scopeByCustomer.get(cid), onlyOverdue, today, ...selectie,
      });
      const invItems = creditable.map((iv) => ({
        id              : iv.id,
        invoice_number  : iv.invoice_number,
        issue_date      : iv.issue_date,
        due_date        : iv.due_date,
        amount_total    : Number(iv.amount_total) || 0,
        amount_paid     : Number(iv.amount_paid) || 0,
        credited_amount : Number(iv.credited_amount) || 0,
        open_amount     : openAmountEur(iv),
        // TL crediteert de HELE factuur → volledig vat_amount.
        vat_amount      : r2(Number(iv.vat_amount) || 0),
        days_overdue    : daysOverdue(iv.due_date, today),
        has_tl_id       : !!iv.tl_invoice_id,
      }));
      const custSubs = (subsByCustomer.get(cid) || []).map((s) => ({
        id                        : s.id,
        description               : s.description || '(zonder omschrijving)',
        amount                    : Number(s.amount) || 0,
        term_count                : Number(s.term_count) || 0,
        start_date                : s.start_date,
        end_date                  : s.end_date,
        teamleader_subscription_id: s.teamleader_subscription_id || null,
        status                    : s.status || null,
        postponed_months          : Number(s.postponed_months) || 0,
        billing_cycle             : s.billing_cycle || null,
        usable                    : isUsableSubscription(s),
        extension_plan            : planExtension(s, invItems.length, null),
      }));
      items.push({
        customer_id  : cid,
        customer_name: customerDisplayName(cust, '(zonder naam)'),
        email        : cust.email || null,
        invoices     : invItems,
        rejected,
        totals: {
          count    : invItems.length,
          open_incl: r2(invItems.reduce((s, i) => s + i.open_amount, 0)),
          open_vat : r2(invItems.reduce((s, i) => s + i.vat_amount, 0)),
        },
        subscriptions: custSubs,
      });
    }

    // Controleblok voor de vaste scope-lijst: elke id uit de lijst is óf
    // crediteerbaar óf geweigerd met reden. Er komt nooit iets bij.
    let scopeCheck = null;
    if (scope) {
      const invById = new Map(invList.map((r) => [r.id, r]));
      const nameOf = new Map(items.map((it) => [it.customer_id, it.customer_name]));
      const rejected = [];
      for (const it of items) {
        for (const r of it.rejected) {
          rejected.push({ invoice_id: r.invoice_id, invoice_number: r.invoice_number, customer_id: it.customer_id, customer_name: it.customer_name,
            reden: r.reden, categorie: rejectCategory(invById.get(r.invoice_id), r.reden) });
        }
      }
      for (const s of skippedCustomers) {
        for (const id of scopeByCustomer.get(s.customer_id) || []) {
          rejected.push({ invoice_id: id, invoice_number: invById.get(id)?.invoice_number || null, customer_id: s.customer_id, customer_name: s.customer_name || nameOf.get(s.customer_id) || null,
            reden: `klant uitgesloten (${s.reden})`, categorie: 'klant_uitgesloten' });
        }
      }
      for (const id of scopeNotFound) rejected.push({ invoice_id: id, invoice_number: null, customer_id: null, customer_name: null, reden: 'factuur niet gevonden', categorie: 'niet_gevonden' });
      const creditableCount = items.reduce((s, it) => s + it.invoices.length, 0);
      scopeCheck = {
        count: scope.ids.length, fingerprint: scope.fingerprint,
        creditable: creditableCount, rejected_count: rejected.length,
        complete: creditableCount + rejected.length === scope.ids.length,
        rejected,
      };
    }

    // Eén regel per factuurnummer uit de lijst, ook voor wat al gecrediteerd is.
    let lijstUit = null;
    if (lijst) {
      const invById = new Map(invList.map((r) => [r.id, r]));
      const kan = new Set(items.flatMap((it) => it.invoices.map((i) => i.id)));
      const afw = new Map(scopeCheck.rejected.map((r) => [r.invoice_id, r]));
      const eerderIds = scopeCheck.rejected.filter((r) => r.categorie === 'al_gecrediteerd').map((r) => r.invoice_id);
      const nota = new Map();
      const log = new Map();
      for (let k = 0; k < eerderIds.length; k += 100) {
        const deel = eerderIds.slice(k, k + 100);
        const [n, a] = await Promise.all([
          supabaseAdmin.from('credit_notes').select('invoice_id, credit_note_number, credit_note_date, amount_total').in('invoice_id', deel),
          supabaseAdmin.from('audit_log').select('entity_id, after_json').eq('action', 'invoice.credit').in('entity_id', deel),
        ]);
        if (n.error || a.error) throw new Error('creditnota-gegevens: ' + (n.error || a.error).message);
        for (const r of n.data || []) nota.set(r.invoice_id, r);
        for (const r of a.data || []) if (r.after_json?.reden_code) log.set(r.entity_id, r.after_json);
      }
      lijstUit = lijst.map((r) => {
        const iv = invById.get(r.invoice_id);
        const a = afw.get(r.invoice_id);
        const c = custMap.get(iv?.customer_id);
        const basis = { factuurnummer: r.factuurnummer, invoice_id: r.invoice_id, customer_id: iv?.customer_id || null,
          klant: c ? customerDisplayName(c, '(zonder naam)') : a?.customer_name || null,
          bedrag_incl: iv ? r2(iv.amount_total) : null, bedrag_excl: iv && iv.vat_amount != null ? r2(Number(iv.amount_total) - Number(iv.vat_amount)) : null };
        if (r.invoice_id && kan.has(r.invoice_id)) return { ...basis, status: 'kan', reden: null, incasso: uitzondering(iv), let_op: !uitzondering(iv) && lijktBureaufactuur(iv) ? 'lijkt een verzamelfactuur voor het incassobureau' : null };
        const cn = nota.get(r.invoice_id);
        const l = log.get(r.invoice_id);
        if (cn || l) {
          return { ...basis, status: 'eerder_gecrediteerd', via_ronde: !!l, reden: l?.reden || 'al gecrediteerd buiten deze ronde',
            bedrag_incl: l?.bedrag_incl ?? r2(cn?.amount_total), bedrag_excl: l?.bedrag_excl ?? null,
            creditnotanummer: cn?.credit_note_number || l?.creditnotanummer || null, creditnota_datum: cn?.credit_note_date || l?.creditnota_datum || null };
        }
        return { ...basis, status: 'valt_af', reden: r.reden || a?.reden || 'onbekend' };
      });
    }
    const rollen = creditOnly ? await getEffectiveRoles(user.id, supabaseAdmin) : [];

    return res.status(200).json({
      vandaag: today,
      mag_uitvoeren: creditOnly ? rollen.includes('super_admin') : undefined,
      lijst: lijstUit || undefined,
      dry_run: dryRun,
      mode   : creditOnly ? MODE_CREDIT_ONLY : 'extend_and_credit',
      scope  : { only_overdue: onlyOverdue, per_customer_invoice_ids: [...scopeByCustomer.values()].some(Boolean) },
      scope_check: scopeCheck,
      items,
      skipped_customers: skippedCustomers,
    });
  } catch (e) {
    console.error('[crediteer-ronde-preview]', e?.message || e);
    return res.status(500).json({ error: e?.message || 'Interne fout' });
  }
}

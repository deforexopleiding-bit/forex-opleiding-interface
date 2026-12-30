// api/mentor-bonus-overview.js
//
// GET → self-scope read-only bonus-overzicht + termijn-projectie + 12-maands
// forecast voor de ingelogde mentor.
//
// Permission: mentor.module.access. Self-scope: mentor_user_id = auth.uid().
//
// Bron-of-truth:
//   - mentor_ledger_entries (entry_type='bonus'). Geannuleerde entries
//     worden WEL opgehaald (zichtbaar met grijze 'geannuleerd'-badge in
//     de UI, voor transparantie), maar tellen NIET mee in earned_total,
//     betaald_uit, open, deze_maand, volgende_maand, projection_12m of
//     mentor_share_total. Ze zijn puur informatief.
//   - subscriptions (via deals.customer_id) levert termijnschema (per_term_incl,
//     term_count, billing_cycle, start_date).
//   - invoices.amount_paid bepaalt hoeveel termijnen reeds betaald zijn.
//
// PURE PROJECTIE — geen mutaties aan ledger, vrijgave-engine of subscriptions.
// Bij ontbrekend schema (open-ended sub, term_count NULL, geen subscription
// gevonden) wordt 1 termijn getoond met `schema='onbekend'` zodat de UI weet
// dat de raming voorlopig is.
//
// Response 200:
//   {
//     ok: true,
//     scope: 'self',
//     totals: {
//       earned_total, betaald_uit, open,
//       deze_maand, volgende_maand,
//     },
//     projection_12m: [
//       { month: 'YYYY-MM', amount }
//     ],
//     per_event: [
//       { event_id, event_title, starts_at,
//         sales: [
//           { customer_id, customer_label, sale_total_incl, mentor_share_total,
//             term_count, per_term_amount, schema_unknown,
//             termijnen: [{ index, due_date, amount, status }] }
//         ] }
//     ],
//   }
// 401/403/405 zoals andere mentor-endpoints.

import { createUserClient, supabaseAdmin } from './supabase.js';
import { betaaldBedrag, openBedrag, telAlsBetaald, isVolledigGecrediteerd } from './_lib/factuur-betaald.js';
import { requirePermission } from './_lib/requirePermission.js';
import { releaseDate as cashReleaseDate } from './_lib/mentor-cash-release-core.js';
import { isTrajectTermKey, maakVerrekenaar } from './_lib/cash-traject-omzetten.js';
import { rekenSaleCommissie, isStukSleutel } from './_lib/commissie-rekenregel.js';
import { laadSubsMetSoort } from './_lib/subscription-soort.js';
import { leesAnnulering } from './_lib/commissie-annulering.js';
import { mentorLabel, statusVan } from './_lib/klant-incassostatus.js';
import { effectieveBetaaldatum, maakAfsluiting, plaatsTermijn, addYm } from './_lib/commissie-maand.js';
import {
  loadRegelingContext, koppelDeal, incassoVoor, incassoStatusVoor, isConcept, heeftKrediet, regelingTermijnen,
} from './_lib/commissie-regeling.js';
import {
  loadAttributions, attributionIdOf, REDEN_LABEL,
  maakSaleScope, factuurVanSale, commissieSalesVan,
} from './_lib/commissie-toewijzing.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── Helpers ──────────────────────────────────────────────────────────────────

// Bedrag incl. BTW per termijn. Identiek aan helper in sales-subscriptions-list.js.
export function inclPerTerm(sub) {
  if (!sub) return 0;
  const lines = Array.isArray(sub.line_items) ? sub.line_items : [];
  if (lines.length) {
    return lines.reduce((sum, li) => sum + (Number(li.amount) || 0) * (1 + (Number(li.vat_percentage) || 0) / 100), 0);
  }
  return (Number(sub.amount) || 0) * (1 + (Number(sub.vat_percentage) || 0) / 100);
}

// Identiek aan helper in finance-dashboard-counts.js.
export function billingCycleMonths(cycle) {
  if (!cycle) return 1;
  const c = String(cycle).toLowerCase();
  if (c === 'per_month')    return 1;
  if (c === 'per_2_months') return 2;
  if (c === 'per_quarter')  return 3;
  if (c === 'per_6_months') return 6;
  if (c === 'per_year')     return 12;
  const m = c.match(/per_(\d+)_months/);
  if (m) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 1;
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// 'YYYY-MM' van een Date.
function ymKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

// Voeg N hele kalendermaanden toe aan een datum. JS Date.setMonth handelt
// overflow correct af (31 jan + 1 maand = 28/29 feb), wat we ook willen voor
// bv. quarterly termijnen vanaf 31 mrt.
function addMonths(d, n) {
  const out = new Date(d.getTime());
  out.setMonth(out.getMonth() + n);
  return out;
}

// Eerste dag van de maand van d. Anker voor maand-bucketing: addMonths op een
// dag-1-datum kan nooit via setMonth-overflow een maand overslaan. (Voor
// termijn-datums willen we die overflow juist wel, dus die blijven addMonths
// op de echte vervaldag gebruiken.) Zonder dit anker laat de projectie, als ze
// op dag 29-31 vóór een korte maand wordt opgevraagd, een maand-bucket weg:
// bv. 29 dec + 2 mnd => setMonth(13) => 29 feb bestaat niet => 1 mrt, dus
// februari ontbreekt in de buckets.
function maandBasis(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function customerLabel(c) {
  if (!c) return '—';
  if (c.is_company) return c.company_name || c.email || '(klant)';
  const parts = [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
  return parts || c.company_name || c.email || '(klant)';
}

// ── Handler ──────────────────────────────────────────────────────────────────

/**
 * Kern-berekening: dezelfde output als de HTTP-handler, maar aanroepbaar
 * vanuit andere endpoints (o.a. payout-generate-core, om de bonus voor het
 * rapport uit dezelfde bron te halen als de mentor-cashflow-tooltip).
 * Werpt fouten via throw i.p.v. res.status(500).
 */
export async function computeBonusOverview(effectiveUserId) {
    // 1) Bonus-entries van deze mentor (excl. geannuleerd).
    // Geannuleerde entries WORDEN meegehaald voor transparantie (grijze badge
    // in de UI). Ze tellen niet mee in KPI's/mentor_share_total; zie de
    // isCancelled-check in de verwerkingslus hieronder.
    // CHILD-entries (parent_entry_id != null) worden UITGESLOTEN — die zijn
    // vrijgave-slices van hun parent en zouden anders als losse sale-rijen
    // dubbel geteld worden in de projectie/telling. Voor de "reeds vrijgevallen"-
    // weergave halen we de children-som per parent apart op (zie hieronder).
    const { data: entries, error: entErr } = await supabaseAdmin
      .from('mentor_ledger_entries')
      .select('id, mentor_user_id, event_id, entry_type, basis, amount, original_amount, parent_entry_id, pct, status, attendee_id, customer_id, source_invoice_id, source_quote_id, idempotency_key, created_at, note')
      .eq('mentor_user_id', effectiveUserId)
      .eq('entry_type', 'bonus')
      .is('parent_entry_id', null)
      .limit(5000);
    if (entErr) throw new Error('ledger fetch: ' + entErr.message);

    const rows = entries || [];

    // Children-som per parent (voor `released_share` op de sale-cell).
    // Alleen vrijgegeven + uitbetaalde children tellen als "reeds vrijgevallen".
    const releasedByParent = new Map(); // parent_id -> sum(child.amount)
    // Omgezet traject (api/_lib/cash-traject-omzetten.js): de oude termijn-
    // regels (cashtraject:<id>:term:<n>) hangen als children aan de parent.
    //  - regels die al in een rapport zitten (payout_id of status uitbetaald)
    //    blijven in de maand van hun vrijgave staan (zoals dat rapport ze zag)
    //    en tellen als al vergoed: betaalde termijnen tellen pas weer voor het
    //    deel BOVEN dat bedrag (verrekening, nooit dubbel);
    //  - regels die zonder factuurcheck vrijgegeven werden maar in GEEN rapport
    //    zitten, gaan NIET alsnog naar een rapport (enkel een betaalde factuur
    //    geeft commissie): apart getoond, beslissing Maxim.
    const trajectRegelsByParent = new Map(); // parent_id -> { totaal, status_uitbetaald, niet_in_rapport, perMaand: Map<ym, bedrag> }
    // Rekenregel 9 nov 2026: alle vrijgegeven/uitbetaalde children per parent
    // (sleutel + maand), om oude vrijgaven in afgesloten maanden te scheiden
    // van de stukken van de nieuwe regel (commissie-rekenregel.js).
    const kidsByParent = new Map(); // parent_id -> [{ idempotency_key, amount, status, released_at, payout_id }]
    if (rows.length > 0) {
      const parentIds = rows.map((r) => r.id);
      const { data: kids, error: kidsErr } = await supabaseAdmin
        .from('mentor_ledger_entries')
        .select('parent_entry_id, amount, status, idempotency_key, released_at, payout_id')
        .in('parent_entry_id', parentIds)
        .in('status', ['vrijgegeven', 'uitbetaald']);
      if (kidsErr) throw new Error('children fetch: ' + kidsErr.message);
      for (const c of (kids || [])) {
        if (!c.parent_entry_id) continue;
        if (!kidsByParent.has(c.parent_entry_id)) kidsByParent.set(c.parent_entry_id, []);
        kidsByParent.get(c.parent_entry_id).push(c);
        const cur = releasedByParent.get(c.parent_entry_id) || 0;
        releasedByParent.set(c.parent_entry_id, cur + (Number(c.amount) || 0));
        if (isTrajectTermKey(c.idempotency_key)) {
          const t = trajectRegelsByParent.get(c.parent_entry_id) || { totaal: 0, status_uitbetaald: 0, niet_in_rapport: 0, perMaand: new Map() };
          const amt = Number(c.amount) || 0;
          if (c.status !== 'uitbetaald' && !c.payout_id) {
            t.niet_in_rapport = round2(t.niet_in_rapport + amt);
            trajectRegelsByParent.set(c.parent_entry_id, t);
            continue;
          }
          t.totaal = round2(t.totaal + amt);
          // Deel waarvan de STATUS al uitbetaald is (controlescherm: anders
          // lijkt het of de status achterloopt terwijl ze klopt).
          if (c.status === 'uitbetaald') t.status_uitbetaald = round2(t.status_uitbetaald + amt);
          const ym = c.released_at ? String(c.released_at).slice(0, 7) : null;
          if (ym) t.perMaand.set(ym, round2((t.perMaand.get(ym) || 0) + amt));
          trajectRegelsByParent.set(c.parent_entry_id, t);
        }
      }
    }

    // Snel pad: geen bonussen. 43 maanden lege buckets (-6..+36) — zelfde
    // range als de hoofd-projectie zodat de frontend consistent kan renderen.
    if (rows.length === 0) {
      const now = new Date();
      const mb = maandBasis(now);
      const projection_12m = [];
      for (let i = -6; i <= 36; i++) {
        projection_12m.push({ month: ymKey(addMonths(mb, i)), amount: 0, paid: 0, expected: 0, achterstallig: 0, breakdown: [], rest_count: 0, rest_amount: 0 });
      }
      return {
        ok: true,
        scope: 'self',
        totals: { earned_total: 0, betaald_uit: 0, open: 0, deze_maand: 0, volgende_maand: 0, cf_received: 0, cf_this_month: 0, cf_expected: 0 },
        projection_12m,
        per_event: [],
        verschoven: [],
        inhaal: [],
        achterstallig_totaal: 0,
        inhaal_totaal: 0,
        laatste_gesloten_maand: null,
        volgend_rapport: null,
      };
    }

    // 2) Bijbehorende customers, deals, subscriptions, invoices.
    const eventIds    = [...new Set(rows.map((r) => r.event_id).filter(Boolean))];
    const customerIds = [...new Set(rows.map((r) => r.customer_id).filter(Boolean))];
    const invoiceIds  = [...new Set(rows.map((r) => r.source_invoice_id).filter(Boolean))];

    const eventById    = new Map();
    const customerById = new Map();
    const dealsByCust  = new Map(); // customer_id → [deals]
    const subByDeal    = new Map(); // deal_id → subscription (latest by start_date)
    const allSubs      = [];        // alle subs van deze klanten (scope-filter toewijzingen)
    const allDeals     = [];        // alle deals van deze klanten (welke factuur hoort bij welke sale)
    const invoiceById  = new Map();

    // Handmatige toewijzingen (verlenging/upsell) — fail-soft. Zonder
    // toewijzingen of zonder migratie: exact het oude gedrag.
    const attrIdsInRows = [...new Set(rows.map((r) => attributionIdOf(r)).filter(Boolean))];
    const attrs = await loadAttributions(supabaseAdmin, { customerIds, ids: attrIdsInRows });

    if (eventIds.length) {
      const { data: evs } = await supabaseAdmin
        .from('events')
        .select('id, title, starts_at')
        .in('id', eventIds);
      for (const e of evs || []) eventById.set(e.id, e);
    }
    if (customerIds.length) {
      const { data: custs } = await supabaseAdmin
        .from('customers')
        .select('id, is_company, company_name, first_name, last_name, email')
        .in('id', customerIds);
      for (const c of custs || []) customerById.set(c.id, c);
    }
    if (customerIds.length) {
      const { data: deals } = await supabaseAdmin
        .from('deals')
        .select('id, customer_id, tl_quotation_status, tl_quotation_accepted_at, created_at, archived_at')
        .in('customer_id', customerIds)
        .is('archived_at', null);
      for (const d of deals || []) {
        allDeals.push(d);
        if (!dealsByCust.has(d.customer_id)) dealsByCust.set(d.customer_id, []);
        dealsByCust.get(d.customer_id).push(d);
      }
      const dealIds = (deals || []).map((d) => d.id);
      if (dealIds.length) {
        const subs = await laadSubsMetSoort(supabaseAdmin, dealIds,
          'id, deal_id, amount, vat_percentage, term_count, start_date, billing_cycle, line_items, status, teamleader_subscription_id',
          { order: { col: 'start_date', opts: { ascending: false } } });
        // Latest sub per deal wint.
        for (const s of subs || []) {
          allSubs.push(s);
          if (!subByDeal.has(s.deal_id)) subByDeal.set(s.deal_id, s);
        }
      }
    }
    if (invoiceIds.length) {
      const { data: invs } = await supabaseAdmin
        .from('invoices')
        .select('id, amount_total, amount_paid, credited_amount, status, paid_date')
        .in('id', invoiceIds);
      for (const v of invs || []) invoiceById.set(v.id, v);
    }

    // Aggregeer betaalde bedragen per subscription EN per customer voor
    // nbPaid-detectie bij historische bonussen (source_invoice_id=NULL).
    // Primair: subscription (via invoices.tl_subscription_id). Fallback:
    // customer (breder, matcht ook subscriptions zonder TL-id).
    const subPaidMap  = new Map(); // teamleader_subscription_id → { paid_total, last_paid_date }
    const custPaidMap = new Map(); // customer_id                → { paid_total, last_paid_date }
    // Factuur-lijsten per subscription en per customer — gesorteerd op due_date
    // (asc). Dit is de bron van waarheid voor per-termijn status (echte
    // vervaldatum + betaalstatus i.p.v. berekende addMonths).
    const invoicesBySub  = new Map(); // tl_subscription_id → [{id, due_date, amount_total, amount_paid, status, paid_date}]
    const invoicesByCust = new Map(); // customer_id        → [idem]

    // Verzamel alle bekende teamleader_subscription_ids uit subByDeal.
    const tlSubIds = [];
    for (const s of subByDeal.values()) {
      if (s?.teamleader_subscription_id) tlSubIds.push(s.teamleader_subscription_id);
    }
    const uniqTlSubIds = [...new Set(tlSubIds)];

    if (uniqTlSubIds.length) {
      const { data: subInvs, error: subInvErr } = await supabaseAdmin
        .from('invoices')
        .select('id, tl_subscription_id, amount_total, amount_paid, credited_amount, status, paid_date, due_date')
        .in('tl_subscription_id', uniqTlSubIds);
      if (!subInvErr) {
        for (const inv of (subInvs || [])) {
          if (!inv.tl_subscription_id || isConcept(inv)) continue; // concept telt nooit
          if (!subPaidMap.has(inv.tl_subscription_id)) {
            subPaidMap.set(inv.tl_subscription_id, { paid_total: 0, last_paid_date: null });
          }
          const acc = subPaidMap.get(inv.tl_subscription_id);
          acc.paid_total += betaaldBedrag(inv);
          if (inv.paid_date && (!acc.last_paid_date || inv.paid_date > acc.last_paid_date)) {
            acc.last_paid_date = inv.paid_date;
          }
          if (!invoicesBySub.has(inv.tl_subscription_id)) invoicesBySub.set(inv.tl_subscription_id, []);
          invoicesBySub.get(inv.tl_subscription_id).push(inv);
        }
        // Sorteer per sub op due_date asc (facturen zonder due_date achteraan).
        for (const arr of invoicesBySub.values()) {
          arr.sort((a, b) => {
            const da = a.due_date || '9999-12-31';
            const db = b.due_date || '9999-12-31';
            return da < db ? -1 : da > db ? 1 : 0;
          });
        }
      }
    }
    // Overdue-map (klant-breed): factuur voorbij due_date + amount_paid < amount_total.
    // We hangen 'em uit de customer-fetch (breder dan sub-primair) omdat de mentor
    // achterstand op ELKE openstaande factuur van de klant wil zien.
    const custOverdueMap = new Map(); // customer_id → { count, amount, invoice_ids Set }
    const todayISO = new Date().toISOString().slice(0, 10);
    if (customerIds.length) {
      const { data: custInvs, error: custInvErr } = await supabaseAdmin
        .from('invoices')
        .select('id, customer_id, deal_id, tl_subscription_id, amount_total, amount_paid, credited_amount, status, paid_date, due_date, created_at')
        .in('customer_id', customerIds);
      if (!custInvErr) {
        for (const inv of (custInvs || [])) {
          if (!inv.customer_id || isConcept(inv)) continue; // concept telt nooit
          if (!custPaidMap.has(inv.customer_id)) {
            custPaidMap.set(inv.customer_id, { paid_total: 0, last_paid_date: null });
          }
          const acc = custPaidMap.get(inv.customer_id);
          acc.paid_total += betaaldBedrag(inv);
          if (inv.paid_date && (!acc.last_paid_date || inv.paid_date > acc.last_paid_date)) {
            acc.last_paid_date = inv.paid_date;
          }
          if (!invoicesByCust.has(inv.customer_id)) invoicesByCust.set(inv.customer_id, []);
          invoicesByCust.get(inv.customer_id).push(inv);
          // Overdue: due_date < vandaag EN nog niet volledig betaald.
          // Open = totaal − betaald − gecrediteerd: een (deels) gecrediteerde
          // factuur is geen achterstand.
          const open  = openBedrag(inv);
          if (inv.due_date && inv.due_date < todayISO && open > 0.005) {
            if (!custOverdueMap.has(inv.customer_id)) {
              custOverdueMap.set(inv.customer_id, { count: 0, amount: 0, ids: new Set() });
            }
            const od = custOverdueMap.get(inv.customer_id);
            if (!od.ids.has(inv.id)) {
              od.ids.add(inv.id);
              od.count += 1;
              od.amount += open;
            }
          }
        }
        // Sorteer per customer op due_date asc.
        for (const arr of invoicesByCust.values()) {
          arr.sort((a, b) => {
            const da = a.due_date || '9999-12-31';
            const db = b.due_date || '9999-12-31';
            return da < db ? -1 : da > db ? 1 : 0;
          });
        }
      }
    }

    // ── Maand van betaling (zie api/_lib/commissie-maand.js) ──────────────
    // Rapporten van deze mentor → welke maanden zijn al gesloten (cutover).
    // Betalingsregels → effectieve betaaldatum bij deelbetalingen.
    // Correcties met [inhaal:…] → inhaalcommissie die al voorgesteld is.
    // Alles fail-soft: zonder rapporten is niets gesloten, zonder payments
    // geldt paid_date.
    let afsluiting = maakAfsluiting([]);
    const betalingenPerFactuur = new Map(); // invoice_id → [{ amount, payment_date }]
    const inhaalVoorgesteld = new Map();     // token → { period_month, amount_incl }
    {
      const { data: rapporten, error: rapErr } = await supabaseAdmin
        .from('mentor_payouts')
        .select('id, period_month, status, generated_at')
        .eq('mentor_user_id', effectiveUserId);
      if (!rapErr) afsluiting = maakAfsluiting(rapporten || []);
      else console.warn('[mentor-bonus-overview] rapporten:', rapErr.message);

      const factuurIds = new Set();
      for (const arr of invoicesByCust.values()) for (const inv of arr) if (inv.id) factuurIds.add(inv.id);
      for (const arr of invoicesBySub.values()) for (const inv of arr) if (inv.id) factuurIds.add(inv.id);
      const ids = [...factuurIds];
      for (let i = 0; i < ids.length; i += 150) {
        const { data: pays, error: payErr } = await supabaseAdmin
          .from('payments')
          .select('invoice_id, amount, payment_date')
          .in('invoice_id', ids.slice(i, i + 150));
        if (payErr) { console.warn('[mentor-bonus-overview] payments:', payErr.message); break; }
        for (const p of pays || []) {
          if (!betalingenPerFactuur.has(p.invoice_id)) betalingenPerFactuur.set(p.invoice_id, []);
          betalingenPerFactuur.get(p.invoice_id).push(p);
        }
      }

      const { data: adjs, error: adjErr } = await supabaseAdmin
        .from('mentor_payout_adjustments')
        .select('period_month, label, amount_incl')
        .eq('mentor_user_id', effectiveUserId);
      if (!adjErr) {
        for (const a of adjs || []) {
          const m = /\[inhaal:([^\]]+)\]/.exec(String(a.label || ''));
          if (m) inhaalVoorgesteld.set(m[1], { period_month: a.period_month, amount_incl: Number(a.amount_incl) || 0 });
        }
      }
    }
    // Volgend rapport dat nog niet definitief is: daar landt inhaalcommissie.
    const volgendRapport = afsluiting.laatsteGesloten ? addYm(afsluiting.laatsteGesloten, 2) : null;
    const verschoven = []; // termijnen buiten hun vervalmaand (betaald later / achterstallig / inhaal)
    const monthAchterstallig = new Map(); // ym → bedrag (deel van monthOpen)

    // Met hoeveel mentoren deelt deze mentor elke sale? Alleen het AANTAL —
    // bedragen van andere mentoren gaan nooit mee naar het mentorzicht.
    // Sleutel: toewijzing, anders event + attendee (zoals de idempotency-key
    // van events-complete-core). Fail-soft: zonder antwoord geen telling.
    const deelSleutel = (e) => {
      const a = attributionIdOf(e);
      if (a) return 'a:' + a;
      return 'e:' + (e.event_id || '-') + ':' + (e.attendee_id || e.customer_id || e.id);
    };
    const mentorsPerSale = new Map(); // sleutel → Set<mentor_user_id>
    {
      const dealIdsDeel = [...new Set(rows.map((r) => r.source_quote_id).filter(Boolean))];
      if (dealIdsDeel.length) {
        const { data: deel, error: deelErr } = await supabaseAdmin
          .from('mentor_ledger_entries')
          .select('id, mentor_user_id, event_id, attendee_id, customer_id, idempotency_key, status')
          .eq('entry_type', 'bonus')
          .is('parent_entry_id', null)
          .in('source_quote_id', dealIdsDeel);
        if (!deelErr) {
          for (const e of deel || []) {
            if (e.status === 'geannuleerd') continue;
            const k = deelSleutel(e);
            if (!mentorsPerSale.has(k)) mentorsPerSale.set(k, new Set());
            mentorsPerSale.get(k).add(e.mentor_user_id);
          }
        }
      }
    }

    // ── Regeling na creditering + incasso (api/_lib/commissie-regeling.js) ─
    // Regelingsfacturen (geen deal/abonnement) krijgen hun sale via de
    // koppelregel (_k); incasso-markeringen stoppen de commissie vanaf `sinds`.
    const regCtx = await loadRegelingContext(supabaseAdmin, customerIds);
    // Commissie-sales per klant (alle mentoren): voor de koppelregel en voor
    // facturen zonder deal/abonnement (sale-regel 4, commissie-toewijzing.js).
    let salesPerKlant = new Map();
    if (customerIds.length) {
      const { data: alleParents } = await supabaseAdmin
        .from('mentor_ledger_entries')
        .select('customer_id, source_quote_id, status')
        .eq('entry_type', 'bonus')
        .is('parent_entry_id', null)
        .in('customer_id', customerIds);
      salesPerKlant = commissieSalesVan(alleParents || [], attrs.list || []);
    }
    if (regCtx.krediet.size || regCtx.handmatig.size) {
      for (const arr of invoicesByCust.values()) for (const inv of arr) inv._k = koppelDeal(inv, regCtx, salesPerKlant);
    }
    const addMonthsIso = (iso, n) => addMonths(new Date(String(iso).slice(0, 10) + 'T00:00:00Z'), n).toISOString().slice(0, 10);
    const ym7 = (d) => String(d).slice(0, 7);

    // Elke sale (event of toewijzing) ziet alleen de facturen van zijn eigen
    // sale — nooit klantbreed (PR 2, 3 nov 2026). Zelfde regel als de
    // vrijgave-engine (factuurVanSale).
    const saleScope = maakSaleScope({ deals: allDeals, subs: allSubs, commissieSales: salesPerKlant });
    const scopedCustCache = new Map();
    function scopedCust(customerId, { dealId = null } = {}) {
      if (!customerId) return null;
      const alle = invoicesByCust.get(customerId) || [];
      const key = customerId + '|d:' + (dealId || '-');
      if (scopedCustCache.has(key)) return scopedCustCache.get(key);
      const list = dealId ? alle.filter((inv) => factuurVanSale(inv, dealId, saleScope, customerId)) : [];
      const acc = { paid_total: 0, last_paid_date: null, list, overdue: { count: 0, amount: 0 } };
      for (const inv of list) {
        acc.paid_total += betaaldBedrag(inv);
        if (inv.paid_date && (!acc.last_paid_date || inv.paid_date > acc.last_paid_date)) {
          acc.last_paid_date = inv.paid_date;
        }
        const open = openBedrag(inv);
        if (inv.due_date && inv.due_date < todayISO && open > 0.005) {
          acc.overdue.count += 1;
          acc.overdue.amount += open;
        }
      }
      scopedCustCache.set(key, acc);
      return acc;
    }

    // 3) Per bonus-entry de termijnen projecteren.
    // Grouping: event_id → customer_id → projected sale.
    const now    = new Date();
    const mb     = maandBasis(now);
    const thisYm = ymKey(now);
    const nextYm = ymKey(addMonths(mb, 1));

    // monthBuckets: 43 maanden — 6 terug t/m 36 vooruit. Veld-naam
    // projection_12m blijft voor backward-compat; de frontend legt er een
    // schuifbaar 12-maands venster overheen. Termijnen buiten dit venster
    // worden hieronder genegeerd (bucket-check `monthAmount.has(k)`).
    // monthPaid + monthOpen splitsen paid/expected voor de cashflow-projectie.
    // monthBreakdown: per maand een lijst met bijdragen ({label, term, amount,
    // status}) voor de hover-tooltip. Lazy gevuld.
    const monthOrder = [];
    const monthAmount = new Map();
    const monthPaid = new Map();
    const monthOpen = new Map();
    const monthBreakdown = new Map();
    for (let i = -6; i <= 36; i++) {
      const k = ymKey(addMonths(mb, i));
      monthOrder.push(k);
      monthAmount.set(k, 0);
      monthPaid.set(k, 0);
      monthOpen.set(k, 0);
    }

    const perEventMap = new Map(); // event_id → { event, salesByCust }
    let earned_total = 0;
    let betaald_uit  = 0;
    let open_total   = 0;

    // ── Handmatige trajecten (cashtraject:*) — aparte weergave ─────────────
    // Deze entries hebben GEEN abonnement/factuur. entry.amount ÍS de al
    // vrijgegeven bonus. Herken via idempotency_key-prefix, groepeer per
    // traject_id, verrijk met mentor_cash_trajects (client_label,
    // start_month, release_day, ...), push als één sale-cell per traject
    // in perEventMap en tel op in KPI's (behalve geannuleerde).
    //
    // Regex: 'cashtraject:<uuid>:term:<n>:mentor:<uid>' — trajectId is de
    // 1e capture, termIdx de 2e. Legacy 'cashtraject:<uuid>:term:<n>' zonder
    // mentor-suffix wordt ook geaccepteerd voor backwards-compat.
    const CASHTRAJECT_KEY_RE = /^cashtraject:([0-9a-f-]{36}):term:(\d+)(?::mentor:[0-9a-f-]{36})?$/i;

    const cashByTraject = new Map(); // trajectId → array van entries (deze mentor)
    const regularRows   = [];
    for (const r of rows) {
      const key = r.idempotency_key;
      const m = typeof key === 'string' ? CASHTRAJECT_KEY_RE.exec(key) : null;
      if (m) {
        const tid = m[1];
        if (!cashByTraject.has(tid)) cashByTraject.set(tid, []);
        cashByTraject.get(tid).push({ ...r, _termIdx: Number(m[2]) });
      } else {
        regularRows.push(r);
      }
    }

    // Trajecten ophalen om client_label/term_count/bonus_total etc. te weten.
    const trajectIds = [...cashByTraject.keys()];
    const trajectById = new Map();
    if (trajectIds.length) {
      const { data: ts } = await supabaseAdmin
        .from('mentor_cash_trajects')
        .select('id, client_label, term_count, bonus_total, event_id, start_month, release_day, status')
        .in('id', trajectIds);
      for (const t of (ts || [])) trajectById.set(t.id, t);
    }

    // Ontbrekende events (voor cashtraject-entries met event_id dat nog niet
    // in eventById zit — kan gebeuren als de reguliere fetch dit event niet
    // ophaalde). Aanvullen zodat event_title/starts_at kloppen.
    const missingEventIds = [];
    for (const t of trajectById.values()) {
      if (t.event_id && !eventById.has(t.event_id)) missingEventIds.push(t.event_id);
    }
    if (missingEventIds.length) {
      const { data: evs } = await supabaseAdmin
        .from('events').select('id, title, starts_at').in('id', [...new Set(missingEventIds)]);
      for (const e of evs || []) eventById.set(e.id, e);
    }

    // Per traject een sale-cell bouwen en KPI's optellen.
    for (const [tid, ents] of cashByTraject.entries()) {
      const t = trajectById.get(tid);
      if (!t) {
        // Traject-rij ontbreekt (bv. verwijderd) — sla over met warning-log.
        console.warn('[mentor-bonus-overview] cashtraject entry zonder traject-rij:', tid);
        continue;
      }
      const termCount   = Number(t.term_count) || 1;
      const releaseDay  = Number(t.release_day) || 1;
      const startMonth  = t.start_month;

      // Distincte termijnen die deze mentor al vrij heeft gekregen +
      // amount-per-termijn map (index → entry.amount, laatste wint bij
      // duplicaten wat theoretisch onmogelijk is dankzij idempotency_key).
      const paidTermIdx = new Set();
      const amountByTerm = new Map();
      let mentorShareTotal = 0;
      let mentorShareNonCancelled = 0;   // voor KPI-tellingen
      let hasCancelled = false;
      for (const e of ents) {
        const cancelled = e.status === 'geannuleerd';
        if (cancelled) hasCancelled = true;
        const amt = Number(e.amount) || 0;
        paidTermIdx.add(e._termIdx);
        amountByTerm.set(e._termIdx, amt);
        mentorShareTotal += (cancelled ? 0 : amt);
        if (!cancelled) mentorShareNonCancelled += amt;
      }

      // Fallback per-termijn bedrag (voor nog-niet-vrijgevallen termijnen).
      // Gemiddelde van reeds vrijgevallen entries; als er nog geen zijn:
      // bonus_total / term_count / N-onbekend → conservatief: gebruik
      // bonus_total / term_count als proxy.
      let perTermFallback;
      if (amountByTerm.size > 0) {
        const sum = [...amountByTerm.values()].reduce((s, a) => s + a, 0);
        perTermFallback = round2(sum / amountByTerm.size);
      } else {
        perTermFallback = round2(Number(t.bonus_total || 0) / termCount);
      }

      // Termijnen array bouwen (alle N termijnen; status per termijn).
      const termijnen = [];
      for (let i = 1; i <= termCount; i++) {
        const paid = paidTermIdx.has(i);
        const amt  = paid ? (amountByTerm.get(i) || 0) : perTermFallback;
        termijnen.push({
          index    : i,
          due_date : cashReleaseDate(startMonth, i, releaseDay),
          amount   : round2(amt),
          status   : paid ? 'betaald' : 'open',
        });
      }

      // Cashflow-projectie: handmatige trajecten ook in de maand-buckets
      // (voorheen volledig afwezig). Geannuleerde trajecten
      // (mentorShareNonCancelled <= 0) tellen NIET mee — consistent met KPI-
      // uitsluiting. cashReleaseDate returnt een YYYY-MM-DD string; normaliseer
      // naar Date tijdzone-veilig via `T00:00:00Z`.
      const trajectActive = !(hasCancelled && mentorShareNonCancelled <= 0);
      if (trajectActive) {
        for (const term of termijnen) {
          if (!term.due_date) continue;
          const k = ymKey(new Date(String(term.due_date).slice(0, 10) + 'T00:00:00Z'));
          const amt = round2(Number(term.amount) || 0);
          if (amt <= 0) continue;
          if (term.status === 'betaald') {
            if (monthPaid.has(k)) monthPaid.set(k, round2((monthPaid.get(k) || 0) + amt));
          } else {
            open_total += amt;
            if (monthOpen.has(k)) monthOpen.set(k, round2((monthOpen.get(k) || 0) + amt));
          }
          if (monthAmount.has(k)) monthAmount.set(k, round2((monthAmount.get(k) || 0) + amt));
          if (monthAmount.has(k)) {
            if (!monthBreakdown.has(k)) monthBreakdown.set(k, []);
            monthBreakdown.get(k).push({
              label : t.client_label || '(traject)',
              term  : term.index,
              amount: amt,
              status: term.status === 'betaald' ? 'betaald' : 'verwacht',
            });
          }
        }
      }

      // Sale-status voor de badge.
      let saleStatus;
      if (t.status === 'completed')        saleStatus = 'voltooid';
      else if (t.status === 'paused')      saleStatus = 'pauze';
      else if (paidTermIdx.size >= 1)      saleStatus = 'actief';
      else                                 saleStatus = 'wacht_1e_betaling';
      // Alleen forceren als ALLES geannuleerd is (geen actieve termijnen).
      if (hasCancelled && mentorShareNonCancelled <= 0) saleStatus = 'geannuleerd';

      // KPI-tellingen. Vrijgegeven mentor-amount telt in earned_total +
      // betaald_uit (het is al uitgekeerd/vrijgegeven). Geannuleerde niet.
      earned_total += mentorShareNonCancelled;
      betaald_uit  += mentorShareNonCancelled;

      // Groeperen onder event (event_id vanuit traject).
      const evKey = t.event_id || 'no-event';
      if (!perEventMap.has(evKey)) {
        const ev = eventById.get(t.event_id) || null;
        perEventMap.set(evKey, {
          event_id    : t.event_id || null,
          event_title : ev?.title     || null,
          starts_at   : ev?.starts_at || null,
          _sales      : new Map(),
        });
      }
      const evNode = perEventMap.get(evKey);
      // Sale-key: traject-id (uniek per handmatig traject).
      evNode._sales.set('cashtraject:' + t.id, {
        customer_id        : null,
        customer_label     : t.client_label || '(traject)',
        sale_total_incl    : round2(Number(t.bonus_total) || 0),
        // Volledige traject-bonus over alle N termijnen. mentor_share_total is
        // hier de som van reeds vrijgevallen termijnen (kan lager zijn); UI
        // toont beide zodat totaal én vrijgevallen naast elkaar zichtbaar zijn.
        traject_total_incl : round2(Number(t.bonus_total) || 0),
        mentor_share_total : round2(mentorShareTotal),
        term_count         : termCount,
        per_term_amount    : perTermFallback,
        schema_unknown     : false,
        status             : saleStatus,
        paid_term_count    : paidTermIdx.size,
        first_invoice_paid : paidTermIdx.size >= 1,
        last_payment_date  : null,
        has_overdue        : false,
        overdue_count      : 0,
        overdue_amount     : 0,
        is_cash_traject    : true,
        termijnen,
      });
    }

    for (const r of regularRows) {
      // Geannuleerde entries blijven in de lijst (zichtbaar met grijze
      // 'Geannuleerd'-badge) maar mogen NERGENS meetellen. Effective
      // mentorAmount = 0 → geen invloed op earned_total, betaald_uit,
      // open_total, month-buckets, mentor_share_total. saleStatus wordt
      // hieronder geforceerd op 'geannuleerd'.
      // Annulering (12 nov 2026, commissie-annulering.js): heeft een
      // geannuleerde ouder al vrijgegeven/uitbetaalde stukken, dan blijven
      // die staan. De sale rekent dan door tot de annuleerdatum — zelfde
      // afkappunt als incasso (oninbaar): wat vóór die datum betaald werd
      // telt (ook in afgesloten maanden, exact zoals voorheen), daarna niets.
      // Zonder stukken: het oude gedrag (telt nergens mee).
      const annulering   = r.status === 'geannuleerd' ? leesAnnulering(r) : null;
      const behoudVrij   = !!annulering && round2(releasedByParent.get(r.id) || 0) > 0;
      const annGrens     = behoudVrij ? (annulering.op || todayISO) : null;
      const isCancelled  = r.status === 'geannuleerd' && !behoudVrij;
      // Volledige mentor-aandeel: bij proportional-releases is parent.amount
      // verlaagd (rest); original_amount is het snapshot van vóór de eerste
      // slice. Gebruik dat als "totaal" zodat mentor_share_total consistent
      // het volledige bedrag toont, niet het restbedrag.
      const mentorAmount = isCancelled ? 0
        : (r.original_amount != null ? Number(r.original_amount) : Number(r.amount) || 0);
      const basis        = Number(r.basis) || 0;
      // Reeds vrijgevallen deel op deze parent:
      //   * Klassieke pre-proportional flow: parent zelf op 'vrijgegeven'/
      //     'uitbetaald' → volledige mentorAmount is vrij.
      //   * Proportional flow: parent blijft 'pending'/'wachten_op_betaling'
      //     → som(children) is vrij.
      let entryReleased;
      if (isCancelled) {
        entryReleased = 0;
      } else if (r.status === 'vrijgegeven' || r.status === 'uitbetaald') {
        entryReleased = mentorAmount;
      } else {
        entryReleased = round2(releasedByParent.get(r.id) || 0);
      }
      // KPI-totalen: schema_unknown-entries (zie hieronder) worden UITGESLOTEN
      // omdat er nog geen abonnement bekend is. De klant verschijnt wel in de
      // lijst met een 'geen_abonnement'-badge, maar telt niet mee in de KPI's
      // tot er een schema ingericht is.

      // Combineer subs van de klant tot één sale-schema, afgebakend op de
      // bonus-basis. Reden: bij een AANBETALING staan er altijd 2 subs klaar
      // (aanbetaling = 1 termijn groot bedrag + termijnen-abbo = N × klein
      // bedrag), op verschillende deals maar samen één sale. Oude gedrag
      // (kies laatste-start_date sub) toont "0/1" voor Richiano-achtige
      // sales. We nemen subs op VOLGORDE (start_date asc) op zolang de
      // cumulatieve waarde de bonus-basis niet significant overschrijdt
      // (5% marge). Zo horen aanbetaling + termijnen samen (samen ≈ basis);
      // een ECHT losse tweede sale (basis zou ver overschreden worden)
      // wordt NIET meegesleept. Fallback zonder basis: laatste-start_date
      // sub (oude gedrag) — voorkomt regressies bij klanten zonder basis.
      // Randgeval multi-sale klant: bij >1 sale per customer kan de custPaid-
      // route (nbPaid) facturen van meerdere sales bevatten; de basis-marge
      // hier voorkomt dat de subs samensmelten. Exactheid verbetert zodra de
      // wizard-flow alles onder één deal zet.
      // Toewijzing: alleen de eigen deal. Event-sale: zonder toegewezen deals.
      const attrId   = attributionIdOf(r);
      const attr     = attrId ? (attrs.byId.get(attrId) || null) : null;
      const eigenDeal = r.source_quote_id || null;
      // Facturen en abonnementen van DEZE sale (factuurVanSale / subsVan):
      // eigen deal, abonnementen volgens hun soort (origineel, aanpassing,
      // incasso-regeling → deze sale; nieuwe offerte → nooit), en losse
      // facturen enkel bij de enige commissie-sale. Nooit klantbreed.
      const scope    = scopedCust(r.customer_id, { dealId: eigenDeal || '00000000-0000-0000-0000-000000000000' });
      // Per deal het laatst gestarte abonnement dat bij deze sale hoort (zelfde
      // keuze als vroeger subByDeal, maar enkel binnen de sale).
      const perDeal = new Map();
      for (const s of (eigenDeal ? saleScope.subsVan(eigenDeal) : [])) {
        const cur = perDeal.get(s.deal_id);
        if (!cur || String(s.start_date || '') > String(cur.start_date || '')) perDeal.set(s.deal_id, s);
      }
      const allCustSubs = [...perDeal.values()];
      allCustSubs.sort((a, b) => String(a.start_date || '').localeCompare(String(b.start_date || '')));

      // #625-regressie-fix: filter cancelled subs eruit vóór de combinatie
      // zodat een geannuleerde aanbetaling-sub niet als leidend gekozen wordt
      // en niet meetelt in sale_total_incl/termCount. Als ALLE subs cancelled
      // zijn: val terug op allCustSubs zodat de sale nog getoond wordt als
      // geannuleerd (zie subCancelled hieronder).
      const activeSubs = allCustSubs.filter(
        (s) => String(s.status || '').toLowerCase() !== 'cancelled'
      );
      const subsPool = activeSubs.length > 0 ? activeSubs : allCustSubs;

      let subsForSale = [];
      let saleTotalFromSubs = 0;
      if (basis > 0 && subsPool.length > 0) {
        const cap = basis * 1.05;
        let cum = 0;
        for (const s of subsPool) {
          const w = (inclPerTerm(s) || 0) * (Number(s.term_count) || 0);
          if (subsForSale.length > 0 && cum + w > cap) break;
          subsForSale.push(s);
          cum += w;
          if (cum >= cap) break;
        }
        saleTotalFromSubs = round2(cum);
      }
      if (subsForSale.length === 0) {
        // Fallback: laatste-start_date sub (oude gedrag).
        let latest = null;
        for (const s of subsPool) {
          if (!latest || String(s.start_date || '') > String(latest.start_date || '')) latest = s;
        }
        if (latest) {
          subsForSale = [latest];
          saleTotalFromSubs = round2((inclPerTerm(latest) || 0) * (Number(latest.term_count) || 0));
        }
      }
      // Leidende sub = eerste chronologisch (bij aanbetaling-patroon: de
      // aanbetaling; anders de enige sub).
      const sub = subsForSale[0] || null;

      // Schema bepalen. combinedTermCount = som van term_counts van de
      // meegenomen subs. Fallback bij ontbrekend schema: 1 termijn met
      // due_date = invoice-issue OF ledger-created_at, status afgeleid van
      // ledger-status zodat de UI iets toont.
      let combinedTermCount = 0;
      for (const s of subsForSale) combinedTermCount += (Number(s.term_count) || 0);
      let termCount    = combinedTermCount > 0 ? combinedTermCount : null;
      const perTermInc = inclPerTerm(sub);
      const cycleMo    = billingCycleMonths(sub?.billing_cycle);
      const startStr   = sub?.start_date || null;
      let startDate    = startStr ? new Date(startStr) : null;
      if (!startDate || isNaN(startDate.getTime())) startDate = new Date(r.created_at);
      let schemaUnknown = !sub || !termCount || termCount < 1 || !perTermInc;

      if (schemaUnknown) {
        termCount = 1;
      }

      // Per-termijn-bonus:
      //   * enkele sub of geen combined: mentor × (per_term_incl / basis).
      //   * combined multi-sub: mentor / termCount (proxy — individuele
      //     termijnen kunnen andere waardes hebben; echte factuur-due_date
      //     + amount worden per termijn overrulet via invList[i]).
      let perTermMentor;
      if (schemaUnknown || basis <= 0) {
        perTermMentor = mentorAmount;
      } else if (subsForSale.length > 1) {
        perTermMentor = mentorAmount / termCount;
      } else {
        perTermMentor = (mentorAmount * perTermInc) / basis;
      }

      // Aantal betaalde termijnen — twee routes, we nemen het maximum:
      //
      //   (A) source_invoice_id-route (bestaand): invoice.amount_paid /
      //       per_term_incl. Werkt voor normale sales waar de bonus-entry
      //       een concrete invoice-koppeling heeft.
      //
      //   (B) klant/subscription-route (nieuw): totaal betaald bedrag op
      //       de subscription (invoices.tl_subscription_id) of anders alle
      //       facturen van de klant. Vangt HISTORISCHE bonussen (van het
      //       event-tool) op waar source_invoice_id NULL is en de klant
      //       toch al betaald heeft.
      //
      // Zonder schema (schemaUnknown) blijft de fallback: ledger-status
      // 'uitbetaald' → 1, anders 0. Beide routes doen niks extra bij
      // schemaUnknown / perTermInc<=0.
      const invoice  = invoiceById.get(r.source_invoice_id) || null;
      const paidAmt  = invoice ? betaaldBedrag(invoice) : 0;

      // Route B: totaal betaald — MAX van subscription- en customer-route.
      // Waarom max en niet else-if: als de subscription 1 gekoppelde betaalde
      // factuur heeft (bv. eerste termijn) maar volgende termijnen komen
      // binnen als klant-facturen ZONDER tl_subscription_id, mist een pure
      // else-if die vervolg-betalingen. Customer-route bevat álle klant-
      // facturen (incl. de gekoppelde) en is dus altijd ≥ sub-route.
      // Randgeval: bij klanten met meerdere sales/subs telt de customer-
      // route facturen van alle sales — nbPaid wordt echter door
      // Math.min(termCount, …) begrensd tot de termijnen van deze sale, en
      // exacter wordt het pas als wizard-subs consequent gekoppeld zijn.
      let paidTotalFromInvs = 0;
      let lastPaidFromInvs  = null;
      {
        // PR 2: enkel de facturen van deze sale (scope), geen MAX met een
        // klantbrede of losse abonnementsroute meer.
        paidTotalFromInvs = scope && scope.paid_total > 0 ? scope.paid_total : 0;
        lastPaidFromInvs  = scope?.last_paid_date || null;
      }

      // Bepaal factuur-lijst (invList) vóór nbPaid, want nbPaid telt nu het
      // aantal daadwerkelijk (volledig) betaalde facturen — niet de bedrag/
      // termijn-deling die bij grote aanbetalingen 12/12 forceerde.
      // Bron van waarheid = ECHTE facturen. Termijn i wordt gematcht op de i-de
      // factuur in de op due_date gesorteerde lijst; die factuur bepaalt due_date
      // + betaal-status. We kiezen bewust de COMPLEETSTE van invoicesBySub en
      // invoicesByCust (langste lijst wint; gelijkspel → sub, dan preciezer).
      // Reden: bij klanten waar sommige facturen wel en andere niet aan de sub
      // gekoppeld zijn (tl_subscription_id=NULL op deel), is de sub-lijst
      // incompleet maar niet leeg — pure "sub-tenzij-leeg" zou dan de rest van
      // de termijnen op berekende datums laten vallen en ze onterecht
      // 'achterstallig' maken.
      // Randgeval multi-sale klant: bij >1 sale per customer kan invoicesByCust
      // facturen van meerdere sales bevatten (langer, maar niet 1-op-1). Voor
      // de nu bekende gevallen (1 sale, deels ongekoppelde facturen) is
      // "completere lijst" correct; de exactheid verbetert zodra facturen
      // consequent aan de sub gekoppeld zijn (wizard-flow).
      const subKeyForTerm = sub?.teamleader_subscription_id || null;
      const invListSub    = subKeyForTerm ? (invoicesBySub.get(subKeyForTerm) || null) : null;
      // PR 2: de facturen van deze sale (scope) zijn de bron; de lijst van het
      // leidende abonnement is er een deel van.
      const invListCust   = scope ? scope.list : null;
      const subLen        = invListSub  ? invListSub.length  : 0;
      const custLen       = invListCust ? invListCust.length : 0;
      const invList       = invListCust || invListSub;
      void subLen; void custLen;

      // Regeling na creditering: termijnen = de ECHTE facturen (gecrediteerd →
      // vervangen; regelingsfacturen met hun eigen bedrag en vervaldag) + de
      // nog niet gefactureerde termijnen van lopende abonnementen.
      let regeling = null;
      if (heeftKrediet(regCtx, r.customer_id)) {
        const fact = (invListCust && invListCust.length) ? invListCust : (invList || []);
        regeling = regelingTermijnen({
          facturen: fact, basis, aandeel: mentorAmount,
          subs: subsForSale.length ? subsForSale : subsPool,
          perTermijnIncl: inclPerTerm, cyclusMaanden: billingCycleMonths, addMonthsIso,
        });
        if (regeling.termijnen.some((t) => t.aandeel > 0)) {
          schemaUnknown = false;
          termCount = regeling.termijnen.length;
        } else {
          regeling = null;
        }
      }

      // nbPaid = aantal VOLLEDIG betaalde facturen (niet bedrag/perTerm).
      // Bij een grote aanbetaling (bv. Cedric: €4000 + €266/mnd) zou de oude
      // bedrag-deling €4266 / €266 ≈ 16 → geklampt op termCount → 12/12 tonen
      // terwijl er echt maar 2 facturen betaald zijn. Factuur-telling voorkomt
      // dat: 1 aanbetaling + 1 termijn = 2 betaalde facturen = 2/N.
      let nbPaid;
      if (regeling) {
        nbPaid = regeling.termijnen.filter((t) => t.inv && !t.gecrediteerd && (Number(t.inv.amount_total) || 0) > 0 && telAlsBetaald(t.inv)).length;
      } else if (schemaUnknown || perTermInc <= 0) {
        // Fallback: gebruik ledger-status — 'uitbetaald'=1, anders 0.
        nbPaid = r.status === 'uitbetaald' ? 1 : 0;
      } else if (invList && invList.length) {
        // Een volledig gecrediteerde factuur is geen betaalde termijn, ook
        // niet als een oude rij nog 'paid' + amount_paid = totaal zegt.
        const paidCount = invList.filter((inv) => (Number(inv.amount_total) || 0) > 0 && telAlsBetaald(inv)).length;
        nbPaid = Math.max(0, Math.min(termCount, paidCount));
      } else {
        // Geen factuurlijst → oude bedrag-deling als fallback.
        const nbPaidA = Math.max(0, Math.min(termCount, Math.floor((paidAmt            + 0.005) / perTermInc)));
        const nbPaidB = Math.max(0, Math.min(termCount, Math.floor((paidTotalFromInvs  + 0.005) / perTermInc)));
        nbPaid = Math.max(nbPaidA, nbPaidB);
      }

      // KPI-earned + betaald_uit — schema-unknown entries niet meetellen.
      if (!schemaUnknown) {
        earned_total += mentorAmount;
        if (r.status === 'uitbetaald') betaald_uit += mentorAmount;
      }

      // Genereer termijnen.
      // Bij ontbrekende factuur voor termijn i (toekomstige termijn die nog niet
      // is aangemaakt), fallback op de berekende addMonths-datum + nbPaid-teller.

      // Termijnrijen: per index de factuur op positie i (standaard), of het
      // factuurgedreven regelingsschema (klant met gecrediteerde schuld).
      const termRows = [];
      if (regeling) {
        for (const t of regeling.termijnen) {
          termRows.push({ calcYmd: t.due_date || todayISO, inv: t.inv, amount: round2(t.aandeel), vervangen: t.vervangen, gepland: t.gepland, zonderFactuurBetaald: false });
        }
      } else {
        for (let i = 0; i < termCount; i++) {
          const calcDate = addMonths(startDate, i * cycleMo);
          termRows.push({
            calcYmd: calcDate.toISOString().slice(0, 10),
            inv: (invList && i < invList.length) ? invList[i] : null,
            amount: round2(perTermMentor),
            vervangen: false, gepland: false,
            zonderFactuurBetaald: i < nbPaid,
          });
        }
      }
      // Incasso: vanaf `sinds` geen commissie meer voor deze sale/klant.
      const incasso = incassoVoor(regCtx.incasso, r.customer_id, eigenDeal);
      const sindsIncasso = incasso ? String(incasso.sinds).slice(0, 10) : null;
      const sindsI = [sindsIncasso, annGrens].filter(Boolean).sort()[0] || null;
      let vervallen = 0;
      // Omgezet traject: al vrijgegeven termijnregels in hun eigen maand
      // (zoals het rapport ze al zag) + verrekening op de betaalde termijnen.
      const trajectRegels = isCancelled ? null : (trajectRegelsByParent.get(r.id) || null);
      const verrekenaar = maakVerrekenaar(trajectRegels ? trajectRegels.totaal : 0);
      let verrekendTotaal = 0;
      if (trajectRegels) {
        const custObj = r.customer_id ? customerById.get(r.customer_id) : null;
        for (const [k, amt] of trajectRegels.perMaand.entries()) {
          if (!monthAmount.has(k) || amt <= 0) continue;
          monthPaid.set(k, round2((monthPaid.get(k) || 0) + amt));
          monthAmount.set(k, round2((monthAmount.get(k) || 0) + amt));
          if (!monthBreakdown.has(k)) monthBreakdown.set(k, []);
          monthBreakdown.get(k).push({ label: customerLabel(custObj) + ' (traject)', amount: round2(amt), status: 'betaald' });
        }
      }
      // Vrijgegeven zoals het payout-rapport het ziet: betaalde termijnen die
      // in een maand tellen (projection paid) + inhaal (via correctie).
      let vrijRapport = 0;
      // Rekenregel 9 nov 2026 (commissie-rekenregel.js): wat al in een
      // afgesloten maand zat, blijft exact zoals het was (bevroren); al de
      // rest rekent de nieuwe regel per factuur. voorOpen = wat de OUDE
      // termijnberekening in open maanden gaf (vergelijking voor/na).
      const bevrorenIds = new Set();
      let bevrorenBedrag = 0;
      let bevrorenVerrekend = 0;
      const voorOpen = new Map();

      const termijnen = [];
      for (let i = 0; i < termRows.length; i++) {
        const row = termRows[i];
        const calcYmd  = row.calcYmd;
        const tAmount  = row.amount;

        const invForTerm = row.inv;

        let effectiveYmd;
        let isPaidTerm;
        let isCreditedTerm = false;
        let betaaldatum = null;
        if (invForTerm) {
          effectiveYmd = invForTerm.due_date || calcYmd;
          const total  = Number(invForTerm.amount_total) || 0;
          isCreditedTerm = isVolledigGecrediteerd(invForTerm);
          isPaidTerm   = total > 0 && telAlsBetaald(invForTerm);
          betaaldatum  = isPaidTerm ? effectieveBetaaldatum(invForTerm, betalingenPerFactuur.get(invForTerm.id)) : null;
        } else {
          effectiveYmd = calcYmd;
          isPaidTerm   = row.zonderFactuurBetaald;
        }

        // Maand waarin deze termijn telt: betaalmaand (betaald), huidige maand
        // (achterstallig), vervalmaand (open). Al uitbetaald in een definitief
        // rapport → blijft daar; betaald in een gesloten maand → inhaal.
        // Status: 'betaald' | 'achterstallig' | 'open' | 'gecrediteerd'.
        const plaats = plaatsTermijn({
          dueYmd: effectiveYmd, betaald: isPaidTerm, gecrediteerd: isCreditedTerm,
          betaaldatum, vandaag: todayISO, afsluiting,
        });
        let tStatus = plaats.status;
        // Incasso: alleen wat VÓÓR `sinds` betaald werd telt nog; de rest
        // vervalt (niet verwacht, niet achterstallig, niet in de projectie).
        if (sindsI && tStatus !== 'gecrediteerd' && !(isPaidTerm && (betaaldatum || effectiveYmd) < sindsI)) {
          tStatus = 'incasso';
          plaats.telt = false;
          plaats.verschoven = false;
          plaats.inhaal = false;
          vervallen = round2(vervallen + tAmount);
        }
        // Verrekening (omgezet traject): het deel van deze betaalde termijn dat
        // al via de oude termijnregels vrijgegeven is, telt niet opnieuw.
        let telBedrag = tAmount;
        let verrekendHier = 0;
        if (trajectRegels && isPaidTerm && tStatus !== 'incasso' && tStatus !== 'gecrediteerd') {
          verrekendHier = verrekenaar.neem(tAmount);
          telBedrag = round2(tAmount - verrekendHier);
          verrekendTotaal = round2(verrekendTotaal + verrekendHier);
          if (telBedrag <= 0 && verrekendHier > 0) {
            tStatus = 'verrekend';
            plaats.telt = false;
            plaats.verschoven = false;
            plaats.inhaal = false;
          }
        }
        const inhaalToken = invForTerm?.id || `${r.id}:${i + 1}`;
        const voorgesteld = plaats.inhaal ? (inhaalVoorgesteld.get(inhaalToken) || null) : null;
        // Bevroren = zat al in een definitief rapport, of betaald in een maand
        // die al afgesloten is. Alleen die termijnen houdt deze oude berekening.
        const bevrorenT = !schemaUnknown && isPaidTerm && !isCreditedTerm
          && (!!plaats.uitbetaald_in || afsluiting.gesloten(plaats.maand));
        if (!bevrorenT) {
          if (!schemaUnknown && isPaidTerm && plaats.telt && tStatus !== 'incasso' && telBedrag > 0) {
            voorOpen.set(plaats.maand, round2((voorOpen.get(plaats.maand) || 0) + telBedrag));
          }
          continue;
        }
        if (invForTerm?.id) bevrorenIds.add(invForTerm.id);
        if (verrekendHier > 0) bevrorenVerrekend = round2(bevrorenVerrekend + verrekendHier);
        // Inhaal (betaald in een afgesloten maand, in geen rapport): geen
        // correctie meer (beslissing 9 nov 2026) — telt enkel als er al één
        // voorgesteld/geboekt werd.
        const teltBevroren = tStatus !== 'incasso' && (plaats.telt || !!voorgesteld);
        if (teltBevroren) bevrorenBedrag = round2(bevrorenBedrag + telBedrag);
        if (teltBevroren) vrijRapport = round2(vrijRapport + telBedrag);

        termijnen.push({
          index   : i + 1,
          due_date: effectiveYmd,
          amount  : tAmount,
          status  : tStatus,
          ...(verrekendHier > 0 ? { verrekend: verrekendHier } : {}),
          betaald_op         : plaats.betaaldatum,
          maand              : plaats.maand,
          uitbetaald_in      : plaats.uitbetaald_in,
          inhaal             : plaats.inhaal,
          achterstallig_sinds: tStatus === 'incasso' ? null : plaats.achterstallig_sinds,
          ...(row.vervangen ? { vervangen: true } : {}),
          ...(row.gepland ? { gepland: true } : {}),
          bevroren: true,
        });
        if (!schemaUnknown && telBedrag > 0 && !isCancelled && tStatus !== 'incasso' && (!plaats.inhaal || voorgesteld) && (plaats.verschoven || plaats.inhaal || tStatus === 'achterstallig')) {
          const custObj = r.customer_id ? customerById.get(r.customer_id) : null;
          const rapport = afsluiting.rapportVoor(plaats.maand);
          verschoven.push({
            klant: customerLabel(custObj),
            customer_id: r.customer_id || null,
            bron: attrId ? 'handmatig' : 'event',
            event_id: attrId ? null : (r.event_id || null),
            attribution_id: attrId || null,
            index: i + 1,
            term_count: termCount,
            due_date: effectiveYmd,
            status: tStatus,
            betaald_op: plaats.betaaldatum,
            maand: plaats.maand,
            uitbetaald_in: plaats.uitbetaald_in,
            rapport_periode: plaats.inhaal ? null : addYm(plaats.maand, 1),
            rapport_status: plaats.inhaal ? null : (rapport?.status || null),
            inhaal: plaats.inhaal,
            inhaal_token: plaats.inhaal ? inhaalToken : null,
            inhaal_voorstel_periode: plaats.inhaal ? volgendRapport : null,
            inhaal_voorgesteld: voorgesteld,
            achterstallig_sinds: plaats.achterstallig_sinds,
            amount: telBedrag,
          });
        }
        // Cashflow-projectie: vul zowel monthPaid (betaalde termijnen, historie)
        // als monthOpen (openstaande termijnen, toekomst). open_total blijft
        // ALLEEN open termijnen (KPI ongewijzigd). monthAmount = paid+open per
        // maand (backward-compat). monthBreakdown: per bijdrage (voor tooltip).
        // Inhaal (betaald in een al gesloten maand) telt in geen enkele maand:
        // die gaat via een correctie op het volgende rapport.
        if (!schemaUnknown && plaats.telt) {
          const k = plaats.maand;
          if (isPaidTerm) {
            if (monthPaid.has(k)) monthPaid.set(k, round2((monthPaid.get(k) || 0) + telBedrag));
          } else {
            open_total += tAmount;
            if (monthOpen.has(k)) monthOpen.set(k, round2((monthOpen.get(k) || 0) + tAmount));
            if (tStatus === 'achterstallig' && monthOpen.has(k)) {
              monthAchterstallig.set(k, round2((monthAchterstallig.get(k) || 0) + tAmount));
            }
          }
          if (monthAmount.has(k)) monthAmount.set(k, round2((monthAmount.get(k) || 0) + telBedrag));
          if (telBedrag > 0 && monthAmount.has(k)) {
            const custObj = r.customer_id ? customerById.get(r.customer_id) : null;
            if (!monthBreakdown.has(k)) monthBreakdown.set(k, []);
            monthBreakdown.get(k).push({
              label : customerLabel(custObj),
              term  : i + 1,
              amount: round2(telBedrag),
              status: isPaidTerm ? 'betaald' : (tStatus === 'achterstallig' ? 'achterstallig' : 'verwacht'),
              ...(tStatus === 'achterstallig' ? { achterstallig_sinds: plaats.achterstallig_sinds } : {}),
              ...(plaats.verschoven && isPaidTerm ? { vervaldag: effectiveYmd } : {}),
            });
          }
        }
      }

      // ── Rekenregel 9 nov 2026: elke factuur van de sale die in een OPEN
      // maand betaald wordt, geeft commissie × betaald / basis, nooit meer dan
      // de commissie min wat al vrijgegeven of uitbetaald is. Verwacht = de
      // open facturen + geplande termijnen, met dezelfde regel. Het grootboek
      // (factuurmotor) schrijft exact deze stukken (vrijgave_stukken).
      let nieuw = null;
      let legacyAfgesloten = 0;
      if (!isCancelled && mentorAmount > 0) {
        const kidsR = kidsByParent.get(r.id) || [];
        const teltKid = (k) => ['vrijgegeven', 'uitbetaald'].includes(k.status);
        legacyAfgesloten = (r.status === 'vrijgegeven' || r.status === 'uitbetaald') ? mentorAmount
          : round2(kidsR.filter((k) => teltKid(k) && !isStukSleutel(k.idempotency_key)
            && afsluiting.gesloten(k.released_at ? String(k.released_at).slice(0, 7) : null))
            .reduce((t, k) => t + (Number(k.amount) || 0), 0));
        nieuw = rekenSaleCommissie({
          commissie: mentorAmount, basis,
          facturen: (invListCust && invListCust.length) ? invListCust : (invList || []),
          betalingen: betalingenPerFactuur,
          subs: eigenDeal ? saleScope.subsVan(eigenDeal) : [],
          afsluiting, vandaag: todayISO, incassoSinds: sindsI,
          bevrorenFacturen: bevrorenIds,
          bevrorenBedrag: round2(bevrorenBedrag + (trajectRegels ? trajectRegels.totaal : 0)),
          legacyAfgesloten,
          voorschot: trajectRegels ? Math.max(0, round2(trajectRegels.totaal - bevrorenVerrekend)) : 0,
          perTermijnIncl: inclPerTerm, cyclusMaanden: billingCycleMonths, addMonthsIso,
        });
        const custObjN = r.customer_id ? customerById.get(r.customer_id) : null;
        for (const t of nieuw.termijnen) {
          const idx = termijnen.length + 1;
          termijnen.push({
            index: idx, due_date: t.due_date, amount: t.amount, status: t.status,
            ...(t.verrekend > 0 ? { verrekend: t.verrekend } : {}),
            betaald_op: t.betaald_op || null, maand: t.maand, uitbetaald_in: null, inhaal: false,
            achterstallig_sinds: t.achterstallig_sinds || null,
            ...(t.gepland ? { gepland: true } : {}),
            ...(t.vervangen ? { vervangen: true } : {}),
            invoice_id: t.invoice_id || null, factuur_nummer: t.factuur_nummer || null, regel: 'factuur',
            ...(t.uitleg ? { uitleg: t.uitleg } : {}),
          });
          if (!(t.amount > 0)) continue;
          const k = t.maand;
          const isPaidN = t.status === 'betaald';
          if (isPaidN) {
            vrijRapport = round2(vrijRapport + t.amount);
            if (monthPaid.has(k)) monthPaid.set(k, round2((monthPaid.get(k) || 0) + t.amount));
          } else {
            open_total += t.amount;
            if (monthOpen.has(k)) monthOpen.set(k, round2((monthOpen.get(k) || 0) + t.amount));
            if (t.status === 'achterstallig' && monthOpen.has(k)) monthAchterstallig.set(k, round2((monthAchterstallig.get(k) || 0) + t.amount));
          }
          if (monthAmount.has(k)) {
            monthAmount.set(k, round2((monthAmount.get(k) || 0) + t.amount));
            if (!monthBreakdown.has(k)) monthBreakdown.set(k, []);
            monthBreakdown.get(k).push({
              label: customerLabel(custObjN), term: idx, amount: round2(t.amount),
              status: isPaidN ? 'betaald' : (t.status === 'achterstallig' ? 'achterstallig' : 'verwacht'),
              ...(t.status === 'achterstallig' ? { achterstallig_sinds: t.achterstallig_sinds } : {}),
              ...(isPaidN && t.due_date && ym7(t.due_date) !== k ? { vervaldag: t.due_date } : {}),
            });
          }
          if ((isPaidN && t.due_date && ym7(t.due_date) !== k) || t.status === 'achterstallig') {
            const rapport = afsluiting.rapportVoor(k);
            verschoven.push({
              klant: customerLabel(custObjN), customer_id: r.customer_id || null,
              bron: attrId ? 'handmatig' : 'event', event_id: attrId ? null : (r.event_id || null), attribution_id: attrId || null,
              index: idx, term_count: termCount, due_date: t.due_date, status: t.status, betaald_op: t.betaald_op || null,
              maand: k, uitbetaald_in: null, rapport_periode: addYm(k, 1), rapport_status: rapport?.status || null,
              inhaal: false, inhaal_token: null, inhaal_voorstel_periode: null, inhaal_voorgesteld: null,
              achterstallig_sinds: t.achterstallig_sinds || null, amount: t.amount,
            });
          }
        }
      }
      // Vergelijking voor/na voor de open maanden (t/m deze maand): de oude
      // termijnberekening tegenover de rekenregel.
      const vergelijkingOpen = [];
      {
        const naMaand = new Map();
        for (const st of (nieuw ? nieuw.stukken : [])) naMaand.set(st.maand, round2((naMaand.get(st.maand) || 0) + st.bedrag));
        const maanden = [...new Set([...voorOpen.keys(), ...naMaand.keys()])].filter((m) => m && m <= thisYm && !afsluiting.gesloten(m)).sort();
        for (const m of maanden) vergelijkingOpen.push({ maand: m, voor: round2(voorOpen.get(m) || 0), na: round2(naMaand.get(m) || 0) });
      }
      const vrijgaveStukken = nieuw ? nieuw.stukken.map((st) => ({ ...st, parent_id: r.id })) : [];
      const regelInfo = nieuw ? {
        bevroren: round2(bevrorenBedrag + (trajectRegels ? trajectRegels.totaal : 0)),
        grootboek_afgesloten: legacyAfgesloten, ruimte: nieuw.ruimte,
        nieuw_betaald: nieuw.nieuw_betaald, nieuw_verwacht: nieuw.nieuw_verwacht,
      } : null;

      // Status-afleiding voor UI-badges.
      //   schema_unknown          → 'geen_abonnement'
      //   sub.status='cancelled'  → 'geannuleerd'
      //   alle termijnen betaald  → 'voltooid'
      //   ≥1 termijn betaald      → 'actief'
      //   0 betaald + 0 facturen verstuurd + startdatum in toekomst
      //                            → 'wacht_op_start' (met datum in badge)
      //   anders (0 betaald)      → 'wacht_1e_betaling'
      // Startdatum-detectie: sub.start_date primair; fallback = due_date van
      // de vroegste factuur voor deze sale (invList[0]).
      const firstInvoiceSent = !!(invList && invList.length > 0);
      const firstInvoiceDue  = firstInvoiceSent ? (invList[0].due_date || null) : null;
      const saleStartYmd     = sub?.start_date || firstInvoiceDue || null;
      let saleStatus;
      // Alleen 'geannuleerd' als ALLE actieve subs weg zijn (= activeSubs
      // leeg). Zo blijft een sale met 1 cancelled aanbetaling + 1 actieve
      // termijnen-sub gewoon lopend/actief.
      // Bij een regeling na creditering is de sale niet geannuleerd zolang er
      // een (vervangende) factuur loopt, ook al werd het abonnement stopgezet.
      const regelingLoopt = !!(regeling && regeling.termijnen.some((t) => t.inv && !t.gecrediteerd));
      const subCancelled = activeSubs.length === 0 && allCustSubs.length > 0 && !regelingLoopt;
      // Incasso (PR 3): bij_incasso = stilstand (niet weg, wel niet verwacht);
      // enkel afgesloten-oninbaar is echt weggevallen en telt niet als verdiend.
      const statusRij = incassoStatusVoor(regCtx.incasso, r.customer_id, eigenDeal);
      const weggevallen = behoudVrij || !!(statusRij && statusVan(statusRij) === 'afgesloten' && statusRij.afgesloten_als === 'oninbaar');
      if (vervallen > 0 && !schemaUnknown && weggevallen) earned_total = round2(earned_total - vervallen);
      if (schemaUnknown)          saleStatus = 'geen_abonnement';
      else if (subCancelled)      saleStatus = 'geannuleerd';
      else if (nbPaid >= termCount && termCount > 0) saleStatus = 'voltooid';
      else if (nbPaid >= 1)       saleStatus = 'actief';
      else if (!firstInvoiceSent && saleStartYmd && saleStartYmd > todayISO) saleStatus = 'wacht_op_start';
      else                        saleStatus = 'wacht_1e_betaling';
      // Geannuleerde ledger-entry overschrijft alle andere status-afleiding:
      // sale is zichtbaar in de lijst met de grijze 'Geannuleerd'-badge en
      // telt nergens mee (mentorAmount was al 0).
      if (isCancelled || behoudVrij) saleStatus = 'geannuleerd';
      else if (sindsI)  saleStatus = 'incasso';
      // Label voor de mentor: bij incasso / regeling / geannuleerd / weggevallen,
      // met reden en verwachting (geen dossierdetails, geen vrije tekst).
      const statusLabel = mentorLabel({ marking: statusRij, saleGeannuleerd: saleStatus === 'geannuleerd' });

      // Extra afgeleide velden voor de UI. last_payment_date valt eerst
      // terug op de source_invoice_id.paid_date; als die er niet is,
      // pakken we de laatste betaaldatum uit de klant/subscription-route.
      // Bij een GEANNULEERDE sale (isCancelled OF subCancelled OF
      // saleStatus='geannuleerd') GEEN groene '1e factuur betaald'-badge
      // tonen — de sale is niet meer geldig, betaling doet niet ter zake.
      const firstInvoicePaid = (isCancelled || saleStatus === 'geannuleerd') ? false : (nbPaid >= 1);
      let lastPaymentDate = null;
      if (nbPaid >= 1) {
        lastPaymentDate = invoice?.paid_date || lastPaidFromInvs || null;
      }
      // Overdue (betalingsachterstand). Klant-breed omdat de mentor elke
      // openstaande factuur op de klant wil zien, niet alleen degene die
      // aan deze sale gekoppeld is.
      const overdueAcc = scope ? scope.overdue : (r.customer_id ? custOverdueMap.get(r.customer_id) : null);
      const overdueCount  = overdueAcc?.count  || 0;
      const overdueAmount = round2(overdueAcc?.amount || 0);
      const hasOverdue    = overdueCount > 0;

      // Groeperen onder event → sale (customer_id). Toewijzingen hebben geen
      // event: groep "Handmatig toegewezen" per reden, één sale per toewijzing.
      const reden = attrId ? (attr?.reden || 'handmatig') : null;
      const evKey = attrId ? ('handmatig:' + reden) : (r.event_id || 'no-event');
      if (!perEventMap.has(evKey)) {
        const ev = attrId ? null : (eventById.get(r.event_id) || null);
        perEventMap.set(evKey, {
          event_id    : attrId ? null : (r.event_id || null),
          event_title : attrId ? ('Handmatig toegewezen · ' + (REDEN_LABEL[reden] || reden)) : (ev?.title || null),
          starts_at   : ev?.starts_at || null,
          is_handmatig: !!attrId,
          reden,
          _sales      : new Map(),
        });
      }
      const evNode = perEventMap.get(evKey);
      const saleKey = attrId ? ('attr:' + attrId) : (r.customer_id || ('att:' + (r.attendee_id || r.id)));
      if (!evNode._sales.has(saleKey)) {
        const cust = customerById.get(r.customer_id) || null;
        evNode._sales.set(saleKey, {
          customer_id        : r.customer_id || null,
          customer_label     : customerLabel(cust),
          sale_total_incl    : round2(saleTotalFromSubs > 0 ? saleTotalFromSubs : (perTermInc * termCount)),
          mentor_share_total : round2(mentorAmount),
          released_share     : round2(entryReleased),
          // Eén getal "vrijgegeven" = wat in het rapport komt (zie vrijRapport).
          // released_share blijft het grootboek (audit).
          // Zonder schema rekent het rapport niets; dan het grootboek.
          // Rekenregel 9 nov 2026: bevroren (afgesloten maanden) + de stukken
          // van de nieuwe regel — ook zonder abonnement (de facturen tellen).
          vrijgegeven_rapport: round2(vrijRapport + (trajectRegels ? trajectRegels.totaal : 0)),
          vrijgave_stukken   : vrijgaveStukken,
          vergelijking_open  : vergelijkingOpen,
          rekenregel         : regelInfo,
          // Omgezet traject: al vrijgegeven via de oude termijnregels en het
          // deel daarvan dat nog niet door betalingen ingehaald is.
          verrekening        : trajectRegels ? { reeds_in_rapport: trajectRegels.totaal, reeds_status_uitbetaald: trajectRegels.status_uitbetaald, ingehaald: verrekendTotaal, nog_te_verrekenen: verrekenaar.rest(), vrijgegeven_niet_in_rapport: trajectRegels.niet_in_rapport } : null,
          term_count         : termCount,
          per_term_amount    : round2(perTermMentor),
          schema_unknown     : schemaUnknown,
          // Nieuw (per-klant status + voortgang):
          status             : saleStatus,
          start_date         : saleStartYmd,
          paid_term_count    : nbPaid,
          first_invoice_paid : firstInvoicePaid,
          last_payment_date  : lastPaymentDate,
          // Betalingsachterstand (klant-breed):
          has_overdue        : hasOverdue,
          overdue_count      : overdueCount,
          overdue_amount     : overdueAmount,
          basis              : round2(basis),
          pct                : r.pct != null ? Number(r.pct) : null,
          bron               : attrId ? 'handmatig' : 'event',
          reden,
          attribution_id     : attrId || null,
          deal_id            : eigenDeal,
          created_at         : attr?.created_at || r.created_at || null,
          mentor_count       : Math.max(1, mentorsPerSale.get(deelSleutel(r))?.size || 1),
          // Incasso: alleen datum + wat vervalt (geen dossierdetails voor de mentor).
          incasso            : (sindsI && !behoudVrij) ? { sinds: sindsI, vervallen: round2(vervallen), stilstand: !weggevallen } : null,
          // Geannuleerd: reden/datum + toezegging (de mentor ziet "dit was je
          // commissie, de klant heeft geannuleerd"). vervallen = wat door de
          // annulering niet meer komt (enkel bij behouden stukken).
          annulering         : annulering ? {
            reden: annulering.reden, op: annulering.op, soort: annulering.soort,
            oorspronkelijk: round2(r.original_amount != null ? Number(r.original_amount) : Number(r.amount) || 0),
            behoud_vrijgegeven: behoudVrij, vervallen: behoudVrij ? round2(vervallen) : 0,
          } : null,
          status_label       : statusLabel,
          // Regeling na creditering: deel van de commissie dat door geen
          // (vervangende) factuur of abonnementstermijn gedekt is.
          regeling           : regeling ? { niet_gedekt: regeling.niet_gedekt } : null,
          termijnen,
        });
      } else {
        // Meerdere bonus-rijen op zelfde sale (bv. extra entry): tel mentor-aandeel
        // op en breid de termijnen-array niet uit (zelfde schema).
        const cell = evNode._sales.get(saleKey);
        cell.mentor_share_total = round2(cell.mentor_share_total + mentorAmount);
        cell.released_share     = round2((cell.released_share || 0) + entryReleased);
        cell.vrijgegeven_rapport = round2((cell.vrijgegeven_rapport || 0) + vrijRapport + (trajectRegels ? trajectRegels.totaal : 0));
        cell.vrijgave_stukken = [...(cell.vrijgave_stukken || []), ...vrijgaveStukken];
        for (const v of vergelijkingOpen) {
          const bestaand = (cell.vergelijking_open || []).find((x) => x.maand === v.maand);
          if (bestaand) { bestaand.voor = round2(bestaand.voor + v.voor); bestaand.na = round2(bestaand.na + v.na); }
          else (cell.vergelijking_open ||= []).push({ ...v });
        }
        if (sindsI && !behoudVrij) {
          cell.incasso = { sinds: sindsI, vervallen: round2((cell.incasso?.vervallen || 0) + vervallen) };
        }
        // Als er een nieuwere betaling is (paid_date), bewaar de laatste.
        if (lastPaymentDate && (!cell.last_payment_date || lastPaymentDate > cell.last_payment_date)) {
          cell.last_payment_date = lastPaymentDate;
        }
      }
    }

    // Per-event array bouwen.
    const per_event = Array.from(perEventMap.values())
      .map((n) => ({
        event_id    : n.event_id,
        event_title : n.event_title,
        starts_at   : n.starts_at,
        is_handmatig: !!n.is_handmatig,
        reden       : n.reden || null,
        sales       : Array.from(n._sales.values()),
      }))
      .sort((a, b) => (b.starts_at || '').localeCompare(a.starts_at || ''));

    // 12-maands projectie array — per maand paid + expected + totaal + breakdown.
    // breakdown: top 12 bijdragen (hoogste eerst) + rest_count/rest_amount voor
    // maanden met meer dan 12 bijdragen, om de response-grootte te beperken.
    const BREAKDOWN_CAP = 12;
    const projection_12m = monthOrder.map((k) => {
      const list = (monthBreakdown.get(k) || []).slice().sort((a, b) => b.amount - a.amount);
      let breakdown = list;
      let rest_count = 0;
      let rest_amount = 0;
      if (list.length > BREAKDOWN_CAP) {
        breakdown = list.slice(0, BREAKDOWN_CAP);
        const rest = list.slice(BREAKDOWN_CAP);
        rest_count = rest.length;
        rest_amount = round2(rest.reduce((s, x) => s + (Number(x.amount) || 0), 0));
      }
      return {
        month   : k,
        amount  : round2((monthPaid.get(k) || 0) + (monthOpen.get(k) || 0)),
        paid    : round2(monthPaid.get(k) || 0),
        expected: round2(monthOpen.get(k) || 0),
        // Deel van expected dat achterstallig is en naar deze (huidige) maand
        // meeschuift.
        achterstallig: round2(monthAchterstallig.get(k) || 0),
        breakdown,
        rest_count,
        rest_amount,
      };
    });

    const deze_maand     = round2(monthAmount.get(thisYm) || 0);
    const volgende_maand = round2(monthAmount.get(nextYm) || 0);

    // Cashflow-KPI's:
    //   cf_received   = som paid t/m huidige maand (verleden + deze maand betaald)
    //   cf_this_month = paid + expected van deze maand
    //   cf_expected   = alles wat de mentor nog moet krijgen = som parent-status
    //     pending + vrijgegeven − uitbetaald. Geannuleerde parents tellen niet
    //     mee. Zo pakt de KPI ook achterstallige open termijnen uit het verleden
    //     én vrijgegeven-maar-nog-niet-uitbetaalde bonussen (die met de oude
    //     monthOpen-som gemist werden).
    let cf_received = 0;
    for (const k of monthOrder) {
      if (k <= thisYm) cf_received += (monthPaid.get(k) || 0);
    }
    let cf_expected = 0;
    for (const r of rows) {
      const amt = Number(r.amount) || 0;
      // Incasso: het openstaande deel komt niet meer.
      if (r.status === 'pending' && incassoVoor(regCtx.incasso, r.customer_id, r.source_quote_id)) continue;
      if (r.status === 'pending' || r.status === 'vrijgegeven') cf_expected += amt;
      else if (r.status === 'uitbetaald')                       cf_expected -= amt;
      // 'geannuleerd' telt niet mee
    }
    cf_expected = round2(cf_expected);
    const cf_this_month = round2((monthPaid.get(thisYm) || 0) + (monthOpen.get(thisYm) || 0));

    return {
      ok: true,
      scope: 'self',
      totals: {
        earned_total: round2(earned_total),
        betaald_uit : round2(betaald_uit),
        open        : round2(open_total),
        deze_maand,
        volgende_maand,
        cf_received : round2(cf_received),
        cf_this_month,
        cf_expected,
      },
      projection_12m,
      per_event,
      // Maand van betaling (2026-10-22): termijnen die niet in hun vervalmaand
      // tellen + inhaalcommissie (betaald in een al gesloten maand).
      verschoven: verschoven.sort((a, b) => String(a.due_date).localeCompare(String(b.due_date))),
      // Geen inhaal/correcties meer (beslissing 9 nov 2026): enkel wat al
      // voorgesteld/geboekt werd, blijft zichtbaar.
      inhaal: verschoven.filter((v) => v.inhaal && v.inhaal_voorgesteld),
      achterstallig_totaal: round2(verschoven.filter((v) => v.status === 'achterstallig').reduce((t, v) => t + v.amount, 0)),
      inhaal_totaal: 0,
      laatste_gesloten_maand: afsluiting.laatsteGesloten,
      volgend_rapport: volgendRapport,
    };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'GET only' });
  }

  const supabase = createUserClient(req);
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Niet geauthenticeerd' });

  // Dual-gate: ?mentor_user_id=… → admin-pad (mentor.admin.view);
  // afwezig → self-pad (mentor.module.access, auth.uid()).
  const requestedMentorId = typeof req.query?.mentor_user_id === 'string'
    ? req.query.mentor_user_id.trim() : '';
  let effectiveUserId;
  if (requestedMentorId) {
    if (!UUID_RE.test(requestedMentorId)) {
      return res.status(400).json({ error: 'mentor_user_id (uuid) ongeldig' });
    }
    if (!(await requirePermission(req, 'mentor.admin.view'))) {
      return res.status(403).json({ error: 'Geen rechten (mentor.admin.view)' });
    }
    effectiveUserId = requestedMentorId;
  } else {
    if (!(await requirePermission(req, 'mentor.module.access'))) {
      return res.status(403).json({ error: 'Geen rechten (mentor.module.access)' });
    }
    effectiveUserId = user.id;
  }

  try {
    const out = await computeBonusOverview(effectiveUserId);
    return res.status(200).json(out);
  } catch (e) {
    console.error('[mentor-bonus-overview]', e?.message || e);
    return res.status(500).json({ error: e?.message || 'Interne fout' });
  }
}

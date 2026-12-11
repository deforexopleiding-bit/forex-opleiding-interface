// api/_lib/dunning-engine.js
//
// Dunning workflow engine. Twee fases per run:
//
//   1) detectAndStartRuns — scant actieve dunning_workflows, matched klanten met
//      openstaande facturen op trigger_conditions, en start een run met de
//      eerste stap als er nog geen actieve run loopt voor die klant.
//
//   2) advanceActiveRuns — picked actieve runs waarvan next_action_at <= nu,
//      controleert stop-conditie (geen open invoices meer = paid), voert de
//      huidige stap uit via step-executor, schrijft log en schuift de pointer
//      door naar de volgende stap. Wait-steps zetten next_action_at op nu+days.
//
// Idempotent en time-budget-aware: stopt netjes als elapsed > abortMs zodat
// Vercel 60s hard timeout niet halverwege een mutatie knipt.
//
// Geen direct DB-mutatie buiten supabaseAdmin (RLS-bypass). Geen HTTP layer —
// caller (cron-endpoint) wraps deze module.

import { supabaseAdmin } from '../supabase.js';
import {
  executeEmailStep,
  executeWhatsappStep,
  executeWaitStep,
  executeTaskStep,
  executeResumeDunningStep,
} from './dunning-step-executors.js';
import { markOverdue } from './mentor-ledger-engine.js';
import {
  readMaxSendsPerTickSetting,
  isRateLimitFout,
  restVanRonde,
  isAlVerstuurd,
  maakWaRem,
  WA_WACHT_NA_429_MS,
} from './dunning-tick-spreiding.js';
import { laadIncassoUitsluiting, filterIncassoTermijnfacturen } from './incasso-termijnfacturen.js';
import { resetJoostCountersForCustomer } from './dunning-arrangement-hooks.js';
import {
  evaluateStepFailure,
  evaluateSuccessAfterFailure,
} from './dunning-step-failure-handler.js';
import {
  hasOpenBlockingAction,
  loadOpenActionsByCustomer,
} from './pending-actions-guard.js';
import { shouldSkipDueToTerminalStage, OPEN_INVOICE_STATUSES as OPEN_STATUSES } from './dunning-pipeline.js';
import {
  haalStilteStand, stilteBlokkade, stilteStandSamenvatting,
} from './lms-stilte.js';
// De derde poort, naast lms-hold en lms-stilte: een betaalafspraak die Iris
// vastlegde. Staat IRIS_PAUZEERT_JOOST niet op 'true', dan geeft haalStand een
// lege stand en blokkeert er niets — byte-identiek aan vandaag.
import {
  haalIrisPauzeStand, irisPauzeBlokkade, pauzeStandSamenvatting,
} from './iris/joost-pauze.js';
import {
  isSendStep,
  isWithinOfficeHours,
  readOfficeHoursSetting,
  officeHoursLabel,
  nextSendSlotIso,
} from './dunning-office-hours.js';
import {
  todayIsoInTz,
  daysOverdueSigned,
  isOverdue,
  readGraceDaysSetting,
  resolveStepTierDays,
  resolveWorkflowStartDays,
  readLadderSetting,
  ladderLabel,
  earliestSendIso,
  readMaxSendsPerDaySetting,
  channelOfStepType,
  zonedDayStartIso,
} from './dunning-overdue-guard.js';

// OPEN_STATUSES komt nu uit dunning-pipeline.js (OPEN_INVOICE_STATUSES) — één
// gedeelde bron-van-waarheid voor "open factuur", zie import bovenaan.

// PostgREST-default max-rows is 1000. Bij grotere sets moet je via .range()
// pagineren, anders wordt de resultaatset stil afgekapt — precies wat de
// multi-factuur-doorlek veroorzaakte (klant met 4 open facturen telde er
// nog maar 1 als andere klanten samen al richting de 1000-cap namen).
const PAGE_SIZE = 1000;
const PAGE_HARD_CAP = 100 * PAGE_SIZE; // 100k rijen — vangnet tegen runaway.

/**
 * Loop chunked SELECT tot de laatste chunk kleiner is dan PAGE_SIZE (of
 * PAGE_HARD_CAP is bereikt). buildQuery is een callback die per iteratie
 * een VERSE query-builder oplevert — supabase-js query-objecten mogen niet
 * hergebruikt worden na een uitvoering.
 *
 * PURE tegenover een fake buildQuery (voor tests): geen supabase-koppeling
 * in deze helper zelf.
 *
 * Gooit alle DB-fouten door (fail-fast, consistent met callers).
 *
 * @param {() => any} buildQuery  Callback die een supabase queryBuilder
 *                                terugkeeft (zonder .range()/limit).
 * @returns {Promise<Array<object>>}  Alle rijen achter elkaar geplakt.
 */
/**
 * Auto-instroom in de wanbetalers-pipeline (auto:overdue) — puur.
 * overdueRows / openRows zijn al ZONDER incasso-termijnfacturen
 * (filterIncassoTermijnfacturen, PR 4). Regel: precies één open factuur,
 * vervallen, en geen niet-terminaal incassodossier.
 */
export function kiesAutoInstroom({ overdueRows = [], openRows = [], inIncasso = new Set() } = {}) {
  const openCount = new Map();
  for (const r of openRows) if (r?.customer_id) openCount.set(r.customer_id, (openCount.get(r.customer_id) || 0) + 1);
  const toevoegen = [];
  let skippedMulti = 0, skippedIncasso = 0;
  for (const cid of new Set(overdueRows.map((r) => r?.customer_id).filter(Boolean))) {
    const cnt = openCount.get(cid) || 0;
    if (cnt === 0) continue;
    if (cnt >= 2) { skippedMulti++; continue; }
    if (inIncasso.has(cid)) { skippedIncasso++; continue; }
    toevoegen.push(cid);
  }
  return { toevoegen, skippedMulti, skippedIncasso };
}

export async function fetchAllRows(buildQuery) {
  const out = [];
  for (let from = 0; from < PAGE_HARD_CAP; from += PAGE_SIZE) {
    const q = buildQuery();
    const { data, error } = await q.range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const rows = Array.isArray(data) ? data : [];
    if (rows.length) out.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  return out;
}

/**
 * Entry-point. Wordt aangeroepen vanuit api/cron-dunning-engine.js
 * en (optioneel) vanuit een handmatige debug-endpoint met mode="manual".
 */
/**
 * True als deze step-exec een succesvolle aanmaning-send is (email of
 * whatsapp met status='ok'). Gebruikt door de stage-hook in
 * advanceActiveRuns om na de eerste engine-send de pipeline-stage
 * 'nieuw' → 'aangemaand' te schuiven (spiegelt bulk-send-flow).
 *
 * PURE — geen DB/HTTP, unit-testbaar.
 */
export function isAanmaningSendSuccess(stepResult) {
  if (!stepResult || typeof stepResult !== 'object') return false;
  if (stepResult.status !== 'ok') return false;
  const evt = String(stepResult.log_event || '');
  return evt === 'email_sent' || evt === 'whatsapp_sent';
}

/**
 * True als deze step-exec de trigger is om de WIK-brief automatisch te
 * genereren: een SUCCESVOL verzonden WhatsApp-bericht (log_event
 * 'whatsapp_sent') op een stap die daarvoor expliciet is aangewezen via
 * config.auto_generate_brief = true.
 *
 * Bewust op een config-vlag i.p.v. een hardcoded step_order/template_id: de
 * stappen zijn al eens hernummerd (belmomenten-migratie), dus de vlag is de
 * stabiele, expliciete aanwijzing (gezet via DB-doc op de dag-21-WhatsApp,
 * step_order 12 — "Aanmaning dag 21", het "…vandaag ook een brief…"-bericht).
 * Dubbel-gate op step_type='whatsapp' zodat een per ongeluk op de e-mailstap
 * gezette vlag nooit vuurt.
 *
 * PURE — geen DB/HTTP, unit-testbaar.
 */
export function shouldAutoGenerateBrief(step, stepResult) {
  if (!step || step.step_type !== 'whatsapp') return false;
  if (step.config?.auto_generate_brief !== true) return false;
  if (!stepResult || typeof stepResult !== 'object') return false;
  if (stepResult.status !== 'ok') return false;
  return String(stepResult.log_event || '') === 'whatsapp_sent';
}

export async function runEngine({ mode = 'cron', abortMs = 50_000, scope = 'production' } = {}) {
  const startedAt = Date.now();
  const result = {
    mode,
    scope,
    detected: 0,
    runs_advanced: 0,
    errors: [],
    duration_ms: 0,
  };

  // ── AFSPRAAK IN HET LMS: één keer ophalen, daarna doorgeven ──────────
  // Het spiegelbeeld van de factuurstand-brug: daar schrijft het CRM en leest
  // het LMS, hier schrijft het LMS (hlms_crm_stilte) en leest deze motor.
  // Staat er een lopende afspraak — een belofte met datum of een pauze met
  // reden, altijd door een mens gemaakt — dan gaat er niets uit.
  //
  // DIT IS DE ENIGE LMS-POORT. De hold-poort van #1622 las
  // `hlms_student_hold` rechtstreeks en is op 21 september 2026 verwijderd:
  // het LMS kan daar ook AUTOMATISCHE betalingsholds in zetten, en die
  // zouden precies de wanbetalers stilleggen die wél een aanmaning horen te
  // krijgen. Een menselijke hold bereikt ons nog steeds — het LMS schrijft
  // die zelf als stilterij met `bron='hold'`. Zie api/_lib/lms-stilte.js.
  //
  // Eén bevraging per engine-run, niet per klant: de motor loopt honderden
  // klanten langs en mag het LMS niet honderden keren bevragen.
  //
  // Is de bron NIET te lezen, dan blokkeert de stand elke klant met een
  // LMS-koppeling. Dat is met opzet het tegenovergestelde van de fail-open
  // die elders in deze motor geldt: een glitch mag de motor niet stilzetten,
  // maar hier zit de schade aan de VERZENDkant. Iemand manen tegen een
  // afspraak in is niet terug te nemen; een dag later manen wel.
  let stilteStand = null;
  try {
    stilteStand = await haalStilteStand();
    console.log('[dunning-engine] ' + stilteStandSamenvatting(stilteStand));
    result.lms_stilte = {
      bron_status: stilteStand.bron_status,
      actief: stilteStand.stiltes?.size || 0,
      vangnet: stilteStand.vangnet?.size || 0,
      fout: stilteStand.fout || null,
    };
  } catch (e) {
    const fout = e?.message || String(e);
    console.error('[dunning-engine] stilte-stand ophalen gooide — de motor '
      + 'behandelt dit als onbereikbaar: ' + fout);
    const { BRON_ONBEREIKBAAR } = await import('./lms-stilte.js');
    stilteStand = { bron_status: BRON_ONBEREIKBAAR, stiltes: new Map(),
      vangnet: new Set(), fout };
    result.lms_stilte = { bron_status: BRON_ONBEREIKBAAR, actief: 0, vangnet: 0, fout };
  }

  // ── BELOFTE VIA IRIS: één keer ophalen, daarna doorgeven ─────────────
  // Zelfde vorm als de twee poorten hierboven, met één verschil dat in
  // api/_lib/iris/joost-pauze.js is uitgeschreven: deze valt fail-OPEN. Een
  // fout in een gloednieuwe tabel mag de bestaande aanmaanmotor niet
  // stilleggen — Iris draait naast Joost, niet bovenop hem.
  //
  // Staat IRIS_PAUZEERT_JOOST niet aan, dan doet dit blok geen enkele
  // opvraging en blokkeert irisPauzeBlokkade() altijd null.
  let irisPauzeStand = { aan: false, beloftes: new Map(), fout: null };
  try {
    irisPauzeStand = await haalIrisPauzeStand({ db: supabaseAdmin });
    if (irisPauzeStand.aan) {
      console.log('[dunning-engine] ' + pauzeStandSamenvatting(irisPauzeStand));
      result.iris_beloftes = {
        actief: irisPauzeStand.beloftes?.size || 0,
        fout: irisPauzeStand.fout || null,
      };
    }
  } catch (e) {
    // haalIrisPauzeStand() gooit niet, maar mocht dat ooit veranderen dan is
    // doorlopen hier de veilige uitkomst — zie de toelichting in die module.
    console.error('[dunning-engine] Iris-beloftes ophalen gooide — de motor '
      + 'loopt door: ' + (e?.message || e));
  }

  try {
    result.detected = await detectAndStartRuns(startedAt, abortMs, result.errors, scope, stilteStand, irisPauzeStand);
  } catch (e) {
    result.errors.push({ phase: 'detect', error: e?.message || String(e) });
    console.error('[dunning-engine] detect fatal', e);
  }

  try {
    result.runs_advanced = await advanceActiveRuns(startedAt, abortMs, result.errors, scope, stilteStand, irisPauzeStand);
  } catch (e) {
    result.errors.push({ phase: 'advance', error: e?.message || String(e) });
    console.error('[dunning-engine] advance fatal', e);
  }

  result.duration_ms = Date.now() - startedAt;
  return result;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function elapsed(startedAt) {
  return Date.now() - startedAt;
}

function nowIso() {
  return new Date().toISOString();
}

function todayMidnightMs() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dueDateMs(isoDate) {
  if (!isoDate) return null;
  const ymd = String(isoDate).slice(0, 10);
  const d = new Date(`${ymd}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  return d.getTime();
}

function openAmount(inv) {
  const total = Number(inv?.amount_total) || 0;
  const paid = Number(inv?.amount_paid) || 0;
  const credited = Number(inv?.credited_amount) || 0;
  return Math.max(0, total - paid - credited);
}

function isCompany(customer) {
  if (!customer) return false;
  if (customer.is_company === true) return true;
  if (customer.company_name && String(customer.company_name).trim()) return true;
  return false;
}

function matchesCustomerType(customer, wanted) {
  if (!wanted || wanted === 'any') return true;
  const company = isCompany(customer);
  if (wanted === 'b2b') return company;
  if (wanted === 'b2c') return !company;
  return true;
}

/**
 * Fetch open invoices, optionally scoped to one customer_id. Returns rows with
 * embedded customer record (single-query, no N+1).
 *
 * D5 auto-pause: invoices die in een ACTIEF payment_arrangement zitten worden
 * uitgesloten — de dunning-engine mag klanten niet stalken zolang er een
 * actieve betaalafspraak loopt. Bij VERBROKEN/NAGEKOMEN/GEANNULEERD valt de
 * factuur vanzelf weer in scope op de volgende cron-run.
 */
async function fetchOpenInvoices(customerId = null, opts = {}) {
  // Sandbox-scoping:
  //   scope='production' (default) → alleen is_test=false rijen (cron-modus)
  //   scope='test'                  → alleen is_test=true rijen (sandbox-run)
  //   scope=null / unset            → geen is_test-filter (back-compat)
  const scope = opts?.scope || null;
  // Gepagineerd via fetchAllRows — zonder .range() knipt PostgREST op 1000
  // rijen en misten we facturen (multi-factuur-doorlek naar enkel-factuur
  // workflow-instroom). Bij een per-customer scope is de set typisch klein
  // en doet de paginering feitelijk 1 chunk; hetzelfde codepad blijft.
  const rows = await fetchAllRows(() => {
    let q = supabaseAdmin
      .from('invoices')
      .select(
        'id, customer_id, tl_subscription_id, amount_total, amount_paid, credited_amount, due_date, issue_date, status, invoice_number, is_test, customers!inner(id, first_name, last_name, company_name, is_company, email, archived_at, anonymized_at, is_test)'
      )
      .in('status', OPEN_STATUSES);
    if (customerId) q = q.eq('customer_id', customerId);
    if (scope === 'production') {
      q = q.eq('is_test', false).eq('customers.is_test', false);
    } else if (scope === 'test') {
      q = q.eq('is_test', true).eq('customers.is_test', true);
    }
    return q;
  });
  if (rows.length === 0) return rows;

  // PR 4 mentorcommissie: incasso-termijnfacturen (klant bij incasso / met
  // incasso-regeling, of factuur van een incasso_regeling-abonnement) krijgen
  // GEEN aanmaning — ze gaan niet naar de klant en niet naar het bureau.
  // Zie api/_lib/incasso-termijnfacturen.js. Fail-soft (lege uitsluiting).
  const uitsl = await laadIncassoUitsluiting(supabaseAdmin, { customerIds: customerId ? [customerId] : null });
  const zonderIncasso = filterIncassoTermijnfacturen(rows, uitsl).over;

  // D5 — auto-pause: bouw set van invoice_ids die in een ACTIEF arrangement
  // zitten (UPPERCASE + legacy lowercase). Filter die invoices weg.
  try {
    const activeInvoiceIds = await fetchActiveArrangementInvoiceIds(customerId);
    if (activeInvoiceIds.size === 0) return zonderIncasso;
    return zonderIncasso.filter((inv) => !activeInvoiceIds.has(inv.id));
  } catch (e) {
    // Fail-soft: bij DB-issue logt + valt terug op ongefilterde set (oude
    // gedrag). Beter doorgaan met onnodige reminder dan een complete cron-stop.
    console.error('[dunning-engine] arrangement-pause lookup failed, continuing without filter', e?.message);
    return zonderIncasso;
  }
}

/**
 * Reply-stop helper: returnt { replied: bool, channel?: 'whatsapp'|'email'|'both' }
 * op basis van of de klant via WhatsApp OF e-mail heeft gereageerd NA de
 * laatste engine-send in DEZE run.
 *
 * BRONNEN:
 *   - WhatsApp: whatsapp_conversations.last_inbound_at (customer_id-koppeling,
 *     direct; klant kan meerdere convs hebben over modules -> recentste wint).
 *   - E-mail:   email_messages.from_address ILIKE customers.email (case-
 *     insensitive exact-match). email_messages heeft géén customer_id-kolom
 *     en géén direction-veld (alle rijen zijn per definitie inbound via
 *     sync-emails IMAP-poll). Zwakte: reply vanaf een ander adres dan
 *     customers.email wordt gemist. Beste haalbare koppeling zonder
 *     message_id-threading (dat vereist een sync-emails.js refactor).
 *
 * MAIL-SYNC-GAT: sync-emails draait elke 5 min; dunning-engine draait
 * dagelijks om 07:00 UTC. Reply tussen 06:57-07:00 kan nog niet gesynct
 * zijn -> mist die tick, pauzeert op de volgende. Bewuste keuze: geen
 * workaround.
 *
 * "Geen send yet" (lastSentAt null) -> replied:false zonder bron-check
 * (kan sowieso niet gereageerd hebben op iets dat we niet hebben verstuurd).
 *
 * Bij DB-fout gooit deze functie. Caller vangt en beslist fail-open vs
 * fail-closed (huidig: fail-open, zie caller-comment).
 *
 * DI: optionele `db`-parameter (default: module-scoped supabaseAdmin) maakt
 * unit-testen mogelijk zonder DB-mocking op modulescope.
 */
export async function hasReplyAfterLastSend(customerId, runId, db = supabaseAdmin) {
  // `conversation_reminder_sent` telt mee als send van deze run. Zonder die
  // regel bleef `lastSentAt` staan op de laatste engine-aanmaning terwijl de
  // no-reply-cron intussen dagen doorstuurde, en herkende deze functie dezelfde
  // oude klantreactie eindeloos opnieuw als vers. Gemeten bij Samuel Yago (run
  // 473750ce-518c-41e1-b7d3-595aab3fd539): drie keer `paused_customer_replied`
  // — 05-09, 08-09 en 10-09 — allemaal op de ene inbound van 04-09 16:21 resp.
  // 07-09 10:07, met een teller die daardoor telkens op nul ging en de cyclus
  // nooit bij hervatten liet uitkomen.
  const { data: lastSendRows, error: sendErr } = await db
    .from('dunning_log')
    .select('created_at')
    .eq('run_id', runId)
    .in('event_type', ['email_sent', 'whatsapp_sent', 'conversation_reminder_sent'])
    .order('created_at', { ascending: false })
    .limit(1);
  if (sendErr) throw sendErr;
  const lastSentAt = lastSendRows?.[0]?.created_at || null;
  if (!lastSentAt) return { replied: false };

  // ── WhatsApp-tak ─────────────────────────────────────────────────────
  // Ook conv-id meenemen zodat caller `paused_by_conversation_id` kan zetten
  // (FIX #2A wees-run reden). Recentste inbound bepaalt welke conv wint als
  // de klant meerdere gesprekken heeft.
  const { data: convRows, error: convErr } = await db
    .from('whatsapp_conversations')
    .select('id, last_inbound_at')
    .eq('customer_id', customerId)
    .not('last_inbound_at', 'is', null);
  if (convErr) throw convErr;
  let mostRecentWa = '';
  let mostRecentWaConvId = null;
  for (const row of convRows || []) {
    if (row.last_inbound_at && row.last_inbound_at > mostRecentWa) {
      mostRecentWa = row.last_inbound_at;
      mostRecentWaConvId = row.id || null;
    }
  }
  const waReplied = !!(mostRecentWa && mostRecentWa > lastSentAt);

  // ── E-mail-tak ───────────────────────────────────────────────────────
  // customers.email lookup (case-insensitive match op from_address).
  const { data: custRow, error: custErr } = await db
    .from('customers')
    .select('email')
    .eq('id', customerId)
    .maybeSingle();
  if (custErr) throw custErr;
  const custEmail = String(custRow?.email || '').trim().toLowerCase();
  let mailReplied = false;
  if (custEmail) {
    // ILIKE zonder wildcards = case-insensitive exact-match. Voorkomt
    // hoofdletter-mismatch (Klant@Domein.NL vs klant@domein.nl).
    const { data: mailRows, error: mailErr } = await db
      .from('email_messages')
      .select('date_received')
      .ilike('from_address', custEmail)
      .gt('date_received', lastSentAt)
      .order('date_received', { ascending: false })
      .limit(1);
    if (mailErr) throw mailErr;
    mailReplied = !!(mailRows && mailRows.length > 0);
  }

  if (waReplied && mailReplied) return { replied: true, channel: 'both',     conversation_id: mostRecentWaConvId };
  if (waReplied)                 return { replied: true, channel: 'whatsapp', conversation_id: mostRecentWaConvId };
  if (mailReplied)               return { replied: true, channel: 'email',    conversation_id: null };
  return { replied: false };
}

/**
 * D5 helper: verzamel invoice_ids uit alle ACTIEF payment_arrangements.
 * Optioneel gescoped per customer_id voor de advance-fase (kleinere query).
 */
async function fetchActiveArrangementInvoiceIds(customerId = null) {
  let q = supabaseAdmin
    .from('payment_arrangements')
    .select('invoice_ids, customer_id, status')
    .in('status', ['ACTIEF', 'actief']);
  if (customerId) q = q.eq('customer_id', customerId);
  const { data, error } = await q;
  if (error) throw error;
  const set = new Set();
  for (const row of data || []) {
    const ids = Array.isArray(row.invoice_ids) ? row.invoice_ids : [];
    for (const id of ids) if (id) set.add(id);
  }
  return set;
}

/**
 * Aggregate open invoices per customer_id. Returns Map keyed by customer_id
 * met { customer, openInvoices, total_open_eur, oldest_due_iso, days_overdue }.
 */
function aggregatePerCustomer(rows) {
  const todayMs  = todayMidnightMs();
  // Kalenderdag in Europe/Amsterdam — NOOIT de UTC-datum, die schuift tussen
  // 00:00 en 02:00 (zomertijd) een dag terug.
  const todayIso = todayIsoInTz();
  const per = new Map();
  for (const inv of rows) {
    const cust = inv.customers;
    if (!cust) continue;
    if (cust.archived_at || cust.anonymized_at) continue;

    const open = openAmount(inv);
    if (open <= 0) continue;

    const agg = per.get(inv.customer_id) || {
      customer: cust,
      openInvoices: [],
      total_open_eur: 0,
      oldest_due_iso: null,
      oldest_issue_iso: null,
    };
    agg.openInvoices.push(inv);
    agg.total_open_eur += open;

    if (inv.due_date) {
      const iso = String(inv.due_date).slice(0, 10);
      if (!agg.oldest_due_iso || iso < agg.oldest_due_iso) {
        agg.oldest_due_iso = iso;
      }
    }
    // issue_date bijhouden voor de "N dagen na factuurdatum"-trigger (dag-7-duwtje).
    // Alleen relevante keuze: de OUDSTE openstaande factuur bepaalt de leeftijd —
    // matcht de bestaande overdue-logic (oudste due_date).
    if (inv.issue_date) {
      const iso = String(inv.issue_date).slice(0, 10);
      if (!agg.oldest_issue_iso || iso < agg.oldest_issue_iso) {
        agg.oldest_issue_iso = iso;
      }
    }
    per.set(inv.customer_id, agg);
  }

  for (const agg of per.values()) {
    let days = 0;
    const oldestMs = dueDateMs(agg.oldest_due_iso);
    if (oldestMs != null && todayMs > oldestMs) {
      days = Math.floor((todayMs - oldestMs) / 86400000);
    }
    agg.days_overdue = days;
    // ONGECLAMPTE teller naast de geclampte. Negatief = de oudste openstaande
    // factuur vervalt PAS over |n| dagen. De geclampte `days_overdue` blijft
    // bestaan voor back-compat (log-payloads, bestaande lezers), maar mag
    // NOOIT meer als poort voor een send dienen — zie isOverdue hieronder.
    agg.days_overdue_signed = daysOverdueSigned(agg.oldest_due_iso, todayIso);
    agg.is_overdue          = isOverdue(agg.oldest_due_iso, todayIso, 0);
    // days_since_oldest_invoice — leeftijd van de oudste openstaande factuur.
    // Wordt gebruikt door workflows met trigger_conditions.min_days_since_invoice_date
    // (bv. het vriendelijke dag-7-duwtje). Gebruikt dezelfde dueDateMs-parser
    // (ISO-datum + T00:00:00 lokale tijd) voor consistentie met days_overdue.
    let daysSinceInvoice = 0;
    const oldestIssueMs = dueDateMs(agg.oldest_issue_iso);
    if (oldestIssueMs != null && todayMs > oldestIssueMs) {
      daysSinceInvoice = Math.floor((todayMs - oldestIssueMs) / 86400000);
    }
    agg.days_since_oldest_invoice = daysSinceInvoice;
  }
  return per;
}

/**
 * Tel per klant én PER KANAAL hoeveel aanmaan-berichten er VANDAAG al zijn
 * verstuurd (lokale kalenderdag, Europe/Amsterdam). Bron: dunning_log-events
 * 'whatsapp_sent' / 'email_sent' over ALLE runs van die klant — de dagcap is
 * per KLANT, niet per run, zodat twee runs samen de cap niet omzeilen.
 *
 * Per kanaal, omdat de productie-workflow per ronde een WhatsApp én een
 * e-mail vlak na elkaar stuurt; een gedeelde cap zou dat koppel breken.
 *
 * Fail-soft: bij een DB-fout komt er een lege Map terug en laat de cap alles
 * door (oud gedrag). Beter een bericht te veel dan een stilgevallen motor.
 *
 * @returns {Promise<Map<string, {whatsapp: number, email: number}>>}
 */
async function countSendsTodayByCustomer(customerIds, dayStartIso) {
  const out = new Map();
  if (!customerIds?.length || !dayStartIso) return out;
  const CHUNK = 200;   // .in()-lijsten kort houden (URL-lengte bij PostgREST)
  try {
    // 1) alle runs van deze klanten (ook completed/cancelled — een send van
    //    vanochtend telt mee, ook als die run intussen is afgerond).
    const runRows = [];
    for (let i = 0; i < customerIds.length; i += CHUNK) {
      const slice = customerIds.slice(i, i + CHUNK);
      const rows = await fetchAllRows(() => supabaseAdmin
        .from('dunning_workflow_runs')
        .select('id, customer_id')
        .in('customer_id', slice));
      runRows.push(...rows);
    }

    // 0) Vriendelijke duwtjes van vandaag tellen mee als WhatsApp (zelfde
    //    telefoon, zelfde dag). Fail-soft: tabel ontbreekt → niets extra.
    for (let i = 0; i < customerIds.length; i += CHUNK) {
      const slice = customerIds.slice(i, i + CHUNK);
      const { data: duw, error: duwErr } = await supabaseAdmin
        .from('dunning_duwtjes')
        .select('customer_id')
        .in('customer_id', slice)
        .eq('status', 'verstuurd')
        .gte('verstuurd_op', dayStartIso);
      if (duwErr) break;
      for (const d of duw || []) {
        const cur = out.get(d.customer_id) || { whatsapp: 0, email: 0 };
        cur.whatsapp += 1;
        out.set(d.customer_id, cur);
      }
    }
    if (!runRows.length) return out;
    const custByRun = new Map(runRows.map((r) => [r.id, r.customer_id]));

    // 2) sends van vandaag over die runs.
    const runIds = Array.from(custByRun.keys());
    for (let i = 0; i < runIds.length; i += CHUNK) {
      const slice = runIds.slice(i, i + CHUNK);
      const logs = await fetchAllRows(() => supabaseAdmin
        .from('dunning_log')
        .select('run_id, event_type')
        .in('run_id', slice)
        // `conversation_reminder_sent` telt mee als WhatsApp. De dagcap gaat
        // over de telefoon van de klant, niet over welk subsysteem toevallig
        // stuurt: ging er vanochtend een no-reply-herinnering uit, dan hoort
        // de ladder er 's middags geen tweede WhatsApp bovenop te doen.
        // Andersom niet: de reminder-cron raadpleegt deze teller niet, dus een
        // door de cap geblokkeerde ladder-send onderdrukt geen herinnering.
        .in('event_type', ['email_sent', 'whatsapp_sent', 'conversation_reminder_sent'])
        .gte('created_at', dayStartIso));
      for (const l of logs) {
        const cid = custByRun.get(l.run_id);
        if (!cid) continue;
        const chan = l.event_type === 'email_sent' ? 'email' : 'whatsapp';
        const cur = out.get(cid) || { whatsapp: 0, email: 0 };
        cur[chan] += 1;
        out.set(cid, cur);
      }
    }
  } catch (e) {
    console.warn('[dunning-engine] dagcap-telling fail-soft, cap laat door:', e?.message || e);
    return new Map();
  }
  return out;
}

/**
 * Haal de templates op die bij een set workflow-stappen horen.
 * Returnt Map<template_id, { id, name, meta_template_name }>.
 *
 * Nodig om de ladder-sport van een send-stap op te zoeken (de ladder is
 * gesleuteld op templatenaam). Eén query per workflow/run, fail-soft: zonder
 * templates vervalt alleen de ladder-check — de harde vervaldatum-poort blijft.
 */
async function fetchStepTemplates(steps) {
  const out = new Map();
  try {
    const ids = Array.from(new Set(
      (steps || []).map((st) => st?.config?.template_id).filter(Boolean)
    ));
    if (!ids.length) return out;
    const { data } = await supabaseAdmin
      .from('dunning_templates')
      .select('id, name, meta_template_name')
      .in('id', ids);
    for (const t of data || []) out.set(t.id, t);
  } catch (e) {
    console.warn('[dunning-engine] ladder-template lookup fail-soft:', e?.message || e);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Phase 1: detect + start
// ---------------------------------------------------------------------------

async function detectAndStartRuns(startedAt, abortMs, errors, scope = 'production', stilteStand = null, irisPauzeStand = null) {
  const { data: workflows, error: wfErr } = await supabaseAdmin
    .from('dunning_workflows')
    .select('id, name, trigger_conditions, priority, is_active')
    .eq('is_active', true)
    .order('priority', { ascending: true });
  if (wfErr) throw wfErr;

  let started = 0;

  // ── Cooldown-setting één keer per engine-run laden ─────────────────────
  // app_settings key 'dunning_cooldown_days' (integer, 1-90). Ontbreekt/
  // ongeldig → default 7. Cooldown vult de bestaande "actieve run"-skip
  // AAN: klanten die recent via de bulk-flow zijn benaderd worden ook
  // overgeslagen. Maakt de engine CONSERVATIEVER, nooit agressiever.
  let cooldownDays = 7;
  try {
    const { data: cdRow } = await supabaseAdmin
      .from('app_settings')
      .select('value')
      .eq('key', 'dunning_cooldown_days')
      .maybeSingle();
    const raw = cdRow?.value?.days;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1 && n <= 90) cooldownDays = Math.trunc(n);
  } catch (e) {
    console.warn('[dunning-engine] cooldown-setting fail-soft, default 7:', e?.message || e);
  }
  const cooldownCutoffIso = new Date(Date.now() - cooldownDays * 24 * 60 * 60 * 1000).toISOString();

  // ── Gratieperiode één keer per engine-run laden ────────────────────────
  // app_settings key 'dunning_grace_days' ({ days: int 0..90 }), default 0.
  // Samen met de harde vervaldatum-poort hieronder: er gaat NIETS uit op of
  // vóór de vervaldag, en met grace N pas vanaf N dagen daarna.
  const graceDays = await readGraceDaysSetting(supabaseAdmin);
  const todayIso  = todayIsoInTz();

  // ── Ladder één keer per engine-run laden ───────────────────────────────
  // app_settings key 'dunning_ladder': templatenaam → dagen NA de vervaldatum.
  // Bepaalt zowel vanaf welke dag een workflow mag starten (laagste sport)
  // als, in de advance-fase, wanneer elke send-stap mag vertrekken.
  const ladder = await readLadderSetting(supabaseAdmin);

  // ── Pipeline-hook: nieuwe wanbetalers → 'nieuw'-fase (batch, geen N+1) ─
  // Eén ronde per engine-run: verzamel alle unieke customer_ids met een
  // te late factuur, roep ensurePipelineCustomer per klant aan (idempotent
  // — bestaande records blijven ongewijzigd). Voordelen tov een aparte
  // cron: draait al dagelijks, heeft de overdue-lijst al in scope,
  // FAIL-SOFT dus geen risico voor de engine zelf.
  //
  // Auto-instroom-verfijning: alleen klanten met PRECIES 1 open factuur
  // stromen in. ≥2 open facturen → overgeslagen (hoort bij de massa-
  // opruiming / crediteerronde). Ook overslaan als de klant al een OPEN
  // incasso-dossier heeft (defensieve extra bovenop de idempotency van
  // ensurePipelineCustomer). is_test-scope volgt runEngine's scope-param
  // (production/test/back-compat), consistent met fetchOpenInvoices.
  try {
    const { isAutoEnabled, ensurePipelineCustomer } = await import('./dunning-pipeline.js');
    if (await isAutoEnabled('on_overdue_to_nieuw')) {
      // Cutoff = vandaag (Europe/Amsterdam) minus de gratieperiode. `lt`
      // sluit de dag zelf uit, dus met grace 0 stroomt een factuur pas in
      // vanaf de dag NA de vervaldag. Voorheen stond hier de UTC-datum.
      const today = new Date(
        Date.parse(`${todayIso}T00:00:00Z`) - graceDays * 86400000
      ).toISOString().slice(0, 10);
      // Gepagineerd via fetchAllRows — bij >1000 overdue-rijen mistten we
      // customer_ids die verderop nooit door de count-query zouden komen,
      // dus die klanten stroomden nooit in.
      const overdueAlle = await fetchAllRows(() => {
        let q = supabaseAdmin
          .from('invoices')
          .select('customer_id, tl_subscription_id')
          .in('status', OPEN_STATUSES)
          .lt('due_date', today);
        if      (scope === 'production') q = q.eq('is_test', false);
        else if (scope === 'test')       q = q.eq('is_test', true);
        return q;
      });
      // PR 4: incasso-termijnfacturen (en klanten bij incasso / met regeling)
      // stromen NIET in de pipeline — geen auto:overdue meer voor deze facturen.
      const incassoUitsl = await laadIncassoUitsluiting(supabaseAdmin);
      const { over: overdueRows, uitgesloten: skippedIncassoTermijn } = filterIncassoTermijnfacturen(overdueAlle, incassoUitsl);
      if (skippedIncassoTermijn) console.log(`[dunning-engine] auto-instroom: ${skippedIncassoTermijn} vervallen incasso-termijnfactu(u)r(en) overgeslagen`);
      const uniqueCustIds = Array.from(new Set(
        (overdueRows || []).map((r) => r.customer_id).filter(Boolean)
      ));

      let addedCount = 0, skippedMulti = 0, skippedIncasso = 0;

      if (uniqueCustIds.length > 0) {
        // Aantal open facturen per klant — gepagineerd via fetchAllRows.
        // Dit was DE bron van de multi-factuur-doorlek: bij >1000 open-
        // factuurrijen wereldwijd knipte PostgREST er af → klant met 4
        // open telde er nog maar 1 → verkeerde workflow-instroom.
        // Zelfde is_test-scope als de overdue-query hierboven.
        const openInvAlle = await fetchAllRows(() => {
          let q = supabaseAdmin
            .from('invoices')
            .select('customer_id, tl_subscription_id')
            .in('customer_id', uniqueCustIds)
            .in('status', OPEN_STATUSES);
          if      (scope === 'production') q = q.eq('is_test', false);
          else if (scope === 'test')       q = q.eq('is_test', true);
          return q;
        });
        const openInvRows = filterIncassoTermijnfacturen(openInvAlle, incassoUitsl).over;

        // Klanten met een niet-terminaal incasso-dossier → skippen. Fail-
        // soft: tabel bestaat pas vanaf migratie 037; oudere DB's raken
        // dit blok nooit met een crash.
        const TERMINAL_INCASSO_STATUSES = ['betaald', 'afgeschreven', 'oninbaar', 'geretourneerd'];
        const inIncasso = new Set();
        try {
          const { data: dossiers } = await supabaseAdmin
            .from('dunning_incasso_dossiers')
            .select('customer_id, status')
            .in('customer_id', uniqueCustIds)
            .not('status', 'in', `(${TERMINAL_INCASSO_STATUSES.map((s) => `"${s}"`).join(',')})`);
          for (const d of dossiers || []) if (d?.customer_id) inIncasso.add(d.customer_id);
        } catch (e) {
          console.warn('[dunning-engine] incasso-lookup soft-fail:', e?.message || e);
        }

        const keuze = kiesAutoInstroom({ overdueRows, openRows: openInvRows, inIncasso });
        skippedMulti = keuze.skippedMulti;
        skippedIncasso = keuze.skippedIncasso;
        for (const cid of keuze.toevoegen) {
          if (elapsed(startedAt) > abortMs) break;
          await ensurePipelineCustomer(cid);
          addedCount++;
        }
      }

      console.log(`[dunning-engine] auto-instroom: ${addedCount} toegevoegd, ${skippedMulti} overgeslagen (>1 factuur), ${skippedIncasso} overgeslagen (in incasso)`);
    }
  } catch (e) {
    console.warn('[dunning-engine] pipeline-hook overdue soft-fail:', e?.message || e);
  }

  // ── Grace-resolve sweep: geplande "alles betaald"-afsluitingen afronden ──
  // Bij het volledig betalen zetten we resolve_scheduled_at = now()+60min i.p.v.
  // meteen naar 'opgelost' (de klant blijft die tijd zichtbaar). Deze sweep:
  //   • factuur weer open  → planning annuleren (cancelPaidResolve)
  //   • grace verstreken + nog 0 open → afronden (finalizePaidResolve: stage
  //     'opgelost' + FASE 7 MANUAL_FOLLOWUP-cascade)
  //   • grace nog niet om + nog 0 open → laten staan (badge telt af)
  // is_test-SCOPE wordt AL BIJ DE FETCH afgedwongen via een inner-join op
  // customers.is_test (production → false, test → true). Zo komt een klant die
  // buiten de run-scope valt NOOIT in de lus. Dit dicht een lek: zonder deze
  // filter werd een productieklant scope-loos opgehaald, telde de is_test-
  // gefilterde count 0 open facturen, en sloot een TEST-run die productieklant
  // ten onrechte af. De per-rij count (reopen-detectie) blijft, nu met dezelfde
  // scope. Back-compat-scope (geen production/test) filtert niet op is_test,
  // net als elders in de engine. FAIL-SOFT + time-budget-guard.
  try {
    const { cancelPaidResolve, finalizePaidResolve } = await import('./dunning-pipeline.js');
    const nowMs = Date.now();
    const pendingRows = await fetchAllRows(() => {
      let q = supabaseAdmin
        .from('dunning_pipeline_customers')
        .select('customer_id, stage_slug, resolve_scheduled_at, customers!inner(is_test)')
        .not('resolve_scheduled_at', 'is', null);
      if      (scope === 'production') q = q.eq('customers.is_test', false);
      else if (scope === 'test')       q = q.eq('customers.is_test', true);
      return q;
    });
    let resolvedCount = 0, cancelledCount = 0, waitingCount = 0;
    for (const row of pendingRows || []) {
      if (elapsed(startedAt) > abortMs) break;
      const cid = row?.customer_id;
      if (!cid) continue;
      // Terminale fase (bv. handmatig al afgeschreven) → planning is zinloos,
      // wis 'm stil. setStage bij een handmatige move wist resolve_scheduled_at
      // normaal al; dit is de vangnet-tak.
      if (row.stage_slug === 'opgelost' || row.stage_slug === 'afschrijven') {
        await cancelPaidResolve(cid, 'auto', 'Planning gewist — klant staat al in een eindfase');
        cancelledCount++;
        continue;
      }
      // Her-check: nog open facturen? Scope-consistent met de rest van de engine.
      let openLeft = 0;
      try {
        let q = supabaseAdmin
          .from('invoices')
          .select('id', { count: 'exact', head: true })
          .eq('customer_id', cid)
          .in('status', OPEN_STATUSES);
        if      (scope === 'production') q = q.eq('is_test', false);
        else if (scope === 'test')       q = q.eq('is_test', true);
        const { count } = await q;
        openLeft = count || 0;
      } catch (e) {
        console.warn('[dunning-engine] grace-sweep count soft-fail', cid, e?.message || e);
        continue; // onzeker → niets doen, volgende run opnieuw
      }
      if (openLeft > 0) {
        await cancelPaidResolve(cid, 'auto');
        cancelledCount++;
        continue;
      }
      const dueMs = Date.parse(row.resolve_scheduled_at);
      if (Number.isFinite(dueMs) && dueMs <= nowMs) {
        await finalizePaidResolve(cid, 'auto:paid');
        resolvedCount++;
      } else {
        waitingCount++;
      }
    }
    console.log(`[dunning-engine] grace-resolve: ${resolvedCount} afgesloten, ${cancelledCount} geannuleerd, ${waitingCount} nog in grace`);
  } catch (e) {
    console.warn('[dunning-engine] grace-resolve sweep soft-fail:', e?.message || e);
  }

  // Telt hoe vaak de harde vervaldatum-poort een start heeft tegengehouden.
  // Zichtbaar in de cron-log zodat een verkeerd geconfigureerde workflow
  // (die op niet-vervallen facturen mikt) meteen opvalt.
  let skippedNotOverdue = 0;
  // Idem voor de stilte-poort. Hier bestaat nog geen run, dus er is ook geen
  // dunning_log-regel om het in te schrijven; de cron-log is de plek.
  let skippedStilte = 0;
  let skippedIrisBelofte = 0;
  const irisGemeld = new Set();
  const stilteGemeld = new Set();

  outer: for (const workflow of workflows || []) {
    if (elapsed(startedAt) > abortMs) break;

    const tc = workflow.trigger_conditions || {};
    // ANKERDATUM = de vervaldatum uit TeamLeader, en niets anders.
    // `min_days_since_invoice_date` (de oude "N dagen na factuurdatum"-
    // trigger) wordt NIET meer gelezen: een betaaltermijn zit al in de
    // vervaldatum verwerkt en is niet bij elke klant 7 dagen (regelingen,
    // splitsingen, afwijkende termijnen). Zelf dagen bij de factuurdatum
    // optellen leverde precies de bug op waarbij niet-vervallen facturen
    // een aanmaning kregen. De key blijft ongemoeid in de DB staan; we
    // negeren 'm alleen, met een waarschuwing zodat het opvalt.
    if (Number.isFinite(tc.min_days_since_invoice_date)) {
      console.warn(
        `[dunning-engine] workflow ${workflow.id} (${workflow.name}) heeft ` +
        `min_days_since_invoice_date=${tc.min_days_since_invoice_date} — GENEGEERD: ` +
        'de vervaldatum is de enige ankerdatum.'
      );
    }
    // Fase 2b: arrangement_breached-trigger. Wanneer true → workflow vuurt
    // alleen voor klanten met een payment_arrangement in status VERBROKEN
    // dat nog niet is afgehandeld (breach_handled_at IS NULL). Combineerbaar
    // met andere condities (customer_type / min_total_amount). GEEN default:
    // workflows zonder deze key gedragen zich EXACT als vroeger.
    const arrangementBreached    = tc.arrangement_breached === true;
    const customerType           = tc.customer_type || 'any';
    const minTotal               = Number.isFinite(tc.min_total_amount) ? tc.min_total_amount : 0;
    // Extra guard voor workflows die maar 1x per customer mogen vuren
    // (dag-7-duwtje bv.): check ANY-status runs voor deze workflow_id.
    const runOncePerCustomer     = tc.run_once_per_customer_per_workflow === true;

    // Fase 2b: als arrangement_breached-workflow → laad onafgehandelde
    // breaches ÉÉN keer per workflow (map customerId → arrangementId).
    // Dedup-guard: alleen VERBROKEN + breach_handled_at IS NULL. Nieuwe
    // TOEZEGGING die opnieuw breekt → nieuwe rij, dus opnieuw NULL, dus
    // vuurt opnieuw. Per klant per breach: 1x.
    let breachedByCustomer = null; // Map<customerId, arrangementId>
    if (arrangementBreached) {
      try {
        const { data: breaches, error: brErr } = await supabaseAdmin
          .from('payment_arrangements')
          .select('id, customer_id, updated_at')
          .eq('status', 'VERBROKEN')
          .is('breach_handled_at', null)
          .order('updated_at', { ascending: true });
        if (brErr) throw brErr;
        breachedByCustomer = new Map();
        // Bij >1 unafgehandelde breach per klant: pak de OUDSTE (eerste in
        // sort). Nieuwere breaches worden in een volgende engine-tick opgepakt
        // nadat we deze afgehandeld hebben (breach_handled_at gezet).
        for (const b of (breaches || [])) {
          if (!breachedByCustomer.has(b.customer_id)) {
            breachedByCustomer.set(b.customer_id, b.id);
          }
        }
      } catch (e) {
        errors.push({ phase: 'detect_breach_load', workflow_id: workflow.id, error: e?.message || String(e) });
        console.error('[dunning-engine] breach load failed', workflow.id, e?.message);
        continue; // sla deze workflow deze tick over
      }
    }

    let openRows;
    try {
      openRows = await fetchOpenInvoices(null, { scope });
    } catch (e) {
      errors.push({ phase: 'detect', workflow_id: workflow.id, error: e?.message || String(e) });
      console.error('[dunning-engine] fetch invoices failed', workflow.id, e?.message);
      continue;
    }

    const perCustomer = aggregatePerCustomer(openRows);

    // Load steps once per workflow.
    const { data: steps, error: stepsErr } = await supabaseAdmin
      .from('dunning_workflow_steps')
      .select('id, workflow_id, step_order, step_type, config')
      .eq('workflow_id', workflow.id)
      .order('step_order', { ascending: true });
    if (stepsErr) {
      errors.push({ phase: 'detect', workflow_id: workflow.id, error: stepsErr.message });
      console.error('[dunning-engine] steps fetch failed', workflow.id, stepsErr.message);
      continue;
    }
    const firstStep = (steps || [])[0];
    if (!firstStep) {
      console.warn('[dunning-engine] workflow has no steps, skipping', workflow.id, workflow.name);
      continue;
    }

    // ── Startdrempel uit de LADDER afleiden ────────────────────────────────
    // Zonder expliciete trigger_conditions.min_days_overdue bepaalt de
    // LAAGSTE ladder-sport onder de eigen send-stappen vanaf welke dag deze
    // workflow mag starten. Zo vertrekt het eerste bericht op zijn eigen dag
    // (dag 1 voor `aanmaning_dag7`) in plaats van pas bij de oude default van
    // 14 — en start de run nooit zó laat dat meerdere sporten tegelijk
    // openstaan. Staat geen enkele stap op de ladder, dan blijft de
    // historische default van 14 gelden (1 bij een arrangement_breached-
    // workflow, want daar is de breach de trigger). Nooit lager dan 1: op en
    // vóór de vervaldag gaat er niets uit.
    const stepTemplates = await fetchStepTemplates(steps);
    const stepTierDays = (steps || [])
      .filter((st) => isSendStep(st.step_type))
      .map((st) => resolveStepTierDays(st, stepTemplates.get(st?.config?.template_id) || null, ladder))
      .filter((n) => Number.isFinite(n));
    const minDays = resolveWorkflowStartDays({
      triggerConditions: tc,
      stepTierDays,
      fallbackDays: arrangementBreached ? 1 : 14,
    });
    console.log(
      `[dunning-engine] workflow ${workflow.name}: start vanaf dag ${minDays} na vervaldatum ` +
      `(ladder-sporten: ${stepTierDays.length ? stepTierDays.join(', ') : 'geen'})`
    );

    for (const [customerId, agg] of perCustomer) {
      if (elapsed(startedAt) > abortMs) break outer;

      // Fase 2b: arrangement_breached-filter. Klant moet een onafgehandeld
      // VERBROKEN arrangement hebben, anders overslaan. arrangementIdForBreach
      // is de specifieke rij die we straks als 'afgehandeld' markeren.
      let arrangementIdForBreach = null;
      if (arrangementBreached) {
        arrangementIdForBreach = breachedByCustomer?.get(customerId) || null;
        if (!arrangementIdForBreach) continue;
      }

      // ── HARDE POORT: de factuur moet ECHT vervallen zijn ───────────────
      // Dit is de fix voor de bug waarbij niet-vervallen facturen automatisch
      // een aanmaning kregen. De poort staat BEWUST vóór alle workflow-
      // condities: geen enkele trigger (arrangement_breached, min_total_amount)
      // mag 'm omzeilen. Vóór deze fix viel `minDays` bij zulke triggers terug
      // op -1, en omdat de oude teller op 0 geclampt was slaagde
      // `days_overdue < -1` altijd — óók bij een vervaldatum in de toekomst.
      //
      // Regel: due_date + graceDays < vandaag (Europe/Amsterdam). Op en vóór
      // de vervaldag gaat er dus niets uit. Met de default grace 0 betekent
      // dat: pas vanaf days_overdue >= 1.
      if (!isOverdue(agg.oldest_due_iso, todayIso, graceDays)) {
        skippedNotOverdue++;
        continue;
      }

      // Startdrempel van de workflow, gemeten in ECHTE dagen na de
      // vervaldatum (ongeclampt; door de poort hierboven altijd >= 1).
      if ((agg.days_overdue_signed ?? 0) < minDays) continue;

      // F5.1 mentor-hook: zodra vaststaat dat de klant te laat is, openstaande
      // bonus-entries (pending) van die klant op 'wachten_op_betaling' zetten.
      // Non-blocking; engine is idempotent. Voor de matchesCustomerType-check
      // zodat álle te late klanten gemarkeerd worden, niet alleen die binnen
      // deze workflow vallen.
      try {
        await markOverdue({ customerId });
      } catch (e) {
        console.error('[dunning-engine] mentor-hook markOverdue:', e.message);
      }

      // ── AFSPRAAK IN HET LMS: geen nieuwe run ──────────────────────────
      // Vóór de workflow-condities (customer_type, min_total_amount) en
      // vóór elke start: welke workflow ook matcht, er komt geen run.
      // Er wordt niet eens een run gestart — anders zou die run elke dag
      // opnieuw opgepikt en overgeslagen worden, en zou de klant tijdens
      // zijn afspraak in de pipeline verschijnen alsof er iets loopt.
      //
      // Wél PAS NA markOverdue hierboven. Dat is geen bericht aan de klant
      // maar interne boekhouding (mentor-bonussen op 'wachten_op_betaling'),
      // en die hoort gewoon door te lopen: de factuur ís te laat, ook als we
      // er even niet over beginnen. Een afspraak houdt berichten tegen, geen
      // administratie.
      //
      // De vervaldatum-poort staat hier al vóór. Dat is precies wat er op
      // de dag NA `stil_tot` moet gebeuren: eerst opnieuw kijken of de
      // factuur nog vervallen is, en pas daarna het gewone spoor. Betaalde
      // de klant tijdens de afspraak, dan komt hij hier niet eens langs.
      const blokkadeStilte = stilteBlokkade(stilteStand, customerId);
      if (blokkadeStilte) {
        skippedStilte++;
        if (!stilteGemeld.has(customerId)) {
          stilteGemeld.add(customerId);
          console.log('[dunning-engine] klant ' + customerId
            + ' overgeslagen — ' + blokkadeStilte.reden);
        }
        continue;
      }

      // ── BELOFTE VIA IRIS: geen nieuwe run ─────────────────────────────
      // De derde poort, in dezelfde vorm en op dezelfde plek als de twee
      // hierboven. Staat IRIS_PAUZEERT_JOOST niet aan, dan geeft deze
      // aanroep altijd null en verandert er niets.
      const blokkadeIris = irisPauzeBlokkade(irisPauzeStand, customerId);
      if (blokkadeIris) {
        skippedIrisBelofte++;
        if (!irisGemeld.has(customerId)) {
          irisGemeld.add(customerId);
          console.log('[dunning-engine] klant ' + customerId
            + ' overgeslagen — ' + blokkadeIris.reden);
        }
        continue;
      }

      if (!matchesCustomerType(agg.customer, customerType)) continue;
      if (agg.total_open_eur < minTotal) continue;

      // FIX 4 — Handmatig afgesloten dossier (pipeline-terminal): sla
      // over TENZIJ er een NIEUWE factuur ligt met issue_date NA de
      // stage-transitie. Zonder deze guard start de engine bij de
      // volgende cron gewoon een nieuwe run — dan is de hele afsluit-
      // flow zinloos. Fail-soft: bij DB-fout skippen we NIET (oude
      // gedrag). Zie shouldSkipDueToTerminalStage voor de precieze
      // semantiek + tests/dunning-terminal-stage-skip.test.js.
      try {
        const { data: pcRow, error: pcErr } = await supabaseAdmin
          .from('dunning_pipeline_customers')
          .select('stage_slug, stage_changed_at')
          .eq('customer_id', customerId)
          .maybeSingle();
        if (pcErr) throw pcErr;
        if (pcRow && shouldSkipDueToTerminalStage({
          stageSlug:      pcRow.stage_slug,
          stageChangedAt: pcRow.stage_changed_at,
          openInvoices:   agg.openInvoices,
        })) continue;
      } catch (e) {
        console.warn('[dunning-engine] terminal-stage-check fail-soft:', customerId, e?.message || e);
        // Fail-open: bij DB-fout NIET skippen (anders kan een tijdelijke
        // pipeline-lookup-glitch legitieme wanbetalers stilhouden).
      }

      try {
        // Spoedfix her-inschrijvings-lus: blokkeer nieuwe run bij ELKE
        // niet-terminale status. Alleen 'completed' en 'cancelled' zijn
        // terminaal; 'active' + 'paused' blokkeren re-enrollment zodat
        // een gepauzeerde klant NOOIT automatisch opnieuw ingeschreven
        // wordt. Zonder deze verbreding zou een paused run direct door
        // een verse run bij stap 0 vervangen worden -> zelfde bug.
        const { data: existing, error: exErr } = await supabaseAdmin
          .from('dunning_workflow_runs')
          .select('id, status')
          .eq('customer_id', customerId)
          .in('status', ['active', 'paused'])
          .limit(1)
          .maybeSingle();
        if (exErr) throw exErr;
        if (existing) continue;

        // run_once_per_customer_per_workflow: extra guard voor workflows die
        // maximaal 1x per klant mogen vuren (dag-7-duwtje). We kijken naar
        // ANY-status runs voor deze workflow_id + customer_id. Blijft de
        // klant een openstaande factuur houden nadat de run is afgerond, dan
        // wordt er GEEN tweede duwtje gestuurd. Klant met een nieuw factuur
        // die weer 7 dagen oud wordt: valt onder dezelfde guard tenzij de
        // oude run wordt heropend of gewist.
        if (runOncePerCustomer) {
          const { data: everRan, error: erErr } = await supabaseAdmin
            .from('dunning_workflow_runs')
            .select('id')
            .eq('workflow_id', workflow.id)
            .eq('customer_id', customerId)
            .limit(1)
            .maybeSingle();
          if (erErr) throw erErr;
          if (everRan) continue;
        }

        // COOLDOWN-check (spoedfix): sla klant over als er binnen de
        // cooldown-periode al een ECHTE engine-send (email/whatsapp) voor
        // deze klant is geweest. De oude check keek naar 'bulk_reminder_sent'
        // events die de engine zelf NOOIT schrijft (alleen bulk-send +
        // sandbox schrijven dat) -- dat was dode code en verklaarde de
        // her-inschrijvings-lus (5-11 runs per klant).
        // Bewuste 2-step lookup i.p.v. join: runs-per-klant is typisch <20,
        // dus 2 kleine queries scoren beter dan een dure jsonb-scan.
        try {
          const { data: recentRuns } = await supabaseAdmin
            .from('dunning_workflow_runs')
            .select('id')
            .eq('customer_id', customerId);
          const runIds = (recentRuns || []).map((r) => r.id).filter(Boolean);
          if (runIds.length > 0) {
            const { data: recentSend } = await supabaseAdmin
              .from('dunning_log')
              .select('id')
              .in('run_id', runIds)
              .in('event_type', ['email_sent', 'whatsapp_sent'])
              .gte('created_at', cooldownCutoffIso)
              .limit(1);
            if (recentSend && recentSend.length > 0) continue;
          }
        } catch (e) {
          console.warn('[dunning-engine] cooldown-check fail-soft:', customerId, e?.message || e);
          // Fail-open: bij DB-fout NIET skippen (anders schaadt een tijdelijke
          // glitch de aanmaan-flow). Oud gedrag behouden.
        }

        const triggerCount = agg.openInvoices.length;
        const { data: inserted, error: insErr } = await supabaseAdmin
          .from('dunning_workflow_runs')
          .insert({
            workflow_id: workflow.id,
            customer_id: customerId,
            status: 'active',
            current_step_id: firstStep.id,
            next_action_at: nowIso(),
            trigger_invoice_count: triggerCount,
          })
          .select('id')
          .single();
        if (insErr) throw insErr;

        // #798 — Nieuwe run = nieuwe incident-cap-budget. Reset Joost's per-
        // conv-tellers voor deze klant zodat de 10-berichten-cap opnieuw
        // begint bij dit incident. Fail-safe: geen reset bij twijfel (zie
        // resetJoostCountersForCustomer).
        try { await resetJoostCountersForCustomer(customerId); }
        catch (e) { console.warn('[dunning-engine] joost-counter-reset fail-soft (new run):', customerId, e?.message || e); }

        const { error: logErr } = await supabaseAdmin
          .from('dunning_log')
          .insert({
            run_id: inserted.id,
            step_id: firstStep.id,
            event_type: 'started',
            payload: {
              workflow_id: workflow.id,
              workflow_name: workflow.name,
              customer_id: customerId,
              trigger_invoice_count: triggerCount,
              total_open_eur: Number(agg.total_open_eur.toFixed(2)),
              days_overdue: agg.days_overdue,
              days_since_oldest_invoice: agg.days_since_oldest_invoice,
              triggered_by_arrangement_id: arrangementIdForBreach, // null als niet-breach-trigger
            },
          });
        if (logErr) {
          console.error('[dunning-engine] log insert failed', inserted.id, logErr.message);
        }

        // Fase 2b: markeer breach als afgehandeld (dedup). Als iemand
        // dezelfde afspraak later opnieuw breekt (bv. nieuwe TOEZEGGING op
        // hetzelfde arrangement — kan niet gebeuren want ACTIEF blijft
        // ACTIEF; alleen nieuw arrangement kan opnieuw VERBROKEN worden),
        // dan is dat een NIEUWE rij met eigen breach_handled_at=NULL.
        if (arrangementIdForBreach) {
          try {
            const { error: bhErr } = await supabaseAdmin
              .from('payment_arrangements')
              .update({ breach_handled_at: nowIso() })
              .eq('id', arrangementIdForBreach)
              .is('breach_handled_at', null); // race-safe: alleen als nog NULL
            if (bhErr) throw bhErr;
          } catch (e) {
            console.warn('[dunning-engine] breach_handled_at update fail-soft:', arrangementIdForBreach, e?.message || e);
          }
        }

        started++;
      } catch (e) {
        errors.push({
          phase: 'detect_start',
          workflow_id: workflow.id,
          customer_id: customerId,
          error: e?.message || String(e),
        });
        console.error('[dunning-engine] start run failed', workflow.id, customerId, e?.message);
      }
    }
  }

  if (skippedIrisBelofte > 0) {
    console.log('[dunning-engine] Iris-beloftepoort: ' + skippedIrisBelofte
      + ' factu(u)r(en) overgeslagen omdat er een betaalafspraak loopt.');
  }
  if (skippedStilte > 0) {
    console.log('[dunning-engine] LMS-stilte-poort: ' + skippedStilte
      + ' klant-match(es) niet gestart (' + stilteGemeld.size + ' unieke klanten)');
  }
  if (skippedNotOverdue > 0) {
    console.log(`[dunning-engine] overdue-poort: ${skippedNotOverdue} klant-match(es) geweigerd (nog niet vervallen, grace=${graceDays}d, vandaag=${todayIso})`);
  }

  return started;
}

// ---------------------------------------------------------------------------
// Phase 2: advance active runs
// ---------------------------------------------------------------------------

async function advanceActiveRuns(startedAt, abortMs, errors, scope = 'production', stilteStand = null, irisPauzeStand = null) {
  const now = nowIso();
  const { data: runs, error: runsErr } = await supabaseAdmin
    .from('dunning_workflow_runs')
    .select(
      // step_failure_count / needs_attention / last_failure_reason meegevraagd
      // voor het retry+escalatie-pad (zie evaluateStepFailure +
      // evaluateSuccessAfterFailure in _lib/dunning-step-failure-handler.js).
      'id, workflow_id, customer_id, status, current_step_id, next_action_at, started_at, trigger_invoice_count, step_failure_count, needs_attention, last_failure_reason'
    )
    .eq('status', 'active')
    // Fix #931: vangnet tegen "active + pauze-relict". Beide paused_by_*-
    // flags moeten NULL zijn voordat we een run oppikken. In productie
    // worden deze flags alleen niet-null gezet op runs die tegelijk
    // status='paused' krijgen (via pauseRunsForConversation /
    // pauseRunsForArrangement); dit filter raakt daarom geen legitieme
    // actieve runs, maar vangt bugs in andere resume-paden op. Zie
    // finance-dunning-run-control.js resume-branch die deze flags wist.
    .is('paused_by_conversation_id', null)
    .is('paused_by_arrangement_id', null)
    // Retry+escalatie: runs met needs_attention=true worden geskipt door de
    // engine tot een mens de vlag reset (of tot een auto-clear via een
    // geslaagde send in evaluateSuccessAfterFailure). Voorkomt dat de engine
    // eeuwig blijft hameren op een fundamentally-gebroken template (zoals
    // dag7-drift). Fail-open: bestaande rijen kregen needs_attention=false
    // via de migratie-default, dus GEEN active run wordt onbedoeld geskipt.
    .eq('needs_attention', false)
    .or(`next_action_at.is.null,next_action_at.lte.${now}`);
  if (runsErr) throw runsErr;

  let advanced = 0;

  // Harde cap op de binnenlus (workflow zonder wait/stop zou anders oneindig
  // kunnen lopen). 50 dekt ruim ook de langste actieve workflow (10-15 stappen
  // in productie). Bij bereiken: log + errors[], next_action_at blijft op nu,
  // volgende invocatie hervat.
  const MAX_STEPS_PER_RUN = 50;

  // ── Actie-guard batch-lookup: één query voor ALLE runs tegelijk ─────────
  // Als een mens een openstaande/afgehandelde pending_action heeft op deze
  // klant (pending/approved/executed/failed), slaan we de stap over. Zodra
  // de actie rejected/cancelled wordt, pikt de dagcron 'em de volgende dag
  // gewoon weer op — geen pauze, geen unpause-hook nodig.
  //
  // Fail-soft: bij lookup-fout leeft de map als leeg en de guard laat alles
  // door — engine blijft draaien i.p.v. om te vallen. Zie #887 voor de
  // rationale achter deze status-set.
  const runCustomerIds = Array.from(new Set(
    (runs || []).map(r => r.customer_id).filter(Boolean)
  ));
  const openActionsByCustomer = await loadOpenActionsByCustomer(runCustomerIds);

  // ── Kantooruren-config één keer per engine-run laden ─────────────────────
  // App-settings key 'dunning_office_hours' (jsonb). Fail-soft → default
  // 08:00-20:00 Europe/Amsterdam elke dag (zie DEFAULT_OFFICE_HOURS in
  // dunning-office-hours.js). Buiten venster wordt uitsluitend een SEND-stap
  // (email/whatsapp) geblokkeerd; wait/task/stop/resume mogen doorlopen zodat
  // de workflow-pointer niet stilstaat.
  const officeHoursCfg   = await readOfficeHoursSetting(supabaseAdmin);
  const officeHoursDebug = officeHoursLabel(officeHoursCfg);

  // ── Vervaldatum-poort ook in de ADVANCE-fase (defense in depth) ─────────
  // Een run die ooit (terecht of door de oude bug) gestart is, mag nog steeds
  // geen bericht sturen zolang de oudste openstaande factuur niet echt te
  // laat is. Denk aan: de te late factuur wordt betaald en er blijft alleen
  // een toekomstige factuur open — dan schuift de run door naar de volgende
  // send-stap terwijl er niets te manen valt.
  const graceDays = await readGraceDaysSetting(supabaseAdmin);
  const todayIso  = todayIsoInTz();
  // De ladder bepaalt per send-stap vanaf welke dag NA de vervaldatum hij mag
  // vertrekken — niet de stap-pointer en niet het getal in de templatenaam.
  const ladder    = await readLadderSetting(supabaseAdmin);

  // ── DAGCAP: hoogstens N berichten per klant per kalenderdag, PER KANAAL ──
  // Permanent vangnet tegen de inhaalgolf. Instelbaar via
  // app_settings.dunning_max_sends_per_day ({ whatsapp, email }), default 1/1.
  // De teller start bij lokale middernacht (Europe/Amsterdam) en wordt binnen
  // deze invocatie meegeteld, zodat twee stappen in dezelfde run-lus ook
  // meetellen. Per kanaal, zodat het WhatsApp+e-mail-koppel van dezelfde ronde
  // samen de deur uit gaat en alleen een TWEEDE bericht op hetzelfde kanaal
  // wordt tegengehouden.
  const maxSendsPerDay = await readMaxSendsPerDaySetting(supabaseAdmin);
  const dayStartIso    = zonedDayStartIso(todayIso);
  const sendsToday     = await countSendsTodayByCustomer(runCustomerIds, dayStartIso);

  // ── SPREIDING per tick (zie _lib/dunning-tick-spreiding.js) ─────────────
  // Plafond per kanaal per uurlijkse tick + rem na een Meta-429. Wat er niet
  // meer in past, blijft staan (pointer + next_action_at ongewijzigd) en gaat
  // het volgende uur — zo komt een inhaalgolf gespreid over de kantooruren.
  const maxPerTick = await readMaxSendsPerTickSetting(supabaseAdmin);
  const tickSends  = { whatsapp: 0, email: 0 };
  let waGeremd     = false;
  let tickUitgesteld = 0;
  // Pauze tussen twee WhatsApps van het klantnummer + één herkansing na een
  // 429 (zie maakWaRem). Een 429 die blijft = afremmen: GEEN mislukte poging.
  const waRem = maakWaRem({ pauzeMs: maxPerTick.wa_pauze_ms });
  let waAfgeremd = 0;
  // Past een WhatsApp (pauze + eventuele herkansing) nog in het tijdsbudget?
  const waPastInBudget = () => elapsed(startedAt) + waRem.wachttijd() + WA_WACHT_NA_429_MS + 10_000 <= abortMs;

  for (const run of runs || []) {
    if (elapsed(startedAt) > abortMs) break;

    try {
      // Fetch alle steps ÉÉN keer per run (workflow-config muteert niet tijdens
      // de run). Zonder deze pre-fetch zou de binnenlus per iteratie een query
      // doen voor dezelfde workflow_id.
      const { data: steps, error: stepsErr } = await supabaseAdmin
        .from('dunning_workflow_steps')
        .select('id, workflow_id, step_order, step_type, config')
        .eq('workflow_id', run.workflow_id)
        .order('step_order', { ascending: true });
      if (stepsErr) throw stepsErr;

      // Templatenamen bij de steps zoeken — nodig om de ladder-sport van een
      // send-stap op te zoeken. Eén query per run.
      const tplById = await fetchStepTemplates(steps);

      // ── BINNENLUS: verwerk opeenvolgende NIET-wait stappen in één keer.
      //    Effect: email + whatsapp van dezelfde ronde gaan samen de deur uit.
      //    De wait-stap bepaalt daarna de dagen tot de volgende ronde.
      //    Stop-condities: wait / stop / paid / step_missing / no_more_steps
      //    / cap / time-budget.
      let currentStepId = run.current_step_id;
      let stepsExecuted = 0;
      let runAdvanced   = false;

      while (stepsExecuted < MAX_STEPS_PER_RUN) {
        // Time-budget-check vóór elke iteratie — laat next_action_at op de
        // laatste update staan (nu), volgende invocatie hervat vanzelf.
        if (elapsed(startedAt) > abortMs) break;

        // Betaal-hercheck vóór ELKE stap. Cruciaal voor multi-stap-rondes:
        // als de klant tussen email en whatsapp betaalt, stopt de lus hier
        // en wordt de whatsapp NIET verstuurd.
        // PR 4 mentorcommissie: klant bij incasso of met een incasso-regeling →
        // geen aanmaning meer. Een lopende run stopt met reden 'incasso_status'
        // (NIET 'paid': de klant heeft niet betaald; zijn facturen lopen via het
        // bureau of de maandlijst incasso-abonnementen).
        {
          const uitsl = await laadIncassoUitsluiting(supabaseAdmin, { customerIds: [run.customer_id] });
          if (uitsl.klanten.has(run.customer_id)) {
            await supabaseAdmin
              .from('dunning_workflow_runs')
              .update({ status: 'cancelled', completed_at: nowIso(), completion_reason: 'incasso_status', updated_at: nowIso() })
              .eq('id', run.id);
            await supabaseAdmin.from('dunning_log').insert({
              run_id: run.id,
              step_id: currentStepId,
              event_type: 'cancelled',
              payload: { reason: 'incasso_status' },
            });
            runAdvanced = true;
            break;
          }
        }
        const customerRows = await fetchOpenInvoices(run.customer_id);
        const aggMap = aggregatePerCustomer(customerRows);
        const agg = aggMap.get(run.customer_id);
        const customer = agg?.customer || await fetchCustomerOnly(run.customer_id);
        const openInvoices = agg?.openInvoices || [];

        if (openInvoices.length === 0) {
          await supabaseAdmin
            .from('dunning_workflow_runs')
            .update({
              status: 'completed',
              completed_at: nowIso(),
              completion_reason: 'paid',
              updated_at: nowIso(),
            })
            .eq('id', run.id);
          await supabaseAdmin.from('dunning_log').insert({
            run_id: run.id,
            step_id: currentStepId,
            event_type: 'completed',
            payload: { reason: 'paid' },
          });
          // #798 — Incident is voorbij; reset Joost-tellers.
          try { await resetJoostCountersForCustomer(run.customer_id); }
          catch (e) { console.warn('[dunning-engine] joost-counter-reset fail-soft (paid):', run.customer_id, e?.message || e); }
          runAdvanced = true;
          break;
        }

        // ── Reply-stop guard: klant heeft gereageerd NA de laatste
        // engine-send in deze run -> pauzeer, verstuur NIETS meer.
        // Detecteert BEIDE kanalen: whatsapp_conversations.last_inbound_at
        // en email_messages.from_address (case-insensitive customers.email).
        // Log-payload bevat channel voor auditability.
        // Fail-open bij DB-fout (bewuste keuze uit #875): tijdelijke glitch
        // mag de engine niet volledig stoppen. Kan later fail-closed worden
        // als product-beslissing (zie PR-body comment).
        // Alleen actief als run al minstens 1 send heeft; nieuw-gestarte
        // runs (geen sends yet) skippen deze check.
        try {
          const reply = await hasReplyAfterLastSend(run.customer_id, run.id);
          if (reply?.replied) {
            // FIX #2A — vul reden-kolommen zodat de classifier
            // (wanbetalers-diagnose-data.js, pipeline-overview-helpers.js) de
            // pause herkent en niet als 'wees' bestempelt.
            //   WhatsApp / both  → paused_by_conversation_id = reply.conversation_id
            //   Email-only       → paused_manual_reason='reply_email' + paused_at
            // Verandert NIETS aan wanneer/of we pauzeren; alleen dat er nu een
            // reden bij staat. Zelfde dunning_log-event blijft.
            const nowStamp = nowIso();
            const runUpdate = { status: 'paused', updated_at: nowStamp };
            if ((reply.channel === 'whatsapp' || reply.channel === 'both') && reply.conversation_id) {
              runUpdate.paused_by_conversation_id = reply.conversation_id;
            } else {
              // Email-reply (of WA-tak zonder conv-id-terugkoppeling): schrijf
              // een handmatige-reden zodat de classifier het als non-wees ziet.
              runUpdate.paused_manual_reason = `reply_${reply.channel || 'unknown'}`;
              runUpdate.paused_at = nowStamp;
            }
            await supabaseAdmin
              .from('dunning_workflow_runs')
              .update(runUpdate)
              .eq('id', run.id);
            await supabaseAdmin.from('dunning_log').insert({
              run_id: run.id,
              step_id: currentStepId,
              event_type: 'paused_customer_replied',
              payload: { reason: 'klant_reageerde', channel: reply.channel || 'unknown' },
            });
            runAdvanced = true;
            break; // stop binnenlus; run is paused
          }
        } catch (e) {
          console.warn('[dunning-engine] reply-check fail-soft, doorgaan:', run.customer_id, e?.message || e);
        }

        // ── AFSPRAAK IN HET LMS -> stap overslaan, run ongemoeid ────
        // Overslaan zonder statuswijziging, net als bij een openstaande
        // actie: de run blijft active en de dagcron pikt hem morgen opnieuw
        // op. Op de dag ná `stil_tot` loopt hij gewoon door — en dan pas
        // NADAT de checks hierboven opnieuw hebben vastgesteld dat er nog
        // iets openstaat (de 'paid'-check sluit de run af als er intussen
        // betaald is). Er is dus geen aparte hervat-cron nodig.
        //
        // De dunning_log-regel draagt reden_tekst en door_naam mee, zodat
        // ook aan CRM-kant naleesbaar is wie wat heeft afgesproken.
        const stilteBlok = stilteBlokkade(stilteStand, run.customer_id);
        if (stilteBlok) {
          await supabaseAdmin.from('dunning_log').insert({
            run_id: run.id,
            step_id: currentStepId,
            event_type: stilteBlok.event,
            payload: {
              reason: stilteBlok.code,
              message: stilteBlok.reden,
              stil_tot: stilteBlok.stil_tot,
              door_naam: stilteBlok.door_naam,
              reden_soort: stilteBlok.reden_soort || null,
              bron: stilteBlok.bron || null,
              bron_status: stilteBlok.bron_status,
              student_id: stilteBlok.student_id,
            },
          });
          console.log('[dunning-engine] run ' + run.id + ' overgeslagen — '
            + stilteBlok.reden);
          runAdvanced = true;
          break; // stop binnenlus; run blijft active
        }

        // ── BELOFTE VIA IRIS -> stap overslaan, run ongemoeid ────────
        // Zelfde vorm en zelfde reden als de stilte-poort hierboven:
        // OVERSLAAN, niet pauzeren. De run blijft active, de volgende
        // dagronde pikt 'm opnieuw op, en zodra de beloofde dag voorbij is
        // loopt alles gewoon door. Dat is precies de hercontrole die een
        // betaaltoezegging hoort te krijgen — en betaalde de klant
        // intussen, dan valt de factuur vanzelf uit scope.
        //
        // Staat IRIS_PAUZEERT_JOOST niet aan, dan geeft deze aanroep altijd
        // null en verandert er niets aan wat de motor doet.
        const irisBlok = irisPauzeBlokkade(irisPauzeStand, run.customer_id);
        if (irisBlok) {
          await supabaseAdmin.from('dunning_log').insert({
            run_id: run.id,
            step_id: currentStepId,
            event_type: irisBlok.event,
            payload: {
              reason: irisBlok.code,
              message: irisBlok.reden,
              tot: irisBlok.tot,
              bedrag: irisBlok.bedrag,
              bron: irisBlok.bron,
              belofte_id: irisBlok.belofte_id,
            },
          });
          console.log('[dunning-engine] run ' + run.id + ' overgeslagen — '
            + irisBlok.reden);
          runAdvanced = true;
          break; // stop binnenlus; run blijft active
        }

        // ── Actie-guard: mens is bezig met deze klant -> stap overslaan.
        // Overslaan (geen statuswijziging) i.p.v. pauzeren, zodat de run bij
        // de volgende dagcron opnieuw wordt gepikt en vanzelf doorgaat zodra
        // de actie rejected/cancelled is. Voorkomt "Helsmoortel"-scenario
        // waarbij een klant weken stil staat door een vergeten regeling —
        // dunning_log-regel maakt het zichtbaar in de pipeline-detail.
        // Log 1× per skip (dagcron: max 1 regel/dag/klant).
        const openActions = run.customer_id
          ? (openActionsByCustomer.get(run.customer_id) || [])
          : [];
        if (hasOpenBlockingAction(openActions)) {
          const blockingActionTypes = Array.from(new Set(
            openActions
              .filter(a => a && String(a.status || '').toLowerCase() !== 'rejected'
                        && String(a.status || '').toLowerCase() !== 'cancelled')
              .map(a => a.action_type)
              .filter(Boolean)
          ));
          await supabaseAdmin.from('dunning_log').insert({
            run_id: run.id,
            step_id: currentStepId,
            event_type: 'skipped_open_action',
            payload: {
              reason: 'open_pending_action',
              action_types: blockingActionTypes,
              count: openActions.length,
            },
          });
          runAdvanced = true;
          break; // stop binnenlus; run blijft active, volgende dagcron pikt 'em op
        }

        const currentStep = (steps || []).find((s) => s.id === currentStepId);
        if (!currentStep) {
          await supabaseAdmin
            .from('dunning_workflow_runs')
            .update({
              status: 'completed',
              completed_at: nowIso(),
              completion_reason: 'step_missing',
              updated_at: nowIso(),
            })
            .eq('id', run.id);
          await supabaseAdmin.from('dunning_log').insert({
            run_id: run.id,
            step_id: currentStepId,
            event_type: 'completed',
            payload: { reason: 'step_missing' },
          });
          // #798 — Ook step_missing is een completion; reset Joost-tellers.
          try { await resetJoostCountersForCustomer(run.customer_id); }
          catch (e) { console.warn('[dunning-engine] joost-counter-reset fail-soft (step_missing):', run.customer_id, e?.message || e); }
          runAdvanced = true;
          break;
        }

        const nextStep = (steps || []).find((s) => s.step_order > currentStep.step_order) || null;

        // ── Vervaldatum- + tier-guard voor SEND-stappen ───────────────────
        // (a) HARDE POORT: oudste openstaande factuur moet echt te laat zijn
        //     (due_date + grace < vandaag, Europe/Amsterdam).
        // (b) LADDER: elke send-stap heeft een drempel in ECHTE dagen na de
        //     vervaldatum (app_settings.dunning_ladder). Vóór deze fix
        //     bepaalde alleen de stap-pointer + wait-stappen wanneer een
        //     template vertrok — daardoor kon 'aanmaning_dag14' bij 0 dagen
        //     te laat de deur uit ("staat inmiddels 0 dagen open"). Let op:
        //     het getal IN de templatenaam is NIET de drempel; de ladder is.
        // In beide gevallen: geen pointer-mutatie, alleen next_action_at
        // vooruit naar de dag waarop het WEL mag. De run blijft dus intact
        // en pakt vanzelf door zodra de datum bereikt is.
        if (isSendStep(currentStep.step_type)) {
          const dueIso = agg?.oldest_due_iso || null;
          const signed = daysOverdueSigned(dueIso, todayIso);

          if (!isOverdue(dueIso, todayIso, graceDays)) {
            // Zonder due_date valt er niets te berekenen — dan een dag
            // vooruit zodat we niet elk uur dezelfde regel loggen.
            const resumeAt = earliestSendIso(dueIso, graceDays + 1)
              || new Date(Date.now() + 86400000).toISOString();
            await supabaseAdmin
              .from('dunning_workflow_runs')
              .update({ next_action_at: resumeAt, updated_at: nowIso() })
              .eq('id', run.id);
            await supabaseAdmin.from('dunning_log').insert({
              run_id: run.id,
              step_id: currentStep.id,
              event_type: 'send_skipped_not_overdue',
              payload: {
                step_type:          currentStep.step_type,
                oldest_due_date:    dueIso,
                days_overdue:       signed,   // ONGECLAMPT: negatief = nog niet vervallen
                grace_days:         graceDays,
                today_amsterdam:    todayIso,
                next_action_at:     resumeAt,
                reason:             'factuur nog niet vervallen',
              },
            });
            runAdvanced = true;
            break;
          }

          const stepTpl  = tplById.get(currentStep?.config?.template_id) || null;
          const tierDays = resolveStepTierDays(currentStep, stepTpl, ladder);
          if (tierDays != null && signed != null && signed < tierDays) {
            const resumeAt = earliestSendIso(dueIso, tierDays)
              || new Date(Date.now() + 86400000).toISOString();
            await supabaseAdmin
              .from('dunning_workflow_runs')
              .update({ next_action_at: resumeAt, updated_at: nowIso() })
              .eq('id', run.id);
            await supabaseAdmin.from('dunning_log').insert({
              run_id: run.id,
              step_id: currentStep.id,
              event_type: 'send_postponed_tier_not_reached',
              payload: {
                step_type:       currentStep.step_type,
                template_name:   stepTpl?.meta_template_name || stepTpl?.name || null,
                ladder_label:    ladderLabel(stepTpl?.meta_template_name || stepTpl?.name, ladder),
                tier_min_days:   tierDays,
                days_overdue:    signed,
                oldest_due_date: dueIso,
                today_amsterdam: todayIso,
                next_action_at:  resumeAt,
                reason:          'ladder-sport nog niet bereikt',
              },
            });
            runAdvanced = true;
            break;
          }
        }

        // ── DAGCAP-guard: per klant PER KANAAL hoogstens N per kalenderdag ──
        // Staat NA de ladder-guard (die weet of deze stap überhaupt mag) en
        // VÓÓR de kantooruren-guard. Bij bereikte cap: pointer blijft staan,
        // next_action_at naar het eerstvolgende verzendslot op een latere dag.
        // De e-mail van dezelfde ronde heeft zijn eigen teller en gaat dus
        // gewoon mee met de WhatsApp.
        if (isSendStep(currentStep.step_type)) {
          const chan = channelOfStepType(currentStep.step_type);
          const used = (sendsToday.get(run.customer_id) || {})[chan] || 0;
          const cap  = maxSendsPerDay[chan];
          if (chan && Number.isFinite(cap) && used >= cap) {
            const resumeAt = nextSendSlotIso(new Date(), officeHoursCfg, 1);
            await supabaseAdmin
              .from('dunning_workflow_runs')
              .update({ next_action_at: resumeAt, updated_at: nowIso() })
              .eq('id', run.id);
            await supabaseAdmin.from('dunning_log').insert({
              run_id: run.id,
              step_id: currentStep.id,
              event_type: 'send_skipped_daily_cap',
              payload: {
                step_type:       currentStep.step_type,
                channel:         chan,
                sends_today:     used,
                max_per_day:     cap,
                caps:            maxSendsPerDay,
                today_amsterdam: todayIso,
                next_action_at:  resumeAt,
                reason:          `dagcap ${chan} bereikt voor deze klant`,
              },
            });
            runAdvanced = true;
            break;
          }
        }

        // ── Kantooruren-guard voor SEND-stappen (email/whatsapp) ──────────
        // Buiten venster: NIET uitvoeren, NIET pointer doorschuiven, NIET
        // next_action_at muteren → volgende engine-tick (elk uur) pikt de
        // run opnieuw op en probeert opnieuw. Effect: geen nacht-sends,
        // wachttijd tot venster-open <60 min. Wait/task/stop/resume worden
        // niet gegate (die zijn geen bericht naar de klant).
        //
        // Log-regel per geblokkeerde run/tick zodat je in de audit ziet dat
        // de guard vuurde en welk venster toen gold. Bij typisch 20 actieve
        // runs × 12 nacht-uren = ~240 log-regels/nacht — auditable maar
        // niet exorbitant.
        if (isSendStep(currentStep.step_type) && !isWithinOfficeHours(new Date(), officeHoursCfg)) {
          try {
            await supabaseAdmin.from('dunning_log').insert({
              run_id:     run.id,
              step_id:    currentStep.id,
              event_type: 'send_skipped_office_hours',
              payload: {
                step_type:      currentStep.step_type,
                office_hours:   officeHoursDebug,
                will_retry_at:  'next_hourly_tick_within_office_hours',
                checked_at:     nowIso(),
              },
            });
          } catch (e) {
            console.warn('[dunning-engine] office-hours skip-log fail-soft:', run.id, e?.message || e);
          }
          // Break binnenlus zonder next_action_at te muteren. Pointer + status
          // blijven onaangeraakt zodat volgende tick het opnieuw probeert.
          break;
        }

        // ── Tick-plafond + 429-rem (alleen send-stappen) ─────────────────
        // Zelfde gedrag als de kantooruren-guard: niets muteren, volgende
        // tick probeert opnieuw. Geen logregel per run (zou per uur tientallen
        // regels geven); de engine-samenvatting telt het.
        if (isSendStep(currentStep.step_type)) {
          const chan = channelOfStepType(currentStep.step_type);
          if ((chan === 'whatsapp' && (waGeremd || !waPastInBudget()))
              || (chan && Number.isFinite(maxPerTick[chan]) && tickSends[chan] >= maxPerTick[chan])) {
            tickUitgesteld++;
            break;
          }
        }

        // ── Al verstuurd? (idempotentie per run+stap) ────────────────────
        // De e-mail van een ronde kan al mee zijn gegaan toen de WhatsApp
        // ervoor faalde. Komt de WhatsApp later alsnog door, dan schuift de
        // pointer naar die e-mail — die mag dan NIET een tweede keer weg.
        let alVerstuurd = false;
        if (isSendStep(currentStep.step_type)) {
          try {
            alVerstuurd = await isAlVerstuurd(supabaseAdmin, run.id, currentStep);
          } catch (e) {
            console.warn('[dunning-engine] al-verstuurd-check faalt, stap deze tick overgeslagen:', run.id, e?.message || e);
            break;
          }
        }

        // Execute step.
        const execArgs = { supabaseAdmin, run, step: currentStep, customer, openInvoices };
        let stepResult;
        if (alVerstuurd) {
          stepResult = {
            status: 'ok',
            log_event: 'send_skipped_already_sent',
            log_payload: { step_type: currentStep.step_type, reason: 'deze stap van de run is al verstuurd' },
          };
        } else switch (currentStep.step_type) {
          case 'email':
            stepResult = await executeEmailStep(execArgs);
            break;
          case 'whatsapp':
            stepResult = await waRem.verstuur(() => executeWhatsappStep(execArgs));
            break;
          case 'wait':
            stepResult = await executeWaitStep(execArgs);
            break;
          case 'task':
            stepResult = await executeTaskStep(execArgs);
            break;
          case 'resume_dunning':
            stepResult = await executeResumeDunningStep(execArgs);
            break;
          case 'stop':
            stepResult = { status: 'ok', log_event: 'stop_step', log_payload: {} };
            break;
          default:
            stepResult = {
              status: 'failed',
              log_event: 'unknown_step_type',
              log_payload: { step_type: currentStep.step_type },
            };
        }

        // Log resultaat (1 regel per uitgevoerde stap). Voor SUCCESS-events
        // is dit de canonical send-log. Voor FAILED-events schrijven we óók
        // deze base-log (achterwaarts-compat: bestaande dashboards + queries
        // filteren nog op event_type='whatsapp_send_failed'), en daarnaast
        // hieronder een 2e log-regel 'step_failed_retry' / 'step_failed_final'
        // met attempt-count + reden voor het nieuwe retry-pad.
        // 429 die ook na de herkansing blijft = AFREMMEN, geen fout van de
        // klant: eigen event, run ongemoeid (geen poging geteld, pointer en
        // next_action_at blijven), en ook de e-mail van deze ronde wacht —
        // die volgt zodra de WhatsApp het volgende uur wel door is.
        const afgeremd = currentStep.step_type === 'whatsapp' && stepResult?.status === 'failed'
          && (stepResult.afgeremd === true || isRateLimitFout(stepResult));
        await supabaseAdmin.from('dunning_log').insert({
          run_id: run.id,
          step_id: currentStep.id,
          event_type: afgeremd ? 'whatsapp_rate_limited' : stepResult.log_event,
          payload: afgeremd
            ? { ...(stepResult.log_payload || {}), oorspronkelijk_event: stepResult.log_event, telt_niet_als_poging: true }
            : (stepResult.log_payload || {}),
        });
        stepsExecuted++;
        if (afgeremd) {
          waGeremd = true;
          waAfgeremd++;
          tickUitgesteld++;
          break;   // volgende tick opnieuw, zonder retry-teller
        }
        runAdvanced = true;

        // ── Retry + escalatie op stepResult.status === 'failed' ──
        // Bij een gefaalde send: NIET doorschuiven naar de volgende step
        // (klant miste anders die aanmaning stil). In plaats daarvan:
        // 1e-2e fail  → retry over 24u op DEZELFDE step
        // 3e fail     → needs_attention=true, engine skipt tot mens ingrijpt
        // Zie evaluateStepFailure voor de exacte regels + tests in
        // tests/dunning-step-failure-handler.test.js.
        if (stepResult?.status === 'failed') {
          const decision = evaluateStepFailure({
            currentCount: run.step_failure_count,
            stepResult,
            nowIso: nowIso(),
          });
          await supabaseAdmin
            .from('dunning_workflow_runs')
            .update(decision.update)
            .eq('id', run.id);
          await supabaseAdmin.from('dunning_log').insert({
            run_id:     run.id,
            step_id:    currentStep.id,
            event_type: decision.log_event,
            payload:    decision.log_payload,
          });
          if (decision.action === 'escalate') {
            console.warn('[dunning-engine] step_failed_final — needs_attention', {
              run_id: run.id, customer_id: run.customer_id, step_id: currentStep.id,
              reason: decision.log_payload.reason,
            });
          }

          // ── De rest van dezelfde ronde (e-mail) gaat WEL ──────────────
          // Pointer blijft op de gefaalde WhatsApp (retry/escalatie zoals
          // altijd); de e-mail die erop volgt gaat nu mee, met dezelfde
          // poorten: ladder, dagcap, tick-plafond, al-verstuurd.
          for (const volg of restVanRonde(steps, currentStep)) {
            const vChan = channelOfStepType(volg.step_type);
            try {
              if (!vChan) break;
              const vTier = resolveStepTierDays(volg, tplById.get(volg?.config?.template_id) || null, ladder);
              const vSigned = daysOverdueSigned(agg?.oldest_due_iso || null, todayIso);
              if (vTier != null && vSigned != null && vSigned < vTier) break;
              const vUsed = (sendsToday.get(run.customer_id) || {})[vChan] || 0;
              if (Number.isFinite(maxSendsPerDay[vChan]) && vUsed >= maxSendsPerDay[vChan]) break;
              if (Number.isFinite(maxPerTick[vChan]) && tickSends[vChan] >= maxPerTick[vChan]) { tickUitgesteld++; break; }
              if (await isAlVerstuurd(supabaseAdmin, run.id, volg)) continue;
              const vArgs = { supabaseAdmin, run, step: volg, customer, openInvoices };
              if (vChan === 'whatsapp' && (waGeremd || !waPastInBudget())) { tickUitgesteld++; break; }
              const vRes = vChan === 'email'
                ? await executeEmailStep(vArgs)
                : await waRem.verstuur(() => executeWhatsappStep(vArgs));
              const vAfgeremd = vChan === 'whatsapp' && vRes?.status === 'failed'
                && (vRes.afgeremd === true || isRateLimitFout(vRes));
              await supabaseAdmin.from('dunning_log').insert({
                run_id: run.id,
                step_id: volg.id,
                event_type: vAfgeremd ? 'whatsapp_rate_limited' : vRes.log_event,
                payload: {
                  ...(vRes.log_payload || {}), na_mislukte_stap: currentStep.id,
                  ...(vAfgeremd ? { oorspronkelijk_event: vRes.log_event, telt_niet_als_poging: true } : {}),
                },
              });
              if (vAfgeremd) { waGeremd = true; waAfgeremd++; tickUitgesteld++; break; }
              if (isAanmaningSendSuccess(vRes)) {
                tickSends[vChan] += 1;
                const cur = sendsToday.get(run.customer_id) || { whatsapp: 0, email: 0 };
                cur[vChan] += 1;
                sendsToday.set(run.customer_id, cur);
                try {
                  const { isAutoEnabled, ensurePipelineCustomer, setStage } = await import('./dunning-pipeline.js');
                  if (await isAutoEnabled('on_bulk_sent_to_aangemaand')) {
                    await ensurePipelineCustomer(run.customer_id);
                    await setStage(run.customer_id, 'aangemaand', 'engine_sent', 'auto:engine', { onlyIfFrom: 'nieuw' });
                  }
                } catch (e) {
                  console.warn('[dunning-engine] stage-hook (rest van ronde) fail-soft:', run.customer_id, e?.message || e);
                }
              }
            } catch (e) {
              console.warn('[dunning-engine] rest-van-ronde fail-soft:', run.id, volg.id, e?.message || e);
              break;
            }
          }
          break;   // stop binnenlus voor deze run; volgende cron pikt op (retry) of mens moet ingrijpen (escalate)
        }

        // ── Auto-clear needs_attention/step_failure_count na een succesvolle send ──
        // Als de run VÓÓR deze iteratie op needs_attention stond of nog
        // step_failure_count > 0 had, betekent een succesvolle stap dat het
        // onderliggende probleem opgelost is (bv. mens fixte template). Reset
        // + log 'needs_attention_resolved' met eerdere faalreden — spoor
        // blijft compleet voor audit, geen stille recovery.
        try {
          const recovery = evaluateSuccessAfterFailure({ run });
          if (recovery.should_clear) {
            await supabaseAdmin
              .from('dunning_workflow_runs')
              .update({ ...recovery.update_patch, updated_at: nowIso() })
              .eq('id', run.id);
            if (recovery.log_event) {
              await supabaseAdmin.from('dunning_log').insert({
                run_id:     run.id,
                step_id:    currentStep.id,
                event_type: recovery.log_event,
                payload:    recovery.log_payload,
              });
            }
            // Bijwerken van in-memory run zodat downstream-code (bv. pipeline-hook)
            // niet de stale waardes ziet.
            run.needs_attention    = false;
            run.step_failure_count = 0;
          }
        } catch (e) {
          console.warn('[dunning-engine] needs_attention auto-clear fail-soft:', run.id, e?.message || e);
        }

        // Pipeline-hook: eerste succesvolle aanmaning-send (email/whatsapp)
        // schuift de stage 'nieuw' → 'aangemaand'. Zelfde trigger-key als
        // bulk-send (on_bulk_sent_to_aangemaand — één toggle, consistent
        // gedrag voor beide send-paden). onlyIfFrom:'nieuw' maakt vervolg-
        // sends binnen dezelfde run no-op én voorkomt dat 'in_gesprek'/
        // 'opgelost' teruggezet worden. Fail-soft: stage-update mag de
        // engine niet omvallen.
        // Dagcap-teller bijwerken zodra er echt een bericht de deur uit is.
        // Alleen bij status 'ok' — een 'skipped' send (geen telefoonnummer,
        // template-fout) verbruikt geen cap.
        if (isAanmaningSendSuccess(stepResult)) {
          const chan = channelOfStepType(currentStep.step_type);
          if (chan) {
            const cur = sendsToday.get(run.customer_id) || { whatsapp: 0, email: 0 };
            cur[chan] += 1;
            sendsToday.set(run.customer_id, cur);
            tickSends[chan] += 1;
          }
        }

        if (isAanmaningSendSuccess(stepResult)) {
          try {
            const { isAutoEnabled, ensurePipelineCustomer, setStage } = await import('./dunning-pipeline.js');
            if (await isAutoEnabled('on_bulk_sent_to_aangemaand')) {
              await ensurePipelineCustomer(run.customer_id);
              await setStage(run.customer_id, 'aangemaand', 'engine_sent', 'auto:engine', { onlyIfFrom: 'nieuw' });
            }
          } catch (e) {
            console.warn('[dunning-engine] stage-hook engine_sent fail-soft:', run.customer_id, e?.message || e);
          }
        }

        // ── Auto-genereer de WIK-brief bij de dag-21-WhatsApp (step 12) ──────
        // Wanneer de daarvoor aangewezen WhatsApp-stap (config.auto_generate_brief
        // = true) succesvol is verzonden, zetten we EXACT dezelfde brief als de
        // handmatige knop klaar in de brieven-tab (status 'aangemaakt') — via de
        // gedeelde generator-core, met run_id als cyclus-sleutel. Dynamische
        // import zodat pdfkit niet in de engine-hot-path laadt. Volledig
        // FAIL-SOFT: een fout hier mag de dunning-run NOOIT breken.
        if (shouldAutoGenerateBrief(currentStep, stepResult)) {
          try {
            // Dedup: bestaat er al een brief voor deze run (cyclus)? → skip.
            const { data: bestaand } = await supabaseAdmin
              .from('dunning_briefs')
              .select('id')
              .eq('run_id', run.id)
              .limit(1)
              .maybeSingle();
            if (bestaand) {
              await supabaseAdmin.from('dunning_log').insert({
                run_id: run.id, step_id: currentStep.id,
                event_type: 'brief_auto_skipped_exists',
                payload: { brief_id: bestaand.id },
              });
            } else {
              const { generatePreBriefForCustomer } = await import('./incasso-pre-brief-core.js');
              const briefRes = await generatePreBriefForCustomer({
                customerId: run.customer_id,
                runId: run.id,
                stepId: currentStep.id,
                generatedByUserId: null, // systeem (cron) — geen ingelogde manager
              });
              if (briefRes.ok) {
                // Core logt zelf 'incasso_pre_brief_sent' (met run_id + auto_generated:true).
                console.log('[dunning-engine] WIK-brief auto-gegenereerd', {
                  run_id: run.id, customer_id: run.customer_id, brief_id: briefRes.brief_id,
                });
              } else if (briefRes.code === 'ADDRESS_INCOMPLETE') {
                // Adres-gap: NIET breken. Zichtbaar maken zodat het team 't adres aanvult.
                await supabaseAdmin.from('dunning_log').insert({
                  run_id: run.id, step_id: currentStep.id,
                  event_type: 'brief_auto_skipped_no_address',
                  payload: { missing_fields: briefRes.missing || [] },
                });
              } else if (briefRes.code === 'DUPLICATE_RUN_BRIEF') {
                await supabaseAdmin.from('dunning_log').insert({
                  run_id: run.id, step_id: currentStep.id,
                  event_type: 'brief_auto_skipped_exists',
                  payload: { reason: 'unique_race' },
                });
              } else {
                await supabaseAdmin.from('dunning_log').insert({
                  run_id: run.id, step_id: currentStep.id,
                  event_type: 'brief_auto_generate_failed',
                  payload: { code: briefRes.code || 'unknown', error: briefRes.error || null },
                });
              }
            }
          } catch (e) {
            console.warn('[dunning-engine] auto-brief hook fail-soft:', run.customer_id, e?.message || e);
          }
        }

        // Advance pointer (semantiek ongewijzigd; nu geïntegreerd in de lus).
        const update = { updated_at: nowIso() };
        let breakLoop = false;
        if (currentStep.step_type === 'wait') {
          const days = Number(currentStep?.config?.days) || 0;
          const nextMs = Date.now() + days * 86400000;
          // De LADDER is leidend voor het moment van de volgende send-stap,
          // niet het aantal wachtdagen: die telt vanaf het vorige bericht en
          // schuift daardoor mee met elke vertraging (kantooruren, retry,
          // pauze). Staat de volgende send-stap op de ladder, dan mikken we
          // op ZIJN dag na de vervaldatum. Ligt die dag al in het verleden →
          // nu (de ladder-guard hierboven laat 'm dan door). Zonder
          // ladder-sport blijft het oude wachtdagen-gedrag intact.
          const nextSendStep = (steps || []).find(
            (st) => st.step_order > currentStep.step_order && isSendStep(st.step_type)
          ) || null;
          const nextTier = nextSendStep
            ? resolveStepTierDays(nextSendStep, tplById.get(nextSendStep?.config?.template_id) || null, ladder)
            : null;
          const ladderIso = (nextTier != null)
            ? earliestSendIso(agg?.oldest_due_iso || null, nextTier)
            : null;
          // KLEM: na een wait mag next_action_at nooit in het VERLEDEN landen.
          // Zonder klem pikt de eerstvolgende uurlijkse tick de run meteen weer
          // op en loopt een achterstallige klant de hele ladder in één ochtend
          // af — de regressie die de ladder-wijziging introduceerde.
          //
          // Maar de klem geldt alleen voor een doeldag die ECHT vóór vandaag
          // ligt. Valt de ladderdag op VANDAAG, dan mag het bericht vandaag nog
          // weg: `earliestSendIso()` levert UTC-middernacht van die dag, dus
          // dat tijdstip ligt bijna altijd achter ons terwijl de dag zelf klopt.
          // Doorschuiven naar morgen liet ronde 3 en ronde 5 telkens een dag te
          // laat vertrekken (dag 15 i.p.v. 14, dag 31 i.p.v. 30).
          //
          // Dat is veilig: de rem tegen een inhaalgolf is de per-kanaal dagcap
          // (1 WhatsApp + 1 e-mail per klant per kalenderdag), niet deze klem.
          // Staan er tien ladderdagen tegelijk open, dan gaat er per kanaal nog
          // steeds maar één bericht per dag uit.
          const targetMs = ladderIso ? Date.parse(ladderIso) : nextMs;
          const nu       = Date.now();
          if (!Number.isFinite(targetMs)) {
            update.next_action_at = nextSendSlotIso(new Date(), officeHoursCfg, 1);
          } else if (targetMs > nu) {
            update.next_action_at = new Date(targetMs).toISOString();
          } else if (todayIsoInTz(new Date(targetMs)) === todayIso) {
            update.next_action_at = nowIso();          // vandaag nog, binnen het venster
          } else {
            update.next_action_at = nextSendSlotIso(new Date(), officeHoursCfg, 1);
          }
          update.current_step_id = nextStep ? nextStep.id : null;
          if (!nextStep) {
            update.status = 'completed';
            update.completed_at = nowIso();
            update.completion_reason = 'no_more_steps';
          }
          breakLoop = true;   // WAIT stopt de binnenlus — kern van deze PR.
        } else if (currentStep.step_type === 'stop') {
          update.status = 'completed';
          update.completed_at = nowIso();
          update.completion_reason = 'stop_step';
          breakLoop = true;
        } else {
          update.next_action_at = nowIso();
          update.current_step_id = nextStep ? nextStep.id : null;
          if (!nextStep) {
            update.status = 'completed';
            update.completed_at = nowIso();
            update.completion_reason = 'no_more_steps';
            breakLoop = true;
          }
        }

        await supabaseAdmin
          .from('dunning_workflow_runs')
          .update(update)
          .eq('id', run.id);

        // #798 — Als deze step-advance de run heeft afgesloten (no_more_steps
        // of stop_step), reset Joost-tellers alsnog.
        if (update.status === 'completed') {
          try { await resetJoostCountersForCustomer(run.customer_id); }
          catch (e) { console.warn('[dunning-engine] joost-counter-reset fail-soft (' + (update.completion_reason || 'step_advance') + '):', run.customer_id, e?.message || e); }
        }

        if (breakLoop) break;

        // Volgende iteratie: schuif pointer door.
        currentStepId = nextStep ? nextStep.id : null;
        if (!currentStepId) break;
      }

      // Cap-warning: workflow zonder wait/stop zou anders oneindig lopen.
      // next_action_at staat op nu (via de laatste update), dus volgende
      // invocatie hervat de run vanzelf.
      if (stepsExecuted >= MAX_STEPS_PER_RUN) {
        console.warn('[dunning-engine] MAX_STEPS_PER_RUN cap bereikt voor run', run.id, '— volgende invocatie hervat.');
        errors.push({
          phase: 'advance',
          run_id: run.id,
          customer_id: run.customer_id,
          error: 'MAX_STEPS_PER_RUN cap (' + MAX_STEPS_PER_RUN + ') bereikt binnen 1 invocatie',
        });
      }

      if (runAdvanced) advanced++;
    } catch (e) {
      errors.push({
        phase: 'advance',
        run_id: run.id,
        customer_id: run.customer_id,
        error: e?.message || String(e),
      });
      console.error('[dunning-engine] advance failed', run.id, e?.message);
    }
  }

  const remStand = waRem.stand();
  if (tickUitgesteld > 0 || waGeremd || remStand.rate_limits > 0) {
    const spreiding = {
      verstuurd_deze_tick: tickSends, plafond: maxPerTick, uitgesteld: tickUitgesteld,
      wa_geremd_na_429: waGeremd, wa_afgeremd: waAfgeremd, wa_rem: remStand,
    };
    console.log('[dunning-engine] spreiding:', JSON.stringify(spreiding));
    // Spoor om de echte limiet van het klantnummer te meten (1 regel per tick).
    try {
      await supabaseAdmin.from('dunning_log').insert({
        run_id: null, step_id: null, event_type: 'engine_spreiding', payload: spreiding,
      });
    } catch (e) {
      console.warn('[dunning-engine] spreiding-log fail-soft:', e?.message || e);
    }
  }

  return advanced;
}

async function fetchCustomerOnly(customerId) {
  const { data, error } = await supabaseAdmin
    .from('customers')
    .select('id, first_name, last_name, company_name, is_company, email, archived_at, anonymized_at')
    .eq('id', customerId)
    .maybeSingle();
  if (error) {
    console.error('[dunning-engine] customer fetch failed', customerId, error.message);
    return null;
  }
  return data;
}

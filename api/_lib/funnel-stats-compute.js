// api/_lib/funnel-stats-compute.js
//
// Pure aggregatie voor het funnel-dashboard (Leadsonderhoud → Funnels).
// Geen DB, geen IO: de endpoint (api/funnel-stats.js) leest de rijen en geeft
// ze hier door. Daardoor volledig unit-testbaar.
//
// Bron: public.funnel_events (first-party tracking vanaf dfo-website). Contract:
//   session_id uuid, variant text, event_type text, stap_nr smallint|null,
//   vraag_id text|null, quiz_versie text|null, ts timestamptz, lead_id uuid|null.
//
// ── Fase-telling: BEREIK, niet strikt-sequentieel ─────────────────────────
// Een sessie telt voor een fase als die sessie dat event in de periode heeft,
// ongeacht of de eerdere fases ook gelogd zijn. Redenen:
//   * het landing-event kan wegvallen (adblocker die pas later laadt, pagina
//     vanuit cache, sessie begon vóór de periode-grens);
//   * een bezoeker kan halverwege terugkomen in een nieuwe tab (nieuwe sessie
//     die direct bij formulier_start begint).
// Strikt tellen zou die echte conversies stilletjes weggooien. Gevolg: een
// conversie_vorige boven 100% is mogelijk en betekent "meer sessies bereikten
// deze fase dan er in de vorige gelogd werden" — een signaal over de tracking,
// geen rekenfout.
//
// ── Afhaken per vraag ───────────────────────────────────────────────────────
// Per quiz_versie apart (versies NOOIT mengen: vraag 3 in v1 is niet vraag 3
// in v2). Voor stap n: gezien = sessies met vraag_getoond stap n (deze versie);
// door = daarvan de sessies die stap n+1 (zelfde versie) zagen óf een lead
// indienden; afgehaakt = gezien − door.

import { nlDateString } from './nl-period.js';
import { bouwGedrag, voegTijdToe, GEDRAG_LEES_TYPES } from './funnel-gedrag-compute.js';
import { isTrainingBron, trainingLabel } from './training-bron.js';

export const FUNNEL_VARIANTEN = Object.freeze([
  'kennismakingscursus-v1',
  'kennismakingscursus-v2',
  'kennismakingscursus-v3',
  'kennismakingscursus-v4',
  'kennismakingscursus-v5',
  'kennismakingscursus-v6',
  // 2026-10-18: twee nieuwe funnels met eigen design (v7 lange verkooppagina, v8 modern).
  'kennismakingscursus-v7',
  'kennismakingscursus-v8',
  // 2026-10-22: mini-cursus A/B via /go/mini-cursus (v9 = A prijs-flip, v10 = B afrekenscherm + scarcity).
  'kennismakingscursus-v9',
  'kennismakingscursus-v10',
  '7-daagse-v1',
  '7-daagse-v2',
  '7-daagse-v3',
  '7-daagse-v4',
  // 2026-10-21: nieuw 7-daagse-aanbod (trade), Flow C. v5 licht, v6 donker.
  '7-daagse-v5',
  '7-daagse-v6',
  // 2026-10-09: gratis webinar (elke maandag 19:00) — A = formulier in beeld, B = belofte + knop.
  'webinar-v1',
  'webinar-v2',
  // 2026-11-03: nieuwe webinar-funnels via /go/webinar-3-4 (donker vs blauw).
  'webinar-3',
  'webinar-4',
  // 2026-10-19: The Lab (gratis tradingsimulator, 7 dagen) en de Strategie-scan —
  // twee aparte funnels met hun eigen flow (geen quiz, geen A/B/C-boekflow).
  'the-lab-v1',
  'the-lab-v2',
  'strategiescan-v1',
  // 2026-10-20: dezelfde twee flows als vaste sitepagina (/the-lab, /strategie-scan),
  // met een eigen variant zodat site en advertenties apart te zien zijn.
  'the-lab-site',
  'strategiescan-site',
  // 2026-10-19: Flow D (/strategiesessie) — opt-in gratis cursus → direct de
  // strategiesessie boeken (opstartsessie-submission met booking_source = variant).
  'strategiesessie-v1',
  // 2026-10-23: de events-funnels (/event-1 donker, /event-2 licht, /event-forex-1).
  'event-1',
  'event-2',
  'event-forex-1',
  // 2026-11-02: A/B-paar via /go/event-3-4 — /event-3 donker ("vaardigheid"), /event-4 licht ("meekijken").
  'event-3',
  'event-4',
  // 2026-11-17: 3-weg-test via /go/event-5-6-7 — /event-5 "direct" (donker, formulier bovenaan),
  // /event-6 "uitnodiging" (licht, ticket), /event-7 "roadmap" (donker, tijdlijn).
  'event-5',
  'event-6',
  'event-7',
  // 2026-12-28: vaste-masterclass-funnels /event-8 (donker, "Leer de markten begrijpen")
  // en /event-9 (licht, "Aan tafel in Gent").
  'event-8',
  'event-9',
]);

export const VARIANT_INFO = Object.freeze({
  'kennismakingscursus-v1': { label: 'Mini-cursus (v1)', groep: 'kmc' },
  'kennismakingscursus-v2': { label: 'Mini-cursus (v2)', groep: 'kmc' },
  'kennismakingscursus-v3': { label: 'Mini-cursus (v3)', groep: 'kmc' },
  'kennismakingscursus-v4': { label: 'Mini-cursus (v4)', groep: 'kmc' },
  // 2026-10-07: nieuwe varianten volgens de goedgekeurde prototypes (A = formulier
  // meteen in beeld, B = belofte + beeld + knop, formulier lager).
  'kennismakingscursus-v5': { label: 'Mini-cursus (v5 · A)', groep: 'kmc' },
  'kennismakingscursus-v6': { label: 'Mini-cursus (v6 · B)', groep: 'kmc' },
  'kennismakingscursus-v7': { label: 'Mini-cursus (v7)', groep: 'kmc' },
  'kennismakingscursus-v8': { label: 'Mini-cursus (v8)', groep: 'kmc' },
  'kennismakingscursus-v9': { label: 'Mini-cursus (v9 · A)', groep: 'kmc' },
  'kennismakingscursus-v10': { label: 'Mini-cursus (v10 · B)', groep: 'kmc' },
  '7-daagse-v1':            { label: '7-daagse (v1)',    groep: '7-daagse' },
  '7-daagse-v2':            { label: '7-daagse (v2)',    groep: '7-daagse' },
  '7-daagse-v3':            { label: '7-daagse (v3 · A)', groep: '7-daagse' },
  '7-daagse-v4':            { label: '7-daagse (v4 · B)', groep: '7-daagse' },
  '7-daagse-v5':            { label: '7-daagse v5 (trade)', groep: '7-daagse' },
  '7-daagse-v6':            { label: '7-daagse v6 (trade)', groep: '7-daagse' },
  'webinar-v1':             { label: 'Webinar (v1 · A)', groep: 'webinar' },
  'webinar-v2':             { label: 'Webinar (v2 · B)', groep: 'webinar' },
  'webinar-3':              { label: 'Webinar · webinar-3 (donker)', groep: 'webinar' },
  'webinar-4':              { label: 'Webinar · webinar-4 (blauw)', groep: 'webinar' },
  'the-lab-v1':             { label: 'The Lab (v1 · A)', groep: 'the-lab' },
  'the-lab-v2':             { label: 'The Lab (v2 · B)', groep: 'the-lab' },
  'strategiescan-v1':       { label: 'Strategie-scan (v1)', groep: 'strategiescan' },
  'the-lab-site':           { label: 'The Lab (website)', groep: 'the-lab' },
  'strategiescan-site':     { label: 'Strategie-scan (website)', groep: 'strategiescan' },
  // Flow D: stap 1 is de mini-cursus-opt-in, dus naast Flow A/B/C in de groep kmc.
  'strategiesessie-v1':     { label: 'Mini-cursus (Flow D · strategiesessie)', groep: 'kmc' },
  'event-1':                { label: 'Event · event-1 (donker)', groep: 'events' },
  'event-2':                { label: 'Event · event-2 (licht)', groep: 'events' },
  'event-forex-1':          { label: 'Event · event-forex-1', groep: 'events' },
  'event-3':                { label: 'Event · event-3 (donker, vaardigheid)', groep: 'events' },
  'event-4':                { label: 'Event · event-4 (licht, meekijken)', groep: 'events' },
  'event-5':                { label: 'Event · event-5 (donker, direct)', groep: 'events' },
  'event-6':                { label: 'Event · event-6 (licht, uitnodiging)', groep: 'events' },
  'event-7':                { label: 'Event · event-7 (donker, roadmap)', groep: 'events' },
  'event-8':                { label: 'Event · event-8 (donker, markten begrijpen)', groep: 'events' },
  'event-9':                { label: 'Event · event-9 (licht, aan tafel)', groep: 'events' },
});

/**
 * Events-funnels: geen leads-rij en geen opstartsessie. Daarom tellen ze uit
 * hun eigen tabellen (zie aggregeerFunnelStats):
 *   Leads / Toegang = event_kwalificatie_submissions met bron = variant
 *                     (uniek op e-mail; toegelaten wint van afgewezen);
 *   Geboekt         = event_attendees met source = variant (uniek op e-mail).
 */
export const EVENT_VARIANTEN = Object.freeze(['event-1', 'event-2', 'event-forex-1', 'event-3', 'event-4', 'event-5', 'event-6', 'event-7', 'event-8', 'event-9']);
const EVENT_FUNNEL_SET = new Set(EVENT_VARIANTEN);

/**
 * Funnels waarvan de afspraak NIET via een opstartsessie-submission met
 * booking_source = variant loopt, maar onder een eigen agendabron:
 *   The Lab        → de strategiesessie met Dave, geboekt in het LMS (bron 'the-lab');
 *   Strategie-scan → de gratis scan, geboekt op de landingspagina (bron 'strategiescan').
 * "Geboekt" = leads van de variant (in de periode) met zo'n afspraak, op e-mail.
 * Bewust twee verschillende bronnen: een Lab-strategiesessie is GEEN strategie-scan.
 */
export const BOEK_BRON_PER_VARIANT = Object.freeze({
  'the-lab-v1': 'the-lab',
  'the-lab-v2': 'the-lab',
  'strategiescan-v1': 'strategiescan',
  'the-lab-site': 'the-lab',
  'strategiescan-site': 'strategiescan',
});

// Vaste fase-volgorde. `match` bepaalt welk event de fase vult.
export const FUNNEL_FASES = Object.freeze([
  { fase: 'landing',         label: 'Landing',              match: (e) => e.event_type === 'landing' },
  { fase: 'formulier_start', label: 'Formulier gestart',    match: (e) => e.event_type === 'formulier_start' },
  { fase: 'gegevens_ok',     label: 'Gegevens ingevuld',    match: (e) => e.event_type === 'gegevens_ok' },
  { fase: 'quiz_gestart',    label: 'Quiz gestart',         match: (e) => e.event_type === 'vraag_getoond' && Number(e.stap_nr) === 1 },
  { fase: 'lead_ingediend',  label: 'Lead ingediend',       match: (e) => e.event_type === 'lead_ingediend' },
  { fase: 'toegang',         label: 'Toegang',              match: (e) => e.event_type === 'toegang' },
  { fase: 'slot_gekozen',    label: 'Tijdslot gekozen',     match: (e) => e.event_type === 'slot_gekozen' },
  // 'sessie_geboekt' = de Lab-strategiesessie geboekt op de bedankpagina van de
  // Lab-funnels (2026-10-20); telt als dezelfde fase.
  { fase: 'geboekt',         label: 'Geboekt',              match: (e) => e.event_type === 'geboekt' || e.event_type === 'sessie_geboekt' },
]);

// Alle event-types uit het contract. Alleen deze worden meegeteld; de rest
// (typo's, toekomstige types) wordt genegeerd.
export const BEKENDE_EVENT_TYPES = Object.freeze([
  'landing', 'cta_klik', 'formulier_start', 'gegevens_ok', 'vraag_getoond',
  'vraag_beantwoord', 'terug', 'modal_dicht', 'lead_ingediend', 'toegang',
  'geen_toegang', 'video_gestart', 'drie_ja', 'slot_gekozen', 'akkoord',
  'geboekt', 'overgeslagen',
  // Bedankpagina van de Lab-funnels (2026-10-20).
  'bedankt_bekeken', 'sessie_geboekt',
  // Training-cadeau: gratis strategiesessie met Dave (dfo-website #132, 2026-10-23).
  'cadeau_getoond', 'cadeau_klik', 'sessie_ingepland',
]);

// De event-types die de endpoint daadwerkelijk ophaalt (de rest is voor deze
// aggregatie niet nodig — scheelt rijen en dus tijd).
export const BENODIGDE_EVENT_TYPES = Object.freeze([
  'landing', 'formulier_start', 'gegevens_ok', 'vraag_getoond',
  'lead_ingediend', 'toegang', 'slot_gekozen', 'geboekt', 'sessie_geboekt',
]);

const VARIANT_SET = new Set(FUNNEL_VARIANTEN);

// 2026-10-23: de wekelijkse training-drop (variant 'training-<dd-mm-jj>') is een
// PATROON, geen vaste lijst — elke week komt er één bij (api/_lib/training-bron.js).
// Telt als bekende variant zodra hij expliciet gevraagd wordt; de vaste lijst
// hierboven (= de default van /api/funnel-stats) blijft ongewijzigd.
export function isBekendeVariant(v) {
  return VARIANT_SET.has(v) || isTrainingBron(v);
}

/** Label + groep van een variant; training-<dd-mm-jj> → 'Live training dd/mm/jj'. */
export function variantInfo(v) {
  if (VARIANT_INFO[v]) return VARIANT_INFO[v];
  if (isTrainingBron(v)) return { label: trainingLabel(v), groep: 'training' };
  return null;
}
const EVENT_SET = new Set(BEKENDE_EVENT_TYPES);
const TEST_EMAIL_MARKERS = ['test', 'deforexopleiding'];

export function isTestEmail(e) {
  if (!e || typeof e !== 'string') return false;
  const s = e.toLowerCase();
  return TEST_EMAIL_MARKERS.some((m) => s.includes(m));
}

/** Percentage met 1 decimaal; null bij deler 0 (geen deling door nul). */
export function pct(teller, noemer) {
  if (!noemer) return null;
  return Math.round((teller / noemer) * 1000) / 10;
}

function tsMs(v) {
  if (v == null) return NaN;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : NaN;
}

function inPeriode(v, startMs, eindMs) {
  const t = tsMs(v);
  if (!Number.isFinite(t)) return false;
  return t >= startMs && t < eindMs;
}

function leegResultaat(variant) {
  const info = variantInfo(variant) || { label: variant, groep: 'overig' };
  return { variant, label: info.label, groep: info.groep };
}

/** Bouwt de funnel-fases uit een Map<fase, Set<session_id>>. */
export function bouwFunnel(sessiesPerFase) {
  const out = [];
  let vorige = null;
  let landing = null;
  for (const f of FUNNEL_FASES) {
    const n = (sessiesPerFase.get(f.fase) || new Set()).size;
    if (landing === null) landing = n;
    out.push({
      fase: f.fase,
      label: f.label,
      sessions: n,
      conversie_vorige: vorige === null ? null : pct(n, vorige),
      conversie_landing: pct(n, landing),
    });
    vorige = n;
  }
  return out;
}

/**
 * Afhaken per vraag voor één variant. `events` zijn al gefilterd op variant
 * en periode. Retourneert per quiz_versie een blok.
 */
export function bouwAfhakenPerVraag(events) {
  // versie → stap → { sessies:Set, vraagIds: Map<id,count> }
  const perVersie = new Map();
  const leadSessies = new Set();
  for (const e of events) {
    if (e.event_type === 'lead_ingediend' && e.session_id) leadSessies.add(e.session_id);
    if (e.event_type !== 'vraag_getoond' || !e.session_id) continue;
    const stap = Number(e.stap_nr);
    if (!Number.isInteger(stap) || stap < 1) continue;
    const versie = e.quiz_versie == null || e.quiz_versie === '' ? 'onbekend' : String(e.quiz_versie);
    if (!perVersie.has(versie)) perVersie.set(versie, new Map());
    const stappen = perVersie.get(versie);
    if (!stappen.has(stap)) stappen.set(stap, { sessies: new Set(), vraagIds: new Map() });
    const s = stappen.get(stap);
    s.sessies.add(e.session_id);
    if (e.vraag_id) s.vraagIds.set(String(e.vraag_id), (s.vraagIds.get(String(e.vraag_id)) || 0) + 1);
  }

  const blokken = [];
  const versies = [...perVersie.keys()].sort((a, b) => a.localeCompare(b, 'nl', { numeric: true }));
  for (const versie of versies) {
    const stappen = perVersie.get(versie);
    const nummers = [...stappen.keys()].sort((a, b) => a - b);
    const vragen = nummers.map((n) => {
      const s = stappen.get(n);
      const volgende = stappen.get(n + 1);
      let door = 0;
      for (const sid of s.sessies) {
        if ((volgende && volgende.sessies.has(sid)) || leadSessies.has(sid)) door += 1;
      }
      const gezien = s.sessies.size;
      const afgehaakt = gezien - door;
      let vraagId = null, max = 0;
      for (const [id, c] of s.vraagIds) if (c > max) { max = c; vraagId = id; }
      return { stap_nr: n, vraag_id: vraagId, gezien, door, afgehaakt, afhaak_pct: pct(afgehaakt, gezien) };
    });
    const gestart = stappen.get(1) ? stappen.get(1).sessies : new Set();
    let voltooid = 0;
    for (const sid of gestart) if (leadSessies.has(sid)) voltooid += 1;
    blokken.push({
      quiz_versie: versie,
      sessies_gestart: gestart.size,
      voltooid,
      voltooid_pct: pct(voltooid, gestart.size),
      vragen,
    });
  }
  return blokken;
}

/**
 * Hoofd-aggregatie.
 *
 * @param {object} p
 * @param {Array}  p.events     funnel_events-rijen (session_id, variant, event_type, stap_nr, vraag_id, quiz_versie, ts, lead_id)
 * @param {Array}  p.gedragEvents funnel_events-rijen mét meta, event_type in GEDRAG_LEES_TYPES
 *                              (api/_lib/funnel-gedrag-compute.js) — het waarom achter afhaken
 * @param {Array}  p.leads      leads-rijen (id, bron, kwalificatie, email, aangemaakt, afspraak_op)
 * @param {Array}  p.boekingen  opstartsessie_submissions-rijen (booking_source, appointment_id, lead_id, created_at)
 * @param {Array}  [p.afspraken] follow_up_appointments-rijen (booking_source, lead_email) voor BOEK_BRON_PER_VARIANT
 * @param {Array}  [p.eventInzendingen] event_kwalificatie_submissions-rijen (bron, resultaat, email, created_at) voor EVENT_VARIANTEN
 * @param {Array}  [p.eventAanmeldingen] event_attendees-rijen (source, email, created_at, is_test) voor EVENT_VARIANTEN
 * @param {Iterable} p.gekoppeldeLeadIds  lead-ids die in funnel_events voorkomen (dekking)
 * @param {string[]} p.varianten  gevraagde varianten (subset van FUNNEL_VARIANTEN)
 * @param {Date}   p.start       UTC-moment = NL 00:00 van `van`
 * @param {Date}   p.eindExclusief UTC-moment = NL 00:00 van de dag na `tot`
 * @param {boolean} p.trackingActief  false → funnel/afhaken blijven leeg (null)
 */
export function aggregeerFunnelStats({
  events = [], gedragEvents = [], leads = [], boekingen = [], gekoppeldeLeadIds = [],
  varianten = FUNNEL_VARIANTEN, start, eindExclusief, trackingActief = true, afspraken = [],
  eventInzendingen = [], eventAanmeldingen = [],
} = {}) {
  const startMs = start instanceof Date ? start.getTime() : tsMs(start);
  const eindMs = eindExclusief instanceof Date ? eindExclusief.getTime() : tsMs(eindExclusief);
  const gevraagd = (varianten || []).filter(isBekendeVariant);
  const gekoppeld = new Set(gekoppeldeLeadIds || []);

  // Events: alleen bekende variant + bekend type + binnen de NL-periode.
  const eventsPerVariant = new Map(gevraagd.map((v) => [v, []]));
  let genegeerd = 0;
  for (const e of events || []) {
    if (!e || !eventsPerVariant.has(e.variant) || !EVENT_SET.has(e.event_type) || !e.session_id) { genegeerd += 1; continue; }
    if (!inPeriode(e.ts, startMs, eindMs)) { genegeerd += 1; continue; }
    eventsPerVariant.get(e.variant).push(e);
  }
  // Gedragsevents apart (eigen types, mét meta); zelfde variant- en periodefilter.
  const gedragTypes = new Set(GEDRAG_LEES_TYPES);
  const gedragPerVariant = new Map(gevraagd.map((v) => [v, []]));
  for (const e of gedragEvents || []) {
    if (!e || !gedragPerVariant.has(e.variant) || !gedragTypes.has(e.event_type) || !e.session_id) continue;
    if (!inPeriode(e.ts, startMs, eindMs)) continue;
    gedragPerVariant.get(e.variant).push(e);
  }

  const perVariant = {};
  for (const variant of gevraagd) {
    const r = leegResultaat(variant);
    const evs = eventsPerVariant.get(variant);

    if (trackingActief) {
      const sessiesPerFase = new Map();
      const alleSessies = new Set();
      for (const e of evs) {
        alleSessies.add(e.session_id);
        for (const f of FUNNEL_FASES) {
          if (!f.match(e)) continue;
          if (!sessiesPerFase.has(f.fase)) sessiesPerFase.set(f.fase, new Set());
          sessiesPerFase.get(f.fase).add(e.session_id);
        }
      }
      r.sessies_totaal = alleSessies.size;
      r.funnel = bouwFunnel(sessiesPerFase);
      r.afhaken_per_vraag = bouwAfhakenPerVraag(evs);
      r.gedrag = bouwGedrag({ events: evs, gedragEvents: gedragPerVariant.get(variant) });
      voegTijdToe(r.afhaken_per_vraag, r.gedrag.tijd_per_vraag);
    } else {
      r.sessies_totaal = null;
      r.funnel = null;
      r.afhaken_per_vraag = null;
      r.gedrag = null;
    }

    if (EVENT_FUNNEL_SET.has(variant)) {
      r.lead_resultaat = eventLeadResultaat(variant, eventInzendingen, eventAanmeldingen, startMs, eindMs);
      perVariant[variant] = r;
      continue;
    }

    // Lead-resultaat: leads met bron = variant, aangemaakt in de NL-periode.
    const vLeads = (leads || []).filter((l) => l && l.bron === variant && !isTestEmail(l.email)
      && inPeriode(l.aangemaakt, startMs, eindMs));
    let toegang = 0, geenToegang = 0, onbekend = 0, metAfspraak = 0, metSessie = 0;
    for (const l of vLeads) {
      const k = String(l.kwalificatie || '').trim().toLowerCase();
      if (k === 'toegang') toegang += 1;
      else if (k === 'geen toegang' || k === 'geen_toegang') geenToegang += 1;
      else onbekend += 1;
      if (l.afspraak_op) metAfspraak += 1;
      if (l.id && gekoppeld.has(l.id)) metSessie += 1;
    }
    const eigenBron = BOEK_BRON_PER_VARIANT[variant];
    let geboekt;
    if (eigenBron) {
      // Afspraken met de eigen agendabron, op e-mail aan de leads van deze variant.
      const mails = new Set((afspraken || [])
        .filter((a) => a && a.booking_source === eigenBron && a.lead_email)
        .map((a) => String(a.lead_email).toLowerCase()));
      geboekt = vLeads.filter((l) => l.email && mails.has(String(l.email).toLowerCase())).length;
    } else {
      geboekt = (boekingen || []).filter((b) => b && b.booking_source === variant && b.appointment_id
        && inPeriode(b.created_at, startMs, eindMs)).length;
    }
    r.lead_resultaat = {
      leads: vLeads.length,
      toegang,
      geen_toegang: geenToegang,
      kwalificatie_onbekend: onbekend,
      toegang_pct: pct(toegang, vLeads.length),
      geboekt,
      leads_met_afspraak: metAfspraak,
      leads_met_sessie: trackingActief ? metSessie : null,
      dekking_pct: trackingActief ? pct(metSessie, vLeads.length) : null,
    };
    perVariant[variant] = r;
  }

  return { per_variant: perVariant, events_genegeerd: genegeerd };
}

/**
 * Lead-resultaat van een events-funnel (zelfde vorm als bij de andere funnels).
 * Uniek op e-mail: wie de vragenlijst twee keer invult of zich twee keer
 * aanmeldt, telt één keer. Test-adressen tellen niet. "Met sessie" bestaat hier
 * niet (er is geen lead_id om aan een funnelsessie te koppelen) → null.
 */
function eventLeadResultaat(variant, inzendingen, aanmeldingen, startMs, eindMs) {
  const mail = (e) => String(e || '').trim().toLowerCase();
  const uitslag = new Map();   // e-mail → 'toegang' | 'geen_toegang'
  for (const s of inzendingen || []) {
    if (!s || s.bron !== variant || !mail(s.email) || isTestEmail(s.email)) continue;
    if (!inPeriode(s.created_at, startMs, eindMs)) continue;
    const toe = String(s.resultaat || '').toLowerCase() === 'toegelaten';
    if (toe || !uitslag.has(mail(s.email))) uitslag.set(mail(s.email), toe ? 'toegang' : 'geen_toegang');
  }
  const aangemeld = new Set();
  for (const a of aanmeldingen || []) {
    if (!a || a.source !== variant || a.is_test || !mail(a.email) || isTestEmail(a.email)) continue;
    if (!inPeriode(a.created_at, startMs, eindMs)) continue;
    aangemeld.add(mail(a.email));
  }
  const leads = uitslag.size;
  const toegang = [...uitslag.values()].filter((u) => u === 'toegang').length;
  return {
    leads,
    toegang,
    geen_toegang: leads - toegang,
    kwalificatie_onbekend: 0,
    toegang_pct: pct(toegang, leads),
    geboekt: aangemeld.size,
    leads_met_afspraak: aangemeld.size,
    leads_met_sessie: null,
    dekking_pct: null,
  };
}

/** Blinde vlekken als leesbare NL-zinnen voor de UI. */
export function bepaalBlindeVlekken({ tabelBestaat, eersteEventTs, start, afgekapt, maxEvents, leesfout }) {
  const out = [];
  if (!tabelBestaat) {
    out.push('Tracking nog niet actief (migratie funnel_events niet gedraaid) — funnel en afhaken zijn leeg; de lead-resultaten komen uit de leads-tabel.');
    return out;
  }
  if (leesfout) {
    out.push('funnel_events kon niet (volledig) gelezen worden: ' + leesfout);
    if (!eersteEventTs) return out;
  }
  if (!eersteEventTs) {
    out.push('Tabel funnel_events bestaat, maar er zijn nog geen events binnengekomen.');
    return out;
  }
  const eersteMs = tsMs(eersteEventTs);
  const startMs = start instanceof Date ? start.getTime() : tsMs(start);
  if (Number.isFinite(eersteMs) && Number.isFinite(startMs) && eersteMs > startMs) {
    out.push(`Tracking pas actief vanaf ${nlDateString(new Date(eersteMs))}— leads vóór die datum hebben geen sessie.`);
  }
  if (afgekapt) out.push(`Meer events dan het maximum (${maxEvents}) of de tijdslimiet in deze periode — telling is afgekapt; kies een kortere periode.`);
  out.push('Bezoekers die tracking blokkeren (adblocker, geen JavaScript) ontbreken; hun leads hebben geen gekoppelde sessie.');
  return out;
}

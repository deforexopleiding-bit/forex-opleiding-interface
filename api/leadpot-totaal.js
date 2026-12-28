// api/leadpot-totaal.js
//
// Fase B, wens a — Totaaloverzicht voor Jeffrey en Maxim: ALLE leads van ALLE
// mentoren, met filters (mentor, bron, status, periode) en tellers per mentor.
// Alleen voor beheerders (super_admin/admin/manager); een mentor krijgt 403 (die
// werkt via "Mijn leadpot"). Leadgegevens zijn persoonsgegevens.
//
// Lezen via de service-role (RLS geldt daar niet), dus de beheerder-gate staat
// hier expliciet (leadpotBeheerder). Periode-tellingen via api/_lib/nl-period.js
// (Europe/Amsterdam), nooit server-lokaal/UTC.
//
// PostgREST kapt een enkele lezing af (standaard rond 1000 rijen). Daarom
// pagineren we met .range() tot een pagina minder dan PAGE teruggeeft: zo zijn de
// tellers EXACT, ongeacht het aantal leads. De zichtbare tabel is wel begrensd op
// TOON_MAX (nieuwste eerst); `afgekapt` zegt of er meer zijn dan getoond.
//
// Periode-filter op de EFFECTIEVE datum = coalesce(eigenaar_via_link_op,
// aangemaakt): een bestaande lead die later via een mentorlink in de pot komt,
// hoort bij de maand van dat moment, niet bij zijn oorspronkelijke aanmaak.
//
// GET ?mentor=<uuid|''>&bron=<str|''>&status=<str|''>&periode=<dag|week|maand|jaar|''>
//   -> { filters, mentoren, bronnen, per_mentor, leads, totaal, afgekapt }

import { supabaseAdmin } from './supabase.js';
import { leadpotBeheerder } from './_lib/leadpot-scope.js';
import { periodRange } from './_lib/nl-period.js';

const STATUSSEN = ['nieuw', 'opgevolgd', 'gewonnen', 'verloren'];
const PERIODES = ['dag', 'week', 'maand', 'jaar'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEAD_SELECT = 'id, naam, email, telefoon, bron, traject, status, aangemaakt, afspraak_op, eigenaar_id, eigenaar_via_link_op';
const PAGE = 1000;     // paginagrootte voor de tellers (<= PostgREST-cap)
const TOON_MAX = 1000; // zoveel leads tonen we in de tabel (nieuwste eerst)

/** Lege teller-rij per mentor. */
function legeTeller(id, naam) {
  return { id, naam, totaal: 0, nieuw: 0, opgevolgd: 0, gewonnen: 0, verloren: 0 };
}

/** Bouw een Error die de ECHTE PostgREST-oorzaak meedraagt (code + message +
 *  hint). Dit endpoint is beheerder-only (super_admin/admin/manager; de rest
 *  krijgt 403 vóór de query), dus die details mogen naar de client: zo zien we
 *  in de foutmelding van de view meteen wát er misging — bijv. een ontbrekende
 *  kolom (42703) i.p.v. de nietszeggende "Kon het overzicht niet laden". */
function supaFout(bij, error) {
  const e = new Error(error?.message || 'onbekende databasefout');
  e.supabase = {
    bij,
    code: error?.code || null,
    message: error?.message || null,
    details: error?.details || null,
    hint: error?.hint || null,
  };
  return e;
}

/** Haal ALLE rijen op door te pagineren met .range(). makeQuery() geeft telkens
 *  een verse, geordende query terug (orde moet stabiel zijn voor paginatie). */
async function pagineerAlles(bij, makeQuery) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await makeQuery().range(from, from + PAGE - 1);
    if (error) throw supaFout(bij, error);
    const chunk = data || [];
    out.push(...chunk);
    if (chunk.length < PAGE) break;
  }
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'GET') { res.status(405).json({ error: 'Methode niet toegestaan' }); return; }

  const { uid, isBeheerder } = await leadpotBeheerder(req);
  if (!uid) { res.status(401).json({ error: 'Niet ingelogd' }); return; }
  if (!isBeheerder) { res.status(403).json({ error: 'Alleen voor Jeffrey en Maxim.' }); return; }

  const q = req.query || {};
  const fMentor = UUID_RE.test(String(q.mentor || '')) ? String(q.mentor) : '';
  const fBron = String(q.bron || '').trim();
  const fStatus = STATUSSEN.includes(String(q.status || '')) ? String(q.status) : '';
  const fPeriode = PERIODES.includes(String(q.periode || '')) ? String(q.periode) : '';

  // Periode-filter op de effectieve "in leadpot sinds"-datum (vooraf berekend).
  let periodeLabel = null;
  let periodeOr = null;
  if (fPeriode) {
    const r = periodRange(fPeriode);
    periodeLabel = r.label;
    const a = r.start.toISOString();
    const b = r.endExclusive.toISOString();
    periodeOr = `and(eigenaar_via_link_op.gte.${a},eigenaar_via_link_op.lt.${b}),`
      + `and(eigenaar_via_link_op.is.null,aangemaakt.gte.${a},aangemaakt.lt.${b})`;
  }

  // Verse gefilterde query (los per paginatie-call).
  const gefilterd = () => {
    let s = supabaseAdmin.from('leads').select(LEAD_SELECT).is('verwijderd_op', null);
    if (fMentor) s = s.eq('eigenaar_id', fMentor);
    if (fBron) s = s.eq('bron', fBron);
    if (fStatus) s = s.eq('status', fStatus);
    if (periodeOr) s = s.or(periodeOr);
    // Stabiele orde voor paginatie: nieuwste eerst, dan id als tiebreak.
    return s.order('aangemaakt', { ascending: false }).order('id', { ascending: true });
  };

  try {
    // Alle gefilterde leads (exacte tellers; tabel straks begrensd op TOON_MAX).
    const rows = await pagineerAlles('leads', gefilterd);

    // Dropdown-opties: alle eigenaars + bronnen over NIET-verwijderde leads, los
    // van de huidige filter (stabiele keuzelijst). Ook gepagineerd.
    const optRows = await pagineerAlles('leads-opties', () =>
      supabaseAdmin.from('leads').select('eigenaar_id, bron').is('verwijderd_op', null).order('id', { ascending: true }));
    const eigenaarIds = [...new Set(optRows.map((r) => r.eigenaar_id).filter(Boolean))];
    const bronnen = [...new Set(optRows.map((r) => String(r.bron || '').trim()).filter(Boolean))].sort();

    // Namen van alle eigenaars (profiles). Voor dropdown, tellers en de kolom.
    const naamVan = new Map();
    for (let i = 0; i < eigenaarIds.length; i += 500) {
      const deel = eigenaarIds.slice(i, i + 500);
      if (!deel.length) break;
      const pr = await supabaseAdmin.from('profiles').select('id, full_name, email').in('id', deel);
      if (pr.error) throw supaFout('profiles', pr.error);
      for (const p of pr.data || []) naamVan.set(p.id, p.full_name || p.email || '(onbekend)');
    }
    const mentoren = eigenaarIds
      .map((id) => ({ id, naam: naamVan.get(id) || '(onbekend)' }))
      .sort((a, b) => a.naam.localeCompare(b.naam));

    // Tellers per mentor over ALLE gefilterde leads (exact).
    const perMentor = new Map();
    for (const l of rows) {
      const id = l.eigenaar_id || 'geen';
      if (!perMentor.has(id)) perMentor.set(id, legeTeller(id, id === 'geen' ? '(geen eigenaar)' : (naamVan.get(id) || '(onbekend)')));
      const t = perMentor.get(id);
      t.totaal += 1;
      const s = String(l.status || '').trim();
      if (Object.prototype.hasOwnProperty.call(t, s)) t[s] += 1;
    }
    const perMentorLijst = [...perMentor.values()].sort((a, b) => b.totaal - a.totaal || a.naam.localeCompare(b.naam));

    // Zichtbare tabel: nieuwste TOON_MAX.
    const toon = rows.slice(0, TOON_MAX);

    // Verzet-naar-jezelf: alleen voor de getoonde leads (audit-rij met
    // door_user_id = naar_user_id).
    const verzetNaarZelf = new Set();
    const toonIds = toon.map((r) => r.id);
    for (let i = 0; i < toonIds.length; i += 500) {
      const deel = toonIds.slice(i, i + 500);
      if (!deel.length) break;
      const au = await supabaseAdmin
        .from('lead_eigenaar_audit')
        .select('lead_id, door_user_id, naar_user_id')
        .in('lead_id', deel);
      if (au.error) throw supaFout('audit', au.error);
      for (const a of au.data || []) {
        if (a.door_user_id && a.naar_user_id && a.door_user_id === a.naar_user_id) verzetNaarZelf.add(a.lead_id);
      }
    }

    const leads = toon.map((l) => ({
      id: l.id, naam: l.naam, email: l.email, telefoon: l.telefoon, bron: l.bron,
      traject: l.traject, status: l.status, aangemaakt: l.aangemaakt, afspraak_op: l.afspraak_op,
      eigenaar_id: l.eigenaar_id,
      eigenaar_naam: l.eigenaar_id ? (naamVan.get(l.eigenaar_id) || '(onbekend)') : '(geen eigenaar)',
      bestond_al_sinds: l.eigenaar_via_link_op || null,
      verzet_naar_zichzelf: verzetNaarZelf.has(l.id),
    }));

    res.status(200).json({
      filters: { mentor: fMentor, bron: fBron, status: fStatus, periode: fPeriode, periode_label: periodeLabel },
      mentoren,
      bronnen,
      per_mentor: perMentorLijst,
      leads,
      totaal: rows.length,
      afgekapt: rows.length > leads.length,
    });
  } catch (e) {
    // Beheerder-only endpoint: geef de echte oorzaak terug (Supabase code +
    // message + hint), zodat de view hem toont en we niet opnieuw hoeven te raden.
    const d = e && e.supabase;
    const kort = d
      ? `${d.bij}: ${[d.code, d.message].filter(Boolean).join(' ')}${d.hint ? ' — ' + d.hint : ''}`.trim()
      : (e?.message || String(e));
    console.error('[leadpot-totaal]', kort);
    res.status(500).json({
      error: 'Databasefout — ' + kort,
      detail: d || { bij: null, code: null, message: e?.message || String(e), details: null, hint: null },
    });
  }
}

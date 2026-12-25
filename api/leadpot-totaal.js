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
// GET ?mentor=<uuid|''>&bron=<str|''>&status=<str|''>&periode=<dag|week|maand|jaar|''>
//   -> {
//     filters:   { mentor, bron, status, periode, periode_label },
//     mentoren:  [ { id, naam } ],              // voor de dropdown (alle eigenaars)
//     bronnen:   [ str ],                        // voor de dropdown
//     per_mentor:[ { id, naam, totaal, nieuw, opgevolgd, gewonnen, verloren } ],
//     leads:     [ { id, naam, email, telefoon, bron, traject, status, aangemaakt,
//                    afspraak_op, eigenaar_id, eigenaar_naam, bestond_al_sinds,
//                    verzet_naar_zichzelf } ],
//     totaal
//   }

import { supabaseAdmin } from './supabase.js';
import { leadpotBeheerder } from './_lib/leadpot-scope.js';
import { periodRange } from './_lib/nl-period.js';

const STATUSSEN = ['nieuw', 'opgevolgd', 'gewonnen', 'verloren'];
const PERIODES = ['dag', 'week', 'maand', 'jaar'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEAD_SELECT = 'id, naam, email, telefoon, bron, traject, status, aangemaakt, afspraak_op, eigenaar_id, eigenaar_via_link_op';

/** Lege teller-rij per mentor. */
function legeTeller(id, naam) {
  return { id, naam, totaal: 0, nieuw: 0, opgevolgd: 0, gewonnen: 0, verloren: 0 };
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

  try {
    // Gefilterde leads (server-side; periode op aangemaakt in NL-tijd).
    let sel = supabaseAdmin.from('leads').select(LEAD_SELECT).is('verwijderd_op', null);
    if (fMentor) sel = sel.eq('eigenaar_id', fMentor);
    if (fBron) sel = sel.eq('bron', fBron);
    if (fStatus) sel = sel.eq('status', fStatus);
    let periodeLabel = null;
    if (fPeriode) {
      const r = periodRange(fPeriode);
      periodeLabel = r.label;
      sel = sel.gte('aangemaakt', r.start.toISOString()).lt('aangemaakt', r.endExclusive.toISOString());
    }
    const leadsRes = await sel.order('aangemaakt', { ascending: false }).limit(3000);
    if (leadsRes.error) throw new Error('leads: ' + leadsRes.error.message);
    const rows = leadsRes.data || [];

    // Opties voor de dropdowns: alle eigenaars + alle bronnen over NIET-verwijderde
    // leads (los van de huidige filter, zodat de keuzelijst stabiel blijft).
    const optRes = await supabaseAdmin.from('leads').select('eigenaar_id, bron').is('verwijderd_op', null).limit(20000);
    if (optRes.error) throw new Error('opties: ' + optRes.error.message);
    const eigenaarIds = [...new Set((optRes.data || []).map((r) => r.eigenaar_id).filter(Boolean))];
    const bronnen = [...new Set((optRes.data || []).map((r) => String(r.bron || '').trim()).filter(Boolean))].sort();

    // Namen van eigenaars (profiles). Voor de dropdown én de eigenaar-kolom.
    const naamVan = new Map();
    if (eigenaarIds.length) {
      for (let i = 0; i < eigenaarIds.length; i += 500) {
        const deel = eigenaarIds.slice(i, i + 500);
        const pr = await supabaseAdmin.from('profiles').select('id, full_name, email').in('id', deel);
        if (pr.error) throw new Error('profiles: ' + pr.error.message);
        for (const p of pr.data || []) naamVan.set(p.id, p.full_name || p.email || '(onbekend)');
      }
    }
    const mentoren = eigenaarIds
      .map((id) => ({ id, naam: naamVan.get(id) || '(onbekend)' }))
      .sort((a, b) => a.naam.localeCompare(b.naam));

    // Verzet-naar-jezelf: markeer getoonde leads met een audit-rij waar een admin
    // de lead naar zichzelf verzette (door_user_id = naar_user_id).
    const verzetNaarZelf = new Set();
    const ids = rows.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 500) {
      const deel = ids.slice(i, i + 500);
      if (!deel.length) break;
      const au = await supabaseAdmin
        .from('lead_eigenaar_audit')
        .select('lead_id, door_user_id, naar_user_id')
        .in('lead_id', deel);
      if (au.error) throw new Error('audit: ' + au.error.message);
      for (const a of au.data || []) {
        if (a.door_user_id && a.naar_user_id && a.door_user_id === a.naar_user_id) verzetNaarZelf.add(a.lead_id);
      }
    }

    // Tellers per mentor over de GEFILTERDE leads.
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

    const leads = rows.map((l) => ({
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
      totaal: leads.length,
    });
  } catch (e) {
    console.error('[leadpot-totaal]', e?.message || e);
    res.status(500).json({ error: 'Kon het totaaloverzicht niet laden' });
  }
}

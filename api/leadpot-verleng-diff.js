// api/leadpot-verleng-diff.js
//
// ALLEEN-LEZEN vóór/na-rapport voor de koppel-bewuste call-telling (B7). Draai
// dit op de Vercel-preview van de PR tegen de productie-DB: het laat per mentor
// zien hoeveel studenten een ander calls_done krijgen door de wijziging, met het
// min/max verschil. GEEN namen of e-mails: alleen mentor-id's, student-id's en
// aantallen.
//
//   voor = startsaldo + eigen sessies (de oude, koppel-blinde telling)
//   na   = startsaldo + koppel-gesomde sessies (de nieuwe telling)
//   verschil = na - voor  (>= 0: koppels tellen er sessies BIJ)
//
// Permission: students.all.view (super_admin / manager). 403 zonder. 401 zonder
// sessie. 503 als het LMS niet te lezen is.
//
// Dit endpoint schrijft NIETS. Het mag na de merge-beoordeling blijven als
// admin-diagnose of worden verwijderd.

import { createUserClient } from './supabase.js';
import { requirePermission } from './_lib/requirePermission.js';
import {
  fetchAlleLmsStudenten, ruweTellingEnKoppels, koppelSom, personeelNamen, httpStatusVoor,
} from './_lib/mentorStudents.js';

function startsaldoVan(row) {
  return Math.max(0, Number(row?.calls_startsaldo ?? row?.calls_gedaan ?? 0) || 0);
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
  if (!user || !user.id) return res.status(401).json({ error: 'Niet geauthenticeerd' });
  if (!(await requirePermission(req, 'students.all.view'))) {
    return res.status(403).json({ error: 'Geen rechten (students.all.view)' });
  }

  try {
    const rows = await fetchAlleLmsStudenten();
    const allIds = rows.map((r) => String(r.id));
    const { ruw, koppelLeden } = await ruweTellingEnKoppels(allIds);
    if (ruw === null) {
      return res.status(503).json({ error: 'Sessietelling niet leesbaar (LMS); rapport kan niet.' });
    }
    const namen = await personeelNamen(); // mentor-id -> naam (faalzacht: lege Map)

    const perMentor = new Map(); // mentor_id -> { mentor_id, totaal, veranderd, min, max, voorbeeld_ids }
    let totaalStudenten = 0;
    let totaalVeranderd = 0;

    for (const r of rows) {
      const id = String(r.id);
      const startsaldo = startsaldoVan(r);
      const eigen = ruw.get(id) || { afgerond: 0, noShow: 0 };
      const ks = koppelSom(ruw, koppelLeden, id);
      const voor = startsaldo + eigen.afgerond + eigen.noShow;
      const na = startsaldo + ks.afgerond + ks.noShow;
      const verschil = na - voor;

      const mentorId = r.mentor_id ? String(r.mentor_id) : 'geen_mentor';
      let m = perMentor.get(mentorId);
      if (!m) {
        const naam = mentorId === 'geen_mentor' ? 'Geen mentor' : (namen.get(mentorId) || mentorId);
        m = { mentor_id: mentorId, mentor_naam: naam, totaal: 0, veranderd: 0, min_verschil: null, max_verschil: null, voorbeeld_ids: [] };
        perMentor.set(mentorId, m);
      }
      m.totaal += 1;
      totaalStudenten += 1;
      if (verschil !== 0) {
        m.veranderd += 1;
        totaalVeranderd += 1;
        m.min_verschil = m.min_verschil === null ? verschil : Math.min(m.min_verschil, verschil);
        m.max_verschil = m.max_verschil === null ? verschil : Math.max(m.max_verschil, verschil);
        if (m.voorbeeld_ids.length < 5) m.voorbeeld_ids.push(id);
      }
    }

    const mentoren = [...perMentor.values()]
      .filter((m) => m.veranderd > 0)
      .sort((a, b) => b.veranderd - a.veranderd);

    return res.status(200).json({
      ok: true,
      uitleg: 'verschil = na - voor (koppel-bewuste calls_done minus oude telling). Alleen mentoren met minstens 1 veranderde student.',
      totaal_studenten: totaalStudenten,
      totaal_veranderd: totaalVeranderd,
      aantal_koppelleden: koppelLeden.size,
      mentoren,
    });
  } catch (e) {
    console.error('[leadpot-verleng-diff]', e?.message || e);
    return res.status(httpStatusVoor(e)).json({ error: e?.message || 'Interne fout' });
  }
}

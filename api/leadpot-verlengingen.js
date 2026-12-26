// api/leadpot-verlengingen.js
//
// B7 — GET → de verlengingenlijst van een mentor: actieve studenten met 6 calls
// of minder, membership dat binnen 90 dagen eindigt, en mentorship met onbekend
// totaal. Koppel-bewust: calls_1on1_done telt de sessies van alle koppelleden
// mee (zie api/_lib/mentorStudents.js).
//
// Dual-gate (zoals mentor-my-students):
//   - ?mentor_user_id afwezig → self (mentor.module.access, auth.uid()).
//   - aanwezig → admin (mentor.admin.view, die mentor).
//
// Response 200: { ok, scope, linked, reden?, vandaag, lijst: [...] }
//   lijst-item: { ...student, categorie, calls_over, label }
// 503 als het LMS niet bereikbaar is (nooit stil een lege lijst).

import { createUserClient } from './supabase.js';
import { requirePermission } from './_lib/requirePermission.js';
import {
  getMentorStudents, fetchGeannuleerd, vandaagBrussel, httpStatusVoor,
} from './_lib/mentorStudents.js';
import { bouwVerlengingenlijst } from './_lib/leadpot-verlengingen.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  const requestedMentorId = typeof req.query?.mentor_user_id === 'string'
    ? req.query.mentor_user_id.trim() : '';
  let effectiveUserId;
  let scope;
  if (requestedMentorId) {
    if (!UUID_RE.test(requestedMentorId)) {
      return res.status(400).json({ error: 'mentor_user_id (uuid) ongeldig' });
    }
    if (!(await requirePermission(req, 'mentor.admin.view'))) {
      return res.status(403).json({ error: 'Geen rechten (mentor.admin.view)' });
    }
    effectiveUserId = requestedMentorId;
    scope = 'admin';
  } else {
    if (!(await requirePermission(req, 'mentor.module.access'))) {
      return res.status(403).json({ error: 'Geen rechten (mentor.module.access)' });
    }
    effectiveUserId = user.id;
    scope = 'self';
  }

  try {
    const { linked, reden, students } = await getMentorStudents(effectiveUserId);
    if (!linked) {
      return res.status(200).json({ ok: true, scope, linked: false, reden, vandaag: vandaagBrussel(), lijst: [] });
    }
    const geannuleerd = await fetchGeannuleerd(students.map((s) => s.lms_student_id));
    const vandaag = vandaagBrussel();
    const lijst = bouwVerlengingenlijst(students, { geannuleerd, vandaag });
    return res.status(200).json({ ok: true, scope, linked: true, vandaag, lijst });
  } catch (e) {
    console.error('[leadpot-verlengingen]', e?.message || e);
    return res.status(httpStatusVoor(e)).json({ error: e?.message || 'Interne fout' });
  }
}

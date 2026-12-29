// api/public-afspraak-bevestigen.js
//
// Publiek (server-to-server via x-internal-token): de lead bevestigt via de knop
// op de bevestig-pagina /afspraak/<token> dat hij erbij is. Zet bevestigd_at
// (atomair, alleen zolang nog NULL) — dezelfde bevestiging als de WhatsApp-
// quick-reply "Ik ben erbij" (api/_lib/afspraak-bevestig.js). Daarmee stoppen de
// herinnering- en vervallen-stappen van de bevestig-flow.
//
// POST { token:<uuid> }
// 200 { ok, bevestigd:true, al_bevestigd?:true }
// 404 niet-gevonden   409 niet-meer-bevestigbaar (afspraak niet scheduled)

import { supabaseAdmin } from './supabase.js';
import { checkSelfserviceSecret, haalAfspraakViaToken } from './_lib/afspraak-selfservice.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const auth = checkSelfserviceSecret(req);
  if (!auth.ok) return res.status(auth.status).json(auth.body);

  const token = ((req.body || {}).token || '').toString();
  const r = await haalAfspraakViaToken(token);
  if (r.error) return res.status(r.status).json({ error: r.error });
  const appt = r.appt;

  if (appt.status !== 'scheduled') {
    return res.status(409).json({ error: 'niet-meer-bevestigbaar', status: appt.status });
  }

  // Atomair: alleen zetten zolang nog NULL (race-veilig t.o.v. de WA-quick-reply).
  const { data: claimed, error: updErr } = await supabaseAdmin
    .from('follow_up_appointments')
    .update({ bevestigd_at: new Date().toISOString() })
    .eq('id', appt.id).is('bevestigd_at', null).select('id').maybeSingle();
  if (updErr) return res.status(500).json({ error: 'db-update: ' + updErr.message });

  if (claimed?.id) {
    // Bron van de bevestiging vastleggen (fail-soft; kolom uit deze migratie).
    try {
      await supabaseAdmin.from('follow_up_appointments').update({ bevestigd_via: 'link' }).eq('id', appt.id);
    } catch (_) { /* soft */ }
    try {
      await supabaseAdmin.from('follow_up_events_log').insert({
        source: 'self-service', event_type: 'appointment_selfservice_bevestigd',
        payload: { appointment_id: appt.id, scheduled_at: appt.scheduled_at, via: 'link' }, processed: true,
      });
    } catch (_) { /* soft */ }
    return res.status(200).json({ ok: true, bevestigd: true });
  }
  // Was al bevestigd (via WhatsApp of eerdere klik) — idempotent succes.
  return res.status(200).json({ ok: true, bevestigd: true, al_bevestigd: true });
}

// api/public-afspraak-info.js
//
// Publiek (server-to-server via x-internal-token): token → overzicht van de
// afspraak voor de self-service-pagina. Lekt geen appointment_id/e-mail; enkel
// voornaam + tijd + of de afspraak nog te wijzigen is. De vrije slots voor het
// verzetten haalt de pagina via de bestaande /api/opstartsessie/free-slots-proxy.
//
// GET ?token=<uuid>
// 200 { ok, afspraak:{ voornaam, scheduled_at, duration_minutes, status, actief,
//                      verzetbaar, annuleerbaar } }
//   • verzetbaar  = de afspraak staat nog (scheduled) → altijd verzetbaar (met reden)
//   • annuleerbaar = scheduled én > 2 uur vóór het tijdstip (binnen 2 uur: alleen verzetten)

import { supabaseAdmin } from './supabase.js';
import { checkSelfserviceSecret, haalAfspraakViaToken, voornaamVan, binnen2Uur } from './_lib/afspraak-selfservice.js';

// Bevestig-of-vervalt-velden los en fail-soft ophalen, zodat de gedeelde
// token-resolver ongemoeid blijft en de pagina ook werkt als de migratie nog
// niet gedraaid is (dan simpelweg geen bevestig-info).
async function leesBevestigInfo(id) {
  try {
    const { data } = await supabaseAdmin
      .from('follow_up_appointments')
      .select('bevestigd_at, bevestig_deadline_at, bevestig_auto_annuleren')
      .eq('id', id).maybeSingle();
    if (!data) return null;
    return {
      bevestigd: !!data.bevestigd_at,
      bevestig_deadline_at: data.bevestig_deadline_at || null,
      // Bevestigen heeft alleen zin zolang de afspraak staat en nog niet bevestigd is.
      auto_annuleren: data.bevestig_auto_annuleren === true,
    };
  } catch (_) { return null; }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });

  const auth = checkSelfserviceSecret(req);
  if (!auth.ok) return res.status(auth.status).json(auth.body);

  const token = (req.query?.token || '').toString();
  const r = await haalAfspraakViaToken(token);
  if (r.error) return res.status(r.status).json({ error: r.error });

  const a = r.appt;
  const actief = a.status === 'scheduled';
  const bev = await leesBevestigInfo(a.id);
  return res.status(200).json({
    ok: true,
    afspraak: {
      voornaam: voornaamVan(a.lead_name),
      scheduled_at: a.scheduled_at,
      duration_minutes: a.duration_minutes,
      status: a.status,
      actief,                                       // alleen dan verzetbaar
      verzetbaar: actief,                           // verzetten kan altijd zolang gepland (met reden)
      annuleerbaar: actief && !binnen2Uur(a.scheduled_at), // annuleren alleen > 2 uur vooraf
      // Bevestig-of-vervalt (null als de migratie nog niet draait):
      bevestigd: bev ? bev.bevestigd : null,
      bevestigbaar: actief && bev ? !bev.bevestigd : false, // knop tonen?
      bevestig_deadline_at: bev ? bev.bevestig_deadline_at : null,
    },
  });
}

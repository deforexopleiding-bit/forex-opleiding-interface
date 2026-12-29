// api/public-afspraak-verzetten.js
//
// Publiek (server-to-server via x-internal-token): verzet een afspraak naar een
// nieuw tijdstip. GHL blijft de agenda/Zoom-motor — we updaten daar de tijd en
// spiegelen scheduled_at. De reminder-guards worden gereset zodat de flow voor
// het nieuwe tijdstip opnieuw loopt, en het token wordt geroteerd (oude link
// vervalt).
//
// Verzetten blijft ALTIJD mogelijk (ook >24u ervoor), maar er moet ALTIJD een
// serieuze reden mee — zonder geldige reden geen verzetting (server-gevalideerd,
// niet te omzeilen door de UI over te slaan). De reden slaan we op in
// follow_up_appointments.verzet_reden zodat we 'm in de CRM kunnen terugzien.
//
// POST { token:<uuid>, new_start_at:<ISO>, reden:<string ≥15 tekens> }
// 200 { ok, new_token, scheduled_at }   400 reden-verplicht   409 niet meer scheduled   502 GHL-fout

import crypto from 'crypto';
import { supabaseAdmin } from './supabase.js';
import { checkSelfserviceSecret, haalAfspraakViaToken, redenGeldig, schoonReden } from './_lib/afspraak-selfservice.js';
import { updateGhlAppointmentTime } from './_lib/ghl-appointment.js';
import { stuurVerzetBericht } from './_lib/afspraak-status-notify.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const auth = checkSelfserviceSecret(req);
  if (!auth.ok) return res.status(auth.status).json(auth.body);

  const body = req.body || {};
  const token = (body.token || '').toString();
  const newStartRaw = (body.new_start_at || '').toString();

  // Verplichte, serieuze reden — vóór alle GHL/DB-mutaties (server is de
  // autoriteit; de UI kan dit niet omzeilen).
  const reden = schoonReden(body.reden);
  if (!redenGeldig(reden)) {
    return res.status(400).json({ error: 'reden-verplicht' });
  }

  const r = await haalAfspraakViaToken(token);
  if (r.error) return res.status(r.status).json({ error: r.error });
  const appt = r.appt;

  if (appt.status !== 'scheduled') {
    return res.status(409).json({ error: 'niet-meer-wijzigbaar', status: appt.status });
  }

  const startMs = Date.parse(newStartRaw);
  if (!Number.isFinite(startMs)) return res.status(400).json({ error: 'new_start_at ongeldig (ISO vereist)' });
  if (startMs < Date.now() + 15 * 60 * 1000) return res.status(400).json({ error: 'nieuw tijdstip moet in de toekomst liggen' });

  const dur = Number(appt.duration_minutes) > 0 ? Number(appt.duration_minutes) : 20;
  const startIso = new Date(startMs).toISOString();
  const endIso   = new Date(startMs + dur * 60 * 1000).toISOString();

  // 1) GHL first (validate-first): faalt dit, dan geen DB-mutatie.
  if (!appt.ghl_appointment_id) return res.status(409).json({ error: 'geen-ghl-koppeling' });
  try {
    await updateGhlAppointmentTime(appt.ghl_appointment_id, startIso, endIso);
  } catch (e) {
    return res.status(502).json({ error: 'GHL-verzet mislukt', ghl_status: e?.ghlStatus ?? null });
  }

  // 2) DB spiegelen: nieuwe tijd, guards resetten, token roteren.
  const newToken = crypto.randomUUID();
  const { error: updErr } = await supabaseAdmin
    .from('follow_up_appointments')
    .update({
      scheduled_at: startIso,
      afspraak_token: newToken,
      bevestiging_sent_at: null,
      reminder_24u_at: null,
      reminder_2u_at: null,
      reminder_30m_at: null,
      zoom_5min_at: null,
      bevestigd_at: null,
    })
    .eq('id', appt.id);
  if (updErr) return res.status(500).json({ error: 'db-update: ' + updErr.message });

  // 3) Reden opslaan (fail-soft: kolom verzet_reden komt uit de migratie van
  //    deze PR; nog niet gedraaid → verzetting slaagt gewoon zonder opslag).
  try {
    await supabaseAdmin.from('follow_up_appointments')
      .update({ verzet_reden: reden })
      .eq('id', appt.id);
  } catch (_) { /* soft — reden-opslag mag nooit de verzetting blokkeren */ }

  // 3b) Bevestig-of-vervalt-guards resetten (fail-soft; kolommen uit die
  //     migratie). Nieuw tijdstip = opnieuw stempelen, opnieuw bevestiging
  //     vragen; een eventueel al-vervallen-spoor hoort hier niet meer.
  try {
    await supabaseAdmin.from('follow_up_appointments').update({
      bevestig_deadline_at: null,
      bevestig_auto_annuleren: null,
      bevestig_verzoek_sent_at: null,
      bevestig_herinnering_sent_at: null,
      bevestigd_via: null,
      vervallen_sent_at: null,
      vervallen_intern_sent_at: null,
    }).eq('id', appt.id);
  } catch (_) { /* soft — mag de verzetting nooit blokkeren */ }

  // 4) Audit (fail-soft).
  try {
    await supabaseAdmin.from('follow_up_events_log').insert({
      source: 'self-service',
      event_type: 'appointment_selfservice_verzet',
      payload: { appointment_id: appt.id, van: appt.scheduled_at, naar: startIso, reden },
      processed: true,
    });
  } catch (_) { /* niet blokkerend */ }

  // 5) verzet_sent_at resetten (fail-soft; kolom uit Fase 1) zodat de notifier
  //    voor deze nieuwe verzetting opnieuw kan bevestigen. Daarna bevestiging.
  try { await supabaseAdmin.from('follow_up_appointments').update({ verzet_sent_at: null }).eq('id', appt.id); } catch (_) { /* soft */ }
  try { await stuurVerzetBericht(appt.id); } catch (_) { /* nooit blokkerend */ }

  return res.status(200).json({ ok: true, new_token: newToken, scheduled_at: startIso });
}

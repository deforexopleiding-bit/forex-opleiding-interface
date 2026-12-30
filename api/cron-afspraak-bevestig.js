// api/cron-afspraak-bevestig.js
//
// "Bevestig-of-vervalt" — cron-motor (additief, los van cron-afspraak-reminders).
// Vier stappen per run, over de geplande GHL-afspraken waarvan de categorie
// (booking_source) de flow AAN heeft staan:
//
//   1) STEMPEL   — nieuwe afspraak voor het eerst gezien: bereken en bewaar
//                  bevestig_deadline_at + bevestig_auto_annuleren.
//   2) VERZOEK   — stuur het bevestig-verzoek (mail + WhatsApp met de link/knop
//                  "Ik ben erbij"), één keer per afspraak.
//   3) HERINNERING — ~2u vóór de deadline, als nog niet bevestigd en de afspraak
//                  automatisch kan vervallen: stuur de herinnering.
//   4) VERVALLEN — deadline voorbij, nog niet bevestigd, auto aan: annuleer de
//                  afspraak (status 'cancelled' + reden-code 'niet-bevestigd'),
//                  cancel in GHL (slot vrij), stuur de lead een vervallen-bericht
//                  met her-inplan-link, en meld het intern aan leads@.
//
// VEILIG AAN/UIT
//   • Master-vlag AFSPRAAK_BEVESTIG_LIVE: staat die uit (default), dan draait
//     alles dry-run — rekenen + loggen, niets sturen, niets muteren, niets laten
//     vervallen. Handmatig testen kan ook met ?dry=1 (forceert dry-run, ook live).
//   • Per categorie: booking_sources.bevestig_flow_actief (+ globale default in
//     app_settings 'afspraak_bevestig_default' voor afspraken zonder bekende
//     bron). Elke stap checkt de actuele stand → een bron mid-flight uitzetten
//     stopt direct ook het vervallen.
//
// Bevestigen loopt samen met de bestaande quick-reply "Ik ben erbij"
// (api/_lib/afspraak-bevestig.js zet bevestigd_at): zodra bevestigd_at staat,
// stopt deze flow met herinneren en vervallen — ongeacht of de bevestiging via
// WhatsApp of via de knop kwam.
//
// SCOPE: alleen GHL-agenda-afspraken (ghl_calendar_id NOT NULL). 0 incasso-writes.

import { supabaseAdmin, checkCronAuth } from './supabase.js';
import { sendTemplate, MetaNotConfiguredError, templateStatusOpLijn } from './_lib/meta-whatsapp.js';
import { sendEmailViaSmtp } from './_lib/send-email-core.js';
import { logOutboundWa } from './_lib/wa-outbound-log.js';
import { bouwContext, resolveWelkomPhoneId } from './_lib/afspraak-berichten.js';
import { updateGhlAppointmentStatus } from './_lib/ghl-appointment.js';
import {
  berekenDeadlineMs, magAutoAnnuleren, herinneringNuTebeurt, flowActiefVoor,
  verzoekMail, herinneringMail, vervallenMail,
  verzoekWaVars, herinneringWaVars, vervallenWaVars,
  REDEN_CODE_NIET_BEVESTIGD,
} from './_lib/afspraak-bevestig-flow.js';

const MAIL_FROM     = 'welkom@deforexopleiding.nl'; // lead-berichten (zelfde lijn als de reminders)
const INTERN_MAIL_TO = 'leads@deforexopleiding.nl'; // interne melding; fallback welkom@
const REPLAN_URL = (process.env.AFSPRAAK_BEVESTIG_REPLAN_URL || 'https://deforexopleiding.nl/agenda').replace(/\/+$/, '');

const WA_VERZOEK      = 'afspraak_bevestig_verzoek_v1';
const WA_HERINNERING  = 'afspraak_bevestig_herinnering_v1';
const WA_VERVALLEN    = 'afspraak_bevestig_vervallen_v1';

const APPT_COLS = [
  'id', 'lead_name', 'lead_email', 'lead_phone', 'scheduled_at', 'status', 'booking_source',
  'ghl_calendar_id', 'ghl_appointment_id', 'zoom_join_url', 'afspraak_token', 'bevestigd_at',
  'bevestig_deadline_at', 'bevestig_auto_annuleren', 'bevestig_verzoek_sent_at',
  'bevestig_herinnering_sent_at', 'vervallen_sent_at', 'vervallen_intern_sent_at',
  'lead_email_undeliverable_at',
].join(', ');

function aanUit(v) {
  return ['1', 'true', 'aan', 'on', 'ja'].includes(String(v || '').trim().toLowerCase());
}

// ── Config: per-categorie-schakelaar + globale default ──────────────────────
async function leesConfig() {
  const bronActiefMap = new Map();
  try {
    const { data } = await supabaseAdmin.from('booking_sources').select('slug, bevestig_flow_actief');
    for (const r of (data || [])) bronActiefMap.set(String(r.slug).trim().toLowerCase(), !!r.bevestig_flow_actief);
  } catch (e) {
    console.warn('[cron-afspraak-bevestig] bronnen-config (soft):', e?.message || e);
  }
  let globalDefault = false;
  try {
    const { data } = await supabaseAdmin.from('app_settings').select('value').eq('key', 'afspraak_bevestig_default').maybeSingle();
    globalDefault = data?.value?.actief === true;
  } catch (e) {
    console.warn('[cron-afspraak-bevestig] default-config (soft):', e?.message || e);
  }
  return { bronActiefMap, globalDefault };
}

// Geplande GHL-afspraken in de toekomst (de deadlines liggen altijd vóór het
// gesprek, dus toekomstige rijen dekken stempelen, herinneren én vervallen af).
async function haalKandidaten(nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const { data, error } = await supabaseAdmin
    .from('follow_up_appointments')
    .select(APPT_COLS)
    .eq('status', 'scheduled')
    .not('ghl_calendar_id', 'is', null)
    .gt('scheduled_at', nowIso)
    .order('scheduled_at', { ascending: true })
    .limit(500);
  if (error) throw new Error('kandidaten-query: ' + error.message);
  return data || [];
}

// ── Atomic claim/unclaim op een guard-kolom ─────────────────────────────────
async function claim(id, kolom) {
  try {
    const { data } = await supabaseAdmin
      .from('follow_up_appointments')
      .update({ [kolom]: new Date().toISOString() })
      .eq('id', id).is(kolom, null).select('id').maybeSingle();
    return !!(data && data.id);
  } catch (e) { console.warn('[cron-afspraak-bevestig] claim', kolom, '(soft):', e?.message || e); return false; }
}
async function unclaim(id, kolom) {
  try { await supabaseAdmin.from('follow_up_appointments').update({ [kolom]: null }).eq('id', id); }
  catch (e) { console.warn('[cron-afspraak-bevestig] unclaim', kolom, '(soft):', e?.message || e); }
}

// WhatsApp mag pas als het template APPROVED is op de lijn. Kan dat niet bepaald
// worden (geen 360dialog-lijn / lijst niet op te halen) → NIET sturen (mail
// werkt dan alleen). Zo gaat WhatsApp vanzelf aan zodra 360dialog goedkeurt.
async function waMagVerstuurd(phoneId, naam) {
  try {
    const status = await templateStatusOpLijn(phoneId, naam);
    return String(status || '').toUpperCase() === 'APPROVED';
  } catch (e) {
    console.warn('[cron-afspraak-bevestig] template-status (soft):', naam, e?.message || e);
    return false;
  }
}

// Eén WhatsApp-template sturen (+ log). Returnt per-kanaal-uitkomst.
async function stuurWa({ appt, template, variables, welkomPhoneId, source }) {
  if (!welkomPhoneId) return { ok: false, skipped: 'welkom-phone-ontbreekt' };
  if (!appt.lead_phone) return { ok: false, skipped: 'geen-telefoon' };
  if (!(await waMagVerstuurd(welkomPhoneId, template))) return { ok: false, skipped: 'template-nog-niet-approved' };
  const vars = variables.map((v) => String(v ?? ''));
  try {
    const { wamid } = await sendTemplate({ to: appt.lead_phone, templateName: template, languageCode: 'nl', variables: vars, phoneNumberId: welkomPhoneId });
    const varsMap = {}; vars.forEach((v, i) => { varsMap[String(i + 1)] = v; });
    await logOutboundWa(supabaseAdmin, {
      toPhone: appt.lead_phone, phoneNumberId: welkomPhoneId,
      body: `WhatsApp-template '${template}' — ${vars.join(' · ')}`,
      wamid, templateName: template, templateVariables: varsMap, source,
    });
    return { ok: true, wamid, template };
  } catch (e) {
    if (e instanceof MetaNotConfiguredError) return { ok: false, skipped: 'meta-niet-geconfigureerd' };
    return { ok: false, error: e?.message || String(e), http_status: e?.httpStatus ?? null };
  }
}

// Eén mail sturen naar de lead. Returnt per-kanaal-uitkomst.
async function stuurMail(appt, mail) {
  if (!appt.lead_email) return { ok: false, skipped: 'geen-email' };
  if (appt.lead_email_undeliverable_at) return { ok: false, skipped: 'email-onbezorgbaar' };
  try {
    const r = await sendEmailViaSmtp({ fromMailbox: MAIL_FROM, to: appt.lead_email, subject: mail.subject, text: mail.text, html: mail.html });
    return r?.ok ? { ok: true, messageId: r.messageId || null } : { ok: false, error: r?.reason || 'onbekend', code: r?.code };
  } catch (e) { return { ok: false, error: e?.message || String(e) }; }
}

// Interne melding (leads@, fallback welkom@) dat een afspraak is vervallen.
async function meldInternVervallen(appt, ctx) {
  const naam = String(appt.lead_name || 'Onbekend').trim() || 'Onbekend';
  const subject = `Afspraak vervallen (niet bevestigd) — ${naam}`;
  const regels = [
    'Een afspraak is automatisch vervallen omdat de lead niet op tijd bevestigde.',
    '', `Naam: ${naam}`, `Wanneer (was): ${ctx.momentNL}`,
    `Telefoon: ${appt.lead_phone || '—'}`, `E-mail: ${appt.lead_email || '—'}`,
    `Bron: ${appt.booking_source || '—'}`,
  ];
  const text = regels.join('\n');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const html = `<p>Een afspraak is automatisch vervallen omdat de lead niet op tijd bevestigde.</p>`
    + `<table cellpadding="4" style="font-size:14px;border-collapse:collapse">`
    + `<tr><td><b>Naam</b></td><td>${esc(naam)}</td></tr>`
    + `<tr><td><b>Wanneer (was)</b></td><td>${esc(ctx.momentNL)}</td></tr>`
    + `<tr><td><b>Telefoon</b></td><td>${esc(appt.lead_phone || '—')}</td></tr>`
    + `<tr><td><b>E-mail</b></td><td>${esc(appt.lead_email || '—')}</td></tr>`
    + `<tr><td><b>Bron</b></td><td>${esc(appt.booking_source || '—')}</td></tr></table>`;
  try {
    let r = await sendEmailViaSmtp({ fromMailbox: INTERN_MAIL_TO, to: INTERN_MAIL_TO, subject, text, html });
    if (!r?.ok && r?.code === 'SMTP_NOT_CONFIGURED') {
      r = await sendEmailViaSmtp({ fromMailbox: MAIL_FROM, to: INTERN_MAIL_TO, subject, text, html });
    }
    return r?.ok ? { ok: true } : { ok: false, error: r?.reason || 'onbekend', code: r?.code };
  } catch (e) { return { ok: false, error: e?.message || String(e) }; }
}

// ── De vier stappen per afspraak (live) ─────────────────────────────────────

async function stapStempel(appt, nowMs) {
  const scheduledMs = Date.parse(appt.scheduled_at);
  const deadlineMs = berekenDeadlineMs(scheduledMs, nowMs);
  const auto = magAutoAnnuleren(deadlineMs, nowMs);
  const { data } = await supabaseAdmin
    .from('follow_up_appointments')
    .update({ bevestig_deadline_at: new Date(deadlineMs).toISOString(), bevestig_auto_annuleren: auto })
    .eq('id', appt.id).is('bevestig_deadline_at', null).select('id').maybeSingle();
  if (data?.id) { appt.bevestig_deadline_at = new Date(deadlineMs).toISOString(); appt.bevestig_auto_annuleren = auto; return { gestempeld: true, deadline: appt.bevestig_deadline_at, auto }; }
  return { gestempeld: false };
}

async function stapVerzoek(appt, welkomPhoneId) {
  if (!(await claim(appt.id, 'bevestig_verzoek_sent_at'))) return { skipped: 'al-of-race' };
  const ctx = bouwContext(appt);
  const mail = await stuurMail(appt, verzoekMail(ctx));
  const wa = await stuurWa({ appt, template: WA_VERZOEK, variables: verzoekWaVars(ctx), welkomPhoneId, source: 'afspraak-bevestig-verzoek' });
  if (!(mail.ok || wa.ok)) { await unclaim(appt.id, 'bevestig_verzoek_sent_at'); return { verstuurd: false, mail, wa }; }
  return { verstuurd: true, mail, wa };
}

async function stapHerinnering(appt, welkomPhoneId) {
  if (!(await claim(appt.id, 'bevestig_herinnering_sent_at'))) return { skipped: 'al-of-race' };
  const ctx = bouwContext(appt);
  const mail = await stuurMail(appt, herinneringMail(ctx));
  const wa = await stuurWa({ appt, template: WA_HERINNERING, variables: herinneringWaVars(ctx), welkomPhoneId, source: 'afspraak-bevestig-herinnering' });
  if (!(mail.ok || wa.ok)) { await unclaim(appt.id, 'bevestig_herinnering_sent_at'); return { verstuurd: false, mail, wa }; }
  return { verstuurd: true, mail, wa };
}

async function stapVervallen(appt, welkomPhoneId) {
  // Lock: alleen de run die vervallen_sent_at claimt mag annuleren.
  if (!(await claim(appt.id, 'vervallen_sent_at'))) return { skipped: 'al-of-race' };

  // 1) GHL cancel (validate-first); 404/410 = al weg → toch DB spiegelen.
  if (appt.ghl_appointment_id) {
    try {
      await updateGhlAppointmentStatus(appt.ghl_appointment_id, 'cancelled');
    } catch (e) {
      const gs = e?.ghlStatus ?? null;
      if (gs !== 404 && gs !== 410) {
        await unclaim(appt.id, 'vervallen_sent_at'); // laat een volgende run het opnieuw proberen
        return { vervallen: false, error: 'ghl-cancel-mislukt', ghl_status: gs };
      }
    }
  }

  // 2) DB status flippen (atomair: alleen vanuit scheduled).
  const { data: updated, error: updErr } = await supabaseAdmin
    .from('follow_up_appointments')
    .update({ status: 'cancelled' })
    .eq('id', appt.id).eq('status', 'scheduled').select('id').maybeSingle();
  if (updErr || !updated) {
    await unclaim(appt.id, 'vervallen_sent_at');
    return { vervallen: false, error: updErr ? 'db-update: ' + updErr.message : 'niet-meer-scheduled' };
  }

  // 2b) Reden vastleggen (fail-soft; hergebruikt de annulering_reden-kolommen).
  try {
    await supabaseAdmin.from('follow_up_appointments')
      .update({ annulering_reden_code: REDEN_CODE_NIET_BEVESTIGD, annulering_reden: 'Automatisch vervallen: niet op tijd bevestigd.' })
      .eq('id', appt.id);
  } catch (_) { /* soft */ }

  // 3) Audit (fail-soft).
  try {
    await supabaseAdmin.from('follow_up_events_log').insert({
      source: 'cron', event_type: 'afspraak_bevestig_vervallen',
      payload: { appointment_id: appt.id, scheduled_at: appt.scheduled_at, deadline: appt.bevestig_deadline_at },
      processed: true,
    });
  } catch (_) { /* soft */ }

  // 4) Lead-bericht (mail + WA) met her-inplan-link.
  const ctx = bouwContext(appt);
  const mail = await stuurMail(appt, vervallenMail(ctx, REPLAN_URL));
  const wa = await stuurWa({ appt, template: WA_VERVALLEN, variables: vervallenWaVars(ctx, REPLAN_URL), welkomPhoneId, source: 'afspraak-bevestig-vervallen' });

  // 5) Interne melding (leads@) — eigen guard.
  let intern = { skipped: 'al-of-race' };
  if (await claim(appt.id, 'vervallen_intern_sent_at')) {
    intern = await meldInternVervallen(appt, ctx);
    if (!intern.ok) await unclaim(appt.id, 'vervallen_intern_sent_at');
  }
  return { vervallen: true, mail, wa, intern };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');

  const cronAuth = checkCronAuth(req);
  if (!cronAuth.ok) return res.status(cronAuth.status).json(cronAuth.body);

  const forcedDry = aanUit((req.query || {}).dry);
  const live  = aanUit(process.env.AFSPRAAK_BEVESTIG_LIVE) && !forcedDry;
  const nowMs = Date.now();

  const summary = { live, verzendt: live, forced_dry: forcedDry, stappen: { stempel: 0, verzoek: 0, herinnering: 0, vervallen: 0 }, overgeslagen_inactief: 0, kandidaten: 0, errors: [] };

  try {
    const cfg = await leesConfig();
    summary.config = { bronnen_aan: [...cfg.bronActiefMap.entries()].filter(([, v]) => v).map(([k]) => k), globalDefault: cfg.globalDefault };

    const kandidaten = await haalKandidaten(nowMs);
    summary.kandidaten = kandidaten.length;

    const welkomPhoneId = live ? await resolveWelkomPhoneId() : null;
    if (live) summary.welkom_phone = welkomPhoneId ? 'ok' : 'ontbreekt';

    const details = [];
    for (const appt of kandidaten) {
      const actief = flowActiefVoor(appt, cfg);
      if (!actief) { summary.overgeslagen_inactief += 1; continue; }

      const scheduledMs = Date.parse(appt.scheduled_at);
      const deadlineMs = appt.bevestig_deadline_at ? Date.parse(appt.bevestig_deadline_at) : berekenDeadlineMs(scheduledMs, nowMs);
      const auto = appt.bevestig_deadline_at ? !!appt.bevestig_auto_annuleren : magAutoAnnuleren(deadlineMs, nowMs);
      const bevestigd = !!appt.bevestigd_at;

      // Wat zou/gaat er gebeuren?
      const wilStempel     = !appt.bevestig_deadline_at;
      const wilVerzoek     = !bevestigd && !appt.bevestig_verzoek_sent_at;
      const wilHerinnering = !bevestigd && auto && !appt.bevestig_herinnering_sent_at && herinneringNuTebeurt(deadlineMs, nowMs);
      const wilVervallen   = !bevestigd && auto && !appt.vervallen_sent_at && deadlineMs <= nowMs;

      if (!live) {
        details.push({ id: appt.id, naam: appt.lead_name, deadline: new Date(deadlineMs).toISOString(), auto, bevestigd, dry: true, zou: { stempel: wilStempel, verzoek: wilVerzoek, herinnering: wilHerinnering, vervallen: wilVervallen } });
        continue;
      }

      const rij = { id: appt.id };
      try {
        if (wilStempel) { const r = await stapStempel(appt, nowMs); if (r.gestempeld) summary.stappen.stempel += 1; rij.stempel = r; }
        // Na stempelen zijn appt.bevestig_deadline_at/auto bijgewerkt.
        const dMs = appt.bevestig_deadline_at ? Date.parse(appt.bevestig_deadline_at) : deadlineMs;
        const autoNu = appt.bevestig_deadline_at ? !!appt.bevestig_auto_annuleren : auto;

        if (!appt.bevestigd_at && !appt.bevestig_verzoek_sent_at) { const r = await stapVerzoek(appt, welkomPhoneId); if (r.verstuurd) summary.stappen.verzoek += 1; rij.verzoek = r; }
        if (!appt.bevestigd_at && autoNu && !appt.bevestig_herinnering_sent_at && herinneringNuTebeurt(dMs, nowMs)) { const r = await stapHerinnering(appt, welkomPhoneId); if (r.verstuurd) summary.stappen.herinnering += 1; rij.herinnering = r; }
        if (!appt.bevestigd_at && autoNu && !appt.vervallen_sent_at && dMs <= nowMs) { const r = await stapVervallen(appt, welkomPhoneId); if (r.vervallen) summary.stappen.vervallen += 1; rij.vervallen = r; }
      } catch (e) {
        rij.error = e?.message || String(e);
        summary.errors.push({ id: appt.id, error: rij.error });
      }
      details.push(rij);
    }
    summary.details = details;
  } catch (e) {
    summary.errors.push({ step: 'run', error: e?.message || String(e) });
  }

  // Samenvatting loggen bij actie (fail-soft).
  const heeftActie = summary.kandidaten > 0 || summary.errors.length > 0;
  if (heeftActie) {
    try {
      await supabaseAdmin.from('follow_up_events_log').insert({
        source: 'cron', event_type: 'afspraak-bevestig-cron-run', payload: summary, processed: true,
      });
    } catch (e) { console.warn('[cron-afspraak-bevestig] summary-persist (soft):', e?.message || e); }
  }

  return res.status(200).json(summary);
}

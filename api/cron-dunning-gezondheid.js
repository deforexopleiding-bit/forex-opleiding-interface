// api/cron-dunning-gezondheid.js
//
// Gezondheidscontrole van de aanmaanmotor (10 dec 2026). Twee keer per dag.
//
// Auth: Authorization: Bearer $CRON_SECRET.
//
// Alarmmail (PROVISIONING_ALARM_EMAIL, zelfde ontvanger als de andere
// alarmen) ALLEEN als er iets is:
//   - X uur geen enkel aanmaanbericht terwijl er runs klaarstaan;
//   - dezelfde template + foutcode faalt herhaald;
//   - Meta remt af (429's);
//   - runs vallen op "mens nodig" (3× mislukt → motor slaat ze over).
// Grenzen instelbaar via app_settings `dunning_gezondheid`
// ({stil_uren, template_fouten, rate_limits, nieuw_needs_attention}).
// Elke run laat een spoor na in dunning_log (event 'engine_gezondheid',
// run_id NULL) zodat het ook achteraf te zien is.
//
// Alleen lezen + die ene logregel + de mail. Verandert niets aan runs.

import { checkCronAuth, supabaseAdmin } from './supabase.js';
import { sendMail } from './_lib/email.js';
import { beoordeel, groepeerFouten, alarmTekst, parseGrenzen } from './_lib/dunning-gezondheid.js';

const ALARM_NAAR = process.env.PROVISIONING_ALARM_EMAIL || 'biemoldjeffrey@gmail.com';

const SENT_EVENTS = ['whatsapp_sent', 'email_sent'];
const FAAL_EVENTS = [
  'whatsapp_send_failed', 'whatsapp_failed_param_mismatch',
  'whatsapp_failed_no_payment_link', 'whatsapp_failed_meta_lookup',
];

async function tel(opbouw) {
  const { count, error } = await opbouw(supabaseAdmin.from('dunning_log').select('id', { count: 'exact', head: true }));
  if (error) throw new Error(error.message);
  return count || 0;
}

async function veilig(fn) {
  try { return await fn(); } catch (e) {
    console.error('[cron-dunning-gezondheid] niet gemeten:', e?.message || e);
    return null;
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Alleen GET en POST' });
  }
  const auth = checkCronAuth(req);
  if (!auth.ok) return res.status(auth.status).json(auth.body);

  try {
    let grenzenRaw = null;
    try {
      const { data } = await supabaseAdmin.from('app_settings').select('value').eq('key', 'dunning_gezondheid').maybeSingle();
      grenzenRaw = data?.value || null;
    } catch (_) { /* default */ }
    const g = parseGrenzen(grenzenRaw);

    const nu = Date.now();
    const iso = (uren) => new Date(nu - uren * 3600 * 1000).toISOString();
    const dag = iso(24);

    const verstuurd = await veilig(() => tel((q) => q.in('event_type', SENT_EVENTS).gte('created_at', iso(g.stil_uren))));
    const klaar = await veilig(async () => {
      const { count, error } = await supabaseAdmin
        .from('dunning_workflow_runs')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'active')
        .eq('needs_attention', false)
        .is('paused_by_conversation_id', null)
        .is('paused_by_arrangement_id', null)
        .lte('next_action_at', iso(2));
      if (error) throw new Error(error.message);
      return count || 0;
    });
    const fouten = await veilig(async () => {
      const { data, error } = await supabaseAdmin
        .from('dunning_log')
        .select('event_type, payload')
        .in('event_type', FAAL_EVENTS)
        .gte('created_at', dag)
        .limit(2000);
      if (error) throw new Error(error.message);
      return groepeerFouten(data || []);
    });
    // 429's: oude faal-events met http 429 + sinds 11 dec 'whatsapp_rate_limited'
    // (afgeremd na de herkansing; telt niet als mislukte poging).
    const rateLimits = await veilig(async () => (
      await tel((q) => q.eq('event_type', 'whatsapp_send_failed').eq('payload->>http_status', '429').gte('created_at', dag))
      + await tel((q) => q.eq('event_type', 'whatsapp_rate_limited').gte('created_at', dag))
    ));
    const nieuwNa = await veilig(async () => {
      const { count, error } = await supabaseAdmin
        .from('dunning_workflow_runs')
        .select('id', { count: 'exact', head: true })
        .eq('needs_attention', true)
        .in('status', ['active', 'paused'])
        .gte('last_failure_at', dag);
      if (error) throw new Error(error.message);
      return count || 0;
    });
    const verstuurd24 = await veilig(async () => ({
      whatsapp: await tel((q) => q.eq('event_type', 'whatsapp_sent').gte('created_at', dag)),
      email:    await tel((q) => q.eq('event_type', 'email_sent').gte('created_at', dag)),
      duwtje:   await tel((q) => q.eq('event_type', 'duwtje_sent').gte('created_at', dag)),
    }));

    const oordeel = beoordeel({
      verstuurd_stil_venster: verstuurd,
      klaarstaande_runs: klaar,
      fouten,
      rate_limits: rateLimits,
      nieuw_needs_attention: nieuwNa,
    }, g);
    const cijfers = {
      verstuurd: verstuurd24, klaarstaande_runs: klaar,
      mislukte_whatsapps: fouten, rate_limits_429: rateLimits, nieuw_mens_nodig: nieuwNa,
    };

    const { error: logFout } = await supabaseAdmin.from('dunning_log').insert({
      run_id: null,
      step_id: null,
      event_type: 'engine_gezondheid',
      payload: { gezond: oordeel.gezond, problemen: oordeel.problemen, cijfers, grenzen: g },
    });
    if (logFout) console.warn('[cron-dunning-gezondheid] logregel mislukt:', logFout.message);

    let gemaild = false;
    const tekst = alarmTekst(oordeel, cijfers);
    if (tekst) {
      const r = await sendMail({
        to: ALARM_NAAR,
        subject: `Aanmaanmotor — ${oordeel.problemen.length} punt(en) die aandacht vragen`,
        html: `<pre style="font-family:ui-monospace,monospace;font-size:13px;white-space:pre-wrap">${
          tekst.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))
        }</pre>`,
      });
      gemaild = !!r?.sent;
      if (!r?.sent) console.warn('[cron-dunning-gezondheid] alarmmail niet verstuurd:', r?.reason);
    }

    console.log('[cron-dunning-gezondheid]', JSON.stringify({ gezond: oordeel.gezond, problemen: oordeel.problemen.length, gemaild }));
    return res.status(200).json({ ok: true, oordeel, cijfers, gemaild });
  } catch (e) {
    console.error('[cron-dunning-gezondheid] afgebroken:', e?.message || e);
    return res.status(500).json({ ok: false, error: e?.message || 'Interne fout' });
  }
}

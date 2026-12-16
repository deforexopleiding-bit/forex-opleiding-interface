// api/dunning-brief-terug.js
// POST → zet een verstuurde brief terug op NIET verstuurd (16 dec 2026, Maxim).
//
// Voor een verkeerde klik op "✉ Post" of "✓ Markeer verstuurd". Maakt
// sent_at / sent_via / sent_by_user_id leeg; de vorige stand gaat mee in de
// logboekregel (dunning_log 'brief_terug_niet_verstuurd'), er wordt niets
// gewist. Daarna volgt het bord in het LMS via de bestaande spiegel: de brief
// staat daar weer op "Te versturen", met een tijdlijnregel.
//
// Er gaat NIETS naar de klant en niets naar Teamleader. Een brief die al
// gemaild werd, blijft gemaild: dat zegt het scherm in de bevestiging.
//
// Request:  POST { brief_id: uuid, reden?: string (max 300) }
// Response: 200 { ok: true, vorige: { sent_via, sent_at }, lms }
// Errors:   400 MISSING_BRIEF_ID / NIET_VERSTUURD · 404 NOT_FOUND
//           409 GEWIJZIGD (intussen door iemand anders aangepast) · 500
//
// Permission: finance.incasso.manage (dezelfde als "als verstuurd markeren").

import { createUserClient, supabaseAdmin } from './supabase.js';
import { requirePermission } from './_lib/requirePermission.js';
import { spiegelBrieven } from './_lib/brieven-lms.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function makeHandler(deps = {}) {
  const db = deps.db || supabaseAdmin;
  const magHet = deps.requirePermission || requirePermission;
  const gebruiker = deps.gebruiker || (async (req) => {
    const { data: { user } } = await createUserClient(req).auth.getUser();
    return user || null;
  });
  const spiegel = deps.spiegelBrieven || spiegelBrieven;

  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ error: 'POST only' });
    }
    const user = await gebruiker(req);
    if (!user) return res.status(401).json({ error: 'Niet geauthenticeerd' });
    if (!(await magHet(req, 'finance.incasso.manage'))) {
      return res.status(403).json({ error: 'Geen rechten (finance.incasso.manage)' });
    }

    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    body = body || {};
    const briefId = body.brief_id ? String(body.brief_id).trim() : '';
    if (!UUID_RE.test(briefId)) {
      return res.status(400).json({ error: 'brief_id (uuid) vereist', code: 'MISSING_BRIEF_ID' });
    }
    const reden = typeof body.reden === 'string' ? body.reden.trim().slice(0, 300) : '';

    try {
      const { data: brief, error: brErr } = await db
        .from('dunning_briefs')
        .select('id, customer_id, sent_via, sent_at, sent_by_user_id, sent_to_email')
        .eq('id', briefId)
        .maybeSingle();
      if (brErr) throw new Error(brErr.message);
      if (!brief) return res.status(404).json({ error: 'Brief niet gevonden', code: 'NOT_FOUND' });
      if (!brief.sent_at) {
        return res.status(400).json({ error: 'Deze brief staat niet op verstuurd.', code: 'NIET_VERSTUURD' });
      }

      //  Voorwaardelijk op de stand die we lazen: twee klikken tegelijk = één wijziging.
      const { data: gewijzigd, error: updErr } = await db
        .from('dunning_briefs')
        .update({ sent_at: null, sent_via: null, sent_by_user_id: null })
        .eq('id', briefId)
        .eq('sent_at', brief.sent_at)
        .select('id');
      if (updErr) {
        console.error('[dunning-brief-terug] update failed:', updErr.message);
        return res.status(500).json({ error: updErr.message, code: 'DB_UPDATE_FAILED' });
      }
      if (!gewijzigd || gewijzigd.length === 0) {
        return res.status(409).json({ error: 'De brief werd intussen aangepast. Herlaad de lijst.', code: 'GEWIJZIGD' });
      }

      //  Logboekregel met de vorige stand: niets gaat verloren.
      const { error: logErr } = await db.from('dunning_log').insert({
        run_id: null, step_id: null,
        event_type: 'brief_terug_niet_verstuurd',
        payload: {
          customer_id: brief.customer_id,
          brief_id: briefId,
          vorige: {
            sent_via: brief.sent_via, sent_at: brief.sent_at,
            sent_by_user_id: brief.sent_by_user_id, sent_to_email: brief.sent_to_email || null,
          },
          door_user_id: user.id,
          door_email: user.email || null,
          reden: reden || null,
        },
      });
      if (logErr) console.error('[dunning-brief-terug] logboek:', logErr.message);

      //  Het bord in het LMS volgt: weer "Te versturen". Fail-soft (de uurlijkse verzoening haalt het in).
      let lms = null;
      try { lms = (await spiegel([briefId]))[0] || null; } catch (e) { console.error('[dunning-brief-terug] lms:', e?.message || e); }

      return res.status(200).json({ ok: true, vorige: { sent_via: brief.sent_via, sent_at: brief.sent_at }, lms });
    } catch (e) {
      console.error('[dunning-brief-terug]', e?.message || e);
      return res.status(500).json({ error: e?.message || 'Interne fout' });
    }
  };
}

export default makeHandler();

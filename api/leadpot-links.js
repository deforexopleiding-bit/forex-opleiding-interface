// api/leadpot-links.js
//
// Beheer van de persoonlijke leadpot-links per mentor.
//
// GET  → lijst: alle mentoren met hun code (of null), actief-vlag, of ze op de
//        uitsluitlijst staan, en de volledige deel-link. Beheerder (super_admin/
//        admin/manager) mag lezen.
// POST { action, mentor_user_id, ... }:
//        action 'aanmaken'   → maak een code voor een mentor zonder code
//        action 'vernieuwen' → vervang de code (oude link werkt niet meer)
//        action 'actief'     → zet actief aan/uit (body.actief: bool)
//        Muteren mag alleen een admin (super_admin/admin).
//
// De code zelf komt uit de DB-functie genereer_leadpot_code() (uniek). Links
// worden via de service-role geschreven; de rechten worden hier afgedwongen.

import { createUserClient, supabaseAdmin } from './supabase.js';
import { leadpotAdmin, leadpotBeheerder } from './_lib/leadpot-scope.js';
import { leadpotLinkBasis, bouwLinkUrl } from './_lib/leadpot-link-url.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Alle user-ids met de mentor-rol (profiles.role of user_roles). */
async function mentorIds() {
  const [p, ur] = await Promise.all([
    supabaseAdmin.from('profiles').select('id').eq('role', 'mentor'),
    supabaseAdmin.from('user_roles').select('user_id').eq('role', 'mentor'),
  ]);
  if (p.error) throw new Error('profiles: ' + p.error.message);
  if (ur.error) throw new Error('user_roles: ' + ur.error.message);
  const set = new Set();
  for (const r of p.data || []) set.add(r.id);
  for (const r of ur.data || []) set.add(r.user_id);
  return set;
}

async function lijst() {
  const ids = await mentorIds();
  const [profs, links, uitsl] = await Promise.all([
    supabaseAdmin.from('profiles').select('id, full_name, email, is_active').in('id', [...ids]),
    supabaseAdmin.from('mentor_leadpot_links').select('mentor_user_id, code, actief'),
    supabaseAdmin.from('commissie_uitsluiting').select('user_id'),
  ]);
  if (profs.error) throw new Error('profiles: ' + profs.error.message);
  if (links.error) throw new Error('links: ' + links.error.message);
  if (uitsl.error) throw new Error('uitsluiting: ' + uitsl.error.message);

  const linkPer = new Map((links.data || []).map((l) => [l.mentor_user_id, l]));
  const uitgesloten = new Set((uitsl.data || []).map((u) => u.user_id));
  const basis = leadpotLinkBasis();

  const mentoren = (profs.data || [])
    .map((p) => {
      const l = linkPer.get(p.id) || null;
      return {
        mentor_user_id: p.id,
        naam: p.full_name || p.email || 'onbekend',
        email: p.email || null,
        is_active: p.is_active !== false,
        code: l ? l.code : null,
        actief: l ? l.actief : false,
        uitgesloten: uitgesloten.has(p.id),
        link_url: l ? bouwLinkUrl(basis, l.code) : null,
      };
    })
    .sort((a, b) => a.naam.localeCompare(b.naam));

  return { mentoren, basis };
}

async function nieuweCode() {
  const { data, error } = await supabaseAdmin.rpc('genereer_leadpot_code', { p_len: 7 });
  if (error) throw new Error('code genereren: ' + error.message);
  return data;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');

  const supabase = createUserClient(req);
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Niet geauthenticeerd' });

  if (req.method === 'GET') {
    const { isBeheerder } = await leadpotBeheerder(req);
    if (!isBeheerder) return res.status(403).json({ error: 'Geen rechten (leadpot-beheer)' });
    try {
      return res.status(200).json(await lijst());
    } catch (e) {
      console.error('[leadpot-links] GET', e?.message || e);
      return res.status(500).json({ error: 'Interne fout' });
    }
  }

  if (req.method === 'POST') {
    const { isAdmin } = await leadpotAdmin(req);
    if (!isAdmin) return res.status(403).json({ error: 'Alleen een admin mag links beheren' });

    const b = req.body || {};
    const action = String(b.action || '');
    const mentor = String(b.mentor_user_id || '').trim();
    if (!UUID_RE.test(mentor)) return res.status(400).json({ error: 'mentor_user_id ontbreekt of is ongeldig' });

    try {
      if (action === 'aanmaken') {
        const bestaat = await supabaseAdmin.from('mentor_leadpot_links')
          .select('mentor_user_id').eq('mentor_user_id', mentor).maybeSingle();
        if (bestaat.data) return res.status(409).json({ error: 'Deze mentor heeft al een link' });
        const code = await nieuweCode();
        const { error } = await supabaseAdmin.from('mentor_leadpot_links')
          .insert({ mentor_user_id: mentor, code, actief: true, aangemaakt_door: user.id });
        if (error) throw new Error('aanmaken: ' + error.message);
        return res.status(200).json({ ok: true, code });
      }

      if (action === 'vernieuwen') {
        const code = await nieuweCode();
        const { data, error } = await supabaseAdmin.from('mentor_leadpot_links')
          .update({ code }).eq('mentor_user_id', mentor).select('mentor_user_id').maybeSingle();
        if (error) throw new Error('vernieuwen: ' + error.message);
        if (!data) return res.status(404).json({ error: 'Deze mentor heeft nog geen link' });
        return res.status(200).json({ ok: true, code });
      }

      if (action === 'actief') {
        const actief = b.actief === true;
        const { data, error } = await supabaseAdmin.from('mentor_leadpot_links')
          .update({ actief }).eq('mentor_user_id', mentor).select('mentor_user_id').maybeSingle();
        if (error) throw new Error('actief: ' + error.message);
        if (!data) return res.status(404).json({ error: 'Deze mentor heeft nog geen link' });
        return res.status(200).json({ ok: true, actief });
      }

      return res.status(400).json({ error: 'onbekende action' });
    } catch (e) {
      console.error('[leadpot-links] POST', action, e?.message || e);
      return res.status(500).json({ error: 'Interne fout' });
    }
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'GET of POST' });
}

// api/leadpot-uitsluiting.js
//
// Beheer van de commissie-uitsluitlijst: accounts die nergens meetellen voor
// commissie/omzet (eigenaars, testaccounts). Alleen een admin (super_admin/
// admin) mag dit lezen en muteren.
//
// GET  → lijst met namen.
// POST { action, user_id, reden? }:
//        'toevoegen'  → zet een account op de lijst
//        'verwijderen'→ haal een account van de lijst

import { createUserClient, supabaseAdmin } from './supabase.js';
import { leadpotAdmin } from './_lib/leadpot-scope.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function lijst() {
  const { data, error } = await supabaseAdmin
    .from('commissie_uitsluiting')
    .select('user_id, reden, aangemaakt_op')
    .order('aangemaakt_op', { ascending: true });
  if (error) throw new Error('uitsluiting: ' + error.message);
  const ids = (data || []).map((r) => r.user_id);
  let profs = new Map();
  if (ids.length) {
    const p = await supabaseAdmin.from('profiles').select('id, full_name, email').in('id', ids);
    if (!p.error) profs = new Map((p.data || []).map((x) => [x.id, x]));
  }
  return (data || []).map((r) => {
    const p = profs.get(r.user_id);
    return {
      user_id: r.user_id,
      naam: p ? (p.full_name || p.email || 'onbekend') : 'onbekend',
      email: p ? (p.email || null) : null,
      reden: r.reden || '',
      aangemaakt_op: r.aangemaakt_op,
    };
  });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');

  const supabase = createUserClient(req);
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Niet geauthenticeerd' });

  const { uid, isAdmin } = await leadpotAdmin(req);
  if (!isAdmin || !uid) return res.status(403).json({ error: 'Alleen een admin mag de uitsluitlijst beheren' });

  if (req.method === 'GET') {
    try {
      return res.status(200).json({ lijst: await lijst() });
    } catch (e) {
      console.error('[leadpot-uitsluiting] GET', e?.message || e);
      return res.status(500).json({ error: 'Interne fout' });
    }
  }

  if (req.method === 'POST') {
    const b = req.body || {};
    const action = String(b.action || '');
    const target = String(b.user_id || '').trim();
    if (!UUID_RE.test(target)) return res.status(400).json({ error: 'user_id ontbreekt of is ongeldig' });

    try {
      if (action === 'toevoegen') {
        const reden = typeof b.reden === 'string' ? b.reden.trim().slice(0, 500) : '';
        const { error } = await supabaseAdmin.from('commissie_uitsluiting')
          .upsert({ user_id: target, reden, aangemaakt_door: uid }, { onConflict: 'user_id' });
        if (error) throw new Error('toevoegen: ' + error.message);
        return res.status(200).json({ ok: true });
      }
      if (action === 'verwijderen') {
        const { error } = await supabaseAdmin.from('commissie_uitsluiting')
          .delete().eq('user_id', target);
        if (error) throw new Error('verwijderen: ' + error.message);
        return res.status(200).json({ ok: true });
      }
      return res.status(400).json({ error: 'onbekende action' });
    } catch (e) {
      console.error('[leadpot-uitsluiting] POST', action, e?.message || e);
      return res.status(500).json({ error: 'Interne fout' });
    }
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'GET of POST' });
}

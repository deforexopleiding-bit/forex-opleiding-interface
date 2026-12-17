// api/onboarding-gepland.js
//
// GEPLANDE AANMELDINGEN (Maxim, 17 dec 2026) — zie api/_lib/onboarding-gepland.js.
//
//   GET  → { actief, rijen:[{ id, klant, traject, start_date, uitvoeren_op,
//            status, pogingen, fout, onboarding_id, resultaat, ... }] }
//          (open planningen + wat de laatste 14 dagen uitgevoerd/geannuleerd werd)
//   POST { actie:'nu_uitvoeren', id } → maakt de onboarding NU aan via de gewone
//          flow (stuurt dus meteen de welkomstmail, WhatsApp en LMS-uitnodiging).
//   POST { actie:'annuleren', id }    → planning op 'geannuleerd'; er gebeurt niets.
//
// Recht: onboarding.create (zelfde als de knop Aanmelden). Plannen zelf gebeurt
// (nog) zonder scherm; zie docs/sql-migrations/2026-12-17-onboarding-gepland.sql.

import { createUserClient, supabaseAdmin } from './supabase.js';
import { requirePermission } from './_lib/requirePermission.js';
import { TABEL, isTabelOntbreekt, voerUit } from './_lib/onboarding-gepland.js';
import { maakOnboarding } from './onboarding-create.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const klantNaam = (c) => {
  if (!c) return null;
  if (c.is_company && c.company_name) return c.company_name;
  return `${(c.first_name || '').trim()} ${(c.last_name || '').trim()}`.trim() || c.company_name || null;
};

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const { data: { user } } = await createUserClient(req).auth.getUser();
  if (!user) return res.status(401).json({ error: 'Niet geauthenticeerd' });
  if (!(await requirePermission(req, 'onboarding.create'))) {
    return res.status(403).json({ error: 'Geen rechten (onboarding.create)' });
  }

  try {
    if (req.method === 'GET') {
      const sinds = new Date(Date.now() - 14 * 86400000).toISOString();
      const { data, error } = await supabaseAdmin.from(TABEL)
        .select('id, customer_id, traject_id, deal_id, start_date, uitvoeren_op, status, pogingen, fout, onboarding_id, resultaat, notitie, aangemaakt_op, gestart_op, uitgevoerd_op, uitgevoerd_door, geannuleerd_op')
        .or(`status.in.(gepland,bezig,mislukt),uitgevoerd_op.gte.${sinds},geannuleerd_op.gte.${sinds}`)
        .order('uitvoeren_op', { ascending: true })
        .limit(100);
      if (error) {
        if (isTabelOntbreekt(error)) return res.status(200).json({ actief: false, rijen: [] });
        throw new Error(error.message);
      }
      const rijen = data || [];
      const klantIds = [...new Set(rijen.map((r) => r.customer_id))];
      const trajIds = [...new Set(rijen.map((r) => r.traject_id))];
      const [klanten, trajecten] = await Promise.all([
        klantIds.length ? supabaseAdmin.from('customers').select('id, first_name, last_name, company_name, is_company').in('id', klantIds) : { data: [] },
        trajIds.length ? supabaseAdmin.from('onboarding_trajecten').select('id, label').in('id', trajIds) : { data: [] },
      ]);
      const kMap = new Map((klanten.data || []).map((c) => [c.id, klantNaam(c)]));
      const tMap = new Map((trajecten.data || []).map((t) => [t.id, t.label]));
      return res.status(200).json({
        actief: true,
        rijen: rijen.map((r) => ({ ...r, klant: kMap.get(r.customer_id) || null, traject: tMap.get(r.traject_id) || null })),
      });
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ error: 'GET of POST' });
    }
    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!UUID_RE.test(id)) return res.status(400).json({ error: 'id (uuid) vereist' });

    if (body.actie === 'nu_uitvoeren') {
      const u = await voerUit(supabaseAdmin, id, { door: user.id, maak: maakOnboarding, vanStatussen: ['gepland', 'mislukt', 'bezig'] });
      if (u.ok) return res.status(200).json({ ok: true, onboarding_id: u.onboarding_id, resultaat: u.resultaat });
      return res.status(u.status >= 400 && u.status < 600 ? u.status : 500).json({ ok: false, error: u.fout, code: u.code });
    }

    if (body.actie === 'annuleren') {
      const { data, error } = await supabaseAdmin.from(TABEL)
        .update({ status: 'geannuleerd', geannuleerd_op: new Date().toISOString(), geannuleerd_door: user.id })
        .eq('id', id).in('status', ['gepland', 'mislukt'])
        .select('id');
      if (error) {
        if (isTabelOntbreekt(error)) return res.status(503).json({ error: 'Geplande aanmeldingen zijn nog niet actief', code: 'GEPLAND_NIET_ACTIEF' });
        throw new Error(error.message);
      }
      if (!data || !data.length) return res.status(409).json({ error: 'Deze planning is niet meer te annuleren (al bezig, uitgevoerd of geannuleerd)' });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: "actie moet 'nu_uitvoeren' of 'annuleren' zijn" });
  } catch (e) {
    console.error('[onboarding-gepland]', e?.message || e);
    return res.status(500).json({ error: e?.message || 'Interne fout' });
  }
}

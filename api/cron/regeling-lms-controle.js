// api/cron/regeling-lms-controle.js
//
// DE REGELINGEN VAN HET BORD, ELKE OCHTEND (24 nov 2026, Maxim). Dun: auth en
// doorgeven; de logica staat in api/_lib/regeling-lms.js + regeling-controle.js.
// Gebroken belofte of nieuwe vervallen factuur → het dossier terug op het bord.
//
// AUTH: Authorization: Bearer ${CRON_SECRET}. DROOGLOOP: ?dry=1.

import { controleerRegelingen } from '../_lib/regeling-lms.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  const secret = process.env.CRON_SECRET || null;
  const auth = req.headers['authorization'] || '';
  if (!secret || auth !== ('Bearer ' + secret)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const uit = await controleerRegelingen({ dry: String(req.query?.dry || '') === '1' });
    return res.status(uit.ok ? 200 : 503).json(uit);
  } catch (e) {
    console.error('[cron regeling-lms-controle]', e?.message || e);
    return res.status(500).json({ ok: false, error: e?.message || 'Interne fout' });
  }
}

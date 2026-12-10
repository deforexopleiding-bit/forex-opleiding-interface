// api/cron-dunning-duwtje.js
//
// Vriendelijk duwtje (10 dec 2026): elke halfuur één ronde. Zie
// api/_lib/dunning-duwtje.js (regels) en dunning-duwtje-server.js (IO).
//
// Auth: Authorization: Bearer $CRON_SECRET.
// ?dry=1 → alleen de lijst, nooit verzenden (ook niet als het duwtje aan staat).
//
// Zonder instelling `dunning_duwtje.aan = true` en een goedgekeurde template
// verstuurt deze cron niets; hij laat dan alleen de dry-run-lijst achter in
// dunning_log (event 'duwtje_ronde').

import { checkCronAuth } from './supabase.js';
import { runDuwtje } from './_lib/dunning-duwtje-server.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Alleen GET en POST' });
  }
  const auth = checkCronAuth(req);
  if (!auth.ok) return res.status(auth.status).json(auth.body);

  const dry = String(req.query?.dry || '') === '1';
  try {
    const uit = await runDuwtje({ forceerDryRun: dry });
    console.log('[cron-dunning-duwtje]', JSON.stringify({
      modus: uit.modus, template: uit.template?.status, kandidaten: uit.kandidaten.length,
      verstuurd: uit.verstuurd.length, mislukt: uit.mislukt.length, niet_omdat: uit.niet_verzonden_omdat,
    }));
    return res.status(200).json({ ok: true, ...uit });
  } catch (e) {
    console.error('[cron-dunning-duwtje] afgebroken:', e?.message || e);
    return res.status(500).json({ ok: false, error: e?.message || 'Interne fout' });
  }
}

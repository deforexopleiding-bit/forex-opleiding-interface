// api/cron/onboarding-gepland.js
//
// Elk uur 07:05–17:05 UTC (08:05–18:05 Brussel in de winter): voert de
// GEPLANDE AANMELDINGEN uit waarvan de dag gekomen is (Maxim, 17 dec 2026).
// Dezelfde flow als de knop Aanmelden — studentrij in het LMS, LMS-uitnodiging,
// WhatsApp, automation on_onboarding_created (de welkomstmail). Zie
// api/_lib/onboarding-gepland.js voor de claim en de herkansingen.
//
// Elk uur opnieuw, zodat een storing om 08:05 (LMS of mail even weg) een uur
// later vanzelf opnieuw geprobeerd wordt (max 3 pogingen). Lukt het niet, dan
// staat de planning op "mislukt" in Onboarding › Actief met de knop "Nu aanmaken".
//
// ?dry=1 → enkel tonen wat er zou gebeuren, niets schrijven, niets versturen.
// AUTH: Authorization: Bearer ${CRON_SECRET}.

import { supabaseAdmin } from '../supabase.js';
import { dagBrussel } from '../_lib/onboarding-auto-afronden.js';
import { TABEL, isTabelOntbreekt, isTeDoen, voerUit } from '../_lib/onboarding-gepland.js';
import { maakOnboarding } from '../onboarding-create.js';

const MAX_PER_LOOP = 5;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const secret = process.env.CRON_SECRET || null;
  if (!secret || (req.headers['authorization'] || '') !== 'Bearer ' + secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const dry = req.query?.dry === '1' || req.query?.dry === 'true';
  const vandaag = dagBrussel();
  const uit = { ok: true, dry, vandaag, te_doen: [], uitgevoerd: [], mislukt: [] };

  const { data: rijen, error } = await supabaseAdmin.from(TABEL)
    .select('id, customer_id, status, uitvoeren_op, start_date, pogingen, gestart_op')
    .in('status', ['gepland', 'bezig'])
    .lte('uitvoeren_op', vandaag)
    .order('uitvoeren_op', { ascending: true })
    .limit(50);
  if (error) {
    if (isTabelOntbreekt(error)) return res.status(200).json({ ...uit, reden: 'tabel ontbreekt (migratie 2026-12-17-onboarding-gepland.sql)' });
    console.error('[cron onboarding-gepland] lezen:', error.message);
    return res.status(500).json({ ok: false, error: error.message });
  }

  const nu = new Date();
  const teDoen = (rijen || []).filter((r) => isTeDoen(r, vandaag, nu)).slice(0, MAX_PER_LOOP);
  uit.te_doen = teDoen.map((r) => ({ id: r.id, uitvoeren_op: r.uitvoeren_op, start: r.start_date, status: r.status }));
  if (dry) return res.status(200).json(uit);

  for (const r of teDoen) {
    try {
      const u = await voerUit(supabaseAdmin, r.id, { door: 'cron', maak: maakOnboarding, nu });
      if (u.ok) uit.uitgevoerd.push({ id: r.id, onboarding_id: u.onboarding_id, resultaat: u.resultaat });
      else uit.mislukt.push({ id: r.id, status: u.status, fout: u.fout, nu: u.nieuweStatus || null });
    } catch (e) {
      console.error('[cron onboarding-gepland]', r.id, e?.message || e);
      uit.mislukt.push({ id: r.id, fout: e?.message || String(e) });
    }
  }
  console.log('[cron onboarding-gepland]', JSON.stringify({ vandaag, uitgevoerd: uit.uitgevoerd.length, mislukt: uit.mislukt.length }));
  return res.status(200).json(uit);
}

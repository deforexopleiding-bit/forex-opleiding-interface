// api/leadpot-qr.js
//
// GET ?code=<code>&bron=kaart → een QR-code (PNG data-URL + SVG) voor de
// deel-link van een mentor, plus de URL zelf. Voor op een kaartje of poster.
//
// Mag: een beheerder (super_admin/admin/manager) voor elke mentor, of een
// mentor voor zijn EIGEN code. Zo kan het beheerscherm QR's downloaden en kan
// (in Fase B) de mentor zijn eigen QR ophalen.

import QRCode from 'qrcode';
import { createUserClient, supabaseAdmin } from './supabase.js';
import { leadpotBeheerder } from './_lib/leadpot-scope.js';
import { leadpotLinkBasis, bouwLinkUrl } from './_lib/leadpot-link-url.js';

const BRONNEN = new Set(['link', 'kaart', 'event']);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return res.status(405).json({ error: 'GET only' }); }

  const supabase = createUserClient(req);
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Niet geauthenticeerd' });

  const q = req.query || {};
  const code = String(q.code || '').trim();
  if (!code) return res.status(400).json({ error: 'code vereist' });
  const bron = BRONNEN.has(String(q.bron || '')) ? String(q.bron) : undefined;

  try {
    const { data: link, error } = await supabaseAdmin
      .from('mentor_leadpot_links')
      .select('mentor_user_id, code, actief')
      .eq('code', code).maybeSingle();
    if (error) throw new Error('link lezen: ' + error.message);
    if (!link) return res.status(404).json({ error: 'Onbekende code' });

    const { uid, isBeheerder } = await leadpotBeheerder(req);
    if (!isBeheerder && link.mentor_user_id !== uid) {
      return res.status(403).json({ error: 'Geen rechten voor deze code' });
    }

    const url = bouwLinkUrl(leadpotLinkBasis(), link.code, bron);
    const opties = { errorCorrectionLevel: 'M', margin: 2, color: { dark: '#10284A', light: '#FFFFFF' } };
    const [png, svg] = await Promise.all([
      QRCode.toDataURL(url, { ...opties, width: 1024 }),
      QRCode.toString(url, { ...opties, type: 'svg' }),
    ]);
    return res.status(200).json({ url, code: link.code, actief: link.actief, png, svg });
  } catch (e) {
    console.error('[leadpot-qr]', e?.message || e);
    return res.status(500).json({ error: 'Interne fout' });
  }
}

// api/leadpot-mijn.js
//
// Fase B — "Mijn leadpot" (mentor). Een gescopet lees-endpoint: het geeft ALTIJD
// alleen de EIGEN leads terug (eigenaar_id = de uid van de ingelogde mentor),
// plus zijn eigen deel-link + code. Zo hoeft de mentor geen team-permKeys
// (opvolging/leads) te krijgen; de privacy-grens blijft hard.
//
// Lezen gaat via de service-role (supabaseAdmin, RLS geldt daar niet), dus de
// eigenaar-filter staat hier expliciet, net als bij de andere lead-lees-
// endpoints (api/_lib/leadpot-scope.js).
//
// GET -> {
//   link:   { code, actief, url } | null,
//   leads:  [ { id, naam, email, telefoon, bron, traject, status, aangemaakt, afspraak_op } ],
//   per_status: { nieuw, opgevolgd, gewonnen, verloren },
//   totaal
// }

import { supabaseAdmin } from './supabase.js';
import { leadpotScope } from './_lib/leadpot-scope.js';
import { leadpotLinkBasis, bouwLinkUrl } from './_lib/leadpot-link-url.js';

const LEAD_SELECT = 'id, naam, email, telefoon, bron, traject, status, aangemaakt, afspraak_op';
const STATUSSEN = ['nieuw', 'opgevolgd', 'gewonnen', 'verloren'];

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');

  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Methode niet toegestaan' });
    return;
  }

  const { uid } = await leadpotScope(req);
  if (!uid) {
    res.status(401).json({ error: 'Niet ingelogd' });
    return;
  }

  try {
    // Eigen deel-link (kan ontbreken: dan heeft de mentor nog geen code).
    const linkRes = await supabaseAdmin
      .from('mentor_leadpot_links')
      .select('code, actief')
      .eq('mentor_user_id', uid)
      .maybeSingle();
    if (linkRes.error) throw new Error('links: ' + linkRes.error.message);

    let link = null;
    if (linkRes.data && linkRes.data.code) {
      const basis = leadpotLinkBasis();
      link = {
        code: linkRes.data.code,
        actief: linkRes.data.actief !== false,
        url: bouwLinkUrl(basis, linkRes.data.code, 'link'),
      };
    }

    // Eigen leads (niet verwijderd), nieuwste eerst.
    const leadsRes = await supabaseAdmin
      .from('leads')
      .select(LEAD_SELECT)
      .eq('eigenaar_id', uid)
      .is('verwijderd_op', null)
      .order('aangemaakt', { ascending: false })
      .limit(1000);
    if (leadsRes.error) throw new Error('leads: ' + leadsRes.error.message);

    const leads = leadsRes.data || [];
    const perStatus = Object.fromEntries(STATUSSEN.map((s) => [s, 0]));
    for (const l of leads) {
      const s = String(l.status || '').trim();
      if (Object.prototype.hasOwnProperty.call(perStatus, s)) perStatus[s] += 1;
    }

    res.status(200).json({ link, leads, per_status: perStatus, totaal: leads.length });
  } catch (e) {
    console.error('[leadpot-mijn]', e?.message || e);
    res.status(500).json({ error: 'Kon de leadpot niet laden' });
  }
}

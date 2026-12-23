// api/leads-eigenaar-verzetten.js
//
// POST { lead_id, naar_user_id?, reden? } → verzet de eigenaar van een lead.
//   naar_user_id leeg/weg → eigenaar weghalen (lead terug in de pot).
//
// ALLEEN een admin (super_admin/admin) mag dit. De wijziging loopt via de
// DB-functie verzet_lead_eigenaar(), die:
//   - zelf opnieuw controleert dat de beller admin is (vangnet),
//   - de transactie-vlag zet die de guard-trigger trg_leadpot_eigenaar_guard
//     laat passeren (zonder die vlag blokkeert de guard elke eigenaar-wijziging),
//   - de wijziging logt in lead_eigenaar_audit (van wie, naar wie, door wie).
//
// Zo is dit het ENIGE pad waarlangs de eigenaar van een bestaande lead verandert
// (ook de eerste toewijzing met de hand); leads-update.js kan het niet meer.

import { createUserClient, supabaseAdmin } from './supabase.js';
import { leadpotAdmin } from './_lib/leadpot-scope.js';
import { buildVerzetInput } from './_lib/leadpot-verzet-input.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'POST only' }); }

  const supabase = createUserClient(req);
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Niet geauthenticeerd' });

  const { uid, isAdmin } = await leadpotAdmin(req);
  if (!isAdmin || !uid) {
    return res.status(403).json({ error: 'Alleen een admin mag een lead verzetten' });
  }

  const inp = buildVerzetInput(req.body);
  if (inp.error) return res.status(422).json({ error: inp.error });

  try {
    const { data, error } = await supabaseAdmin.rpc('verzet_lead_eigenaar', {
      p_lead_id: inp.leadId,
      p_naar_user_id: inp.naar,
      p_door_user_id: uid,
      p_reden: inp.reden,
    });
    if (error) throw new Error('verzet_lead_eigenaar: ' + error.message);

    if (data && data.ok === false) {
      const status = { geen_admin: 403, lead_niet_gevonden: 404 }[data.reden] || 422;
      return res.status(status).json({ error: data.reden || 'verzetten mislukt' });
    }
    return res.status(200).json({ ok: true, van: data?.van ?? null, naar: data?.naar ?? null });
  } catch (e) {
    console.error('[leads-eigenaar-verzetten]', e?.message || e);
    return res.status(500).json({ error: 'Interne fout' });
  }
}

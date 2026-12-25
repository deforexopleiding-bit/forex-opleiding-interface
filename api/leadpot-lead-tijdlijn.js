// api/leadpot-lead-tijdlijn.js
//
// Fase B, wens c — GET ?lead_id=<uuid>: de tijdlijn van één lead (notities,
// statuswijzigingen en afspraken, nieuwste eerst) + de huidige vervolgafspraak.
//
// Gescopet: een mentor mag alleen een EIGEN lead lezen (eisLeadEigenaarschap).
// Lezen via de service-role; de eigenaar-check staat expliciet hier.

import { supabaseAdmin } from './supabase.js';
import { leadpotScope, eisLeadEigenaarschap } from './_lib/leadpot-scope.js';
import { leesTijdlijn } from './_lib/leadpot-tijdlijn.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'GET') { res.status(405).json({ error: 'Methode niet toegestaan' }); return; }

  const { uid } = await leadpotScope(req);
  if (!uid) { res.status(401).json({ error: 'Niet ingelogd' }); return; }

  const leadId = String((req.query || {}).lead_id || '').trim();
  if (!UUID_RE.test(leadId)) { res.status(400).json({ error: 'lead_id ontbreekt of is ongeldig' }); return; }

  // Eigendoms-check (mentor: alleen eigen lead; niet-mentor gaat door).
  if (!(await eisLeadEigenaarschap(req, res, leadId))) return;

  try {
    const leadRes = await supabaseAdmin
      .from('leads')
      .select('id, naam, email, status')
      .eq('id', leadId)
      .is('verwijderd_op', null)
      .maybeSingle();
    if (leadRes.error) throw new Error('lead lezen: ' + leadRes.error.message);
    if (!leadRes.data) { res.status(404).json({ error: 'Deze lead bestaat niet (meer).' }); return; }

    const { volgende_stap, items } = await leesTijdlijn(supabaseAdmin, { leadId });
    res.status(200).json({ lead: leadRes.data, volgende_stap, items });
  } catch (e) {
    console.error('[leadpot-lead-tijdlijn]', e?.message || e);
    res.status(500).json({ error: 'Kon de tijdlijn niet laden' });
  }
}

// api/leadpot-lead-voortgang.js
//
// Fase B, wens e — GET ?lead_id=<uuid>: de Lab-voortgang van één EIGEN lead,
// ALLEEN-LEZEN. Geen ruwe quizantwoorden, geen kwalificatie, geen trades: enkel
// de stand (account, status, stap/voortgang/minuten) plus de verlengteller voor
// de knop in de UI.
//
// Hergebruikt de bestaande lab-lezer (leesDossier) en wijzigt niets in het LMS.
// Gescopet: een mentor mag alleen een EIGEN lead lezen (eisLeadEigenaarschap).

import { supabaseAdmin } from './supabase.js';
import { leadpotScope, eisLeadEigenaarschap } from './_lib/leadpot-scope.js';
import { leesDossier } from './_lib/lab-dossier.js';
import { telVerlengingen, VERLENG_MAX } from './_lib/leadpot-tijdlijn.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'GET') { res.status(405).json({ error: 'Methode niet toegestaan' }); return; }

  const { uid } = await leadpotScope(req);
  if (!uid) { res.status(401).json({ error: 'Niet ingelogd' }); return; }

  const leadId = String((req.query || {}).lead_id || '').trim();
  if (!UUID_RE.test(leadId)) { res.status(400).json({ error: 'lead_id ontbreekt of is ongeldig' }); return; }

  if (!(await eisLeadEigenaarschap(req, res, leadId))) return;

  try {
    const leadRes = await supabaseAdmin
      .from('leads').select('id, naam, email').eq('id', leadId).is('verwijderd_op', null).maybeSingle();
    if (leadRes.error) throw new Error('lead lezen: ' + leadRes.error.message);
    if (!leadRes.data) { res.status(404).json({ error: 'Deze lead bestaat niet (meer).' }); return; }

    const dossier = await leesDossier({ leadId });

    // Verlengteller: zelfde regel als de DB-rpc (beheerders tellen niet mee).
    const isBeheerder = async (u) => {
      try {
        const { data } = await supabaseAdmin.rpc('is_leadpot_beheerder', { p_uid: u });
        return data === true;
      } catch (e) {
        console.warn('[leadpot-lead-voortgang] is_leadpot_beheerder:', e?.message || e);
        return false;
      }
    };
    const verlengAantal = await telVerlengingen(supabaseAdmin, { leadId, isBeheerder });

    const acc = dossier?.account || null;
    const s = dossier?.sessie || null;

    res.status(200).json({
      lead: leadRes.data,
      heeft_lab_account: !!acc,
      toegang_tot: acc?.toegang_tot || null,
      eerste_login_op: acc?.eerste_login_op || null,
      laatste_login_op: acc?.laatste_login_op || null,
      sessie_geboekt_op: acc?.sessie_geboekt_op || null,
      status: dossier?.status || null,
      sessie: s ? {
        stap: s.stap, stappen: s.stappen, voortgang: s.voortgang,
        minuten: s.minuten, bijgewerkt_op: s.bijgewerkt_op, afgerond: s.afgerond,
      } : null,
      verleng_aantal: verlengAantal,
      verleng_max: VERLENG_MAX,
    });
  } catch (e) {
    console.error('[leadpot-lead-voortgang]', e?.message || e);
    res.status(500).json({ error: 'Kon de voortgang niet laden' });
  }
}

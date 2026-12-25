// api/leadpot-lead-verlengen.js
//
// Fase B, wens d — POST { lead_id }: de mentor verlengt de 7-daagse van zijn
// EIGEN lead met 7 dagen, hoogstens 2x per lead (admin/manager onbeperkt).
//
// De teller zit in de CRM-database (verlenging-pogingen in de leadpot-tijdlijn),
// de 7-daagse in de LMS-database (hlms_lab_lead.toegang_tot). Twee databases, dus
// geen gedeelde transactie. Daarom: RESERVEREN-ONDER-LOCK, dan LMS, met
// compensatie.
//   1. leadpot_verleng_reserveren() telt + schrijft de 'verlenging'-poging onder
//      een advisory lock per lead. Twee gelijktijdige kliks gaan om de beurt, dus
//      ze kunnen samen nooit een 3e verlenging maken. De rpc weigert (ok:false,
//      reden 'limiet') als de mentorlimiet bereikt is; dan schrijven we niets.
//   2. Pas daarna de LMS-schrijf (toegang_tot = max(toegang_tot, nu) + 7 dagen).
//      Mislukt die, dan verwijderen we de zojuist geschreven poging weer (via de
//      service-role, die de append-only trigger mag passeren). Zo bestaat er nooit
//      een verlenging in de tijdlijn zonder echte LMS-verlenging. Lukt ook het
//      terugdraaien niet, dan loggen we een console.error met het lead_id.
//
// Gescopet: een mentor mag alleen een EIGEN lead verlengen (eisLeadEigenaarschap).

import { supabaseAdmin } from './supabase.js';
import { leadpotScope, eisLeadEigenaarschap } from './_lib/leadpot-scope.js';
import { zorgVoorLeadpotTaak } from './_lib/leadpot-tijdlijn.js';
import { getDfoLmsClient } from './_lib/dfo-lms-db.js';
import { toegangTotVanaf } from './_lib/lab-config.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') { res.status(405).json({ error: 'Methode niet toegestaan' }); return; }

  const { uid } = await leadpotScope(req);
  if (!uid) { res.status(401).json({ error: 'Niet ingelogd' }); return; }

  const b = req.body || {};
  const leadId = String(b.lead_id || '').trim();
  if (!UUID_RE.test(leadId)) { res.status(400).json({ error: 'lead_id ontbreekt of is ongeldig' }); return; }

  if (!(await eisLeadEigenaarschap(req, res, leadId))) return;

  try {
    const leadRes = await supabaseAdmin
      .from('leads')
      .select('id, naam, email, telefoon, eigenaar_id')
      .eq('id', leadId)
      .is('verwijderd_op', null)
      .maybeSingle();
    if (leadRes.error) throw new Error('lead lezen: ' + leadRes.error.message);
    if (!leadRes.data) { res.status(404).json({ error: 'Deze lead bestaat niet (meer).' }); return; }
    const lead = leadRes.data;

    const email = String(lead.email || '').trim().toLowerCase();
    if (!email) { res.status(409).json({ error: 'Deze lead heeft nog geen 7-daagse', reden: 'geen_account' }); return; }

    const lms = getDfoLmsClient();
    if (!lms) { res.status(503).json({ error: 'LMS niet beschikbaar' }); return; }

    const { data: ll, error: le } = await lms
      .from('hlms_lab_lead').select('id, toegang_tot').ilike('email', email).limit(1);
    if (le) throw new Error('hlms_lab_lead lezen: ' + le.message);
    const labLead = (ll || [])[0] || null;
    if (!labLead) { res.status(409).json({ error: 'Deze lead heeft nog geen 7-daagse', reden: 'geen_account' }); return; }

    // Auteur-naam voor in de tijdlijn (server-side uit profiles, nooit uit de body).
    let actorNaam = null;
    const prof = await supabaseAdmin.from('profiles').select('full_name, email').eq('id', uid).maybeSingle();
    if (!prof.error && prof.data) actorNaam = prof.data.full_name || prof.data.email || null;

    // De leadpot-taak waaronder de verlenging-poging komt te staan.
    const taak = await zorgVoorLeadpotTaak(supabaseAdmin, { lead });

    // Nieuwe einddatum: verleng vanaf de LATERE van (huidige toegang, nu), zodat
    // een nog lopende 7-daagse er netjes 7 dagen bij krijgt i.p.v. terug te vallen.
    const nu = new Date();
    const huidig = labLead.toegang_tot ? new Date(labLead.toegang_tot) : null;
    const basis = (huidig && huidig.getTime() > nu.getTime()) ? huidig : nu;
    const nieuwTot = toegangTotVanaf(basis);
    const resultaat = 'Toegang verlengd tot ' + String(nieuwTot).slice(0, 10);

    // 1) Reserveren onder lock: telt + schrijft de poging, of weigert bij limiet.
    const { data: r, error: re } = await supabaseAdmin.rpc('leadpot_verleng_reserveren', {
      p_taak_id: taak.id,
      p_lead_id: leadId,
      p_door_user_id: uid,
      p_door_naam: actorNaam,
      p_resultaat: resultaat,
    });
    if (re) throw new Error('reserveren: ' + re.message);
    if (r && r.ok === false) {
      res.status(200).json({ ok: false, reden: r.reden || 'limiet', aantal: r.aantal ?? null });
      return;
    }
    const pogingId = r?.poging_id || null;

    // 2) LMS-schrijf. Mislukt die, draai de poging terug (compensatie).
    const { error: lmsErr } = await lms.from('hlms_lab_lead')
      .update({ toegang_tot: nieuwTot }).eq('id', labLead.id);
    if (lmsErr) {
      if (pogingId) {
        const { error: delErr } = await supabaseAdmin.from('opvolging_pogingen').delete().eq('id', pogingId);
        if (delErr) {
          console.error('[leadpot-lead-verlengen] compensatie mislukt, verlenging-poging blijft staan.'
            + ' lead_id=' + leadId + ' poging_id=' + pogingId + ' fout=' + delErr.message);
        }
      }
      res.status(502).json({ error: 'Verlengen in het LMS mislukte' });
      return;
    }

    res.status(200).json({ ok: true, aantal: r?.aantal ?? null, toegang_tot: nieuwTot });
  } catch (e) {
    console.error('[leadpot-lead-verlengen]', e?.message || e);
    res.status(500).json({ error: 'Kon de verlenging niet verwerken' });
  }
}

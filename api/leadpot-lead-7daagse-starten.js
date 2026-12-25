// api/leadpot-lead-7daagse-starten.js
//
// Fase B, wens d — POST { lead_id, toestemming }: start een 7-daagse voor een
// EIGEN lead die er nog geen heeft. Gebruikt EXACT hetzelfde provisioning-pad als
// handmatig toevoegen (#2018): zorgVoorLabAccount, met dezelfde toestemmingseis.
// Dit telt NIET als een verlenging; het wordt als status-poging '7-daagse gestart'
// in de tijdlijn gezet.
//
// Alleen als er nog GEEN lab-account op het e-mailadres staat (de knop in de UI
// wordt ook alleen dan getoond). Bestaat er al een, dan 409.
//
// Gescopet: een mentor mag dit alleen voor een EIGEN lead (eisLeadEigenaarschap).

import { supabaseAdmin } from './supabase.js';
import { leadpotScope, eisLeadEigenaarschap } from './_lib/leadpot-scope.js';
import { zorgVoorLeadpotTaak, logPoging, SOORT_STATUS } from './_lib/leadpot-tijdlijn.js';
import { getDfoLmsClient } from './_lib/dfo-lms-db.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Voornaam uit de lead: expliciet veld, anders het eerste woord van naam. */
function voornaamVan(lead) {
  if (lead.voornaam && String(lead.voornaam).trim()) return String(lead.voornaam).trim();
  const naam = String(lead.naam || '').trim();
  return naam ? naam.split(/\s+/)[0] : null;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') { res.status(405).json({ error: 'Methode niet toegestaan' }); return; }

  const { uid } = await leadpotScope(req);
  if (!uid) { res.status(401).json({ error: 'Niet ingelogd' }); return; }

  const b = req.body || {};
  const leadId = String(b.lead_id || '').trim();
  if (!UUID_RE.test(leadId)) { res.status(400).json({ error: 'lead_id ontbreekt of is ongeldig' }); return; }
  if (b.toestemming !== true) { res.status(400).json({ error: 'Toestemming is verplicht' }); return; }

  if (!(await eisLeadEigenaarschap(req, res, leadId))) return;

  try {
    const leadRes = await supabaseAdmin
      .from('leads')
      .select('id, naam, voornaam, achternaam, email, telefoon, eigenaar_id')
      .eq('id', leadId)
      .is('verwijderd_op', null)
      .maybeSingle();
    if (leadRes.error) throw new Error('lead lezen: ' + leadRes.error.message);
    if (!leadRes.data) { res.status(404).json({ error: 'Deze lead bestaat niet (meer).' }); return; }
    const lead = leadRes.data;

    const email = String(lead.email || '').trim().toLowerCase();
    if (!email) { res.status(400).json({ error: 'Deze lead heeft geen e-mailadres' }); return; }

    const lms = getDfoLmsClient();
    if (!lms) { res.status(503).json({ error: 'LMS niet beschikbaar' }); return; }

    // Alleen starten als er nog geen lab-account op dit adres staat.
    const { data: ll, error: le } = await lms
      .from('hlms_lab_lead').select('id').ilike('email', email).limit(1);
    if (le) throw new Error('hlms_lab_lead lezen: ' + le.message);
    if ((ll || []).length) { res.status(409).json({ error: 'Deze lead heeft al een 7-daagse', reden: 'bestaat_al' }); return; }

    // Provisioning — exact hetzelfde pad als #2018 (handmatig toevoegen).
    const { zorgVoorLabAccount } = await import('./_lib/dfo-lms-lab-account.js');
    const r = await zorgVoorLabAccount({
      email,
      voornaam: voornaamVan(lead),
      achternaam: lead.achternaam || null,
      telefoon: lead.telefoon || null,
      crmLeadId: leadId,
      bron: 'leadpot-7daagse',
    });

    // Alleen een echt nieuw account is "7-daagse gestart". Bestond er elders al
    // een identiteit (student/zaalaccount), dan is er niets gestart: geen
    // tijdlijnregel die dat ten onrechte zou beweren.
    if (r?.soort === 'nieuw') {
      let actorNaam = null;
      const prof = await supabaseAdmin.from('profiles').select('full_name, email').eq('id', uid).maybeSingle();
      if (!prof.error && prof.data) actorNaam = prof.data.full_name || prof.data.email || null;

      const taak = await zorgVoorLeadpotTaak(supabaseAdmin, { lead });
      await logPoging(supabaseAdmin, {
        taakId: taak.id, soort: SOORT_STATUS, resultaat: '7-daagse gestart',
        actorUid: uid, actorNaam,
      });
    }

    res.status(200).json({ ok: true, soort: r?.soort || null });
  } catch (e) {
    console.error('[leadpot-lead-7daagse-starten]', e?.message || e);
    res.status(500).json({ error: 'Kon de 7-daagse niet starten' });
  }
}

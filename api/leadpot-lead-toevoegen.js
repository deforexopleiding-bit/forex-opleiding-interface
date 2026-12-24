// api/leadpot-lead-toevoegen.js
//
// Fase B — een mentor voegt handmatig een lead toe aan zijn EIGEN leadpot.
//
// De lead wordt altijd eigendom van de ingelogde mentor (eigenaar_id = zijn uid,
// afgedwongen door de DB-functie leadpot_mentor_lead_toevoegen die p_mentor_id
// als eigenaar zet). De functie draait via de service-role (supabaseAdmin); de
// browser krijgt die sleutel nooit. Toestemming is verplicht; e-mail is
// verplicht; dedup op e-mail (ook verwijderde leads) en telefoon.
//
// Optioneel: toegang tot de 7-daagse. Dat doet NIET de DB-functie maar het
// bestaande provisioning-pad (zorgVoorLabAccount -> hlms_lab_lead met
// crm_lead_id), cross-DB, dus hier in Node en alleen voor een NIEUWE lead.
//
// POST { voornaam, achternaam, email, telefoon, toestemming, toegang_7daagse? }
//   -> 200 { ok:true, bestaat_al, lead_id?, toegang? }
//   -> 400 bij ontbrekende toestemming of lege e-mail
//   -> 401 zonder geldige mentor (geen token/uid)

import { supabaseAdmin } from './supabase.js';
import { leadpotScope } from './_lib/leadpot-scope.js';

function leesBody(req) {
  const b = req.body;
  if (!b) return {};
  if (typeof b === 'string') { try { return JSON.parse(b); } catch { return {}; } }
  return b;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Methode niet toegestaan' });
    return;
  }

  // De ingelogde mentor is de eigenaar. Zonder geldige uid geen pot.
  const { uid } = await leadpotScope(req);
  if (!uid) {
    res.status(401).json({ error: 'Niet ingelogd' });
    return;
  }

  const body = leesBody(req);
  const voornaam    = typeof body.voornaam === 'string' ? body.voornaam : '';
  const achternaam  = typeof body.achternaam === 'string' ? body.achternaam : '';
  const email       = typeof body.email === 'string' ? body.email : '';
  const telefoon    = typeof body.telefoon === 'string' ? body.telefoon : '';
  const toestemming = body.toestemming === true;
  const toegang     = body.toegang_7daagse === true;

  if (!toestemming) {
    res.status(400).json({ error: 'Toestemming is verplicht' });
    return;
  }

  // 1) De lead toevoegen via de security-definer functie (dedup zit daarin).
  let fn;
  try {
    const { data, error } = await supabaseAdmin.rpc('leadpot_mentor_lead_toevoegen', {
      p_mentor_id: uid,
      p_voornaam: voornaam,
      p_achternaam: achternaam,
      p_email: email,
      p_telefoon: telefoon,
      p_toestemming: toestemming,
    });
    if (error) {
      // 'toestemming verplicht' komt als exception uit de functie.
      if (/toestemming/i.test(error.message || '')) {
        res.status(400).json({ error: 'Toestemming is verplicht' });
        return;
      }
      console.error('[leadpot-lead-toevoegen] rpc:', error.message);
      res.status(500).json({ error: 'Lead toevoegen mislukt' });
      return;
    }
    fn = data || {};
  } catch (e) {
    console.error('[leadpot-lead-toevoegen] rpc throw:', e?.message || e);
    res.status(500).json({ error: 'Lead toevoegen mislukt' });
    return;
  }

  // Lege e-mail: de functie geeft { ok:false, reden:'email_verplicht' }.
  if (fn.ok === false && fn.reden === 'email_verplicht') {
    res.status(400).json({ error: 'E-mailadres is verplicht' });
    return;
  }

  const bestaatAl = fn.bestaat_al === true;
  const leadId = fn.lead_id || null;

  // 2) Optioneel: toegang tot de 7-daagse, alleen voor een NIEUWE lead.
  let toegangResultaat = null;
  if (toegang && !bestaatAl && leadId) {
    try {
      const { zorgVoorLabAccount } = await import('./_lib/dfo-lms-lab-account.js');
      const r = await zorgVoorLabAccount({
        email,
        voornaam: voornaam || null,
        achternaam: achternaam || null,
        telefoon: telefoon || null,
        crmLeadId: leadId,
        bron: 'leadpot-handmatig',
      });
      toegangResultaat = { soort: r?.soort || null, verlengd: !!r?.verlengd };
    } catch (e) {
      // Provisioning faalt zacht: de lead staat er, de toegang niet. Melden,
      // niet de hele toevoeging laten mislukken.
      console.warn('[leadpot-lead-toevoegen] 7-daagse provisioning (soft):', e?.message || e);
      toegangResultaat = { soort: null, fout: 'toegang_mislukt' };
    }
  }

  res.status(200).json({ ok: true, bestaat_al: bestaatAl, lead_id: leadId, toegang: toegangResultaat });
}

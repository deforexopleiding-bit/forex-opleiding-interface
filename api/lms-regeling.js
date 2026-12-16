// api/lms-regeling.js
//
// MACHINE-ROUTE VOOR HET LMS: de open facturen van een student, voor het
// venster "Regeling afgesproken" op het administratiebord (24 nov 2026).
// Alleen lezen. Geheim in x-dfo-secret (zoals api/lms-brieven.js).
//
// GET ?lms_student_id=&crm_onboarding_id=&email=
//   → { ok, data: { customer_id, facturen: [{ id, nummer, vervaldatum, open_bedrag, vervallen }] } }

import { machineToegang } from './lms-onboarding-sessie.js';
import { openFacturenVoorStudent } from './_lib/regeling-lms.js';

function antwoord(res, status, ok, code, message, data = null) {
  return res.status(status).json({ ok, code, message, data });
}

export function maakHandler(deps = {}) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const toegang = machineToegang(req.headers['x-dfo-secret']);
    if (toegang === 'niet_geconfigureerd') return antwoord(res, 503, false, 'niet_geconfigureerd', 'De brug is niet geconfigureerd.');
    if (toegang !== 'ok') return antwoord(res, 403, false, 'machine_toegang_dicht', 'Geen toegang.');
    if (req.method !== 'GET') return antwoord(res, 405, false, 'methode', 'Alleen GET.');
    const q = req.query || {};
    try {
      const uit = await (deps.open || openFacturenVoorStudent)({
        lms_student_id: q.lms_student_id || null,
        crm_onboarding_id: q.crm_onboarding_id || null,
        email: q.email || null,
      });
      if (!uit.customer_id) return antwoord(res, 404, false, 'klant_onbekend', 'Deze student is niet als klant gevonden in het CRM.', uit);
      return antwoord(res, 200, true, 'ok', `${uit.facturen.length} open factuur/facturen.`, uit);
    } catch (e) {
      console.error('[lms-regeling]', e?.message || e);
      return antwoord(res, 500, false, 'fout', 'Het CRM kon de facturen niet lezen.');
    }
  };
}

export default maakHandler();

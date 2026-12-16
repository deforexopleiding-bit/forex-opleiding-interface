// api/_lib/regeling-lms.js
//
// DE REGELING VAN HET BORD — IO-kant (24 nov 2026, Maxim). De regels staan in
// regeling-controle.js (puur). Hier: de open facturen van een student voor het
// venster, en de ochtendcontrole die een gebroken regeling terugzet op het bord
// via de LMS-functie hlms_admin_regeling_controle (service role). Geen mail,
// geen WhatsApp, niets naar Teamleader.

import { supabaseAdmin } from '../supabase.js';
import { getDfoLmsClient } from './dfo-lms-db.js';
import { zoekKlant } from './lms-klant-zoek.js';
import { beoordeelRegeling, openFacturen } from './regeling-controle.js';
import { datumBrussel } from './brieven-lms.js';

const FACTUUR_VELDEN = 'id, invoice_number, status, due_date, amount_total, amount_paid, credited_amount, is_test';

export async function facturenVanKlant(crm, customerId) {
  const { data, error } = await crm.from('invoices').select(FACTUUR_VELDEN).eq('customer_id', customerId);
  if (error) throw new Error('invoices: ' + error.message);
  return data || [];
}

/** Voor het venster: de klant en zijn open facturen. */
export async function openFacturenVoorStudent(invoer, deps = {}) {
  const crm = deps.crm || supabaseAdmin;
  const customerId = await zoekKlant(crm, invoer);
  if (!customerId) return { customer_id: null, facturen: [] };
  const vandaag = deps.vandaag || datumBrussel(new Date().toISOString());
  return { customer_id: customerId, facturen: openFacturen(await facturenVanKlant(crm, customerId), vandaag) };
}

/**
 * De ochtendcontrole. Elke lopende regeling: verbroken → het dossier terug op
 * het bord; nagekomen → afgesloten. dry = niets schrijven, alleen de lijst.
 */
export async function controleerRegelingen({ dry = false } = {}, deps = {}) {
  const crm = deps.crm || supabaseAdmin;
  const lms = deps.lms !== undefined ? deps.lms : getDfoLmsClient();
  if (!lms) return { ok: false, code: 'lms_niet_ingesteld', items: [] };
  const vandaag = deps.vandaag || datumBrussel(new Date().toISOString());
  const { data: regelingen, error } = await lms.from('hlms_admin_regeling')
    .select('id, dossier_id, student_id, crm_onboarding_id, naam, afspraken, gemaakt_op')
    .eq('stand', 'loopt').limit(500);
  if (error) {
    if (/hlms_admin_regeling|does not exist|schema cache/i.test(error.message || '')) return { ok: false, code: 'migratie_ontbreekt', items: [] };
    throw new Error('hlms_admin_regeling: ' + error.message);
  }
  const items = [];
  for (const r of regelingen || []) {
    try {
      let email = null;
      if (r.student_id) {
        const { data: st } = await lms.from('hlms_student').select('email').eq('id', r.student_id).maybeSingle();
        email = st?.email || null;
      }
      const customerId = await zoekKlant(crm, { crm_onboarding_id: r.crm_onboarding_id, lms_student_id: r.student_id, email });
      if (!customerId) { items.push({ regeling_id: r.id, naam: r.naam, uitkomst: 'klant_onbekend' }); continue; }
      const oordeel = beoordeelRegeling(r, await facturenVanKlant(crm, customerId), vandaag);
      const item = { regeling_id: r.id, naam: r.naam, uitkomst: oordeel.uitkomst, redenen: oordeel.redenen };
      if (!dry && oordeel.uitkomst !== 'loopt') {
        const tekst = oordeel.uitkomst === 'verbroken'
          ? 'Regeling niet nagekomen: ' + oordeel.redenen.join('; ')
          : 'Regeling nagekomen: de beloofde facturen zijn betaald';
        const { data: stand, error: rpcErr } = await lms.rpc('hlms_admin_regeling_controle', {
          p_regeling: r.id, p_uitkomst: oordeel.uitkomst, p_tekst: tekst,
        });
        if (rpcErr) throw new Error('hlms_admin_regeling_controle: ' + rpcErr.message);
        item.lms = stand;
      }
      items.push(item);
    } catch (e) {
      console.error('[regeling-lms] controle', r.id, e?.message || e);
      items.push({ regeling_id: r.id, naam: r.naam, uitkomst: 'mislukt', fout: e?.message || String(e) });
    }
  }
  const telling = {};
  for (const i of items) telling[i.uitkomst] = (telling[i.uitkomst] || 0) + 1;
  return { ok: true, dry, vandaag, telling, items };
}

// api/lms-bel-context.js
//
// BELLEN VANUIT HET LMS-BORD (Maxim, 22 dec 2026) — wie bel ik?
//
// GET /api/lms-bel-context?dossier=<uuid>   (CRM-login, Bearer)
//
// Het belvenster /bel krijgt van het LMS ALLEEN het dossier-id (nooit een
// telefoonnummer in de URL). Deze route zoekt de rest op:
//   1. de ingelogde CRM-gebruiker mag de softphone gebruiken (zelfde rechten
//      als /api/voys-sip-config);
//   2. het LMS bevestigt op zijn e-mailadres dat hij administratie,
//      hoofdmentor of admin is, en geeft naam + nummer van de student
//      (hlms_admin_bel_context_crm, service role);
//   3. de CRM-klant via de gedeelde koppeling (onboarding → student → e-mail),
//      zodat het gesprek in call_log bij die klant komt.
// Geen nummer in het LMS → het nummer van de CRM-klant.
//
// Alleen lezen. Geen mail, WhatsApp of andere actie naar de student.

import { createUserClient, supabaseAdmin } from './supabase.js';
import { requirePermission } from './_lib/requirePermission.js';
import { getDfoLmsClient } from './_lib/dfo-lms-db.js';
import { zoekKlant } from './_lib/lms-klant-zoek.js';

export const config = { maxDuration: 10 };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function antwoord(res, status, ok, code, message, data = null) {
  return res.status(status).json({ ok, code, message, data });
}

/** Mag deze gebruiker de softphone gebruiken? Zelfde volgorde als voys-sip-config. */
export async function magSoftphone(req, check = requirePermission) {
  for (const k of ['softphone.use', 'sales.tab.retentie', 'sales.customer.view']) {
    if (await check(req, k)) return true;
  }
  return false;
}

export function maakHandler(deps = {}) {
  return async function handler(req, res) {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return antwoord(res, 405, false, 'methode', 'Alleen GET.'); }

    const dossierId = String(req.query?.dossier || '').trim();
    if (!UUID_RE.test(dossierId)) return antwoord(res, 400, false, 'dossier', 'Geen geldig dossier.');

    const userClient = (deps.userClient || createUserClient)(req);
    const { data: { user } = {} } = await userClient.auth.getUser();
    if (!user) return antwoord(res, 401, false, 'login', 'Log in op het CRM.');

    if (!(await magSoftphone(req, deps.check))) {
      return antwoord(res, 403, false, 'geen_softphone', 'Je hebt in het CRM geen toegang tot de softphone.');
    }

    const lms = deps.lms !== undefined ? deps.lms : getDfoLmsClient();
    if (!lms) return antwoord(res, 503, false, 'geen_lms', 'De koppeling met het LMS is niet geconfigureerd.');
    const crm = deps.crm || supabaseAdmin;

    try {
      const { data: ctx, error } = await lms.rpc('hlms_admin_bel_context_crm', {
        p_dossier: dossierId,
        p_email: String(user.email || '').trim().toLowerCase(),
      });
      if (error && (error.code === 'PGRST202' || error.code === '42883')) {
        return antwoord(res, 503, false, 'lms_migratie', 'Bellen werkt pas na de LMS-migratie hlms_admin_bellen.sql.');
      }
      if (error) throw new Error(error.message);
      if (!ctx || ctx.mag !== true) {
        return antwoord(res, 403, false, 'geen_rechten_lms', 'Bellen vanuit het bord is voor administratie, hoofdmentor en admin. Je CRM-login hoort bij een LMS-account met die rol (zelfde e-mailadres).');
      }
      if (ctx.gevonden !== true) return antwoord(res, 404, false, 'onbekend', 'Dit dossier bestaat niet (meer).');

      let customerId = null;
      try {
        customerId = await zoekKlant(crm, {
          crm_onboarding_id: ctx.crm_onboarding_id,
          lms_student_id: ctx.student_id,
          email: ctx.student_email,
        });
      } catch (e) {
        console.warn('[lms-bel-context] klant zoeken (soft):', e?.message || e);
      }

      let telefoon = String(ctx.telefoon || '').trim() || null;
      let bron = telefoon ? 'lms' : null;
      if (!telefoon && customerId) {
        const { data: k } = await crm.from('customers').select('phone').eq('id', customerId).maybeSingle();
        telefoon = String(k?.phone || '').trim() || null;
        if (telefoon) bron = 'crm';
      }

      return antwoord(res, 200, true, 'ok', 'Klaar om te bellen.', {
        dossier_id: dossierId,
        naam: ctx.naam || 'naam onbekend',
        telefoon,
        telefoon_bron: bron,
        customer_id: customerId,
        spoor: ctx.spoor || null,
        gesloten: !!ctx.gesloten,
      });
    } catch (e) {
      console.error('[lms-bel-context]', e?.message || e);
      return antwoord(res, 500, false, 'fout', 'Het dossier kon niet gelezen worden.');
    }
  };
}

export default maakHandler();

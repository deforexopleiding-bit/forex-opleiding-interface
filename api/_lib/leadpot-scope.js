// api/_lib/leadpot-scope.js
//
// Leadpot-privacy op endpoint-niveau. De lead-lees-endpoints lezen via de
// service-role (supabaseAdmin), die RLS omzeilt. Daarom moet de mentor-scoping
// hier expliciet: bepaal de auth-uid van de beller en of die een "kale" mentor
// is (DB-functie is_leadpot_mentor_scope). Zo ja, dan mag een lead-lezing
// alleen de EIGEN leads tonen (eigenaar_id = uid).
//
// Dezelfde regel als in de RLS-policies (migratie a1 = a1b, live): een mentor
// ziet alleen eigen leads TENZIJ hij super_admin/admin/manager is. De salesrol
// heft de scoping NIET op; mentor+sales blijft dus beperkt.
//
// FAIL-CLOSED: kan de rol niet bepaald worden (geen token, token-fout,
// RPC-fout), dan beperken we naar de eigen uid in plaats van alles te tonen.
// Leadgegevens zijn persoonsgegevens: bij twijfel liever te weinig dan te veel.

import { supabase, supabaseAdmin } from '../supabase.js';

// Onbestaand uid: gebruikt als filterwaarde wanneer we WEL moeten scopen maar
// de eigen uid niet kennen. Levert een lege lijst op i.p.v. andermans leads.
export const GEEN_EIGENAAR = '00000000-0000-0000-0000-000000000000';

/**
 * De eigenaar-filterwaarde voor een lead-lezing: null (geen scoping, ziet
 * alles) voor niet-mentoren, anders de eigen uid (of GEEN_EIGENAAR als die
 * onbekend is, zodat fail-closed écht leeg is i.p.v. alles).
 * @param {{ uid: string|null, mentorScoped: boolean }} scope
 * @returns {string|null}
 */
export function scopeFilterEigenaar({ uid, mentorScoped }) {
  if (!mentorScoped) return null;
  return uid || GEEN_EIGENAAR;
}

/**
 * Weiger een heel endpoint voor een mentor-scope-gebruiker (ook mentor+sales).
 * Voor team-schermen die een mentor NIET hoort te zien (de Opvolging-module /
 * sales-daglijst, opvolging-rapport, -agenda, trial-overzicht): mentoren werken
 * uitsluitend via "Mijn leadpot". Echte sales/beheer gaan gewoon door.
 *
 *   if (await weigerVoorMentor(req, res)) return;
 *
 * @returns {Promise<boolean>} true als er al een 403 is gestuurd (caller stopt).
 */
export async function weigerVoorMentor(req, res) {
  const { mentorScoped } = await leadpotScope(req);
  if (mentorScoped) {
    res.status(403).json({ error: 'Niet beschikbaar voor mentoren; gebruik Mijn leadpot.' });
    return true;
  }
  return false;
}

/**
 * Eigendoms-check voor muterende endpoints die een lead-id van de client
 * aannemen: een mentor-scope-gebruiker mag alleen zijn EIGEN lead muteren.
 * Niet-mentoren gaan altijd door. 403 als de lead niet van de mentor is.
 *
 *   if (!(await eisLeadEigenaarschap(req, res, leadId))) return;
 *
 * @returns {Promise<boolean>} true = toegestaan; false = er is al 4xx gestuurd.
 */
export async function eisLeadEigenaarschap(req, res, leadId) {
  const { uid, mentorScoped } = await leadpotScope(req);
  if (!mentorScoped) return true; // niet-mentor: ongemoeid
  const id = String(leadId || '').trim();
  if (!id) { res.status(400).json({ error: 'lead-id ontbreekt' }); return false; }
  try {
    const { data, error } = await supabaseAdmin
      .from('leads').select('eigenaar_id').eq('id', id).maybeSingle();
    if (error) { res.status(500).json({ error: 'Interne fout' }); return false; }
    if (!data || data.eigenaar_id !== (uid || GEEN_EIGENAAR)) {
      res.status(403).json({ error: 'Geen toegang tot deze lead' });
      return false;
    }
    return true;
  } catch (e) {
    console.error('[leadpot-scope] eisLeadEigenaarschap:', e?.message || e);
    res.status(500).json({ error: 'Interne fout' });
    return false;
  }
}

/**
 * Eigendoms-check op een opvolgtaak-id: de taak moet van de mentor zijn
 * (opvolging_taken.eigenaar_id). Voor muterende taak-endpoints buiten de
 * Opvolging-module. Niet-mentoren gaan altijd door.
 *
 *   if (!(await eisTaakEigenaarschap(req, res, taakId))) return;
 */
export async function eisTaakEigenaarschap(req, res, taakId) {
  const { uid, mentorScoped } = await leadpotScope(req);
  if (!mentorScoped) return true;
  const id = String(taakId || '').trim();
  if (!id) { res.status(400).json({ error: 'taak-id ontbreekt' }); return false; }
  try {
    const { data, error } = await supabaseAdmin
      .from('opvolging_taken').select('eigenaar_id').eq('id', id).maybeSingle();
    if (error) { res.status(500).json({ error: 'Interne fout' }); return false; }
    if (!data || data.eigenaar_id !== (uid || GEEN_EIGENAAR)) {
      res.status(403).json({ error: 'Geen toegang tot deze taak' });
      return false;
    }
    return true;
  } catch (e) {
    console.error('[leadpot-scope] eisTaakEigenaarschap:', e?.message || e);
    res.status(500).json({ error: 'Interne fout' });
    return false;
  }
}

/**
 * @typedef {{ uid: string|null, mentorScoped: boolean }} LeadpotScope
 */

/**
 * Bepaalt de scope van de huidige beller.
 * @param {object} req
 * @returns {Promise<LeadpotScope>}
 *   uid          = auth-uid van de beller (null als niet in te lezen)
 *   mentorScoped = true → beperk lead-lezingen tot eigenaar_id = uid
 */
export async function leadpotScope(req) {
  const authHeader = req.headers?.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    // Geen token: niets te scopen op uid. Beperk zekerheidshalve (fail-closed),
    // maar met uid=null levert dat een lege lijst op i.p.v. andermans leads.
    return { uid: null, mentorScoped: true };
  }
  const token = authHeader.slice(7);

  let uid = null;
  try {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return { uid: null, mentorScoped: true };
    uid = user.id;
  } catch (e) {
    console.error('[leadpot-scope] getUser:', e?.message || e);
    return { uid: null, mentorScoped: true };
  }

  try {
    const { data, error } = await supabaseAdmin.rpc('is_leadpot_mentor_scope', { p_uid: uid });
    if (error) {
      console.error('[leadpot-scope] rpc is_leadpot_mentor_scope:', error.message);
      return { uid, mentorScoped: true }; // fail-closed: alleen eigen leads
    }
    return { uid, mentorScoped: data === true };
  } catch (e) {
    console.error('[leadpot-scope] rpc:', e?.message || e);
    return { uid, mentorScoped: true };
  }
}

/**
 * Bepaalt of de beller een leadpot-admin is (super_admin/admin). Voor acties
 * die alleen een admin mag: eigenaar verzetten, uitsluitlijst beheren.
 * FAIL-CLOSED: bij twijfel false (geen admin).
 * @param {object} req
 * @returns {Promise<{ uid: string|null, isAdmin: boolean }>}
 */
export async function leadpotAdmin(req) {
  const authHeader = req.headers?.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return { uid: null, isAdmin: false };
  const token = authHeader.slice(7);

  let uid = null;
  try {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return { uid: null, isAdmin: false };
    uid = user.id;
  } catch (e) {
    console.error('[leadpot-scope] admin getUser:', e?.message || e);
    return { uid: null, isAdmin: false };
  }

  try {
    const { data, error } = await supabaseAdmin.rpc('is_leadpot_admin', { p_uid: uid });
    if (error) {
      console.error('[leadpot-scope] rpc is_leadpot_admin:', error.message);
      return { uid, isAdmin: false };
    }
    return { uid, isAdmin: data === true };
  } catch (e) {
    console.error('[leadpot-scope] admin rpc:', e?.message || e);
    return { uid, isAdmin: false };
  }
}

/**
 * Bepaalt of de beller een leadpot-beheerder is (super_admin/admin/manager).
 * Voor het beheerscherm: links + QR inzien.
 * FAIL-CLOSED: bij twijfel false.
 * @param {object} req
 * @returns {Promise<{ uid: string|null, isBeheerder: boolean }>}
 */
export async function leadpotBeheerder(req) {
  const authHeader = req.headers?.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return { uid: null, isBeheerder: false };
  const token = authHeader.slice(7);

  let uid = null;
  try {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return { uid: null, isBeheerder: false };
    uid = user.id;
  } catch (e) {
    console.error('[leadpot-scope] beheerder getUser:', e?.message || e);
    return { uid: null, isBeheerder: false };
  }

  try {
    const { data, error } = await supabaseAdmin.rpc('is_leadpot_beheerder', { p_uid: uid });
    if (error) {
      console.error('[leadpot-scope] rpc is_leadpot_beheerder:', error.message);
      return { uid, isBeheerder: false };
    }
    return { uid, isBeheerder: data === true };
  } catch (e) {
    console.error('[leadpot-scope] beheerder rpc:', e?.message || e);
    return { uid, isBeheerder: false };
  }
}

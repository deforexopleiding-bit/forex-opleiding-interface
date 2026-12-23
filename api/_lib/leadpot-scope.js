// api/_lib/leadpot-scope.js
//
// Leadpot-privacy op endpoint-niveau. De lead-lees-endpoints lezen via de
// service-role (supabaseAdmin), die RLS omzeilt. Daarom moet de mentor-scoping
// hier expliciet: bepaal de auth-uid van de beller en of die een "kale" mentor
// is (DB-functie is_leadpot_mentor_scope). Zo ja, dan mag een lead-lezing
// alleen de EIGEN leads tonen (eigenaar_id = uid).
//
// Dezelfde regel als in de RLS-policies (migratie a1): mentor zonder
// super_admin/admin/manager/sales ziet alleen eigen leads; alle anderen alles.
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

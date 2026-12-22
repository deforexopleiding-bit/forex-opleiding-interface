// api/_lib/lms-gesprek.js
//
// BELLEN VANUIT HET LMS-BORD (Maxim, 22 dec 2026) — de brug na het gesprek.
//
// Seppe klikt in het LMS (Administratie) op "Bellen". Het belvenster van het
// CRM (/bel) belt met de gewone softphone; het gesprek komt zoals altijd in
// call_log (via /api/softphone-call-log). Staat er in meta een
// `lms_dossier_id`, dan zet deze module het gesprek ook op de tijdlijn van dat
// dossier in het LMS via `hlms_admin_gesprek_crm` (service role).
//
// Die LMS-functie controleert zelf de rol (administratie/hoofdmentor/admin) op
// het e-mailadres van wie belde, schrijft één notitie ("Gebeld door Seppe,
// duur 02:14") en is idempotent op de call_log-id. Ze verandert geen fase,
// geen check en zet niets automatisch op "geen gehoor".
//
// Fail-soft: het gesprek is al gelogd in het CRM; een mislukte LMS-schrijf
// mag dat nooit ongedaan maken.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UITKOMSTEN = new Set(['answered', 'no_answer', 'busy', 'failed', 'local_cancel', 'afgebroken_voor_opnemen']);

/** Het dossier uit de meta van een gesprek, of null. PUUR. */
export function lmsDossierUitMeta(meta) {
  if (!meta || typeof meta !== 'object') return null;
  if (meta.test === true) return null; // proefgesprek: nooit naar het LMS
  const id = String(meta.lms_dossier_id || '').trim();
  return UUID_RE.test(id) ? id : null;
}

/**
 * De duur die in het dossier komt. Opgenomen: vanaf het opnemen (meta.opgenomen_op,
 * door de softphone gezet) tot het einde; anders de hele duur (ging zo lang over).
 * PUUR.
 */
export function gesprekDuur({ startedAt, endedAt, opgenomenOp, uitkomst }) {
  const eind = endedAt ? new Date(endedAt).getTime() : NaN;
  if (!Number.isFinite(eind)) return 0;
  let begin = new Date(startedAt).getTime();
  if (uitkomst === 'answered' && opgenomenOp) {
    const o = new Date(opgenomenOp).getTime();
    if (Number.isFinite(o) && o >= begin && o <= eind) begin = o;
  }
  if (!Number.isFinite(begin)) return 0;
  return Math.max(0, Math.min(86400, Math.round((eind - begin) / 1000)));
}

/** Wat naar hlms_admin_gesprek_crm gaat. PUUR. */
export function bouwLmsGesprek({ callLogId, uitkomst, duurSec, lijn, doorNaam }) {
  return {
    call_log_id: String(callLogId),
    uitkomst: uitkomst && UITKOMSTEN.has(uitkomst) ? uitkomst : null,
    duur_sec: Math.max(0, Math.round(Number(duurSec) || 0)),
    lijn: lijn === 'be' || lijn === 'nl' ? lijn : null,
    door_naam: String(doorNaam || '').trim().slice(0, 120) || null,
  };
}

/**
 * Zet het gesprek op de LMS-tijdlijn. Geeft altijd een object terug, gooit nooit:
 *   { status: 'gelogd' | 'al_gelogd' | 'geen_rechten' | 'onbekend' | 'lms_migratie' | 'geen_lms' | 'fout', melding? }
 */
export async function meldGesprekAanLms(lms, { dossierId, email, gesprek }) {
  if (!lms) return { status: 'geen_lms' };
  try {
    const { data, error } = await lms.rpc('hlms_admin_gesprek_crm', {
      p_dossier: dossierId,
      p_email: String(email || '').trim().toLowerCase(),
      p_gesprek: gesprek,
    });
    if (error) {
      if (error.code === 'PGRST202' || error.code === '42883') return { status: 'lms_migratie' };
      console.warn('[lms-gesprek] LMS-schrijf mislukt (soft):', error.code, error.message);
      return { status: 'fout', melding: error.message };
    }
    const s = String(data || '');
    return { status: ['gelogd', 'al_gelogd', 'geen_rechten', 'onbekend'].includes(s) ? s : 'fout' };
  } catch (e) {
    console.warn('[lms-gesprek] LMS-schrijf mislukt (soft):', e?.message || e);
    return { status: 'fout', melding: e?.message || String(e) };
  }
}

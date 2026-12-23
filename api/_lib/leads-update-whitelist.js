// api/_lib/leads-update-whitelist.js
// Pure helper: bouw een veilige UPDATE-payload voor leads. HARDE whitelist —
// alleen status/notitie komen door, ongeacht wat er in de body zit.
// Vastleg-velden (kwalificatie/score/drempel/afwijzer/antwoorden) worden STIL
// genegeerd. Geen Supabase, geen HTTP.
//
// eigenaar_id staat BEWUST NIET meer in de whitelist: de eigenaar van een lead
// wijzigen (ook de eerste toewijzing met de hand) mag alleen een admin en gaat
// via api/leads-eigenaar-verzetten.js → DB-functie verzet_lead_eigenaar
// (gelogd in lead_eigenaar_audit, DB-guard trg_leadpot_eigenaar_guard). Komt
// eigenaar_id toch in de body, dan belandt hij in `rejected` (gelogd) en wordt
// genegeerd — hij wijzigt niets.

const ALLOWED_STATUS = new Set(['nieuw', 'opgevolgd', 'gewonnen', 'verloren']);

/**
 * Bouwt de UPDATE-payload op basis van een request-body. Retourneert:
 *   { patch: {status?, notitie?}, error?: string, rejected: string[] }
 *
 * - Onbekende/vastleg-velden (incl. eigenaar_id) komen NIET in patch (worden in
 *   `rejected` gelogd voor audit-doel maar niet als error — dat matcht "hard
 *   weigeren zonder crashen"; de audit-log kan gebruikt worden om misbruik te
 *   detecteren).
 * - `status` moet in ALLOWED_STATUS zitten of er komt een error.
 * - `notitie` mag NULL/'' zijn (leegmaken toegestaan) of string.
 * - Patch mag leeg zijn (dan is er niks te wijzigen — caller kan besluiten
 *   200 OK terug te geven of een "no-op"-melding).
 *
 * @param {object|null|undefined} body
 * @returns {{ patch: object, error?: string, rejected: string[] }}
 */
export function buildLeadUpdatePatch(body) {
  const patch = {};
  const rejected = [];
  const src = body && typeof body === 'object' ? body : {};

  // ── Whitelist keys ── (eigenaar_id BEWUST niet: zie bestandskop)
  const ALLOWED_KEYS = new Set(['status', 'notitie', 'id']);
  for (const k of Object.keys(src)) {
    if (!ALLOWED_KEYS.has(k)) rejected.push(k);
  }

  // ── status ──
  if (Object.prototype.hasOwnProperty.call(src, 'status')) {
    const s = src.status;
    if (s === null || s === undefined || s === '') {
      // niet meegeven i.p.v. NULL — status is NOT NULL in de DB waarschijnlijk
    } else if (typeof s !== 'string' || !ALLOWED_STATUS.has(s)) {
      return { patch: {}, error: `Ongeldige status: ${JSON.stringify(s)}. Toegestaan: ${[...ALLOWED_STATUS].join(', ')}`, rejected };
    } else {
      patch.status = s;
    }
  }

  // ── notitie ──
  if (Object.prototype.hasOwnProperty.call(src, 'notitie')) {
    const n = src.notitie;
    if (n === null || n === '') {
      patch.notitie = null;
    } else if (typeof n === 'string') {
      patch.notitie = n.slice(0, 10000);  // max 10k chars, defensief
    } else {
      return { patch: {}, error: 'notitie moet string of NULL zijn', rejected };
    }
  }

  // ── eigenaar_id ── bewust NIET verwerkt: eigenaar wijzigen gaat via
  // api/leads-eigenaar-verzetten.js (admin, gelogd). Zit hij toch in de body,
  // dan staat hij al in `rejected` (hierboven) en wordt hij genegeerd.

  return { patch, rejected };
}

export { ALLOWED_STATUS };

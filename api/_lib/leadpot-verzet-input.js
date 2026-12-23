// api/_lib/leadpot-verzet-input.js
// Pure helper: valideer de body van api/leads-eigenaar-verzetten.js. Geen
// Supabase, geen HTTP. Retourneert { leadId, naar, reden } of { error }.
//
//   naar = null  → eigenaar weghalen (lead terug in de pot)
//   naar = UUID  → verzetten naar dat account

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {object|null|undefined} body
 * @returns {{ leadId: string, naar: string|null, reden: string } | { error: string }}
 */
export function buildVerzetInput(body) {
  const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  const leadId = String(src.lead_id || '').trim();
  if (!UUID_RE.test(leadId)) return { error: 'lead_id ontbreekt of is ongeldig' };

  let naar = src.naar_user_id;
  if (naar === null || naar === undefined || naar === '') {
    naar = null;
  } else {
    naar = String(naar).trim();
    if (!UUID_RE.test(naar)) return { error: 'naar_user_id moet een UUID of leeg zijn' };
  }

  const reden = typeof src.reden === 'string' ? src.reden.trim().slice(0, 500) : '';

  return { leadId, naar, reden };
}

export { UUID_RE };

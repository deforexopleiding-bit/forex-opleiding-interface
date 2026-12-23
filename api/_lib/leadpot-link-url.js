// api/_lib/leadpot-link-url.js
// Pure helper: bouw de deel-link van een mentor. Geen Supabase, geen HTTP.
//
// De link wijst naar de website-funnel met ?m=<code> (en optioneel &bron=…).
// De bron-variant bepaalt sub_bron op de lead (link | kaart | event); staat hij
// er niet, dan maakt de website er 'link' van.
//
// De basis-URL komt uit env LEADPOT_LINK_BASE (bijv. https://www.deforexopleiding.nl
// of het Atticus-domein), met een veilige standaard. Trailing slashes eraf.

const DEFAULT_BASIS = 'https://www.deforexopleiding.nl';

/** @returns {string} de basis-URL zonder trailing slash */
export function leadpotLinkBasis() {
  return String(process.env.LEADPOT_LINK_BASE || DEFAULT_BASIS).trim().replace(/\/+$/, '');
}

/**
 * @param {string} basis  basis-URL (mag een pad bevatten, bijv. .../aanmelden)
 * @param {string} code   de mentor-code
 * @param {string} [bron] optioneel: 'link' | 'kaart' | 'event'
 * @returns {string|null} de volledige URL, of null als er geen code is
 */
export function bouwLinkUrl(basis, code, bron) {
  if (!code) return null;
  const scheiding = String(basis).includes('?') ? '&' : '?';
  let url = `${basis}${scheiding}m=${encodeURIComponent(code)}`;
  if (bron) url += `&bron=${encodeURIComponent(bron)}`;
  return url;
}

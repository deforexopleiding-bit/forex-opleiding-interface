// services/whatsapp-brug/lib/onverwacht.js
//
// FOUTEN DIE NIEMAND OPVING.
//
// Bij de afmelding van 17 november gooide whatsapp-web.js zelf, in een
// event-handler waar niemand op wachtte (src/Client.js:558, de
// framenavigated-handler na LOGOUT), 'Execution context was destroyed'. Dat
// werd een unhandledRejection, Node stopte het proces met status 1, en systemd
// startte het opnieuw — met de dode sessie.
//
// Hier wordt beslist wat zo'n losgeslagen fout betekent. Puur, zodat het te
// testen is zonder puppeteer.
//
//   herstel    — een fout uit de browserlaag terwijl we niet (meer) verbonden
//                zijn: beheerst opnieuw verbinden via de herverbinder.
//   negeer     — een browserfout terwijl de verbinding gewoon staat: loggen en
//                doorgaan. Is de verbinding echt stuk, dan zeggen 'disconnected'
//                of de wachthond dat zelf.
//   afsluiten  — een uncaughtException die NIET uit de browserlaag komt. Dan is
//                de staat van het proces onbekend; netjes afsluiten zodat
//                systemd vers start.

const BROWSERLAAG = /Execution context was destroyed|Target closed|Session closed|Protocol error|detached Frame|frame was detached|Connection closed|browser has disconnected|Waiting failed|auth timeout|ready timeout|Navigation|net::ERR_|TargetCloseError|ProtocolError/i;

export function isBrowserFout(melding) {
  return BROWSERLAAG.test(String(melding || ''));
}

/**
 * @param {object} p
 * @param {string} p.melding     de foutmelding (bibliotheektekst)
 * @param {'unhandledRejection'|'uncaughtException'} p.soort
 * @param {boolean} p.verbonden
 * @returns {'herstel'|'negeer'|'afsluiten'}
 */
export function beoordeelOnverwacht({ melding, soort, verbonden }) {
  const browser = isBrowserFout(melding);
  if (browser) return verbonden ? 'negeer' : 'herstel';
  if (soort === 'uncaughtException') return 'afsluiten';
  // Een losgeslagen belofte buiten de browserlaag: loggen. Het proces leeft
  // gewoon verder; dat was vóór Node 15 ook het gedrag.
  return verbonden ? 'negeer' : 'herstel';
}

/** De melding kort en zonder regeleinden — hij gaat naar /status en het log. */
export function korteMelding(e) {
  return String((e && (e.message || e)) || 'onbekend').replace(/\s+/g, ' ').slice(0, 200);
}

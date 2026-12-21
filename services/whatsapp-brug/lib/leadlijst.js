// services/whatsapp-brug/lib/leadlijst.js
//
// De lijst met bekende leadnummers, elke vijf minuten opgehaald bij het CRM.
// Dit is de bron van het privacyfilter: staat een nummer hier niet in, dan
// bestaat dat gesprek voor deze service niet.
//
// Bij een mislukte ophaal blijft de vórige lijst staan — een storing bij het
// CRM mag geen leads laten wegvallen. Is er nog nooit een lijst binnengekomen,
// dan is de lijst leeg en laat het filter dus niets door. Dat is de goede kant
// om fout te gaan: liever een uur niets dan één privégesprek.

import { bouwToegestaan, isToegestaan } from './nummers.js';

export function maakLeadlijst(cfg) {
  let toegestaan = bouwToegestaan([]);
  // De leads met een zoomcall vandaag en morgen, eerstvolgende eerst. Die
  // worden als eerste (en als enige) vooraf opgezocht; zie lib/opzoeker.js.
  // Een ouder CRM stuurt dit niet mee: dan is de lijst leeg en wordt alles
  // pas per bericht opgezocht.
  let eerst = [];
  let laatsteOphaal = null;
  let laatsteFout = null;
  let timer = null;

  async function ververs() {
    const url = cfg.crmBase + cfg.nummersPad;
    try {
      const res = await fetch(url, {
        method : 'GET',
        headers: { 'X-Brug-Secret': cfg.secret, Accept: 'application/json' },
        signal : AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error('CRM antwoordde ' + res.status);
      const data = await res.json();
      const nummers = Array.isArray(data?.nummers) ? data.nummers : null;
      if (!nummers) throw new Error('antwoord zonder nummers-lijst');
      toegestaan = bouwToegestaan(nummers);
      // Alleen cijferreeksen, en alleen wat ook op de lijst zelf staat: 'eerst'
      // mag de privacygrens nooit verbreden.
      eerst = (Array.isArray(data?.eerst) ? data.eerst : [])
        .map((n) => String(n || '').replace(/\D/g, ''))
        .filter((n) => n && isToegestaan(n, toegestaan));
      laatsteOphaal = new Date().toISOString();
      laatsteFout = null;
      // Alleen het aantal loggen, nooit de nummers zelf.
      console.log('[brug] leadlijst ververst:', toegestaan.aantal, 'nummers');
    } catch (e) {
      laatsteFout = e?.message || String(e);
      console.warn('[brug] leadlijst ophalen faalde (vorige lijst blijft staan):', laatsteFout);
    }
  }

  return {
    start() {
      ververs();
      timer = setInterval(ververs, cfg.nummersIntervalMs);
      if (typeof timer.unref === 'function') timer.unref();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    ververs,
    /** Het privacyfilter. Standaard nee. */
    mag(nummer) { return isToegestaan(nummer, toegestaan); },
    /**
     * De toegestane nummers zelf, voor de LID-kaart.
     *
     * Die vraagt WhatsApp per bekend nummer welke identiteit erbij hoort. Dat
     * mag alleen over nummers die al op deze lijst staan — over wie er niet op
     * staat wordt niets gevraagd. Vandaar dat deze lijst binnen de service
     * blijft en nergens in een antwoord of een log terechtkomt.
     */
    nummers() { return [...toegestaan.vol]; },
    /** De zoomcall-leads van vandaag en morgen, in volgorde. Binnen de service. */
    eerst() { return [...eerst]; },
    /** Is er al ooit een lijst binnengekomen? Zonder lijst snoeien we niets. */
    geladen() { return !!laatsteOphaal; },
    status() {
      return { aantal: toegestaan.aantal, eerst: eerst.length, laatste_ophaal: laatsteOphaal, laatste_fout: laatsteFout };
    },
  };
}

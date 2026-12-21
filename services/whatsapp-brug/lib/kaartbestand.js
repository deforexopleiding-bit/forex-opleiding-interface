// services/whatsapp-brug/lib/kaartbestand.js
//
// DE NUMMERKAART OP SCHIJF, zodat een herstart niet opnieuw honderden vragen
// aan WhatsApp stelt.
//
// Wat erin staat: per leadnummer de jid/LID die WhatsApp gaf (of 'leeg'/'fout'),
// en het tijdstip. Geen namen, geen tekst, geen bericht-id's. Het bestand staat
// naast de sessiemap, met rechten 600 — op dezelfde machine waar de volledige
// WhatsApp-sessie al staat.
//
// Alleen leadnummers komen erin: de opzoeker krijgt pas een nummer nadat het
// door leadlijst.mag() is gekomen, en bij elke bewaring wordt gesnoeid op de
// actuele leadlijst (zodra die er is).
//
// Schrijven is atomair (tijdelijk bestand + rename) en gebundeld: een reeks
// wijzigingen binnen BEWAAR_UITSTEL_MS wordt één schrijfactie.

import { promises as fsp } from 'node:fs';
import path from 'node:path';

export const VERSIE = 1;
export const BEWAAR_UITSTEL_MS = 5000;

/** Het standaardpad: naast de sessiemap, niet erin (die is van whatsapp-web.js). */
export function standaardKaartPad(sessiePad) {
  const sessie = path.resolve(sessiePad || './.wwebjs_auth');
  return path.join(path.dirname(sessie), 'brug-nummerkaart.json');
}

/**
 * @param {object} p
 * @param {string} p.pad
 * @param {object} [p.fs]   { readFile, writeFile, rename } — injecteerbaar voor tests
 */
export function maakKaartbestand({ pad, fs = fsp, plan = setTimeout, annuleer = clearTimeout,
                                   log = () => {} }) {
  let timer = null;
  let laatsteBewaring = null;
  let laatsteFout = null;
  let geladen = 0;

  async function lees() {
    try {
      const tekst = await fs.readFile(pad, 'utf8');
      const data = JSON.parse(tekst);
      if (!data || data.versie !== VERSIE || typeof data.kaart !== 'object') return {};
      return data.kaart || {};
    } catch (e) {
      // Geen bestand is de gewone eerste start. Een kapot bestand: opnieuw
      // beginnen is veilig (dan wordt er gewoon weer per nummer gevraagd).
      if (e && e.code !== 'ENOENT') { laatsteFout = 'lezen: ' + (e.message || e); log('[brug] nummerkaart lezen faalde:', e.message || e); }
      return {};
    }
  }

  async function schrijf(kaart) {
    const tmp = pad + '.tmp';
    const inhoud = JSON.stringify({ versie: VERSIE, bewaard_op: new Date().toISOString(), kaart });
    await fs.writeFile(tmp, inhoud, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, pad);
    laatsteBewaring = new Date().toISOString();
    laatsteFout = null;
  }

  return {
    pad,
    async laad(opzoeker) {
      const rijen = await lees();
      geladen = opzoeker.laad(rijen);
      return geladen;
    },
    /** Gebundeld bewaren. `bron()` geeft het object dat erin moet. */
    planBewaring(bron) {
      if (timer) return;
      timer = plan(async () => {
        timer = null;
        try { await schrijf(bron()); } catch (e) {
          laatsteFout = 'schrijven: ' + (e?.message || e);
          log('[brug] nummerkaart bewaren faalde:', e?.message || e);
        }
      }, BEWAAR_UITSTEL_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    },
    /** Meteen bewaren (bij afsluiten). */
    async bewaarNu(kaart) {
      if (timer) { annuleer(timer); timer = null; }
      try { await schrijf(kaart); return true; } catch (e) {
        laatsteFout = 'schrijven: ' + (e?.message || e);
        return false;
      }
    },
    status: () => ({ geladen, laatste_bewaring: laatsteBewaring, laatste_fout: laatsteFout }),
  };
}

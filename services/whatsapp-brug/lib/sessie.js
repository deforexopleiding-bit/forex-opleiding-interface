// services/whatsapp-brug/lib/sessie.js
//
// WANNEER IS DE OPGESLAGEN SESSIE DOOD, EN WAT DOEN WE DAN.
//
// ── WAT ER GEBEURDE (17 nov – 21 dec 2026) ────────────────────────────────
// Na de afmelding van 17 november (LOGOUT) eindigde elke herstart op 'starten
// faalde: Waiting failed: 30000ms exceeded'. De brug probeerde telkens dezelfde
// dode sessie te hervatten, gaf daarna niets meer — geen tweede poging, geen
// QR — en bleef vijf weken 'niet verbonden' staan terwijl het proces leefde.
//
// ── DE REGEL ─────────────────────────────────────────────────────────────
//   · LOGOUT of auth_failure: de sessie is dood. Meteen apart zetten en vers
//     starten, zodat er een QR komt (wacht_op_qr = true).
//   · Mislukt het STARTEN met een bewaarde sessie DOOD_NA_MISLUKTE_STARTS keer
//     achter elkaar, dan behandelen we die sessie als dood. Eén keer kan een
//     hapering zijn; twee keer achter elkaar met dezelfde sessie niet meer.
//   · Een sessiemap wordt NOOIT verwijderd. Alleen hernoemd naar
//     '<sessiemap>.dood-<tijdstip>', zodat er altijd iets terug te zetten valt.

import { promises as fsp } from 'node:fs';
import path from 'node:path';

export const DOOD_NA_MISLUKTE_STARTS = 2;

const stempel = (ms) => new Date(ms).toISOString().replace(/[:.]/g, '-');

/**
 * @param {object} p
 * @param {string} p.sessiePad
 * @param {object} [p.fs]   { readdir, rename } — injecteerbaar voor tests
 */
export function maakSessieBeheer({ sessiePad, fs = fsp, nu = () => Date.now(), log = () => {}, bijApart = () => {} }) {
  const pad = path.resolve(sessiePad || './.wwebjs_auth');
  let mislukteStarts = 0;
  let dood = null;               // { reden, sinds } zolang de sessie als dood geldt
  let laatsteHernoeming = null;  // { naar, op, reden }
  let laatsteFout = null;

  /**
   * Staat er iets in de sessiemap? Een lege map — of een map met alleen een
   * lege 'session'-submap, die LocalAuth zelf aanmaakt — is geen sessie.
   */
  async function heeftSessie() {
    let inhoud;
    try { inhoud = await fs.readdir(pad); } catch (_) { return false; }
    for (const naam of (Array.isArray(inhoud) ? inhoud : [])) {
      try {
        const sub = await fs.readdir(path.join(pad, String(naam)));
        if (Array.isArray(sub) && sub.length > 0) return true;
      } catch (_) {
        return true;   // een bestand, geen map: er staat iets
      }
    }
    return false;
  }

  /** De map apart zetten. Nooit wissen. */
  async function zetApart(reden) {
    if (!(await heeftSessie())) return null;
    const naar = pad + '.dood-' + stempel(nu());
    try {
      await fs.rename(pad, naar);
    } catch (e) {
      laatsteFout = 'sessie apart zetten faalde: ' + (e?.message || e);
      log('[brug]', laatsteFout);
      return null;
    }
    laatsteHernoeming = { naar: path.basename(naar), op: new Date(nu()).toISOString(), reden };
    log('[brug] sessie apart gezet (' + reden + ') — er komt een nieuwe QR');
    try { bijApart(reden, path.basename(naar)); } catch (_) { /* alleen het logboek */ }
    return naar;
  }

  return {
    pad,
    zetApart,
    heeftSessie,

    /** LOGOUT of auth_failure: geen twijfel meer. */
    markeerDood(reden) {
      dood = { reden: String(reden || 'onbekend'), sinds: new Date(nu()).toISOString() };
    },

    /** Een start of herstart mislukte (initialize gooide of hing). */
    async startMislukt(fout) {
      mislukteStarts += 1;
      laatsteFout = String(fout?.message || fout || 'onbekend').slice(0, 300);
      if (!dood && mislukteStarts >= DOOD_NA_MISLUKTE_STARTS && await heeftSessie()) {
        dood = { reden: mislukteStarts + ' starts op rij mislukt', sinds: new Date(nu()).toISOString() };
      }
    },

    /** 'ready': de sessie leeft. */
    gelukt() { mislukteStarts = 0; dood = null; laatsteFout = null; },

    /**
     * Vlak vóór elke (her)start. Is de sessie dood, dan apart zetten zodat de
     * start een QR oplevert in plaats van opnieuw vast te lopen.
     */
    async voorStart() {
      if (!dood) return { apart: false };
      const naar = await zetApart(dood.reden);
      // De map staat apart (of er was niets meer): de volgende start is vers.
      const reden = dood.reden;
      dood = null;
      mislukteStarts = 0;
      return { apart: !!naar, reden };
    },

    stand: () => ({
      mislukte_starts: mislukteStarts,
      dood: dood ? { ...dood } : null,
      laatste_hernoeming: laatsteHernoeming ? { ...laatsteHernoeming } : null,
      laatste_fout: laatsteFout,
    }),
  };
}

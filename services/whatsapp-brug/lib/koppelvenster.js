// services/whatsapp-brug/lib/koppelvenster.js
//
// NIET AFBREKEN TERWIJL IEMAND AAN HET KOPPELEN IS.
//
// ── WAT ER OP 21 DECEMBER GEBEURDE (gelezen in whatsapp-web.js 1.34.8) ──────
// Na het scannen herlaadt WhatsApp Web de pagina. De 'framenavigated'-handler
// (src/Client.js ±544) roept dan opnieuw inject() aan, en die wacht met
// waitForFunction tot Socket.state niet meer OPENING/UNLAUNCHED/PAIRING is —
// met als grens authTimeoutMs (standaard 30 s, en wij zetten niets). Duurt het
// koppelen of de eerste synchronisatie langer, dan gooit dat 'Waiting failed:
// 30000ms exceeded' in een async event-handler zonder catch: een
// unhandledRejection. lib/onverwacht.js zag een browserfout terwijl
// verbonden=false en koos 'herstel'; de herverbinder deed vijf seconden later
// client.destroy() — midden in het koppelen.
//
// Ook zonder onze destroy was de client dan dood: de listeners voor
// 'authenticated' en 'ready' worden pas NÁ die wachttijd op de nieuwe pagina
// gezet, en die stap werd overgeslagen.
//
// ── DE REGEL ─────────────────────────────────────────────────────────────
// Het koppelvenster gaat open bij de eerste 'qr' van een (her)start en dicht
// bij 'ready', een 'disconnected' (LOGOUT of een andere reden: dan is de
// client toch al weg) of 'auth_failure'. Binnen het venster breekt niemand de
// browser af: geen herstel na een browserfout of time-out, geen por van de
// wachthond, geen herverbinding na een mislukte (her)start. Wat er onderdrukt
// werd, wordt geteld.
//
// Na KOPPEL_GRENS_MS (10 minuten) zonder 'ready':
//   · is er gescand (loading_screen / change_state / authenticated gezien) of
//     is er iets onderdrukt → gewoon herstellen;
//   · stond er alleen een QR die niemand scande → niets doen. Een QR is geen
//     storing; anders draait er elke tien minuten een nieuwe browser.
// Daarna gelden de gewone regels tot de volgende (her)start.

export const KOPPEL_GRENS_MS = 10 * 60 * 1000;

/** Wat er na het verlopen van het venster moet gebeuren. Puur. */
export function besluitBijVerlopen({ onderdrukt = 0, gescand = false } = {}) {
  if (onderdrukt > 0) return { actie: 'herstel', reden: onderdrukt + '× onderdrukt en na 10 min geen ready' };
  if (gescand) return { actie: 'herstel', reden: 'gescand maar na 10 min geen ready' };
  return { actie: 'wachten', reden: 'QR niet gescand' };
}

export function maakKoppelvenster({
  nu = () => Date.now(),
  grensMs = KOPPEL_GRENS_MS,
  plan = (ms, fn) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
  annuleer = (h) => clearTimeout(h),
  bijVerlopen = () => {},
} = {}) {
  let geopendOp = null;   // ms
  let verlopen = false;
  let onderdrukt = 0;
  let gescand = false;
  let timer = null;
  let laatsteSluiting = null;   // { op, reden, duur_s }

  function wis() {
    if (timer) { annuleer(timer); timer = null; }
    geopendOp = null; verlopen = false; onderdrukt = 0; gescand = false;
  }

  function loopt() {
    return geopendOp !== null && !verlopen && nu() - geopendOp < grensMs;
  }

  return {
    loopt,
    /** Bij elke 'qr'. Geeft true als het venster hiermee opengaat. */
    open() {
      if (geopendOp !== null) return false;   // eerste QR telt; verversen verlengt niet
      geopendOp = nu();
      timer = plan(grensMs, () => {
        timer = null;
        if (geopendOp === null) return;
        verlopen = true;
        const besluit = besluitBijVerlopen({ onderdrukt, gescand });
        try { bijVerlopen({ ...besluit, onderdrukt, gescand }); } catch (_) { /* nooit de timer breken */ }
      });
      return true;
    },
    /** Teken dat er gescand is: loading_screen, change_state, authenticated. */
    activiteit() { if (geopendOp !== null) gescand = true; },
    /** Een herstel dat we binnen het venster níet deden. */
    onderdruk() { if (loopt()) onderdrukt += 1; },
    /** ready / disconnected / auth_failure / nieuwe start. */
    sluit(reden) {
      if (geopendOp === null) return null;
      const s = { op: new Date(nu()).toISOString(), reden: String(reden || 'onbekend').slice(0, 60),
        duur_s: Math.round((nu() - geopendOp) / 1000) };
      laatsteSluiting = s;
      wis();
      return s;
    },
    stand: () => ({
      loopt: loopt(),
      geopend_op: geopendOp !== null ? new Date(geopendOp).toISOString() : null,
      verlopen, onderdrukt, gescand,
      grens_s: Math.round(grensMs / 1000),
      laatste_sluiting: laatsteSluiting ? { ...laatsteSluiting } : null,
    }),
  };
}

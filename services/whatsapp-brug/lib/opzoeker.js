// services/whatsapp-brug/lib/opzoeker.js
//
// NUMMER → LID, ZUINIG. Eén plek die beslist WANNEER we WhatsApp iets vragen.
//
// ── WAAROM DIT BESTAAT (17 november 2026) ─────────────────────────────────
// Twee keer op twee werd het gekoppelde apparaat door WhatsApp afgemeld
// (LOGOUT) enkele seconden na een opbouwronde van de oude lidkaart. Die ronde
// vroeg bij elke start álle ~326 leadnummers in één keer op, en omdat alleen
// een echt antwoord in de cache ging, werden de ~17 nummers zonder resultaat
// elke vijf minuten opnieuw gevraagd — eerst via getNumberId, daarna via
// getChatById. Duizenden mislukte vragen per dag, groeiend met de leadlijst.
// Dat is precies het gedrag waar een gekoppeld apparaat voor wordt afgeknepen.
//
// ── DE REGELS ────────────────────────────────────────────────────────────
//   · Een echt antwoord (een LID) onthouden we. Een LID verandert niet.
//   · Een LEEG antwoord (geen fout: het nummer heeft geen LID, of WhatsApp kent
//     het niet) pas na 24 uur opnieuw.
//   · Een FOUT pas na 30 minuten opnieuw, en hooguit MAX_FOUTEN_PER_DAG keer per
//     nummer per dag.
//   · Tussen twee vragen aan WhatsApp zit altijd minstens VRAAG_PAUZE_MS.
//   · Een opwarmronde stelt hooguit RONDE_MAX vragen.
//   · GEEN bulkopbouw meer over de hele leadlijst. Wat niet in de kleine
//     opwarmronde zit (zoomcalls van vandaag en morgen) wordt opgezocht op het
//     moment dat er een bericht vertrekt of binnenkomt — met deze cache ervoor.
//
// 'Een mislukking maakt een lead nooit voorgoed onvindbaar' blijft gelden —
// alleen niet meer elke vijf minuten.
//
// ── PRIVACY ──────────────────────────────────────────────────────────────
// Hier komen alleen nummers binnen die de aanroeper al tegen de leadlijst
// gehouden heeft. Naar buiten (status) gaan uitsluitend aantallen. Het
// bestand op schijf (zie kaartbestand.js) bevat nummer → jid + tijdstip, geen
// namen en geen tekst.

export const LEEG_WACHT_MS      = 24 * 60 * 60 * 1000;
export const FOUT_WACHT_MS      = 30 * 60 * 1000;
export const MAX_FOUTEN_PER_DAG = 4;
export const VRAAG_PAUZE_MS     = 3000;
export const RONDE_MAX          = 40;
export const START_WACHT_MS     = 60000;
export const UREN_BEWAARD       = 24;

export const GELUKT = 'gelukt';
export const LEEG   = 'leeg';
export const FOUT   = 'fout';

const dagVan = (ms) => new Date(ms).toISOString().slice(0, 10);
const uurVan = (ms) => new Date(ms).toISOString().slice(0, 13);

/**
 * @param {object} p
 * @param {(nummer:string) => Promise<{status:string, jid?:string|null, bron?:string}>} p.vraag
 *        De ENIGE weg naar WhatsApp. Geeft gelukt (met jid), leeg of fout.
 * @param {() => number} [p.nu]
 * @param {(ms:number) => Promise<void>} [p.wacht]
 * @param {(nummer:string, jid:string) => void} [p.bijGelukt]  bv. de lidkaart bijwerken
 * @param {() => void} [p.bijWijziging]                          bv. bestand bewaren
 */
export function maakOpzoeker({
  vraag,
  nu = () => Date.now(),
  wacht = (ms) => new Promise((r) => setTimeout(r, ms)),
  bijGelukt = () => {},
  bijWijziging = () => {},
  pauzeMs = VRAAG_PAUZE_MS,
} = {}) {
  // nummer → { jid, uitkomst, t, fouten: { dag, n } }
  const kaart = new Map();
  // uur (ISO yyyy-mm-ddThh) → { gelukt, leeg, fout }
  const perUur = new Map();
  const totaal = { gelukt: 0, leeg: 0, fout: 0, uit_cache: 0, overgeslagen: 0 };
  let laatsteVraagMs = 0;
  let wachtrij = Promise.resolve();
  let laatsteRonde = null;
  const lopend = new Map();     // nummer → promise, zodat twee berichten tegelijk één vraag geven

  function telUur(uitkomst, ms) {
    const u = uurVan(ms);
    if (!perUur.has(u)) perUur.set(u, { gelukt: 0, leeg: 0, fout: 0 });
    perUur.get(u)[uitkomst] += 1;
    // Alleen de laatste UREN_BEWAARD uren.
    const grens = uurVan(ms - (UREN_BEWAARD - 1) * 3600000);
    for (const k of perUur.keys()) if (k < grens) perUur.delete(k);
  }

  /** Mag dit nummer nu gevraagd worden? Puur, op de opgeslagen stand. */
  function magVragen(nummer, ms = nu()) {
    const r = kaart.get(String(nummer));
    if (!r) return true;
    if (r.uitkomst === GELUKT) return false;
    if (r.uitkomst === LEEG) return ms - r.t >= LEEG_WACHT_MS;
    if (r.uitkomst === FOUT) {
      const fouten = r.fouten && r.fouten.dag === dagVan(ms) ? r.fouten.n : 0;
      if (fouten >= MAX_FOUTEN_PER_DAG) return false;
      return ms - r.t >= FOUT_WACHT_MS;
    }
    return true;
  }

  /** Eén vraag, met de vaste pauze ervóór. Achter elkaar, nooit tegelijk. */
  function gepauzeerd(fn) {
    const volgende = wachtrij.then(async () => {
      const tussen = nu() - laatsteVraagMs;
      if (laatsteVraagMs && tussen < pauzeMs) await wacht(pauzeMs - tussen);
      try { return await fn(); } finally { laatsteVraagMs = nu(); }
    });
    // De rij mag nooit breken op één mislukte vraag.
    wachtrij = volgende.catch(() => {});
    return volgende;
  }

  function noteer(nummer, uitkomst, jid) {
    const ms = nu();
    const vorig = kaart.get(nummer);
    const dag = dagVan(ms);
    const fouten = uitkomst === FOUT
      ? { dag, n: (vorig?.fouten?.dag === dag ? vorig.fouten.n : 0) + 1 }
      : null;
    kaart.set(nummer, { jid: uitkomst === GELUKT ? jid : null, uitkomst, t: ms, ...(fouten ? { fouten } : {}) });
    totaal[uitkomst] += 1;
    telUur(uitkomst, ms);
    if (uitkomst === GELUKT) { try { bijGelukt(nummer, jid); } catch (_) {} }
    try { bijWijziging(); } catch (_) {}
  }

  /**
   * De jid bij een nummer: uit de cache, of — als de regels het toelaten —
   * één vraag aan WhatsApp. Null als er niets (bruikbaars) is of als we nu
   * niet mogen vragen.
   */
  async function zoek(nummer) {
    const n = String(nummer || '');
    if (!n) return null;
    const r = kaart.get(n);
    if (r && r.uitkomst === GELUKT) { totaal.uit_cache += 1; return r.jid; }
    if (!magVragen(n)) { totaal.overgeslagen += 1; return null; }
    if (lopend.has(n)) return lopend.get(n);

    const p = gepauzeerd(async () => {
      // Tussen inplannen en uitvoeren kan een ander bericht het al opgelost
      // hebben, of kan het nummer al geprobeerd zijn.
      const nog = kaart.get(n);
      if (nog && nog.uitkomst === GELUKT) return nog.jid;
      if (!magVragen(n)) { totaal.overgeslagen += 1; return null; }
      let res;
      try { res = await vraag(n); } catch (e) { res = { status: FOUT }; }
      const status = res && [GELUKT, LEEG, FOUT].includes(res.status) ? res.status : FOUT;
      if (status === GELUKT && res.jid) { noteer(n, GELUKT, String(res.jid)); return String(res.jid); }
      noteer(n, status === GELUKT ? LEEG : status, null);
      return null;
    });
    lopend.set(n, p);
    try { return await p; } finally { lopend.delete(n); }
  }

  /**
   * DE OPWARMRONDE. Alleen de nummers die je meegeeft (de zoomcalls van vandaag
   * en morgen, in volgorde), alleen wat nog niet bekend is en nu gevraagd mag
   * worden, en nooit meer dan `max` vragen.
   */
  async function ronde(nummers, { max = RONDE_MAX, door = () => true } = {}) {
    const uit = { bekeken: 0, gevraagd: 0, gelukt: 0, leeg_of_fout: 0, overgeslagen: 0 };
    const grens = Math.max(0, Math.min(RONDE_MAX, Number(max) || 0));
    const gezien = new Set();
    for (const raw of (Array.isArray(nummers) ? nummers : [])) {
      const n = String(raw || '');
      if (!n || gezien.has(n)) continue;
      gezien.add(n);
      uit.bekeken += 1;
      const r = kaart.get(n);
      if (r && r.uitkomst === GELUKT) continue;
      if (!magVragen(n)) { uit.overgeslagen += 1; continue; }
      if (uit.gevraagd >= grens) break;
      // Valt de verbinding weg, dan stopt de ronde: vragen aan een apparaat
      // dat er niet is, worden allemaal fouten met een wachttijd.
      if (!door()) break;
      uit.gevraagd += 1;
      const jid = await zoek(n);
      if (jid) uit.gelukt += 1; else uit.leeg_of_fout += 1;
    }
    laatsteRonde = { ...uit, op: new Date(nu()).toISOString() };
    return uit;
  }

  return {
    zoek, ronde, magVragen,

    /** Een koppeling die we langs een andere weg leerden (bv. een bericht). */
    onthoud(nummer, jid) {
      const n = String(nummer || '');
      if (!n || !jid) return;
      const r = kaart.get(n);
      if (r && r.uitkomst === GELUKT && r.jid === String(jid)) return;
      kaart.set(n, { jid: String(jid), uitkomst: GELUKT, t: nu() });
      try { bijGelukt(n, String(jid)); } catch (_) {}
      try { bijWijziging(); } catch (_) {}
    },

    /** De jid uit de cache, zonder iets te vragen. */
    bekend(nummer) {
      const r = kaart.get(String(nummer || ''));
      return r && r.uitkomst === GELUKT ? r.jid : null;
    },

    /** Inladen uit het bestand. Onbekende vormen worden overgeslagen. */
    laad(rijen) {
      let n = 0;
      for (const [nummer, r] of Object.entries(rijen || {})) {
        if (!/^\d{6,20}$/.test(nummer) || !r || typeof r !== 'object') continue;
        if (![GELUKT, LEEG, FOUT].includes(r.uitkomst) || !Number.isFinite(Number(r.t))) continue;
        if (r.uitkomst === GELUKT && !r.jid) continue;
        const rij = { jid: r.uitkomst === GELUKT ? String(r.jid) : null, uitkomst: r.uitkomst, t: Number(r.t) };
        if (r.fouten && typeof r.fouten.dag === 'string') rij.fouten = { dag: r.fouten.dag, n: Number(r.fouten.n) || 0 };
        kaart.set(nummer, rij);
        if (rij.uitkomst === GELUKT) { try { bijGelukt(nummer, rij.jid); } catch (_) {} }
        n += 1;
      }
      return n;
    },

    /** Wat er op schijf mag: nummer → jid/uitkomst + tijdstip. */
    alsBestand() {
      return Object.fromEntries([...kaart.entries()].map(([k, v]) => [k, { ...v }]));
    },

    /** Nummers die niet meer mogen eruit. */
    snoei(mag) {
      let weg = 0;
      for (const k of [...kaart.keys()]) if (!mag(k)) { kaart.delete(k); weg += 1; }
      if (weg) { try { bijWijziging(); } catch (_) {} }
      return weg;
    },

    /** Voor /status. Alleen aantallen. */
    status() {
      const ms = nu();
      let gekoppeld = 0, negatief = 0, wacht = 0, dicht_vandaag = 0;
      for (const [k, r] of kaart) {
        if (r.uitkomst === GELUKT) { gekoppeld += 1; continue; }
        negatief += 1;
        if (!magVragen(k, ms)) wacht += 1;
        if (r.uitkomst === FOUT && r.fouten?.dag === dagVan(ms) && r.fouten.n >= MAX_FOUTEN_PER_DAG) dicht_vandaag += 1;
      }
      return {
        gekoppeld,
        negatieve_cache: negatief,
        negatief_in_wachttijd: wacht,
        fouten_plafond_vandaag: dicht_vandaag,
        totaal: { ...totaal },
        per_uur: [...perUur.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([uur, t]) => ({ uur, ...t })),
        laatste_ronde: laatsteRonde,
        regels: {
          leeg_wacht_uur: LEEG_WACHT_MS / 3600000, fout_wacht_min: FOUT_WACHT_MS / 60000,
          max_fouten_per_dag: MAX_FOUTEN_PER_DAG, pauze_ms: pauzeMs, ronde_max: RONDE_MAX,
        },
      };
    },
  };
}

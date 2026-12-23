// services/whatsapp-brug/lib/logboek.js
//
// WAT ER GEBEURDE — EEN KORT LOGBOEK IN DE BRUG ZELF.
//
// Op 21 december mislukte het koppelen: QR gescand rond 10:46, om 10:47:27 een
// LOGOUT, en de enige sporen waren 'laatste fout' (één regel, overschreven) en
// journalctl op de VPS. Of de 'Waiting failed' vóór of ná de LOGOUT kwam, en
// wie er een browser dichtdeed, was niet meer na te gaan.
//
// Dit logboek houdt de laatste LOGBOEK_MAX gebeurtenissen bij: tijd, soort en
// een korte reden. Het gaat mee in /status en staat in het CRM-venster
// 'WhatsApp-brug' onder 'Wat er gebeurde', zodat een mislukte scan uit te
// lezen is zonder op de VPS in te loggen.
//
// ── PRIVACY ──────────────────────────────────────────────────────────────
// Nooit een nummer, nooit een jid, nooit berichttekst. De soorten komen uit
// een vaste lijst; de reden is bibliotheektekst of een staat (CONFLICT,
// LOGOUT, 45%) en gaat altijd door schoonReden(): reeksen van zes of meer
// cijfers en alles met een @ erin worden vervangen.
//
// ── OP SCHIJF ────────────────────────────────────────────────────────────
// Een logboek dat bij een herstart leeg is, vertelt juist níet waarom er
// herstart werd. Daarom naast de sessiemap een klein JSON-bestand (rechten
// 600), bij de start ingelezen. Synchrone IO: het bestand is een paar KB, en
// bij process.exit is er geen tijd meer voor een belofte.

import fs from 'node:fs';
import path from 'node:path';

export const LOGBOEK_MAX = 60;
const REDEN_MAX = 120;

export const SOORTEN = Object.freeze([
  'proces_start', 'proces_stop', 'client_start', 'browser_dicht',
  'qr', 'qr_genegeerd', 'loading_screen', 'authenticated', 'change_state', 'ready',
  'disconnected', 'auth_failure', 'onverwacht',
  'herverbinder_poging', 'herverbinder_mislukt', 'herverbinder_gelukt', 'herverbinder_opgegeven',
  'herstel_uitgesteld', 'wachthond_por', 'sessie_apart', 'afmelding',
  'koppelen_open', 'koppelen_dicht', 'koppelen_verlopen',
]);
const SOORT_SET = new Set(SOORTEN);

/** De reden kort, op één regel, zonder nummer of identiteit. */
export function schoonReden(r) {
  if (r == null || r === '') return null;
  return String(r)
    .replace(/\S*@\S*/g, '[id]')
    .replace(/\+?\d[\d\s().-]{4,}\d/g, (m) => (m.replace(/\D/g, '').length >= 6 ? '[#]' : m))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, REDEN_MAX) || null;
}

export function standaardLogboekPad(sessiePad) {
  return path.join(path.dirname(path.resolve(sessiePad || './.wwebjs_auth')), 'brug-logboek.json');
}

/**
 * @param {object} p
 * @param {string|null} [p.pad]   bestand; null = alleen in geheugen
 * @param {object} [p.fs]         { readFileSync, writeFileSync, renameSync } — voor tests
 * @param {() => number} [p.nu]
 * @param {(ms, fn) => any} [p.plan]
 * @param {(h) => void} [p.annuleer]
 */
export function maakLogboek({
  pad = null, fs: bfs = fs, nu = () => Date.now(), max = LOGBOEK_MAX,
  plan = (ms, fn) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
  annuleer = (h) => clearTimeout(h),
  bewaarNaMs = 2000,
} = {}) {
  let regels = [];
  let timer = null;
  let laatsteFout = null;

  const iso = () => new Date(nu()).toISOString();

  function knip() { if (regels.length > max) regels = regels.slice(regels.length - max); }

  function planBewaar() {
    if (!pad || timer) return;
    timer = plan(bewaarNaMs, () => { timer = null; bewaarNu(); });
  }

  /**
   * Eén gebeurtenis. Dezelfde soort met dezelfde reden direct na elkaar wordt
   * samengevoegd (n, tot) — een QR ververst elke twintig seconden, en zonder
   * dat zou een kwartier QR het hele logboek vullen.
   */
  function voeg(soort, reden = null) {
    if (!SOORT_SET.has(soort)) return;
    const r = schoonReden(reden);
    const t = iso();
    const vorige = regels[regels.length - 1];
    if (vorige && vorige.soort === soort && (vorige.reden || null) === r) {
      vorige.n = (vorige.n || 1) + 1;
      vorige.tot = t;
    } else {
      const regel = { t, soort };
      if (r) regel.reden = r;
      regels.push(regel);
      knip();
    }
    planBewaar();
  }

  function bewaarNu() {
    if (!pad) return false;
    if (timer) { annuleer(timer); timer = null; }
    try {
      const tmp = pad + '.tmp';
      bfs.writeFileSync(tmp, JSON.stringify({ versie: 1, bewaard_op: iso(), regels }), { mode: 0o600 });
      bfs.renameSync(tmp, pad);
      laatsteFout = null;
      return true;
    } catch (e) {
      laatsteFout = String(e?.message || e).slice(0, 200);
      return false;
    }
  }

  /** Inlezen bij de start. Een kapot bestand = leeg logboek, nooit een crash. */
  function laad() {
    if (!pad) return 0;
    let data;
    try { data = JSON.parse(bfs.readFileSync(pad, 'utf8')); } catch (_) { return 0; }
    const lijst = Array.isArray(data?.regels) ? data.regels : [];
    const goed = [];
    for (const x of lijst) {
      if (!x || !SOORT_SET.has(x.soort) || !Number.isFinite(Date.parse(x.t))) continue;
      const regel = { t: new Date(Date.parse(x.t)).toISOString(), soort: x.soort };
      const r = schoonReden(x.reden);
      if (r) regel.reden = r;
      if (Number.isInteger(x.n) && x.n > 1) regel.n = x.n;
      if (x.tot && Number.isFinite(Date.parse(x.tot))) regel.tot = new Date(Date.parse(x.tot)).toISOString();
      goed.push(regel);
    }
    regels = goed.concat(regels);
    knip();
    return goed.length;
  }

  return {
    voeg, laad, bewaarNu,
    /** Oudste eerst. Een kopie: wie hem leest kan er niets aan veranderen. */
    lijst: () => regels.map((r) => ({ ...r })),
    stand: () => ({ regels: regels.length, max, pad: pad ? path.basename(pad) : null, laatste_fout: laatsteFout }),
  };
}

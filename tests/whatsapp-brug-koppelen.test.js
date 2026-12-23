// tests/whatsapp-brug-koppelen.test.js
//
// HET KOPPELEN VAN 21 DECEMBER 2026.
//
// QR gescand rond 10:46-10:47 UTC, om 10:47:27 een LOGOUT, en de herverbinder
// had als laatste fout 'Waiting failed: 30000ms exceeded'. Gelezen in
// whatsapp-web.js 1.34.8 (src/Client.js):
//
//   · na de scan herlaadt WhatsApp Web de pagina; de framenavigated-handler
//     roept inject() opnieuw aan, en die wacht met waitForFunction tot
//     Socket.state niet meer OPENING/UNLAUNCHED/PAIRING is — grens
//     authTimeoutMs, standaard 30 s, en wij zetten niets;
//   · duurt het langer, dan wordt dat een unhandledRejection; onverwacht.js
//     koos 'herstel' en de herverbinder deed destroy() midden in het koppelen;
//   · na een LOGOUT hernoemde BewaarAuth.logout() de sessiemap terwijl
//     Chromium er nog in draaide, waarna de bibliotheek in dezelfde browser
//     opnieuw injecteerde.
//
// Deze tests leggen vast:
//   1. authTimeoutMs ruim (180 s), instelbaar via BRUG_AUTH_TIMEOUT_MS;
//   2. een koppelvenster (eerste QR → ready/disconnected/auth_failure, max
//      10 min) waarin niets de browser afbreekt;
//   3. een logboek 'Wat er gebeurde' in /status en in het CRM, zonder nummers;
//   4. na een LOGOUT: browser dicht → map apart → verse start.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maakKoppelvenster, besluitBijVerlopen, KOPPEL_GRENS_MS } from '../services/whatsapp-brug/lib/koppelvenster.js';
import { beoordeelOnverwacht, isBrowserFout } from '../services/whatsapp-brug/lib/onverwacht.js';
import { beoordeelWachthond } from '../services/whatsapp-brug/lib/wachthond.js';
import { maakHerverbinder } from '../services/whatsapp-brug/lib/herverbinden.js';
import { maakLogboek, schoonReden, LOGBOEK_MAX, SOORTEN, standaardLogboekPad } from '../services/whatsapp-brug/lib/logboek.js';
import { maakSessieBeheer } from '../services/whatsapp-brug/lib/sessie.js';
import { laadConfig } from '../services/whatsapp-brug/lib/config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const lees = (p) => readFileSync(join(ROOT, p), 'utf8');
const WA = 'services/whatsapp-brug/lib/whatsapp.js';
/** Een functie uit de bron, zonder commentaarregels. */
function blok(bron, kop) {
  const i = bron.indexOf(kop);
  assert.ok(i >= 0, kop + ' ontbreekt');
  const j = bron.indexOf('\n  }', i);
  return bron.slice(i, j).replace(/\/\/.*$/gm, '');
}

/** Een klok en een planner die alleen lopen als wij dat zeggen. */
function nepTijd(start = Date.parse('2026-12-21T10:46:00Z')) {
  let t = start;
  let volgnr = 0;
  const taken = new Map();
  return {
    nu: () => t,
    plan: (ms, fn) => { const id = ++volgnr; taken.set(id, { op: t + ms, fn }); return id; },
    annuleer: (id) => { taken.delete(id); },
    async loop(ms) {
      const eind = t + ms;
      for (;;) {
        const vroegste = [...taken.entries()].filter(([, x]) => x.op <= eind).sort((a, b) => a[1].op - b[1].op)[0];
        if (!vroegste) break;
        const [id, x] = vroegste;
        taken.delete(id);
        t = x.op;
        await x.fn();
        await new Promise((r) => setImmediate(r));
      }
      t = eind;
    },
  };
}

// ── 1 · authTimeoutMs ─────────────────────────────────────────────────────

function metEnv(extra, fn) {
  const oud = { ...process.env };
  Object.assign(process.env, { BRUG_SECRET: 'x'.repeat(32), CRM_BASE_URL: 'https://crm.example' }, extra);
  try { return fn(); } finally {
    for (const k of Object.keys(process.env)) if (!(k in oud)) delete process.env[k];
    Object.assign(process.env, oud);
  }
}

test('authTimeoutMs staat standaard op 180 s en is instelbaar via BRUG_AUTH_TIMEOUT_MS', () => {
  assert.equal(metEnv({ BRUG_AUTH_TIMEOUT_MS: '' }, () => laadConfig().authTimeoutMs), 180000);
  assert.equal(metEnv({ BRUG_AUTH_TIMEOUT_MS: '240000' }, () => laadConfig().authTimeoutMs), 240000);
  // Begrensd: nooit onder de 30 s van de bibliotheek, nooit boven 15 min, onzin = standaard.
  assert.equal(metEnv({ BRUG_AUTH_TIMEOUT_MS: '1000' }, () => laadConfig().authTimeoutMs), 30000);
  assert.equal(metEnv({ BRUG_AUTH_TIMEOUT_MS: '99999999' }, () => laadConfig().authTimeoutMs), 900000);
  assert.equal(metEnv({ BRUG_AUTH_TIMEOUT_MS: 'veel' }, () => laadConfig().authTimeoutMs), 180000);
});

test('de Client krijgt authTimeoutMs mee, en de herverbinder wacht langer dan de bibliotheek', () => {
  const bron = lees(WA);
  const i = bron.indexOf('new Client({');
  assert.match(bron.slice(i, i + 600), /authTimeoutMs:\s*cfg\.authTimeoutMs/);
  // Een poging van de herverbinder mag niet afgebroken worden voordat
  // whatsapp-web.js zelf opgeeft: anders breekt hij een laden-dat-loopt af.
  assert.match(bron, /tijdslimietMs:\s*Math\.max\(90000,\s*cfg\.authTimeoutMs \+ 60000\)/);
  assert.match(lees('services/whatsapp-brug/.env.example'), /BRUG_AUTH_TIMEOUT_MS/);
});

// ── 2 · het koppelvenster ────────────────────────────────────────────────

test('het venster gaat open bij de eerste QR en een volgende QR verlengt het niet', () => {
  const k = nepTijd();
  const v = maakKoppelvenster({ nu: k.nu, plan: k.plan, annuleer: k.annuleer });
  assert.equal(v.loopt(), false);
  assert.equal(v.open(), true);
  assert.equal(v.loopt(), true);
  assert.equal(v.open(), false, 'een ververste QR opent niets nieuws');
  assert.equal(KOPPEL_GRENS_MS, 10 * 60 * 1000);
});

test('ready, disconnected en auth_failure sluiten het venster', () => {
  for (const reden of ['ready', 'LOGOUT', 'auth_failure']) {
    const k = nepTijd();
    const v = maakKoppelvenster({ nu: k.nu, plan: k.plan, annuleer: k.annuleer });
    v.open();
    const s = v.sluit(reden);
    assert.equal(s.reden, reden);
    assert.equal(v.loopt(), false);
    assert.equal(v.sluit('nog eens'), null);
  }
});

test('na 10 minuten zonder ready: herstel als er gescand of onderdrukt is, anders blijft de QR staan', async () => {
  assert.equal(besluitBijVerlopen({}).actie, 'wachten');
  assert.equal(besluitBijVerlopen({ gescand: true }).actie, 'herstel');
  assert.equal(besluitBijVerlopen({ onderdrukt: 2 }).actie, 'herstel');

  const k = nepTijd();
  const besluiten = [];
  const v = maakKoppelvenster({ nu: k.nu, plan: k.plan, annuleer: k.annuleer, bijVerlopen: (b) => besluiten.push(b.actie) });
  v.open();
  v.activiteit();
  await k.loop(KOPPEL_GRENS_MS - 1000);
  assert.equal(v.loopt(), true);
  assert.deepEqual(besluiten, []);
  await k.loop(2000);
  assert.equal(v.loopt(), false);
  assert.deepEqual(besluiten, ['herstel']);
  // Een gesloten venster gaat niet meer af.
  const k2 = nepTijd();
  const b2 = [];
  const v2 = maakKoppelvenster({ nu: k2.nu, plan: k2.plan, annuleer: k2.annuleer, bijVerlopen: (b) => b2.push(b) });
  v2.open(); v2.sluit('ready');
  await k2.loop(KOPPEL_GRENS_MS * 2);
  assert.equal(b2.length, 0);
});

test('onverwacht: binnen het koppelvenster maakt een browserfout of time-out NOOIT een herstel', () => {
  const fouten = [
    'Waiting failed: 30000ms exceeded',
    'TimeoutError: Navigation timeout of 30000 ms exceeded',
    'Execution context was destroyed, most likely because of a navigation.',
    'Protocol error (Runtime.callFunctionOn): Target closed.',
    'auth timeout',
    'ready timeout',
  ];
  for (const melding of fouten) {
    assert.equal(isBrowserFout(melding), true, melding);
    for (const soort of ['unhandledRejection', 'uncaughtException']) {
      assert.equal(beoordeelOnverwacht({ melding, soort, verbonden: false, koppelen: true }), 'negeer', melding + ' / ' + soort);
    }
    // Buiten het venster blijft het gedrag van #2008.
    assert.equal(beoordeelOnverwacht({ melding, soort: 'unhandledRejection', verbonden: false, koppelen: false }), 'herstel');
  }
  // Een echte programmeerfout buiten de browserlaag: ook tijdens koppelen afsluiten.
  assert.equal(beoordeelOnverwacht({ melding: "Cannot read properties of undefined (reading 'x')", soort: 'uncaughtException', verbonden: false, koppelen: true }), 'afsluiten');
  assert.equal(beoordeelOnverwacht({ melding: 'iets', soort: 'unhandledRejection', verbonden: false, koppelen: true }), 'negeer');
});

test('wachthond: koppelen = niets, ook zonder QR en na lange stilte', () => {
  const o = beoordeelWachthond({ verbonden: false, heeftQr: false, koppelen: true, herverbinden: {}, stilMs: 3600000 });
  assert.equal(o.actie, 'niets');
  assert.equal(o.reden, 'koppelen loopt');
  assert.equal(beoordeelWachthond({ verbonden: false, heeftQr: false, herverbinden: {}, stilMs: 3600000 }).actie, 'porren');
});

test('21 december nagespeeld: scan, time-out tijdens het koppelen → geen destroy; pas na 10 min herstel', async () => {
  // De onderdelen zoals lib/whatsapp.js ze samenzet, met een nepklok.
  const k = nepTijd();
  const verbindingen = [];
  const herverbinder = maakHerverbinder({
    verbind: async () => { verbindingen.push(k.nu()); },
    plan: k.plan, annuleer: k.annuleer, beeindig: () => { throw new Error('mag niet afsluiten'); },
  });
  const venster = maakKoppelvenster({
    nu: k.nu, plan: k.plan, annuleer: k.annuleer,
    bijVerlopen: ({ actie, reden }) => { if (actie === 'herstel') herverbinder.verbroken('koppelen: ' + reden); },
  });
  const onverwacht = (melding) => {
    const koppelen = venster.loopt();
    const actie = beoordeelOnverwacht({ melding, soort: 'unhandledRejection', verbonden: false, koppelen });
    if (koppelen && actie === 'negeer') venster.onderdruk();
    if (actie === 'herstel') herverbinder.verbroken('onverwachte fout');
    return actie;
  };

  venster.open();                                   // 10:46:00 QR
  await k.loop(40000);                              // scan, pagina herlaadt
  venster.activiteit();                             // change_state PAIRING
  await k.loop(30000);
  assert.equal(onverwacht('Waiting failed: 30000ms exceeded'), 'negeer');
  await k.loop(60000);
  assert.equal(verbindingen.length, 0, 'tijdens het koppelen wordt de browser niet afgebroken');

  // Komt 'ready' binnen de 10 minuten: nooit iets afgebroken.
  // Komt hij niet: na 10 minuten een gewone herstelpoging.
  await k.loop(KOPPEL_GRENS_MS);
  assert.equal(verbindingen.length, 1);
  assert.equal(venster.stand().onderdrukt, 1);
});

test('lib/whatsapp.js zet het koppelvenster op de juiste plekken open en dicht', () => {
  const bron = lees(WA);
  const qr = blok(bron, "client.on('qr'");
  assert.match(qr, /koppelvenster\.open\(\)/);
  assert.match(blok(bron, "client.on('ready'"), /sluitKoppelvenster\('ready'\)/);
  assert.match(blok(bron, "client.on('disconnected'"), /sluitKoppelvenster\(/);
  assert.match(blok(bron, "client.on('auth_failure'"), /sluitKoppelvenster\('auth_failure'\)/);
  for (const ev of ["client.on('loading_screen'", "client.on('change_state'", "client.on('authenticated'"]) {
    assert.match(blok(bron, ev), /koppelvenster\.activiteit\(\)/, ev);
  }
  // onverwacht krijgt de vlag, de wachthond ook.
  assert.match(blok(bron, 'onverwachteFout(e, soort)'), /koppelen\s*}\)/);
  const w = bron.indexOf('const wachthond = maakWachthond');
  assert.match(bron.slice(w, w + 400), /koppelen\s*:\s*koppelvenster\.loopt\(\)/);
  // Mislukte (her)start en herkoppelen gaan via de poort, niet rechtstreeks.
  const start = blok(bron, '    start() {');
  assert.match(start, /herstelTenzijKoppelen\('starten faalde'\)/);
  assert.doesNotMatch(start, /herverbinder\.verbroken\(/);
  assert.match(bron, /herstelTenzijKoppelen\('herkoppelen faalde'\)/);
  const poort = blok(bron, 'function herstelTenzijKoppelen');
  assert.match(poort, /if \(koppelvenster\.loopt\(\)\)[\s\S]*return false/);
});

// ── 4 · na een LOGOUT: eerst browser dicht, dan apart, dan starten ─────────

test('BewaarAuth.logout() raakt de sessiemap niet aan terwijl Chromium draait', () => {
  const bron = lees(WA);
  const i = bron.indexOf('class BewaarAuth');
  const b = bron.slice(i, bron.indexOf('\n  }\n', i) + 4).replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(b, /zetApart|rename|\brm\b/);
  assert.match(b, /afmeldingLoopt = true/);
  assert.match(b, /sessie\.markeerDood\('LOGOUT'\)/);
});

test('een QR uit de oude browser na een afmelding wordt niet getoond', () => {
  const qr = blok(lees(WA), "client.on('qr'");
  const i = qr.indexOf('if (afmeldingLoopt)');
  assert.ok(i >= 0 && i < qr.indexOf('koppelvenster.open()'), 'eerst de afmelding, dan pas het venster');
  assert.match(qr.slice(i, i + 300), /staat\.qrDataUrl = null[\s\S]*return;/);
});

test('verbind(): eerst de browser dicht, dan de sessie apart zetten, dan pas starten', () => {
  const bron = lees(WA);
  const v = blok(bron, 'async function verbind()');
  const dicht = v.indexOf('await veiligAfbreken()');
  const apart = v.indexOf('await sessie.voorStart()');
  const start = v.indexOf('await client.initialize()');
  assert.ok(dicht >= 0 && apart > dicht && start > apart, 'volgorde: dicht → apart → start');
  // Na het afbreken is de oude QR weg en de afmelding afgehandeld.
  const na = blok(bron, 'function naAfbreken()');
  assert.match(na, /staat\.qrDataUrl = null/);
  assert.match(na, /afmeldingLoopt = false/);
});

test('gedrag: LOGOUT markeert dood, de map gaat pas bij de volgende start apart (hernoemd, niet gewist)', async () => {
  const MAP = '/opt/brug/.wwebjs_auth';
  const volgorde = [];
  const mappen = new Map([[MAP, ['session']], [MAP + '/session', ['Default']], [MAP + '/session/Default', []]]);
  const fs = {
    readdir: async (p) => { if (!mappen.has(p)) throw Object.assign(new Error('nee'), { code: 'ENOENT' }); return mappen.get(p); },
    rename: async (van, naar) => { volgorde.push('apart'); for (const [k, x] of [...mappen]) if (k.startsWith(van)) { mappen.delete(k); mappen.set(naar + k.slice(van.length), x); } },
  };
  const s = maakSessieBeheer({ sessiePad: MAP, fs });
  // BewaarAuth.logout(): alleen markeren.
  s.markeerDood('LOGOUT');
  assert.equal(volgorde.length, 0, 'tijdens logout() nog niets met de map');
  // verbind(): browser dicht → voorStart → initialize.
  volgorde.push('browser dicht');
  const uit = await s.voorStart();
  volgorde.push('start');
  assert.equal(uit.apart, true);
  assert.deepEqual(volgorde, ['browser dicht', 'apart', 'start']);
  assert.ok([...mappen.keys()].some((k) => /\.wwebjs_auth\.dood-/.test(k)), 'de inhoud bestaat nog onder de nieuwe naam');
});

// ── 3 · het logboek ───────────────────────────────────────────────────────

test('logboek: hoogstens 60 regels, oudste vallen eraf', () => {
  let t = Date.parse('2026-12-21T10:00:00Z');
  const l = maakLogboek({ nu: () => (t += 1000) });
  for (let i = 0; i < 100; i++) l.voeg(i % 2 ? 'qr' : 'change_state', 'stap ' + i);
  const lijst = l.lijst();
  assert.equal(LOGBOEK_MAX, 60);
  assert.equal(lijst.length, 60);
  assert.equal(lijst[59].reden, 'stap 99');
  assert.equal(lijst[0].reden, 'stap 40');
});

test('logboek: dezelfde gebeurtenis direct na elkaar wordt samengevoegd', () => {
  let t = Date.parse('2026-12-21T10:00:00Z');
  const l = maakLogboek({ nu: () => (t += 20000) });
  for (let i = 0; i < 30; i++) l.voeg('qr');
  l.voeg('loading_screen', '45%');
  l.voeg('qr');
  const lijst = l.lijst();
  assert.equal(lijst.length, 3);
  assert.equal(lijst[0].n, 30);
  assert.ok(lijst[0].tot > lijst[0].t);
});

test('logboek: nooit een nummer, nooit een jid, alleen bekende soorten', () => {
  assert.equal(schoonReden('stuur naar +32 470 12 34 56 mislukt'), 'stuur naar [#] mislukt');
  assert.equal(schoonReden('chat 123456789012345@lid onbekend'), 'chat [id] onbekend');
  assert.equal(schoonReden('poging 3 over 20 s'), 'poging 3 over 20 s');
  assert.equal(schoonReden('45%'), '45%');
  assert.ok(schoonReden('x'.repeat(500)).length <= 120);
  const l = maakLogboek();
  l.voeg('bericht_tekst', 'hallo');            // geen bestaande soort
  l.voeg('onverwacht', 'fout bij 32470111222@c.us');
  const lijst = l.lijst();
  assert.equal(lijst.length, 1);
  assert.doesNotMatch(JSON.stringify(lijst), /32470111222|@c\.us/);
  for (const s of ['qr', 'loading_screen', 'authenticated', 'change_state', 'ready', 'disconnected', 'auth_failure',
    'onverwacht', 'herverbinder_poging', 'herverbinder_mislukt', 'herverbinder_gelukt', 'wachthond_por',
    'sessie_apart', 'proces_start', 'proces_stop']) {
    assert.ok(SOORTEN.includes(s), s);
  }
});

test('logboek: overleeft een herstart (bestand naast de sessiemap, rechten 600)', () => {
  const bestanden = new Map();
  const fs = {
    readFileSync: (p) => { if (!bestanden.has(p)) throw Object.assign(new Error('nee'), { code: 'ENOENT' }); return bestanden.get(p); },
    writeFileSync: (p, x, o) => { bestanden.set(p, x); bestanden.set(p + ':mode', o?.mode); },
    renameSync: (a, b) => { bestanden.set(b, bestanden.get(a)); bestanden.delete(a); },
  };
  const pad = standaardLogboekPad('/opt/whatsapp-brug/.wwebjs_auth');
  assert.equal(pad, '/opt/whatsapp-brug/brug-logboek.json');
  const a = maakLogboek({ pad, fs, plan: () => 1, annuleer: () => {} });
  a.voeg('disconnected', 'LOGOUT');
  a.voeg('proces_stop', 'SIGTERM ontvangen');
  assert.equal(a.bewaarNu(), true);
  assert.equal(bestanden.get(pad + '.tmp:mode'), 0o600);
  const b = maakLogboek({ pad, fs, plan: () => 1, annuleer: () => {} });
  assert.equal(b.laad(), 2);
  b.voeg('proces_start', 'pid 1');
  assert.deepEqual(b.lijst().map((x) => x.soort), ['disconnected', 'proces_stop', 'proces_start']);
  // Kapot bestand: leeg logboek, geen crash.
  bestanden.set(pad, '{kapot');
  assert.equal(maakLogboek({ pad, fs }).laad(), 0);
});

test('de herverbinder en de sessiebeheerder schrijven hun stappen in het logboek', async () => {
  const k = nepTijd();
  const stappen = [];
  let lukt = false;
  const h = maakHerverbinder({
    verbind: async () => { if (!lukt) throw new Error('Waiting failed: 30000ms exceeded'); },
    plan: k.plan, annuleer: k.annuleer, beeindig: () => {},
    bijStap: (soort, reden) => stappen.push(soort + ': ' + reden),
  });
  h.verbroken('LOGOUT');
  await k.loop(6000);
  lukt = true;
  await k.loop(15000);
  h.gelukt();
  assert.match(stappen[0], /^herverbinder_poging: poging 1 over 5 s \(LOGOUT\)/);
  assert.match(stappen[1], /^herverbinder_mislukt: Waiting failed/);
  assert.match(stappen[2], /^herverbinder_poging: poging 2/);
  assert.match(stappen.at(-1), /^herverbinder_gelukt: na 2 pogingen/);

  const apart = [];
  const MAP = '/x/.wwebjs_auth';
  const s = maakSessieBeheer({ sessiePad: MAP, bijApart: (r, naar) => apart.push([r, naar]),
    fs: { readdir: async (p) => (p === MAP ? ['f'] : Promise.reject(new Error('geen map'))), rename: async () => {} } });
  await s.zetApart('LOGOUT');
  assert.equal(apart[0][0], 'LOGOUT');
  assert.match(apart[0][1], /^\.wwebjs_auth\.dood-/);
});

test('/status draagt het logboek en de koppelstand; het proces noteert start en stop', () => {
  const s = lees('services/whatsapp-brug/server.js');
  assert.match(s, /logboek\s*:\s*wa\.logboek\(\)/);
  assert.match(s, /koppelen\s*:\s*wa\.koppelStand\(\)/);
  assert.match(s, /wa\.noteer\('proces_start'/);
  assert.match(s, /wa\.stop\(sig \+ ' ontvangen'\)/);
  const bron = lees(WA);
  assert.match(blok(bron, 'async stop('), /boek\('proces_stop'[\s\S]*logboek\.bewaarNu\(\)/);
  // Ook een afsluiting door de herverbinder staat erin vóór het proces weg is.
  const i = bron.indexOf('beeindig: (code) => {');
  assert.match(bron.slice(i, i + 250), /boek\('proces_stop'[\s\S]*bewaarNu\(\)[\s\S]*process\.exit\(code\)/);
});

// ── 3 · 'Wat er gebeurde' in het CRM ──────────────────────────────────────

function laadView() {
  const window = {
    DFO: { VIEWS: {}, render() {} }, KV_V2: { helpers: {} }, KV: { authedJson: async () => ({}) },
    addEventListener() {}, setInterval() { return 0; }, clearInterval() {},
  };
  window.window = window;
  const ctx = createContext({
    window, document: { getElementById: () => null, head: { appendChild() {} }, createElement: () => ({ style: {} }) },
    console, queueMicrotask: () => {}, setInterval: () => 0, clearInterval: () => {}, Date, Math, Number, String, JSON,
  });
  runInContext(lees('modules/klanten-v2/views/_opvolging-badge.js'), ctx);
  runInContext(lees('modules/klanten-v2/views/opvolging-v2.js'), ctx);
  return window;
}

test('CRM: "Wat er gebeurde" toont het logboek, nieuwste bovenaan, ontsnapt en inklapbaar', () => {
  const w = laadView();
  const { brugLogboekBlok, brugKoppelRegel } = w.__opvWaHelpers;
  const d = { logboek: [
    { t: '2026-12-21T10:46:02Z', soort: 'qr', n: 3, tot: '2026-12-21T10:46:42Z' },
    { t: '2026-12-21T10:46:50Z', soort: 'change_state', reden: 'PAIRING' },
    { t: '2026-12-21T10:47:27Z', soort: 'disconnected', reden: 'LOGOUT' },
    { t: '2026-12-21T10:47:28Z', soort: 'onverwacht', reden: '<b>Waiting failed</b> → negeer' },
  ] };
  const dicht = brugLogboekBlok(d, false);
  assert.match(dicht, /<details class="tellerblok brugboek" ontoggle=/);
  assert.match(dicht, /Wat er gebeurde \(4\)/);
  assert.doesNotMatch(dicht, /<details[^>]* open/);
  assert.match(brugLogboekBlok(d, true), /<details class="tellerblok brugboek" open/);
  // Nieuwste bovenaan.
  assert.ok(dicht.indexOf('Onverwachte fout') < dicht.indexOf('Verbinding verbroken'));
  assert.ok(dicht.indexOf('Verbinding verbroken') < dicht.indexOf('QR getoond'));
  assert.match(dicht, /QR getoond &times;3/);
  assert.match(dicht, /&lt;b&gt;Waiting failed&lt;\/b&gt;/);
  assert.doesNotMatch(dicht, /<b>Waiting failed/);
  // Een oudere brug zonder logboek: niets, geen lege tabel.
  assert.equal(brugLogboekBlok({}, false), '');
  // De openstand overleeft het hertekenen.
  w.__opvWaLogboek(true);
  // Koppelen loopt: één regel erboven.
  assert.match(brugKoppelRegel({ koppelen: { loopt: true, geopend_op: '2026-12-21T10:46:02Z', gescand: true, grens_s: 600 } }),
    /Koppelen loopt sinds .*er is gescand.*10 minuten/);
  assert.equal(brugKoppelRegel({ koppelen: { loopt: false } }), '');
});

test('CRM: het paneel toont het blok en onthoudt of het open staat', () => {
  const v = lees('modules/klanten-v2/views/opvolging-v2.js');
  const i = v.indexOf('function waPaneelHtml()');
  const paneel = v.slice(i, v.indexOf('\n  }\n', i));
  assert.match(paneel, /brugLogboekBlok\(d, _wa\.logboekOpen\)/);
  assert.match(paneel, /brugKoppelRegel\(d\)/);
  assert.match(v, /window\.__opvWaLogboek = \(open\) => \{ _wa\.logboekOpen = !!open; \}/);
  assert.match(lees('modules/klanten-v2/index.html'), /views\/opvolging-v2\.js\?v=82/);
});

// tests/whatsapp-brug-sessie-herstel.test.js
//
// VIJF WEKEN STIL (17 november – 21 december 2026).
//
// Na de LOGOUT van 17 november eindigde elke herstart op 'starten faalde:
// Waiting failed: 30000ms exceeded' en daarna gebeurde er niets meer: geen
// tweede poging, geen QR, geen alarm. Deze tests leggen vast:
//
//   · een mislukte start wordt opnieuw geprobeerd (met oplopende wachttijd);
//   · een dode sessie wordt apart gezet — HERNOEMD, nooit verwijderd — zodat
//     de volgende start een QR geeft;
//   · de crash na LOGOUT ('Execution context was destroyed') wordt opgevangen;
//   · 'niet verbonden langer dan 30 minuten' is FOUT, in de dagelijkse
//     controle én in de waakhond (die dan één mail stuurt).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maakSessieBeheer, DOOD_NA_MISLUKTE_STARTS } from '../services/whatsapp-brug/lib/sessie.js';
import { beoordeelOnverwacht, isBrowserFout, korteMelding } from '../services/whatsapp-brug/lib/onverwacht.js';
import { maakHerverbinder } from '../services/whatsapp-brug/lib/herverbinden.js';
import { beoordeelVerbinding, bouwVerbindingMail, beoordeelHartslag, NIET_VERBONDEN_ALARM_MS }
  from '../api/_lib/brug-waakhond.js';
import { controleerBrug, NIET_VERBONDEN_FOUT_MIN, FOUT, NIET_GEMETEN, OK } from '../api/_lib/opvolging-gezondheid.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const lees = (p) => readFileSync(join(ROOT, p), 'utf8');

// ── nep-bestandssysteem: kent alleen readdir en rename, GEEN rm ────────────

function nepFs(boom) {
  const mappen = new Map(Object.entries(boom));   // pad → [namen] of null (= bestand)
  const hernoemd = [];
  return {
    hernoemd, mappen,
    readdir: async (p) => {
      if (!mappen.has(p) || mappen.get(p) === null) { const e = new Error('ENOTDIR'); e.code = 'ENOTDIR'; throw e; }
      return mappen.get(p);
    },
    rename: async (van, naar) => {
      hernoemd.push([van, naar]);
      for (const [k, v] of [...mappen]) {
        if (k === van || k.startsWith(van + '/')) { mappen.delete(k); mappen.set(naar + k.slice(van.length), v); }
      }
    },
  };
}

const MAP = '/opt/brug/.wwebjs_auth';
const metSessie = () => nepFs({
  [MAP]: ['session'],
  [MAP + '/session']: ['Default'],
  [MAP + '/session/Default']: [],
});

test('een lege sessiemap is geen sessie en wordt niet hernoemd', async () => {
  const fs = nepFs({ [MAP]: ['session'], [MAP + '/session']: [] });
  const s = maakSessieBeheer({ sessiePad: MAP, fs });
  assert.equal(await s.heeftSessie(), false);
  s.markeerDood('LOGOUT');
  assert.deepEqual(await s.voorStart(), { apart: false, reden: 'LOGOUT' });
  assert.equal(fs.hernoemd.length, 0);
});

test('één mislukte start: de sessie krijgt nog een kans', async () => {
  const fs = metSessie();
  const s = maakSessieBeheer({ sessiePad: MAP, fs });
  await s.startMislukt(new Error('Waiting failed: 30000ms exceeded'));
  assert.equal(s.stand().dood, null);
  assert.deepEqual(await s.voorStart(), { apart: false });
  assert.equal(fs.hernoemd.length, 0);
});

test(`${DOOD_NA_MISLUKTE_STARTS} mislukte starts op rij: de sessie wordt HERNOEMD (nooit gewist) en de volgende start is vers`, async () => {
  const fs = metSessie();
  const nu = Date.parse('2026-12-21T09:00:00Z');
  const s = maakSessieBeheer({ sessiePad: MAP, fs, nu: () => nu });
  for (let i = 0; i < DOOD_NA_MISLUKTE_STARTS; i++) await s.startMislukt(new Error('Waiting failed: 30000ms exceeded'));
  assert.ok(s.stand().dood);
  const uit = await s.voorStart();
  assert.equal(uit.apart, true);
  assert.equal(fs.hernoemd.length, 1);
  const [van, naar] = fs.hernoemd[0];
  assert.equal(van, MAP);
  assert.match(naar, /^\/opt\/brug\/\.wwebjs_auth\.dood-2026-12-21T09-00-00-000Z$/);
  // De inhoud bestaat nog, alleen onder de nieuwe naam.
  assert.ok(fs.mappen.has(naar + '/session/Default'));
  assert.equal(s.stand().laatste_hernoeming.reden, '2 starts op rij mislukt');
  // De teller is terug op nul: de volgende (verse) start mag ook eens mislukken.
  assert.equal(s.stand().mislukte_starts, 0);
  assert.deepEqual(await s.voorStart(), { apart: false });
});

test('een gelukte verbinding wist de telling', async () => {
  const s = maakSessieBeheer({ sessiePad: MAP, fs: metSessie() });
  await s.startMislukt('x');
  s.gelukt();
  await s.startMislukt('y');
  assert.equal(s.stand().dood, null);
});

test('LOGOUT: de bibliotheek wist de map niet meer; apart zetten gebeurt pas als de browser dicht is', () => {
  const bron = lees('services/whatsapp-brug/lib/whatsapp.js');
  // LocalAuth.logout() doet rm -rf op de sessiemap. Onze subklasse vervangt dat.
  // Sinds 23 december hernoemt hij de map ook NIET meer terwijl Chromium er
  // nog in draait (zie tests/whatsapp-brug-koppelen.test.js): hij markeert de
  // sessie als dood, en verbind() zet hem apart ná het sluiten van de browser.
  assert.match(bron, /class BewaarAuth extends LocalAuth/);
  const i = bron.indexOf('class BewaarAuth');
  const blok = bron.slice(i, bron.indexOf('\n  }\n', i) + 4);
  assert.match(blok, /async logout\(\)/);
  assert.doesNotMatch(blok, /zetApart\(/);
  assert.match(blok, /sessie\.markeerDood\('LOGOUT'\)/);
  assert.match(bron, /authStrategy:\s*new BewaarAuth\(/);
  // Nergens in de brug nog een rm/rmSync/unlink op de sessie.
  for (const f of ['lib/whatsapp.js', 'lib/sessie.js', 'server.js']) {
    const code = lees('services/whatsapp-brug/' + f).replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /\brm\(|rmSync|rmdir|unlink\(/, f + ' mag niets wissen');
  }
});

test('de sessiebeheerder kent geen wis-functie', () => {
  const code = lees('services/whatsapp-brug/lib/sessie.js').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /\brm\b|rmSync|unlink|rmdir/);
});

// ── de herverbinder telt mislukte pogingen ─────────────────────────────────

test('een mislukte herverbinding meldt zich bij de sessiebeheerder en probeert opnieuw', async () => {
  const planning = [];
  const mislukt = [];
  let pogingen = 0;
  const h = maakHerverbinder({
    verbind: async () => { pogingen += 1; throw new Error('Waiting failed: 30000ms exceeded'); },
    plan: (ms, fn) => { planning.push({ ms, fn }); return planning.length; },
    annuleer: () => {},
    beeindig: () => {},
    bijMislukt: (e) => { mislukt.push(e.message); },
  });
  h.verbroken('starten faalde');
  assert.equal(planning.length, 1, 'poging 1 staat gepland');
  const wacht1 = planning[0].ms;
  await planning[0].fn();                       // poging 1: verbind gooit
  await new Promise((r) => setImmediate(r));
  assert.equal(pogingen, 1);
  assert.deepEqual(mislukt, ['Waiting failed: 30000ms exceeded']);
  // [1] = de tijdslimiet van poging 1, [2] = poging 2 — met een langere wachttijd.
  const volgende = planning[planning.length - 1];
  assert.ok(planning.length >= 3, 'na de mislukking volgt een nieuwe poging');
  assert.ok(volgende.ms > wacht1, 'oplopende wachttijd: ' + wacht1 + ' → ' + volgende.ms);
});

test('een mislukte EERSTE start gaat ook naar de herverbinder (vroeger: niets meer)', () => {
  const bron = lees('services/whatsapp-brug/lib/whatsapp.js');
  const i = bron.indexOf('    start() {');
  const j = bron.indexOf("'starten faalde'", i);
  assert.ok(j > i, 'start() roept de herverbinder aan bij een mislukte start');
  const blok = bron.slice(i, j + 40);
  assert.match(blok, /sessie\.startMislukt\(/);
  // Via herstelTenzijKoppelen: kwam er al een QR en wordt er gescand, dan
  // wacht de herstel tot het koppelvenster dicht is (lib/koppelvenster.js).
  assert.match(blok, /herstelTenzijKoppelen\('starten faalde'\)/);
});

// ── de crash na LOGOUT ─────────────────────────────────────────────────────

test('Execution context was destroyed na een afmelding: beheerst herstellen, niet crashen', () => {
  const m = 'Execution context was destroyed, most likely because of a navigation.';
  assert.equal(isBrowserFout(m), true);
  assert.equal(beoordeelOnverwacht({ melding: m, soort: 'unhandledRejection', verbonden: false }), 'herstel');
  assert.equal(beoordeelOnverwacht({ melding: m, soort: 'uncaughtException', verbonden: false }), 'herstel');
  // Staat de verbinding gewoon, dan negeren — 'disconnected' of de wachthond zegt het wel.
  assert.equal(beoordeelOnverwacht({ melding: m, soort: 'unhandledRejection', verbonden: true }), 'negeer');
  assert.equal(beoordeelOnverwacht({ melding: 'Waiting failed: 30000ms exceeded', soort: 'unhandledRejection', verbonden: false }), 'herstel');
});

test('een echte programmeerfout buiten de browser: afsluiten, systemd start vers', () => {
  assert.equal(beoordeelOnverwacht({ melding: "Cannot read properties of undefined (reading 'x')", soort: 'uncaughtException', verbonden: true }), 'afsluiten');
  assert.equal(beoordeelOnverwacht({ melding: 'iets', soort: 'unhandledRejection', verbonden: true }), 'negeer');
});

test('de melding gaat kort en op één regel naar /status', () => {
  const lang = 'a\nb ' + 'x'.repeat(500);
  const k = korteMelding(new Error(lang));
  assert.ok(k.length <= 200);
  assert.doesNotMatch(k, /\n/);
});

test('server.js vangt unhandledRejection en uncaughtException op', () => {
  const s = lees('services/whatsapp-brug/server.js');
  assert.match(s, /process\.on\('unhandledRejection'/);
  assert.match(s, /process\.on\('uncaughtException'/);
  assert.match(s, /wa\.onverwachteFout\(/);
});

// ── 30 minuten niet verbonden = FOUT ───────────────────────────────────────

const NU = Date.parse('2026-12-21T10:00:00Z');
const min = (n) => new Date(NU - n * 60000).toISOString();

test('dagelijkse controle: 25 min niet verbonden = niet gemeten, 30+ = FOUT', () => {
  assert.equal(NIET_VERBONDEN_FOUT_MIN, 30);
  const kort = controleerBrug({ status: { verbonden: false, niet_verbonden_sinds: min(25) }, nuMs: NU });
  assert.equal(kort.staat, NIET_GEMETEN);
  const lang = controleerBrug({ status: { verbonden: false, niet_verbonden_sinds: min(30), wacht_op_qr: true,
    laatste_afmelding: { op: min(40), reden: 'LOGOUT' } }, nuMs: NU });
  assert.equal(lang.staat, FOUT);
  assert.equal(lang.getallen.minuten, 30);
  assert.match(lang.uitleg, /QR/);
  assert.equal(lang.getallen.laatste_afmelding, `LOGOUT op ${min(40)}`);
});

test('dagelijkse controle: niet verbonden ZONDER tellers en zonder tijdstip is toch FOUT', () => {
  // De situatie van 17 nov – 21 dec: een oudere brug, geen tellers meegestuurd.
  const r = controleerBrug({ status: { verbonden: false }, nuMs: NU });
  assert.equal(r.staat, FOUT);
});

test('dagelijkse controle: verbonden met doorgelaten berichten blijft OK', () => {
  const r = controleerBrug({ status: { verbonden: true, gebeurtenissen: { gezien: { a: 3 }, doorgelaten: { a: 2 } } }, nuMs: NU });
  assert.equal(r.staat, OK);
});

test('waakhond: niet verbonden volgens /status, 29 min → geen alarm; 30 min → alarm', () => {
  assert.equal(NIET_VERBONDEN_ALARM_MS, 30 * 60000);
  const pull = (sinds) => ({ ok: true, status: { verbonden: false, niet_verbonden_sinds: sinds } });
  assert.equal(beoordeelVerbinding({ nuMs: NU, pull: pull(min(29)) }).alarm, false);
  const o = beoordeelVerbinding({ nuMs: NU, pull: pull(min(30)) });
  assert.equal(o.alarm, true);
  assert.equal(o.bron, 'status');
  assert.equal(o.minuten, 30);
});

test('waakhond: de vroegste bekende start telt (de waakhond onthoudt hem)', () => {
  // De brug herstartte (nieuw niet_verbonden_sinds), maar de storing loopt al langer.
  const o = beoordeelVerbinding({ nuMs: NU, vorigeSinds: min(90),
    pull: { ok: true, status: { verbonden: false, niet_verbonden_sinds: min(2) } } });
  assert.equal(o.sinds, min(90));
  assert.equal(o.alarm, true);
});

test('waakhond: brug niet te bereiken en geen verse hartslag telt als niet verbonden', () => {
  const eerste = beoordeelVerbinding({ nuMs: NU, pull: { ok: false, fout: 'ECONNREFUSED' }, hartslag: {} });
  assert.equal(eerste.verbonden, false);
  assert.equal(eerste.bron, 'onbereikbaar');
  assert.equal(eerste.alarm, false, 'de eerste keer begint de klok pas');
  const later = beoordeelVerbinding({ nuMs: NU, vorigeSinds: min(35), pull: { ok: false, fout: 'ECONNREFUSED' } });
  assert.equal(later.alarm, true);
});

test('waakhond: een verse hartslag geldt als de /status-pull niet lukt', () => {
  const o = beoordeelVerbinding({ nuMs: NU, pull: { ok: false, fout: 'timeout' },
    hartslag: { laatste_hartslag_iso: min(1), verbonden: true } });
  assert.equal(o.verbonden, true);
  assert.equal(o.alarm, false);
});

test('waakhond: geen brug ingesteld en nooit een hartslag = niets te meten, geen alarm', () => {
  const o = beoordeelVerbinding({ nuMs: NU, pull: { ok: false, configFout: true, fout: 'BRUG_URL ontbreekt' } });
  assert.equal(o.verbonden, null);
  assert.equal(o.alarm, false);
});

test('waakhond: verbonden = nooit alarm', () => {
  const o = beoordeelVerbinding({ nuMs: NU, vorigeSinds: min(500), pull: { ok: true, status: { verbonden: true } } });
  assert.equal(o.verbonden, true);
  assert.equal(o.alarm, false);
});

test('de alarmmail noemt tijden en redenen, geen nummers', () => {
  const o = beoordeelVerbinding({ nuMs: NU, pull: { ok: true, status: { verbonden: false,
    niet_verbonden_sinds: min(45), wacht_op_qr: true, laatste_afmelding: { op: min(46), reden: 'LOGOUT' } } } });
  const m = bouwVerbindingMail({ oordeel: o, nuIso: new Date(NU).toISOString() });
  assert.match(m.subject, /45 min niet verbonden/);
  assert.match(m.text, /laatste afmelding = .*LOGOUT/);
  assert.match(m.text, /wacht op QR = ja/);
  assert.doesNotMatch(m.text, /\+?\d{9,}/);
});

test('een losse hartslag met verbonden=false geeft niet meteen een alarm meer', () => {
  // Vroeger: elk bericht met verbonden=false = meteen mail. Nu beslist de 30-minutenregel.
  const o = beoordeelHartslag({ nuMs: NU, laatsteIso: min(1), stilWaarnemingen: 0, verbonden: false });
  assert.equal(o.alarm, false);
});

test('de waakhond mailt één keer per storing en vergeet dat pas als de brug weer verbonden was', () => {
  const c = lees('api/cron-brug-waakhond.js');
  assert.match(c, /beoordeelVerbinding\(/);
  assert.match(c, /gemeld_op/);
  assert.match(c, /\.upsert\(/, 'de rij bestond in productie niet: update deed niets');
});

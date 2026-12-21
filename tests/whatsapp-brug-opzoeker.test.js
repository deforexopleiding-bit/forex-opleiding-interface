// tests/whatsapp-brug-opzoeker.test.js
//
// DE ZUINIGE NUMMERKAART (21 december 2026).
//
// Gemeten op de VPS: twee keer op twee meldde WhatsApp het gekoppelde apparaat
// af (LOGOUT) enkele seconden na een opbouwronde die alle ~326 leadnummers in
// één keer opvroeg — en de nummers zonder resultaat elke vijf minuten opnieuw.
// Deze tests leggen de nieuwe regels vast:
//
//   · een leeg antwoord wordt binnen 24 uur niet opnieuw gevraagd;
//   · een fout pas na 30 minuten, met een plafond per dag;
//   · de eerste ronde stelt nooit meer dan 40 vragen, drie seconden ertussen;
//   · de kaart overleeft een herstart (bestand op schijf);
//   · getChatById zit niet meer in de bulkronde.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  maakOpzoeker, LEEG_WACHT_MS, FOUT_WACHT_MS, MAX_FOUTEN_PER_DAG, RONDE_MAX,
  VRAAG_PAUZE_MS, START_WACHT_MS,
} from '../services/whatsapp-brug/lib/opzoeker.js';
import { maakKaartbestand, standaardKaartPad } from '../services/whatsapp-brug/lib/kaartbestand.js';
import { maakLeadlijst } from '../services/whatsapp-brug/lib/leadlijst.js';
import { maakLidkaart } from '../services/whatsapp-brug/lib/lidkaart.js';
import { eersteNummers } from '../api/_lib/opvolging-leadlijst-venster.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WA = join(ROOT, 'services/whatsapp-brug/lib/whatsapp.js');

/** Een klok die alleen vooruit gaat als wij dat zeggen. */
function klok(start = Date.parse('2026-12-21T09:00:00Z')) {
  let t = start;
  return {
    nu: () => t,
    zet: (ms) => { t = ms; },
    plus: (ms) => { t += ms; },
    // wachten = de klok vooruitzetten; zo meten we de pauze zonder echt te wachten
    wacht: async (ms) => { t += ms; },
  };
}

function nepVraag(antwoorden = {}) {
  const gevraagd = [];
  const vraag = async (n) => {
    gevraagd.push(n);
    const a = antwoorden[n];
    if (typeof a === 'function') return a();
    return a || { status: 'leeg' };
  };
  return { vraag, gevraagd };
}

const nummers = (aantal, start = 32470000000) =>
  Array.from({ length: aantal }, (_, i) => String(start + i));

// ── (1) negatieve cache met afbouw ─────────────────────────────────────────

test('een nummer met een LEEG antwoord wordt binnen 24 uur niet opnieuw gevraagd', async () => {
  const k = klok();
  const v = nepVraag({ '32470111222': { status: 'leeg' } });
  const o = maakOpzoeker({ vraag: v.vraag, nu: k.nu, wacht: k.wacht });

  assert.equal(await o.zoek('32470111222'), null);
  assert.equal(v.gevraagd.length, 1);

  // De oude brug vroeg dit elke vijf minuten opnieuw. Nu: een dag lang niet.
  for (let i = 0; i < 287; i++) {          // 287 × 5 min ≈ 23u55
    k.plus(5 * 60 * 1000);
    await o.zoek('32470111222');
    await o.ronde(['32470111222']);
  }
  assert.equal(v.gevraagd.length, 1, 'binnen 24 uur geen tweede vraag');
  assert.equal(o.magVragen('32470111222'), false);

  // Na 24 uur wél weer — een mislukking maakt een lead nooit voorgoed onvindbaar.
  k.plus(LEEG_WACHT_MS);
  await o.zoek('32470111222');
  assert.equal(v.gevraagd.length, 2);
});

test('een FOUT mag na 30 minuten opnieuw, met een plafond per nummer per dag', async () => {
  const k = klok(Date.parse('2026-12-21T01:00:00Z'));
  const v = nepVraag({ '32470111222': { status: 'fout' } });
  const o = maakOpzoeker({ vraag: v.vraag, nu: k.nu, wacht: k.wacht });

  await o.zoek('32470111222');
  k.plus(FOUT_WACHT_MS - 60000);
  await o.zoek('32470111222');
  assert.equal(v.gevraagd.length, 1, 'binnen 30 minuten niet');
  k.plus(60000);
  await o.zoek('32470111222');
  assert.equal(v.gevraagd.length, 2, 'na 30 minuten wel');

  for (let i = 0; i < 20; i++) { k.plus(FOUT_WACHT_MS); await o.zoek('32470111222'); }
  assert.equal(v.gevraagd.length, MAX_FOUTEN_PER_DAG, 'niet meer dan het plafond op één dag');
  assert.equal(o.status().fouten_plafond_vandaag, 1);
});

test('een echt antwoord wordt onthouden en nooit opnieuw gevraagd', async () => {
  const k = klok();
  const v = nepVraag({ '32470111222': { status: 'gelukt', jid: '123456789012345@lid' } });
  const o = maakOpzoeker({ vraag: v.vraag, nu: k.nu, wacht: k.wacht });
  assert.equal(await o.zoek('32470111222'), '123456789012345@lid');
  k.plus(30 * 24 * 3600000);
  assert.equal(await o.zoek('32470111222'), '123456789012345@lid');
  assert.equal(v.gevraagd.length, 1);
});

test('twee berichten tegelijk voor hetzelfde nummer geven één vraag', async () => {
  const k = klok();
  const v = nepVraag({ '32470111222': { status: 'gelukt', jid: '1@lid' } });
  const o = maakOpzoeker({ vraag: v.vraag, nu: k.nu, wacht: k.wacht });
  const [a, b] = await Promise.all([o.zoek('32470111222'), o.zoek('32470111222')]);
  assert.equal(a, '1@lid'); assert.equal(b, '1@lid');
  assert.equal(v.gevraagd.length, 1);
});

test('een vraag die gooit telt als fout, niet als crash', async () => {
  const k = klok();
  const o = maakOpzoeker({ vraag: async () => { throw new Error('Execution context was destroyed'); }, nu: k.nu, wacht: k.wacht });
  assert.equal(await o.zoek('32470111222'), null);
  assert.equal(o.status().totaal.fout, 1);
});

// ── (3) gespreide eerste opbouw ────────────────────────────────────────────

test('de eerste ronde stelt nooit meer dan 40 vragen — ook bij 501 nummers', async () => {
  const k = klok();
  const v = nepVraag();
  const o = maakOpzoeker({ vraag: v.vraag, nu: k.nu, wacht: k.wacht });
  const uit = await o.ronde(nummers(501));
  assert.equal(RONDE_MAX, 40);
  assert.equal(v.gevraagd.length, 40);
  assert.equal(uit.gevraagd, 40);
  // Een gevraagde max boven de grens wordt afgetopt.
  const v2 = nepVraag();
  const o2 = maakOpzoeker({ vraag: v2.vraag, nu: k.nu, wacht: k.wacht });
  await o2.ronde(nummers(501), { max: 1000 });
  assert.equal(v2.gevraagd.length, 40);
});

test('tussen twee vragen zit minstens drie seconden', async () => {
  const k = klok();
  const momenten = [];
  const o = maakOpzoeker({
    vraag: async () => { momenten.push(k.nu()); return { status: 'leeg' }; },
    nu: k.nu, wacht: k.wacht,
  });
  await o.ronde(nummers(10));
  assert.equal(VRAAG_PAUZE_MS, 3000);
  for (let i = 1; i < momenten.length; i++) {
    assert.ok(momenten[i] - momenten[i - 1] >= 3000, 'pauze ' + (momenten[i] - momenten[i - 1]));
  }
});

test('de ronde begint pas een minuut na ready, en volgt de opgegeven volgorde', async () => {
  assert.equal(START_WACHT_MS, 60000);
  const k = klok();
  const v = nepVraag();
  const o = maakOpzoeker({ vraag: v.vraag, nu: k.nu, wacht: k.wacht });
  await o.ronde(['3', '1', '2', '1']);
  assert.deepEqual(v.gevraagd, ['3', '1', '2'], 'in volgorde, elk nummer één keer');
});

test('valt de verbinding weg, dan stopt de ronde', async () => {
  const k = klok();
  const v = nepVraag();
  const o = maakOpzoeker({ vraag: v.vraag, nu: k.nu, wacht: k.wacht });
  let verbonden = true;
  const orig = v.vraag;
  const o2 = maakOpzoeker({
    vraag: async (n) => { const r = await orig(n); if (v.gevraagd.length === 3) verbonden = false; return r; },
    nu: k.nu, wacht: k.wacht,
  });
  await o2.ronde(nummers(20), { door: () => verbonden });
  assert.equal(v.gevraagd.length, 3);
  assert.ok(o);
});

test('een tweede ronde vraagt niets wat al bekend of in wachttijd is', async () => {
  const k = klok();
  const lijst = nummers(30);
  const antwoorden = Object.fromEntries(lijst.map((n, i) => [n, i % 2 ? { status: 'leeg' } : { status: 'gelukt', jid: n + '9@lid' }]));
  const v = nepVraag(antwoorden);
  const o = maakOpzoeker({ vraag: v.vraag, nu: k.nu, wacht: k.wacht });
  await o.ronde(lijst);
  assert.equal(v.gevraagd.length, 30);
  k.plus(5 * 60 * 1000);
  const uit = await o.ronde(lijst);
  assert.equal(v.gevraagd.length, 30, 'de vijf-minutenronde vraagt niets opnieuw');
  assert.equal(uit.gevraagd, 0);
  assert.equal(uit.overgeslagen, 15);
});

// ── (2) getChatById niet in de bulkronde ───────────────────────────────────

test('getChatById wordt in de bulkronde niet meer aangeroepen', async () => {
  // Gedrag: een nep-client met beide wegen; de opzoeker krijgt alleen de vraag
  // die de brug hem geeft, en die gebruikt uitsluitend getNumberId.
  const k = klok();
  const client = { getNumberId: 0, getChatById: 0 };
  const vraag = async () => { client.getNumberId += 1; return { status: 'leeg' }; };
  const o = maakOpzoeker({ vraag, nu: k.nu, wacht: k.wacht });
  await o.ronde(nummers(60));
  assert.equal(client.getChatById, 0);
  assert.equal(client.getNumberId, 40);

  // En in de bron: de vraag van de opzoeker en de opwarmronde raken weg B niet.
  const bron = readFileSync(WA, 'utf8');
  for (const kop of ['async function vraagLid', 'async function warmOp']) {
    const i = bron.indexOf(kop);
    assert.ok(i > 0, kop + ' ontbreekt');
    const j = bron.indexOf('\n  }\n', i);
    const blok = bron.slice(i, j);
    assert.doesNotMatch(blok, /getChatById|lidViaChat/, kop + ' mag getChatById niet gebruiken');
  }
  assert.doesNotMatch(bron, /async function bouwLidkaart|koppelingenUitApi/, 'de bulkopbouw is weg');
  // Bij 'ready' geen opbouw meer, alleen de geplande opwarmronde.
  const r = bron.indexOf("client.on('ready'");
  const ready = bron.slice(r, bron.indexOf('});', r)).replace(/\/\/.*$/gm, '');
  assert.match(ready, /planOpwarmen\(\)/);
  assert.doesNotMatch(ready, /warmOp\(\)|bouwLidkaart|ronde\(/);
});

test('de leadlijst-route en de herbouwroute bouwen niets in bulk op', () => {
  const s = readFileSync(join(ROOT, 'services/whatsapp-brug/server.js'), 'utf8');
  assert.doesNotMatch(s, /herbouwLidkaart/);
  const m = s.match(/app\.post\('\/lidkaart\/herbouw', auth,[\s\S]*?\n\}\);/);
  assert.ok(m);
  assert.doesNotMatch(m[0], /await wa\.warmOp/, 'niet awaiten: de ronde kan twee minuten duren');
});

// ── (4) de kaart op schijf ─────────────────────────────────────────────────

function nepFs() {
  const bestanden = new Map();
  return {
    bestanden,
    readFile: async (p) => { if (!bestanden.has(p)) { const e = new Error('nee'); e.code = 'ENOENT'; throw e; } return bestanden.get(p); },
    writeFile: async (p, inhoud, opties) => { bestanden.set(p, inhoud); bestanden.set(p + ':mode', opties?.mode); },
    rename: async (van, naar) => { bestanden.set(naar, bestanden.get(van)); bestanden.delete(van); },
  };
}

test('de kaart overleeft een herstart: geen enkele vraag opnieuw', async () => {
  const k = klok();
  const fs = nepFs();
  const pad = '/opt/brug/brug-nummerkaart.json';
  const antwoorden = {
    '32470111222': { status: 'gelukt', jid: '111111111111111@lid' },
    '32470333444': { status: 'leeg' },
  };

  // Eerste proces: twee vragen, bewaren.
  const v1 = nepVraag(antwoorden);
  const o1 = maakOpzoeker({ vraag: v1.vraag, nu: k.nu, wacht: k.wacht });
  await o1.ronde(Object.keys(antwoorden));
  const b1 = maakKaartbestand({ pad, fs });
  assert.equal(await b1.bewaarNu(o1.alsBestand()), true);
  assert.equal(fs.bestanden.get(pad + '.tmp:mode'), 0o600, 'rechten 600');

  // Herstart: nieuw proces, kaart inladen, dezelfde ronde.
  k.plus(10 * 60 * 1000);
  const v2 = nepVraag(antwoorden);
  const lidkaart = maakLidkaart();
  const o2 = maakOpzoeker({ vraag: v2.vraag, nu: k.nu, wacht: k.wacht,
    bijGelukt: (n, j) => lidkaart.zet(n, j) });
  const b2 = maakKaartbestand({ pad, fs });
  assert.equal(await b2.laad(o2), 2);
  await o2.ronde(Object.keys(antwoorden));
  await o2.zoek('32470111222');
  await o2.zoek('32470333444');
  assert.equal(v2.gevraagd.length, 0, 'na een herstart wordt niets opnieuw gevraagd');
  assert.equal(o2.bekend('32470111222'), '111111111111111@lid');
  // En de lidkaart staat er meteen weer, zodat een binnenkomend LID herkend wordt.
  assert.equal(lidkaart.zoekNummer('111111111111111@lid').nummer, '32470111222');
});

test('het bestand bevat alleen nummer → jid + tijdstip, geen namen of tekst', async () => {
  const k = klok();
  const fs = nepFs();
  const o = maakOpzoeker({ vraag: async () => ({ status: 'gelukt', jid: '1@lid', naam: 'Jan', tekst: 'hoi' }), nu: k.nu, wacht: k.wacht });
  await o.zoek('32470111222');
  const b = maakKaartbestand({ pad: '/x.json', fs });
  await b.bewaarNu(o.alsBestand());
  const data = JSON.parse(fs.bestanden.get('/x.json'));
  assert.equal(data.versie, 1);
  const rij = data.kaart['32470111222'];
  assert.deepEqual(Object.keys(rij).sort(), ['jid', 't', 'uitkomst']);
  assert.doesNotMatch(JSON.stringify(data), /Jan|hoi/);
});

test('een kapot of vreemd bestand laat de brug gewoon starten', async () => {
  const fs = nepFs();
  fs.bestanden.set('/k.json', '{niet json');
  const o = maakOpzoeker({ vraag: async () => ({ status: 'leeg' }) });
  assert.equal(await maakKaartbestand({ pad: '/k.json', fs }).laad(o), 0);
  fs.bestanden.set('/k.json', JSON.stringify({ versie: 1, kaart: { 'abc': { uitkomst: 'gelukt', jid: 'x', t: 1 }, '32470111222': { uitkomst: 'gelukt', t: 1 } } }));
  assert.equal(await maakKaartbestand({ pad: '/k.json', fs }).laad(o), 0, 'onbruikbare rijen worden overgeslagen');
});

test('het bestand staat naast de sessiemap, niet erin', () => {
  assert.equal(standaardKaartPad('/opt/dfo-whatsapp-brug/.wwebjs_auth'), '/opt/dfo-whatsapp-brug/brug-nummerkaart.json');
});

test('naar schijf gaan alleen nummers op de leadlijst', () => {
  const bron = readFileSync(WA, 'utf8');
  const i = bron.indexOf('const kaartVoorBestand');
  assert.match(bron.slice(i, i + 400), /leadlijst\.mag\(n\)/);
  // En wat de brug onthoudt, onthoudt hij alleen na het filter.
  const j = bron.indexOf('function onthoud(');
  assert.match(bron.slice(j, j + 300), /!leadlijst\.mag\(nummer\)\) return/);
});

// ── (6) tellers in /status ─────────────────────────────────────────────────

test('de status telt per uur gelukt/leeg/fout en noemt nooit een nummer', async () => {
  const k = klok();
  const o = maakOpzoeker({
    vraag: async (n) => (n.endsWith('1') ? { status: 'gelukt', jid: '99' + n + '@lid' }
      : n.endsWith('2') ? { status: 'fout' } : { status: 'leeg' }),
    nu: k.nu, wacht: k.wacht,
  });
  await o.ronde(['32470000001', '32470000002', '32470000003']);
  const st = o.status();
  assert.equal(st.gekoppeld, 1);
  assert.equal(st.negatieve_cache, 2);
  const somUur = st.per_uur.reduce((s, u) => s + u.gelukt + u.leeg + u.fout, 0);
  assert.equal(somUur, 3);
  assert.doesNotMatch(JSON.stringify(st), /3247000000/);
});

test('/status draagt de opzoekingen, de sessie en de laatste afmelding', () => {
  const s = readFileSync(join(ROOT, 'services/whatsapp-brug/server.js'), 'utf8');
  assert.match(s, /opzoekingen\s*:\s*wa\.opzoekStatus\(\)/);
  assert.match(s, /laatste_afmelding\s*:/);
  assert.match(s, /niet_verbonden_sinds\s*:/);
  assert.match(s, /sessie\s*:\s*wa\.sessieStand\(\)/);
});

// ── 'eerst': de zoomcalls van vandaag en morgen ────────────────────────────

test('eersteNummers: vandaag en morgen (Amsterdam), vroegste eerst, elk nummer één keer', () => {
  const nu = Date.parse('2026-12-21T10:00:00Z');   // 11:00 in Amsterdam
  const norm = (r) => String(r || '').replace(/\D/g, '') || null;
  const uit = eersteNummers([
    { lead_phone: '+32 470 000 003', scheduled_at: '2026-12-22T15:00:00Z', status: 'scheduled' },
    { lead_phone: '+32 470 000 001', scheduled_at: '2026-12-21T13:00:00Z', status: 'scheduled' },
    { lead_phone: '+32 470 000 002', scheduled_at: '2026-12-21T08:00:00Z', status: 'completed' },
    { lead_phone: '+32 470 000 001', scheduled_at: '2026-12-22T09:00:00Z', status: 'scheduled' },
    { lead_phone: '+32 470 000 009', scheduled_at: '2026-12-23T09:00:00Z', status: 'scheduled' },  // overmorgen
    { lead_phone: '+32 470 000 008', scheduled_at: '2026-12-20T09:00:00Z', status: 'scheduled' },  // gisteren
    { lead_phone: '+32 470 000 007', scheduled_at: '2026-12-21T16:00:00Z', status: 'cancelled' },
    { lead_phone: '+32 470 000 006', scheduled_at: '2026-12-22T23:30:00Z', status: 'scheduled' },  // 00:30 op de 23e in A'dam
  ], norm, nu);
  assert.deepEqual(uit, ['32470000002', '32470000001', '32470000003']);
});

test('de brug neemt van "eerst" alleen over wat ook op de leadlijst staat', async () => {
  const echteFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ nummers: ['32470000001', '32470000002'], eerst: ['32470000002', '32499999999', 'x'] }),
  });
  const log = console.log; console.log = () => {};
  try {
    const l = maakLeadlijst({ crmBase: 'https://x', nummersPad: '/n', secret: 's', nummersIntervalMs: 60000 });
    await l.ververs();
    assert.deepEqual(l.eerst(), ['32470000002']);
    assert.equal(l.geladen(), true);
    assert.equal(l.status().eerst, 1);
  } finally { globalThis.fetch = echteFetch; console.log = log; }
});

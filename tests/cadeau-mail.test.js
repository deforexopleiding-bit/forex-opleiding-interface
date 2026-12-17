// tests/cadeau-mail.test.js — mail bij een cadeaupagina (/checklist), 2026-11-25.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  CADEAU_MAILS, DISCLAIMER, MAIL_VAN, LOG_SOORT, bouwCadeauMail, magCadeauMailWeg,
  valideerCadeauMailVerzoek, veiligeVoornaam,
} from '../api/_lib/cadeau-mail.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('verzoek: bekend cadeau, geldig adres, score 0..5', () => {
  assert.deepEqual(valideerCadeauMailVerzoek({ cadeau: 'checklist', email: ' Jan@X.be ', score: 4 }), { ok: true, cadeau: 'checklist', email: 'jan@x.be', score: 4 });
  for (const b of [{}, { cadeau: 'iets', email: 'a@b.be', score: 1 }, { cadeau: 'checklist', email: 'nee', score: 1 },
    { cadeau: 'checklist', email: 'a@b.be', score: 6 }, { cadeau: 'checklist', email: 'a@b.be', score: -1 }, { cadeau: 'checklist', email: 'a@b.be', score: 2.5 },
    { cadeau: '__proto__', email: 'a@b.be', score: 1 }]) assert.equal(valideerCadeauMailVerzoek(b).ok, false, JSON.stringify(b));
});

test('mail: onderwerp, de zes regels (met het gecorrigeerde order block), score, knop naar Dave, disclaimer', () => {
  const m = bouwCadeauMail('checklist', { voornaam: 'Jan', score: 4 });
  assert.equal(m.subject, 'Je checklist: de entry-check');
  assert.equal(MAIL_VAN, 'welkom@deforexopleiding.nl');
  for (const [label, tekst] of CADEAU_MAILS.checklist.regels) {
    assert.ok(m.text.includes(`${label}: ${tekst}`), label);
  }
  assert.ok(m.text.includes('Order block: De kaars net voor het gat is gemarkeerd.'));
  assert.match(m.text, /Hoi Jan, hier is de checklist die wij bij elke trade openhouden\. Je had er 4 van de 5 in één keer juist\./);
  assert.match(m.text, /Plan een open gesprek met Dave: https:\/\/www\.deforexopleiding\.nl\/agenda\/strategiescan\?cadeau=checklist/);
  assert.ok(m.text.includes(DISCLAIMER));
  assert.match(m.text, /in één keer juist\.\n\nEén leeg vakje betekent: geen trade\./, 'witregel in de platte tekst');
  assert.match(m.text, /Twintig minuten via Zoom\.\n\nGeen garantie/);
  assert.equal(DISCLAIMER, 'Geen garantie op resultaat; traden brengt risico op verlies mee.');
  assert.match(m.html, /href="https:\/\/www\.deforexopleiding\.nl\/agenda\/strategiescan\?cadeau=checklist"/);
  // Geen verkooptaal of schaarste.
  assert.doesNotMatch(m.text, /gratis|t\.w\.v|€|plekken|beperkt|laatste kans|garandeer|winst|nu nog|snel/i);
  // De oude knoptekst en zin zijn weg.
  assert.doesNotMatch(m.text + m.html, /Bespreek je resultaat|grafiek door|eerst moet oefenen/);
});

test('voornaam uit de lead: alleen letters (geen links of opmaak in de aanhef)', () => {
  assert.equal(veiligeVoornaam('Jan'), 'Jan');
  assert.equal(veiligeVoornaam("Zoë-Ann O'Neil"), "Zoë-Ann O'Neil");
  assert.equal(veiligeVoornaam('Win €1000 op http://x.y <b>nu</b>'), 'Win op httpxy bnub');
  assert.equal(veiligeVoornaam(''), 'daar');
  const m = bouwCadeauMail('checklist', { voornaam: '<script>x</script>', score: 1 });
  assert.doesNotMatch(m.html, /<script>/);
});

test('één verstuurde mail per lead per cadeau; na mislukken opnieuw, max 5 pogingen per uur', () => {
  const nu = Date.parse('2026-11-25T12:00:00Z');
  assert.deepEqual(magCadeauMailWeg([], nu), { mag: true, reden: null });
  assert.deepEqual(magCadeauMailWeg([{ status: 'verstuurd', verstuurd_op: '2026-11-20T10:00:00Z' }], nu), { mag: false, reden: 'al_verstuurd' });
  const mislukt = (min) => ({ status: 'mislukt', verstuurd_op: new Date(nu - min * 60000).toISOString() });
  assert.equal(magCadeauMailWeg([mislukt(5), mislukt(10)], nu).mag, true);
  assert.deepEqual(magCadeauMailWeg([1, 2, 3, 4, 5].map(mislukt), nu), { mag: false, reden: 'te_veel_pogingen' });
  assert.equal(magCadeauMailWeg([1, 2, 3, 4, 90].map(mislukt), nu).mag, true, 'oude pogingen tellen niet');
  assert.equal(LOG_SOORT('checklist'), 'cadeau-checklist');
});

test('route: intern geheim, lead uit de DB (campagne = cadeau), logboek bij de lead', () => {
  const src = readFileSync(join(ROOT, 'api/public-cadeau-mail.js'), 'utf8');
  assert.match(src, /req\.headers\['x-internal-token'\] !== verwacht/);
  assert.match(src, /\.ilike\('email', email\)\.eq\('campagne', cadeau\)/);
  assert.match(src, /bouwCadeauMail\(cadeau, \{ voornaam: lead\.voornaam, score, cijfers \}\)/);
  assert.match(src, /from\('berichten_log'\)\.insert\(\{/);
  assert.match(src, /status: r\?\.ok \? 'verstuurd' : 'mislukt'/);
  assert.match(src, /to: lead\.email/, 'altijd naar het adres van de lead');
});

test('gespreksblok (26 nov, Maxim): letterlijke tekst, onder de checklist, vóór de knop; disclaimer onderaan', () => {
  const G = {
    kop: 'Je bent al verder dan je denkt.',
    a1: 'Je herkent nu de vijf criteria. Maar laat ons eerlijk zijn: bij traden komt veel meer kijken, en het is niet voor iedereen.',
    a2: 'Daarom zijn wij selectief met wie we samenwerken. Traden moet haalbaar zijn, en niet ieders dagindeling, werk of financiële situatie laat toe om de identiteit van een trader op te bouwen.',
    a3: 'Wil je een open gesprek met ons team, om te kijken of traden iets voor jou kan zijn en waarom wij wel resultaat behalen?',
    knop: 'Plan een open gesprek met Dave', onder: 'Twintig minuten via Zoom.',
  };
  assert.deepEqual(CADEAU_MAILS.checklist.gesprek, { kop: G.kop, alineas: [G.a1, G.a2, G.a3] });
  assert.equal(CADEAU_MAILS.checklist.knop, G.knop);
  assert.equal(CADEAU_MAILS.checklist.naKnop, G.onder);
  const m = bouwCadeauMail('checklist', { voornaam: 'Jan', score: 4 });
  // Platte tekst: volgorde checklist → blok → knop → onder de knop → disclaimer.
  const t = m.text;
  const pos = [t.indexOf('Risico: '), t.indexOf(G.kop), t.indexOf(G.a1), t.indexOf(G.a2), t.indexOf(G.a3), t.indexOf(G.knop + ': '), t.indexOf(G.onder), t.indexOf(DISCLAIMER)];
  assert.ok(pos.every((p) => p >= 0), JSON.stringify(pos));
  assert.deepEqual([...pos].sort((a, b) => a - b), pos, 'volgorde');
  assert.match(t, new RegExp(G.kop.replace('.', '\\.') + '\\n\\n'));
  // HTML: zelfde volgorde, kop als h2, knoplabel op de link.
  const h = m.html;
  const hpos = [h.indexOf('Risico</td>'), h.indexOf('>' + G.kop + '</h2>'), h.indexOf(G.a1), h.indexOf(G.a2), h.indexOf(G.a3), h.indexOf('>' + G.knop + '</a>'), h.indexOf(G.onder), h.indexOf(DISCLAIMER)];
  assert.ok(hpos.every((p) => p >= 0), JSON.stringify(hpos));
  assert.deepEqual([...hpos].sort((a, b) => a - b), hpos, 'volgorde html');
  assert.ok(h.includes('financiële situatie'), 'trema');
});

// ── /reken: de rekentafel (17 dec 2026, Maxim) ──────────────────────────────
// Zelfde testgetallen als dfo-website lib/reken.test.ts (de rekenregels moeten gelijk blijven).
import { RISICO, WINRATIO, geldigeCijfers, procentTekst, rekenTafel } from '../api/_lib/cadeau-mail.js';

const REKEN_GEVALLEN = [
  // [winratio, risico] → r, procent, reeks, reeksProcent
  [[40, 1], { r: 60, procent: 60, reeks: 7, reeksProcent: 7 }],
  [[20, 0.5], { r: -20, procent: -10, reeks: 13, reeksProcent: 6.5 }],
  [[25, 2], { r: 0, procent: 0, reeks: 11, reeksProcent: 22 }],
  [[70, 0.25], { r: 180, procent: 45, reeks: 4, reeksProcent: 1 }],
  [[55, 1.75], { r: 120, procent: 210, reeks: 5, reeksProcent: 8.75 }],
];

test('reken: de rekenregels (1:3 vast, 100 trades, verwachte langste reeks verliezen)', () => {
  for (const [[winratio, risico], v] of REKEN_GEVALLEN) {
    const u = rekenTafel({ winratio, risico });
    assert.deepEqual({ r: u.r, procent: u.procent, reeks: u.reeks, reeksProcent: u.reeksProcent }, v, `${winratio}% / ${risico}%`);
    assert.equal(u.winnend + u.verliezend, 100);
  }
  assert.deepEqual(WINRATIO, { min: 20, max: 70, stap: 1 });
  assert.deepEqual(RISICO, { min: 0.25, max: 2, stap: 0.25 });
  assert.equal(procentTekst(60, true), '+60%');
  assert.equal(procentTekst(-6.5, true), '−6,5%');
  assert.equal(procentTekst(0, true), '0%');
  assert.equal(procentTekst(0.25), '0,25%');
});

test('reken: verzoek met de twee schuifwaarden, binnen de grenzen', () => {
  assert.deepEqual(valideerCadeauMailVerzoek({ cadeau: 'reken', email: 'Jan@X.be', winratio: 40, risico: 1 }),
    { ok: true, cadeau: 'reken', email: 'jan@x.be', cijfers: { winratio: 40, risico: 1 } });
  assert.equal(valideerCadeauMailVerzoek({ cadeau: 'reken', email: 'a@b.be', winratio: '35', risico: '0.75' }).ok, true);
  for (const b of [
    { winratio: 19, risico: 1 }, { winratio: 71, risico: 1 }, { winratio: 40.5, risico: 1 },
    { winratio: 40, risico: 0 }, { winratio: 40, risico: 2.25 }, { winratio: 40, risico: 0.3 },
    { winratio: 40 }, { risico: 1 }, { score: 4 }, { winratio: 'x', risico: 1 },
  ]) assert.equal(valideerCadeauMailVerzoek({ cadeau: 'reken', email: 'a@b.be', ...b }).ok, false, JSON.stringify(b));
  assert.equal(geldigeCijfers({ winratio: 65, risico: 1.5 }), true);
  // De checklist blijft score-gebaseerd.
  assert.equal(valideerCadeauMailVerzoek({ cadeau: 'checklist', email: 'a@b.be', winratio: 40, risico: 1 }).ok, false);
});

test('reken: mail met hun cijfers, het Dave-blok (eerste zin aangepast), knop naar de agenda, disclaimer', () => {
  const m = bouwCadeauMail('reken', { voornaam: 'Jan', cijfers: { winratio: 40, risico: 1 } });
  assert.equal(m.subject, 'Je rekentafel: wat blijft er over');
  assert.equal(MAIL_VAN, 'welkom@deforexopleiding.nl');
  const t = m.text;
  assert.match(t, /Hoi Jan, hier is je rekentafel met de cijfers die je zelf koos\.\n\nDit is een gemiddelde over 100 trades, zonder kosten en zonder samengestelde groei\./);
  assert.ok(t.includes('Winratio: 40% (40 van de 100 trades winnend)'));
  assert.ok(t.includes('Risico per trade: 1% van je rekening'));
  assert.ok(t.includes('Verhouding: 1:3 (vast)'));
  assert.ok(t.includes('Na 100 trades: gemiddeld +60% van je rekening (40 × 3R − 60 × 1R = +60R)'));
  assert.ok(t.includes('Verliezen op rij: reken op een reeks van ongeveer 7 verliezen na elkaar (−7% bij 1% risico)'));
  assert.ok(t.includes('Break-even: bij 1:3 blijft er vanaf 25% winratio gemiddeld iets over'));
  const A1 = 'Je hebt nu zelf gerekend. Maar laat ons eerlijk zijn: bij traden komt veel meer kijken, en het is niet voor iedereen.';
  assert.deepEqual(CADEAU_MAILS.reken.gesprek, {
    kop: CADEAU_MAILS.checklist.gesprek.kop,
    alineas: [A1, CADEAU_MAILS.checklist.gesprek.alineas[1], CADEAU_MAILS.checklist.gesprek.alineas[2]],
  });
  assert.ok(t.includes('waarom wij wel resultaat behalen?'));
  const pos = [t.indexOf('Break-even: '), t.indexOf('Je bent al verder dan je denkt.'), t.indexOf(A1), t.indexOf('Plan een open gesprek met Dave: https://www.deforexopleiding.nl/agenda/strategiescan?cadeau=reken'), t.indexOf('Twintig minuten via Zoom.'), t.indexOf(DISCLAIMER)];
  assert.ok(pos.every((p) => p >= 0), JSON.stringify(pos));
  assert.deepEqual([...pos].sort((a, b) => a - b), pos, 'volgorde');
  assert.match(m.html, /href="https:\/\/www\.deforexopleiding\.nl\/agenda\/strategiescan\?cadeau=reken"/);
  assert.doesNotMatch(t, /gratis|t\.w\.v|€|plekken|beperkt|laatste kans|garandeer|winst|nu nog|snel|Je herkent nu/i);
  // Negatief resultaat en decimalen.
  const n = bouwCadeauMail('reken', { voornaam: 'Jan', cijfers: { winratio: 20, risico: 0.5 } });
  assert.ok(n.text.includes('gemiddeld −10% van je rekening (20 × 3R − 80 × 1R = −20R)'));
  assert.ok(n.text.includes('ongeveer 13 verliezen na elkaar (−6,5% bij 0,5% risico)'));
  assert.throws(() => bouwCadeauMail('reken', { voornaam: 'Jan', cijfers: { winratio: 99, risico: 1 } }));
  assert.equal(LOG_SOORT('reken'), 'cadeau-reken');
});

// tests/afspraak-bevestig-flow.test.js
//
// DE PURE KERN VAN "BEVESTIG-OF-VERVALT".
//   - deadline = vroegste van (inplannen + 24u) of (gesprek − 2u);
//   - last-minute gesprek (< ~2u na inplannen) → wél verzoek, NIET auto-vervallen;
//   - herinnering-venster = [deadline − 2u, deadline);
//   - per-categorie-schakelaar: geregistreerde bron → eigen vlag, anders de
//     globale default;
//   - de berichten zijn Nederlands, zonder gedachtestreepje in de kop, en
//     dragen de bevestig-/her-inplan-link.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = (p) => pathToFileURL(join(ROOT, p)).href;
mock.module(url('api/supabase.js'), { namedExports: { supabaseAdmin: {} } });

const F = await import(url('api/_lib/afspraak-bevestig-flow.js'));
const { UUR, MIN } = F;

// ── Deadline + auto-vervallen ────────────────────────────────────────────────

test('DEADLINE: ver vooruit geboekt → inplannen + 24u is het vroegst', () => {
  const now = Date.UTC(2026, 11, 29, 10, 0, 0);     // stempelmoment
  const gesprek = now + 10 * 24 * UUR;              // 10 dagen later
  const deadline = F.berekenDeadlineMs(gesprek, now);
  assert.equal(deadline, now + 24 * UUR);           // min(now+24u, gesprek-2u) = now+24u
  assert.equal(F.magAutoAnnuleren(deadline, now), true);
});

test('DEADLINE: morgen geboekt → gesprek − 2u is het vroegst', () => {
  const now = Date.UTC(2026, 11, 29, 10, 0, 0);
  const gesprek = now + 20 * UUR;                   // binnen 24u
  const deadline = F.berekenDeadlineMs(gesprek, now);
  assert.equal(deadline, gesprek - 2 * UUR);        // = now+18u
  assert.equal(F.magAutoAnnuleren(deadline, now), true);
});

test('LAST-MINUTE: gesprek < 2u na inplannen → deadline nu/verleden → GEEN auto-vervallen', () => {
  const now = Date.UTC(2026, 11, 29, 10, 0, 0);
  const gesprek = now + 90 * MIN;                   // 1u30 later
  const deadline = F.berekenDeadlineMs(gesprek, now);
  assert.equal(deadline, gesprek - 2 * UUR);        // = now − 30m (verleden)
  assert.ok(deadline < now);
  assert.equal(F.magAutoAnnuleren(deadline, now), false); // team pakt live op
});

test('GRENS: gesprek precies 2u weg → deadline = nu → geen auto (geen echt venster)', () => {
  const now = Date.UTC(2026, 11, 29, 10, 0, 0);
  const gesprek = now + 2 * UUR;
  const deadline = F.berekenDeadlineMs(gesprek, now);
  assert.equal(deadline, now);
  assert.equal(F.magAutoAnnuleren(deadline, now), false);
});

// ── Herinnering-venster ──────────────────────────────────────────────────────

test('HERINNERING: alleen binnen [deadline − 2u, deadline)', () => {
  const deadline = Date.UTC(2026, 11, 30, 12, 0, 0);
  assert.equal(F.herinneringNuTebeurt(deadline, deadline - 3 * UUR), false); // te vroeg
  assert.equal(F.herinneringNuTebeurt(deadline, deadline - 2 * UUR), true);  // begin venster
  assert.equal(F.herinneringNuTebeurt(deadline, deadline - 1 * MIN), true);  // net voor deadline
  assert.equal(F.herinneringNuTebeurt(deadline, deadline), false);           // deadline zelf = vervallen, niet herinneren
  assert.equal(F.herinneringNuTebeurt(deadline, deadline + 1 * MIN), false); // te laat
});

// ── Per-categorie schakelaar ─────────────────────────────────────────────────

test('SCHAKELAAR: geregistreerde bron volgt zijn eigen vlag', () => {
  const map = new Map([['dave', true], ['nieuwsbrief', false]]);
  assert.equal(F.flowActiefVoor({ booking_source: 'dave' },        { bronActiefMap: map, globalDefault: false }), true);
  assert.equal(F.flowActiefVoor({ booking_source: 'Dave' },        { bronActiefMap: map, globalDefault: false }), true); // case-insensitief
  assert.equal(F.flowActiefVoor({ booking_source: 'nieuwsbrief' }, { bronActiefMap: map, globalDefault: true  }), false);
});

test('SCHAKELAAR: onbekende/lege bron volgt de globale default', () => {
  const map = new Map([['dave', true]]);
  assert.equal(F.flowActiefVoor({ booking_source: 'typo-xyz' }, { bronActiefMap: map, globalDefault: false }), false);
  assert.equal(F.flowActiefVoor({ booking_source: null },       { bronActiefMap: map, globalDefault: false }), false);
  assert.equal(F.flowActiefVoor({ booking_source: null },       { bronActiefMap: map, globalDefault: true  }), true);
  assert.equal(F.flowActiefVoor({},                             { bronActiefMap: map, globalDefault: true  }), true);
});

// ── Berichten ────────────────────────────────────────────────────────────────

const CTX = {
  voornaam: 'Paco',
  momentNL: 'dinsdag 9 september om 11:30',
  tijdNL: '11:30',
  zoom: 'https://zoom.us/j/123',
  selfUrl: 'https://deforexopleiding.nl/afspraak/tok',
};
const geenStreepjeInKop = (s) => assert.doesNotMatch(s, /—/, 'kop zonder gedachtestreepje: ' + s);

test('VERZOEK-mail: NL, bevestig-link, geen gedachtestreepje in de kop', () => {
  const m = F.verzoekMail(CTX);
  geenStreepjeInKop(m.subject);
  assert.match(m.html, /Paco/);
  assert.match(m.html, /afspraak\/tok/);          // bevestig-link
  assert.match(m.html, /erbij/i);
});

test('HERINNERING-mail: dreigt met vervallen + link', () => {
  const m = F.herinneringMail(CTX);
  geenStreepjeInKop(m.subject);
  assert.match(m.html, /vrij|vervall/i);
  assert.match(m.html, /afspraak\/tok/);
});

test('VERVALLEN-mail: her-inplan-link, vriendelijk', () => {
  const m = F.vervallenMail(CTX, 'https://deforexopleiding.nl/agenda');
  geenStreepjeInKop(m.subject);
  assert.match(m.html, /vervallen/i);
  assert.match(m.html, /agenda/);
});

test('WA-variabelen: positioneel en compleet', () => {
  assert.deepEqual(F.verzoekWaVars(CTX), ['Paco', 'dinsdag 9 september om 11:30']);
  assert.deepEqual(F.herinneringWaVars(CTX), ['Paco', 'dinsdag 9 september om 11:30']);
  assert.deepEqual(F.vervallenWaVars(CTX, 'https://deforexopleiding.nl/agenda'),
    ['Paco', 'dinsdag 9 september om 11:30', 'https://deforexopleiding.nl/agenda']);
});

test('REDEN-CODE: hergebruikt de bestaande annulering-redencode', () => {
  assert.equal(F.REDEN_CODE_NIET_BEVESTIGD, 'niet-bevestigd');
});

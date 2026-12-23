// tests/leadpot-scope-filter.test.js
//
// Bewijst de privacy-regel die ALLE lead-lees-endpoints gebruiken: een mentor
// (ook mentor+sales) wordt beperkt tot eigen leads, anderen niet. En dat de
// pot-lees-functies die filter echt op de query zetten (eigenaar_id = uid).
//
// Geen DB: de rol-beslissing komt uit de DB-functie is_leadpot_mentor_scope en
// wordt hier via scopeFilterEigenaar afgedekt. Een nagemaakte query-builder
// legt vast welke .eq()-filters de lees-functies toepassen.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scopeFilterEigenaar, GEEN_EIGENAAR } from '../api/_lib/leadpot-scope.js';
import { leesKandidaten, leesLeadkaarten } from '../api/_lib/opvolging-leads-data.js';

// ── De regel ─────────────────────────────────────────────────────────────────

test('scopeFilterEigenaar: mentor (ook mentor+sales) -> eigen uid', () => {
  // is_leadpot_mentor_scope geeft true voor mentor en mentor+sales (a1b).
  assert.equal(scopeFilterEigenaar({ uid: 'U1', mentorScoped: true }), 'U1');
});

test('scopeFilterEigenaar: super_admin/admin/manager/sales-zonder-mentor -> null (geen filter)', () => {
  assert.equal(scopeFilterEigenaar({ uid: 'U2', mentorScoped: false }), null);
});

test('scopeFilterEigenaar: moet scopen maar uid onbekend -> GEEN_EIGENAAR (leeg, niet alles)', () => {
  assert.equal(scopeFilterEigenaar({ uid: null, mentorScoped: true }), GEEN_EIGENAAR);
  assert.notEqual(GEEN_EIGENAAR, null);
});

// ── Nagemaakte query-builder: legt .eq-filters vast ──────────────────────────

function maakDb() {
  const eqs = []; // [ [kolom, waarde], ... ] over alle tabellen
  const builder = () => {
    const b = {
      _eqs: eqs,
      from() { return b; },
      select() { return b; },
      is() { return b; },
      gte() { return b; },
      lte() { return b; },
      or() { return b; },
      in() { return b; },
      order() { return b; },
      limit() { return b; },
      eq(kolom, waarde) { eqs.push([kolom, waarde]); return b; },
      // thenable: `await q...` levert {data:[],error:null}
      then(resolve) { resolve({ data: [], error: null }); },
    };
    return b;
  };
  return { db: { from: () => builder() }, eqs };
}

test('leesKandidaten met scope -> eigenaar_id-filter op de query', async () => {
  const { db, eqs } = maakDb();
  await leesKandidaten(db, Date.now(), 'U1');
  assert.ok(eqs.some(([k, v]) => k === 'eigenaar_id' && v === 'U1'),
    'eigenaar_id = U1 moet op de leads-query staan');
});

test('leesKandidaten zonder scope -> GEEN eigenaar_id-filter', async () => {
  const { db, eqs } = maakDb();
  await leesKandidaten(db, Date.now(), null);
  assert.ok(!eqs.some(([k]) => k === 'eigenaar_id'),
    'zonder scope mag er geen eigenaar_id-filter zijn');
});

test('leesLeadkaarten met scope -> eigenaar_id-filter op opvolging_taken', async () => {
  const { db, eqs } = maakDb();
  await leesLeadkaarten(db, 'U1');
  assert.ok(eqs.some(([k, v]) => k === 'eigenaar_id' && v === 'U1'),
    'eigenaar_id = U1 moet op de opvolging_taken-query staan');
});

test('leesLeadkaarten zonder scope -> GEEN eigenaar_id-filter', async () => {
  const { db, eqs } = maakDb();
  await leesLeadkaarten(db, null);
  assert.ok(!eqs.some(([k]) => k === 'eigenaar_id'));
});

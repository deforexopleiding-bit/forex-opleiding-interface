// tests/leadpot-verzet-input.test.js
// Pure validatie van de body van api/leads-eigenaar-verzetten.js. Geen Supabase.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildVerzetInput } from '../api/_lib/leadpot-verzet-input.js';

const LEAD = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const NAAR = '11111111-2222-3333-4444-555555555555';

// ── Happy paths ─────────────────────────────────────────────────────────────

test('lead_id + naar_user_id → leadId + naar', () => {
  const r = buildVerzetInput({ lead_id: LEAD, naar_user_id: NAAR });
  assert.equal(r.error, undefined);
  assert.equal(r.leadId, LEAD);
  assert.equal(r.naar, NAAR);
  assert.equal(r.reden, '');
});

test('naar_user_id leeg → naar = null (eigenaar weghalen)', () => {
  for (const v of ['', null, undefined]) {
    const r = buildVerzetInput({ lead_id: LEAD, naar_user_id: v });
    assert.equal(r.naar, null, `naar_user_id ${JSON.stringify(v)} → null`);
    assert.equal(r.leadId, LEAD);
  }
});

test('naar_user_id ontbreekt volledig → naar = null', () => {
  const r = buildVerzetInput({ lead_id: LEAD });
  assert.equal(r.naar, null);
});

test('reden wordt getrimd en afgekapt op 500', () => {
  const r = buildVerzetInput({ lead_id: LEAD, naar_user_id: NAAR, reden: '  verkeerd gekoppeld  ' });
  assert.equal(r.reden, 'verkeerd gekoppeld');
  const lang = buildVerzetInput({ lead_id: LEAD, reden: 'x'.repeat(900) });
  assert.equal(lang.reden.length, 500);
});

test('whitespace rond uuids wordt getrimd', () => {
  const r = buildVerzetInput({ lead_id: '  ' + LEAD + '  ', naar_user_id: ' ' + NAAR + ' ' });
  assert.equal(r.leadId, LEAD);
  assert.equal(r.naar, NAAR);
});

// ── Ongeldige inputs ────────────────────────────────────────────────────────

test('lead_id ontbreekt → error', () => {
  assert.match(buildVerzetInput({}).error, /lead_id/);
  assert.match(buildVerzetInput({ naar_user_id: NAAR }).error, /lead_id/);
});

test('lead_id geen UUID → error', () => {
  assert.match(buildVerzetInput({ lead_id: 'niet-een-uuid' }).error, /lead_id/);
});

test('naar_user_id geen UUID → error', () => {
  assert.match(buildVerzetInput({ lead_id: LEAD, naar_user_id: 'kapot' }).error, /naar_user_id/);
});

// ── Defensive ───────────────────────────────────────────────────────────────

test('null/undefined/array body → error (geen crash)', () => {
  assert.match(buildVerzetInput(null).error, /lead_id/);
  assert.match(buildVerzetInput(undefined).error, /lead_id/);
  assert.match(buildVerzetInput([]).error, /lead_id/);
});

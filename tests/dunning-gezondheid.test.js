// tests/dunning-gezondheid.test.js — rekenkern van de gezondheidscontrole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beoordeel, groepeerFouten, alarmTekst, parseGrenzen, DEFAULT_GRENZEN } from '../api/_lib/dunning-gezondheid.js';

const basis = { verstuurd_stil_venster: 12, klaarstaande_runs: 4, fouten: [], rate_limits: 0, nieuw_needs_attention: 0 };

test('alles normaal → gezond, geen mail', () => {
  const o = beoordeel(basis);
  assert.equal(o.gezond, true);
  assert.equal(alarmTekst(o), null);
});

test('werk klaar maar niets verstuurd → alarm (de oktober-situatie)', () => {
  const o = beoordeel({ ...basis, verstuurd_stil_venster: 0, klaarstaande_runs: 72 });
  assert.equal(o.gezond, false);
  assert.match(o.problemen[0], /24 uur geen enkel aanmaanbericht/);
});

test('niets verstuurd en ook geen werk → gezond (rustige dag)', () => {
  assert.equal(beoordeel({ ...basis, verstuurd_stil_venster: 0, klaarstaande_runs: 0 }).gezond, true);
});

test('herhaalde template-fout → alarm met template + code', () => {
  const fouten = groepeerFouten([
    ...Array(4).fill({ event_type: 'whatsapp_send_failed', payload: { meta_template_name: 'aanmaning_dag7', meta_code: 132000 } }),
    { event_type: 'whatsapp_failed_no_payment_link', payload: { meta_template_name: 'aanmaning_dag14' } },
  ]);
  assert.deepEqual(fouten[0], { sleutel: 'aanmaning_dag7 · 132000', aantal: 4 });
  const o = beoordeel({ ...basis, fouten });
  assert.equal(o.gezond, false);
  assert.ok(o.problemen.some((p) => p.includes('aanmaning_dag7 · 132000')));
  assert.ok(!o.problemen.some((p) => p.includes('aanmaning_dag14')));
});

test('niet gemeten is nooit ok', () => {
  const o = beoordeel({ ...basis, verstuurd_stil_venster: null, fouten: null });
  assert.equal(o.gezond, false);
  assert.ok(o.problemen.some((p) => p.startsWith('NIET GEMETEN')));
});

test('429 en needs_attention boven de grens', () => {
  const o = beoordeel({ ...basis, rate_limits: 5, nieuw_needs_attention: 2 });
  assert.equal(o.problemen.length, 2);
  assert.match(alarmTekst(o, { x: 1 }), /Cijfers/);
});

test('grenzen instelbaar, onzin → default', () => {
  assert.deepEqual(parseGrenzen(null), { ...DEFAULT_GRENZEN });
  assert.equal(parseGrenzen({ stil_uren: 6 }).stil_uren, 6);
  assert.equal(parseGrenzen({ stil_uren: -3 }).stil_uren, DEFAULT_GRENZEN.stil_uren);
});

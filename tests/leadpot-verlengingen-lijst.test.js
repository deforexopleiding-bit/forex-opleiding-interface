// tests/leadpot-verlengingen-lijst.test.js (B7)
//
// De PURE verlengingenlijst-logica: actief/annulering-filter en de drie
// categorieen (mentorship <=6, membership binnen 90 dagen, mentorship zonder
// bekend totaal). Geen DB, geen auth.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bouwVerlengingenlijst, datumPlusDagen } from '../api/_lib/leadpot-verlengingen.js';

const VANDAAG = '2026-12-26';

function stud(over) {
  return {
    student_id: over.id, lms_student_id: over.id, name: over.name || over.id,
    email: over.email || null, telefoon: null, program: over.program || 'mentorship',
    membership: null, eind_datum: over.eind_datum ?? '2099-01-01',
    calls_1on1_done: over.done ?? 0, calls_1on1_total: over.total ?? 0,
    calls_total_raw: 'total_raw' in over ? over.total_raw : (over.total ?? null),
    calls_telling_ontbreekt: false,
  };
}

function lijst(students, geann = []) {
  return bouwVerlengingenlijst(students, { geannuleerd: new Set(geann), vandaag: VANDAAG });
}

test('datumPlusDagen telt kalenderdagen', () => {
  assert.equal(datumPlusDagen('2026-12-26', 90), '2027-03-26');
  assert.equal(datumPlusDagen('2026-01-31', 1), '2026-02-01');
});

test('mentorship: <=6 calls over erin, oplopend; >6 eruit; clamp op 0', () => {
  const r = lijst([
    stud({ id: 'm5', total_raw: 24, done: 19 }), // over 5
    stud({ id: 'm1', total_raw: 24, done: 23 }), // over 1
    stud({ id: 'm8', total_raw: 24, done: 16 }), // over 8 -> eruit
    stud({ id: 'm0', total_raw: 24, done: 30 }), // over 0 (clamp)
  ]);
  const ids = r.map((x) => x.student_id);
  assert.deepEqual(ids, ['m0', 'm1', 'm5'], 'oplopend op calls over, m8 valt af');
  assert.equal(r[0].calls_over, 0);
  assert.equal(r.find((x) => x.student_id === 'm5').categorie, 'mentorship');
});

test('membership: binnen 90 dagen erin met label; verder weg of zonder einddatum eruit', () => {
  const r = lijst([
    stud({ id: 'mem-in', program: 'membership', total_raw: 0, eind_datum: '2027-02-01' }), // binnen 90d
    stud({ id: 'mem-ver', program: 'membership', total_raw: 0, eind_datum: '2027-06-01' }), // >90d
    stud({ id: 'mem-0', total_raw: 0, eind_datum: '2027-01-10' }), // calls_totaal 0 => membership
  ]);
  const ids = r.map((x) => x.student_id);
  assert.ok(ids.includes('mem-in'));
  assert.ok(ids.includes('mem-0'));
  assert.ok(!ids.includes('mem-ver'), 'membership dat pas over >90d eindigt valt af');
  const in90 = r.find((x) => x.student_id === 'mem-in');
  assert.equal(in90.categorie, 'membership');
  assert.match(in90.label, /membership, eindigt 2027-02-01/);
});

test('mentorship zonder totaal: altijd tonen, label "totaal onbekend", onderaan', () => {
  const r = lijst([
    stud({ id: 'onbek', total_raw: null, done: 3 }),
    stud({ id: 'm2', total_raw: 24, done: 22 }), // over 2
    stud({ id: 'mem-in', program: 'membership', total_raw: 0, eind_datum: '2027-02-01' }),
  ]);
  const ids = r.map((x) => x.student_id);
  assert.equal(ids[0], 'm2', 'mentorship eerst');
  assert.equal(ids[ids.length - 1], 'onbek', 'onbekend onderaan');
  const o = r.find((x) => x.student_id === 'onbek');
  assert.equal(o.categorie, 'mentorship_onbekend');
  assert.equal(o.label, 'totaal onbekend');
  assert.equal(o.calls_over, null);
});

test('ACTIEF: verlopen eind_datum of geannuleerd valt uit alle categorieen', () => {
  const r = lijst([
    stud({ id: 'verlopen', total_raw: 24, done: 23, eind_datum: '2026-01-01' }), // eind < vandaag
    stud({ id: 'geann', total_raw: 24, done: 23 }),
    stud({ id: 'ok', total_raw: 24, done: 23 }),
  ], ['geann']);
  const ids = r.map((x) => x.student_id);
  assert.deepEqual(ids, ['ok'], 'alleen de actieve, niet-geannuleerde student');
});

test('eind_datum leeg telt als actief', () => {
  const r = lijst([stud({ id: 'geeneind', total_raw: 24, done: 23, eind_datum: null })]);
  assert.deepEqual(r.map((x) => x.student_id), ['geeneind']);
});

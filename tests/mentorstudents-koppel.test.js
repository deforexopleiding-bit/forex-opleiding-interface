// tests/mentorstudents-koppel.test.js (B7)
//
// De call-telling van mentorStudents.js is KOPPEL-BEWUST: voor twee studenten
// die samen één traject volgen (hlms_koppel_lid) telt elke sessie voor beide
// leden, maar nooit dubbel (ontdubbeld op sessie-id). Borgt ook de duurweging
// (90 min = 2), dat solo ongewijzigd blijft, en de startsaldo-fallback.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const url = (p) => pathToFileURL(path.resolve(process.cwd(), p)).href;

/** Minimale nep-LMS met in-filter (en 'then' als thenable). */
function nepLms(tabellen, { fout = null } = {}) {
  return {
    from(tabel) {
      const st = { filters: [] };
      const rijen = () => (tabellen[tabel] || []).filter((r) => st.filters.every((f) => f(r)));
      const q = {
        select() { return q; }, order() { return q; }, limit() { return q; }, range() { return q; },
        eq(k, v) { st.filters.push((r) => r[k] === v); return q; },
        in(k, v) { st.filters.push((r) => v.includes(r[k])); return q; },
        then: (ok, nok) => Promise.resolve(fout ? { data: null, error: fout } : { data: rijen(), error: null }).then(ok, nok),
      };
      return q;
    },
  };
}

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const E = 'eeeeeeee-0000-4000-8000-000000000005';

async function laad(lms) {
  mock.restoreAll();
  mock.module(url('api/supabase.js'), { namedExports: { supabaseAdmin: {}, createUserClient: () => ({}) } });
  mock.module(url('api/_lib/dfo-lms-db.js'), { namedExports: { getDfoLmsClient: () => lms } });
  return import(url('api/_lib/mentorStudents.js') + '?t=' + Math.random());
}

test('KOPPEL: sessies van beide leden samen, met duurweging (90 min = 2)', async () => {
  const lms = nepLms({
    hlms_koppel_lid: [
      { koppel_id: 'k1', student_id: A },
      { koppel_id: 'k1', student_id: B },
    ],
    hlms_sessie: [
      { id: 'sa', student_id: A, status: 'afgerond', duur_minuten: 45 }, // 1
      { id: 'sb', student_id: B, status: 'afgerond', duur_minuten: 90 }, // 2
      { id: 'sc', student_id: B, status: 'no_show',  duur_minuten: 45 }, // 1 no-show
    ],
  });
  const m = await laad(lms);
  const map = await m.telSessiesPerStudent([A, B]);
  // Beide leden krijgen de koppel-som: afgerond 1+2 = 3, no-show 1.
  assert.deepEqual(map.get(A), { afgerond: 3, noShow: 1 });
  assert.deepEqual(map.get(B), { afgerond: 3, noShow: 1 });
});

test('ONTDUBBELD op sessie-id: dezelfde rij telt niet dubbel', async () => {
  const lms = nepLms({
    hlms_koppel_lid: [],
    hlms_sessie: [
      { id: 'dup', student_id: C, status: 'afgerond', duur_minuten: 45 },
      { id: 'dup', student_id: C, status: 'afgerond', duur_minuten: 45 },
    ],
  });
  const m = await laad(lms);
  const map = await m.telSessiesPerStudent([C]);
  assert.deepEqual(map.get(C), { afgerond: 1, noShow: 0 });
});

test('SOLO ongewijzigd: student zonder koppel telt alleen eigen sessies', async () => {
  const lms = nepLms({
    hlms_koppel_lid: [{ koppel_id: 'k1', student_id: A }, { koppel_id: 'k1', student_id: B }],
    hlms_sessie: [
      { id: 's1', student_id: E, status: 'afgerond', duur_minuten: 45 },
      { id: 's2', student_id: E, status: 'afgerond', duur_minuten: 45 },
      { id: 'sa', student_id: A, status: 'afgerond', duur_minuten: 90 },
    ],
  });
  const m = await laad(lms);
  const map = await m.telSessiesPerStudent([E]);
  assert.deepEqual(map.get(E), { afgerond: 2, noShow: 0 }, 'E is solo: A/B-koppelsessies tellen niet mee');
});

test('koppelSom (PURE): koppel somt leden, solo valt terug op eigen', async () => {
  const m = await laad(nepLms({}));
  const ruw = new Map([[A, { afgerond: 1, noShow: 0 }], [B, { afgerond: 2, noShow: 1 }], [E, { afgerond: 5, noShow: 0 }]]);
  const koppel = new Map([[A, [A, B]], [B, [A, B]]]);
  assert.deepEqual(m.koppelSom(ruw, koppel, A), { afgerond: 3, noShow: 1 });
  assert.deepEqual(m.koppelSom(ruw, koppel, E), { afgerond: 5, noShow: 0 });
  assert.deepEqual(m.koppelSom(ruw, koppel, 'onbekend'), { afgerond: 0, noShow: 0 });
});

test('mapLmsStudentRow: startsaldo-fallback + calls_total_raw onderscheidt 0 van onbekend', async () => {
  const m = await laad(nepLms({}));
  // Geen calls_startsaldo → val terug op calls_gedaan (5); telling afgerond 1 → done 6.
  const r1 = m.mapLmsStudentRow({ id: 'x', calls_gedaan: 5, calls_totaal: 12 }, { afgerond: 1, noShow: 0 });
  assert.equal(r1.calls_1on1_done, 6);
  assert.equal(r1.calls_total_raw, 12);
  // calls_totaal null → raw null (onbekend), niet 0.
  const r2 = m.mapLmsStudentRow({ id: 'y', calls_startsaldo: 0, calls_totaal: null }, { afgerond: 0, noShow: 0 });
  assert.equal(r2.calls_total_raw, null);
  const r3 = m.mapLmsStudentRow({ id: 'z', calls_startsaldo: 0, calls_totaal: 0 }, { afgerond: 0, noShow: 0 });
  assert.equal(r3.calls_total_raw, 0);
});

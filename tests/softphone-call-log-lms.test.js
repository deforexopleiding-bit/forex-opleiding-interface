// tests/softphone-call-log-lms.test.js
//
// BELLEN VANUIT HET LMS-BORD (22 dec 2026): /api/softphone-call-log zet het
// gesprek ook op de LMS-tijdlijn — maar enkel met een lms_dossier_id in meta,
// nooit bij een proefgesprek, en een LMS-fout raakt het CRM-log nooit.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const DOSSIER = '11111111-2222-4333-8444-555555555555';
const stand = { inserts: [], rpc: [], lmsFout: null };

const q = (tabel) => {
  const o = {
    insert(rij) { if (tabel === 'call_log') stand.inserts.push(rij); return o; },
    select() { return o; }, eq() { return o; }, neq() { return o; }, like() { return o; },
    order() { return o; }, limit() { return o; }, update() { return o; },
    single: async () => ({ data: { id: 'log-1' }, error: null }),
    maybeSingle: async () => (tabel === 'profiles' ? { data: { full_name: 'Seppe Proef' } } : { data: null }),
    then(res) { return Promise.resolve({ data: [], error: null }).then(res); },
  };
  return o;
};
const db = { from: q, auth: { getUser: async () => ({ data: { user: { id: 'u1', email: 'seppe@proef.invalid' } } }) } };

mock.module('../api/supabase.js', { namedExports: { supabase: db, supabaseAdmin: db, createUserClient: () => db, verifyAdmin: async () => ({ ok: true }), checkCronAuth: () => ({ ok: true }) } });
mock.module('../api/_lib/rate-limit.js', { namedExports: { checkRateLimit: async () => ({ limited: false }) } });
mock.module('../api/_lib/dfo-lms-db.js', {
  namedExports: {
    getDfoLmsClient: () => ({
      rpc: async (fn, args) => {
        stand.rpc.push({ fn, args });
        if (stand.lmsFout) throw stand.lmsFout;
        return { data: 'gelogd', error: null };
      },
    }),
  },
});

const { default: handler } = await import('../api/softphone-call-log.js');

async function post(body) {
  stand.inserts = []; stand.rpc = [];
  let uit = null;
  const res = { setHeader() { return res; }, status(c) { res.c = c; return res; }, json(b) { uit = { code: res.c, body: b }; return res; } };
  await handler({ method: 'POST', headers: {}, body }, res);
  return uit;
}
const BASIS = { to_number: '+32470123456', line: 'be', started_at: '2026-12-22T10:00:00.000Z', ended_at: '2026-12-22T10:02:30.000Z' };

test('zonder dossier: geen LMS-aanroep en het antwoord is als voorheen', async () => {
  const r = await post({ ...BASIS, outcome_hint: 'answered' });
  assert.equal(r.code, 200);
  assert.equal(stand.rpc.length, 0);
  assert.equal('lms' in r.body, false);
});

test('met dossier: één LMS-aanroep met de gespreksduur vanaf het opnemen en de naam van wie belde', async () => {
  const r = await post({ ...BASIS, outcome_hint: 'answered', customer_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    meta: { source: 'lms.administratie', lms_dossier_id: DOSSIER, opgenomen_op: '2026-12-22T10:00:16.000Z' } });
  assert.equal(r.code, 200);
  assert.equal(stand.inserts.length, 1);
  assert.equal(stand.inserts[0].customer_id, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'het gesprek staat bij de CRM-klant');
  assert.equal(stand.rpc.length, 1);
  assert.equal(stand.rpc[0].fn, 'hlms_admin_gesprek_crm');
  assert.equal(stand.rpc[0].args.p_dossier, DOSSIER);
  assert.equal(stand.rpc[0].args.p_email, 'seppe@proef.invalid');
  assert.deepEqual(stand.rpc[0].args.p_gesprek, { call_log_id: 'log-1', uitkomst: 'answered', duur_sec: 134, lijn: 'be', door_naam: 'Seppe' });
  assert.deepEqual(r.body.lms, { status: 'gelogd' });
});

test('proefgesprek: nooit naar het LMS, ook niet met een dossier', async () => {
  const r = await post({ ...BASIS, outcome_hint: 'no_answer', meta: { lms_dossier_id: DOSSIER, test: true } });
  assert.equal(r.code, 200);
  assert.equal(stand.rpc.length, 0);
});

test('LMS stuk: het CRM-log staat er toch, het antwoord zegt fout', async () => {
  stand.lmsFout = new Error('netwerk');
  const r = await post({ ...BASIS, outcome_hint: 'no_answer', meta: { lms_dossier_id: DOSSIER } });
  stand.lmsFout = null;
  assert.equal(r.code, 200);
  assert.equal(stand.inserts.length, 1);
  assert.equal(r.body.lms.status, 'fout');
});

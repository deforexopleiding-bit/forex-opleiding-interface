// tests/leadpot-lead-7daagse-starten.test.js
//
// Fase B wens d — POST /api/leadpot-lead-7daagse-starten. Toetst auth/methode,
// de verplichte toestemming, 409 als er al een lab-account is, en dat een echt
// nieuw account exact dezelfde provisioning (zorgVoorLabAccount) draait plus een
// status-poging '7-daagse gestart' in de tijdlijn (en dat een bestaande
// identiteit die poging NIET krijgt).

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = (p) => pathToFileURL(join(ROOT, p)).href;
const LEAD = '11111111-1111-1111-1111-111111111111';

function nepRes() {
  const uit = { code: null, body: null };
  return { setHeader() {}, status(c) { uit.code = c; return this; }, json(b) { uit.body = b; return this; }, _uit: uit };
}

function nepDb(cfg = {}) {
  const cap = { pogingInserts: [], taakInserts: [] };
  const maybe = (c) => {
    if (c._op === 'insert' && c._t === 'opvolging_taken') { cap.taakInserts.push(c._vals); return { data: cfg.taakNew || { id: 'TAAK-NEW', ...c._vals }, error: null }; }
    if (c._op === 'insert' && c._t === 'opvolging_pogingen') { cap.pogingInserts.push(c._vals); return { data: { id: 'POG-NEW', ...c._vals }, error: null }; }
    if (c._t === 'leads') return { data: cfg.lead ?? null, error: null };
    if (c._t === 'profiles') return { data: cfg.profile ?? null, error: null };
    if (c._t === 'opvolging_taken') return { data: cfg.taakLopend ?? null, error: null };
    return { data: null, error: null };
  };
  const chain = (t) => {
    const c = {
      _t: t, _op: 'select', _vals: null,
      select() { return c; }, eq() { return c; }, is() { return c; }, in() { return c; },
      order() { return c; }, limit() { return c; },
      update(v) { c._op = 'update'; c._vals = v; return c; },
      insert(v) { c._op = 'insert'; c._vals = v; return c; },
      maybeSingle() { return Promise.resolve(maybe(c)); },
      single() { return Promise.resolve(maybe(c)); },
      then(f, r) { return Promise.resolve({ data: null, error: null }).then(f, r); },
    };
    return c;
  };
  return { from: (t) => chain(t), _cap: cap };
}

function nepLms(cfg = {}) {
  const chain = () => {
    const c = {
      select() { return c; }, ilike() { return c; }, limit() { return c; },
      then(f, r) { return Promise.resolve({ data: cfg.labLead ? [cfg.labLead] : [], error: cfg.selectError || null }).then(f, r); },
    };
    return c;
  };
  return { from: () => chain() };
}

async function laad({ uid = 'U1', db, lms, labResult = { soort: 'nieuw' } } = {}) {
  const cap = { labCalls: [] };
  mock.module(url('api/supabase.js'), {
    namedExports: { supabaseAdmin: db, supabase: {}, createUserClient: () => ({}) },
  });
  mock.module(url('api/_lib/leadpot-scope.js'), {
    namedExports: {
      leadpotScope: async () => ({ uid, mentorScoped: true }),
      eisLeadEigenaarschap: async () => true,
    },
  });
  mock.module(url('api/_lib/dfo-lms-db.js'), {
    namedExports: { getDfoLmsClient: () => (lms === undefined ? nepLms() : lms) },
  });
  mock.module(url('api/_lib/dfo-lms-lab-account.js'), {
    namedExports: { zorgVoorLabAccount: async (p) => { cap.labCalls.push(p); return labResult; } },
  });
  const mod = await import(url('api/leadpot-lead-7daagse-starten.js') + '?t=' + Math.random());
  return { h: mod.default, cap };
}

const req = (body, method = 'POST') => ({ method, headers: { authorization: 'Bearer x' }, body });
const baseCfg = () => ({
  lead: { id: LEAD, naam: 'Jan Jansen', voornaam: 'Jan', achternaam: 'Jansen', email: 'jan@x.nl', telefoon: '0612', eigenaar_id: 'U1' },
  profile: { full_name: 'Mentor Mike', email: 'mike@x.nl' },
  taakLopend: { id: 'TAAK-1', status: 'open' },
});

test('GET -> 405', async (t) => {
  t.after(() => mock.reset());
  const { h } = await laad({ db: nepDb() });
  const r = nepRes();
  await h(req({}, 'GET'), r);
  assert.equal(r._uit.code, 405);
});

test('zonder uid -> 401', async (t) => {
  t.after(() => mock.reset());
  const { h } = await laad({ uid: null, db: nepDb() });
  const r = nepRes();
  await h(req({ lead_id: LEAD, toestemming: true }), r);
  assert.equal(r._uit.code, 401);
});

test('zonder toestemming -> 400', async (t) => {
  t.after(() => mock.reset());
  const { h, cap } = await laad({ db: nepDb(baseCfg()) });
  const r = nepRes();
  await h(req({ lead_id: LEAD, toestemming: false }), r);
  assert.equal(r._uit.code, 400);
  assert.equal(cap.labCalls.length, 0);
});

test('LMS niet geconfigureerd -> 503', async (t) => {
  t.after(() => mock.reset());
  const { h } = await laad({ db: nepDb(baseCfg()), lms: null });
  const r = nepRes();
  await h(req({ lead_id: LEAD, toestemming: true }), r);
  assert.equal(r._uit.code, 503);
});

test('al een lab-account -> 409 bestaat_al, geen provisioning', async (t) => {
  t.after(() => mock.reset());
  const { h, cap } = await laad({ db: nepDb(baseCfg()), lms: nepLms({ labLead: { id: 'LL-1' } }) });
  const r = nepRes();
  await h(req({ lead_id: LEAD, toestemming: true }), r);
  assert.equal(r._uit.code, 409);
  assert.equal(r._uit.body.reden, 'bestaat_al');
  assert.equal(cap.labCalls.length, 0);
});

test('nieuw account -> provisioning + status-poging "7-daagse gestart"', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb(baseCfg());
  const { h, cap } = await laad({ db, lms: nepLms({ labLead: null }), labResult: { soort: 'nieuw' } });
  const r = nepRes();
  await h(req({ lead_id: LEAD, toestemming: true }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.ok, true);
  assert.equal(cap.labCalls.length, 1);
  assert.equal(cap.labCalls[0].email, 'jan@x.nl');
  assert.equal(cap.labCalls[0].voornaam, 'Jan');
  assert.equal(cap.labCalls[0].crmLeadId, LEAD);
  // Tijdlijnregel geschreven, soort status, telt NIET als verlenging.
  assert.equal(db._cap.pogingInserts.length, 1);
  assert.equal(db._cap.pogingInserts[0].soort, 'status');
  assert.equal(db._cap.pogingInserts[0].resultaat, '7-daagse gestart');
  assert.equal(db._cap.pogingInserts[0].door_user_id, 'U1');
});

test('bestaande identiteit (heeft_toegang) -> geen tijdlijnregel', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb(baseCfg());
  const { h } = await laad({ db, lms: nepLms({ labLead: null }), labResult: { soort: 'heeft_toegang' } });
  const r = nepRes();
  await h(req({ lead_id: LEAD, toestemming: true }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(db._cap.pogingInserts.length, 0);
});

// tests/leadpot-lead-verlengen.test.js
//
// Fase B wens d — POST /api/leadpot-lead-verlengen. Toetst auth/methode/validatie,
// de reserveren-onder-lock-volgorde (rpc eerst, dan LMS), de limiet-weigering
// zonder LMS-schrijf, en de compensatie (poging verwijderen) als de LMS-schrijf
// faalt.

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
  const cap = { rpcCalls: [], pogingDeletes: [] };
  const maybe = (c) => {
    if (c._t === 'leads') return { data: cfg.lead ?? null, error: null };
    if (c._t === 'profiles') return { data: cfg.profile ?? null, error: null };
    if (c._t === 'opvolging_taken') return { data: cfg.taakLopend ?? null, error: null };
    return { data: null, error: null };
  };
  const chain = (t) => {
    const c = {
      _t: t, _op: 'select', _vals: null,
      select() { return c; }, eq() { return c; }, is() { return c; }, in() { return c; },
      ilike() { return c; }, order() { return c; }, limit() { return c; },
      delete() { c._op = 'delete'; return c; },
      update(v) { c._op = 'update'; c._vals = v; return c; },
      insert(v) { c._op = 'insert'; c._vals = v; return c; },
      maybeSingle() { return Promise.resolve(maybe(c)); },
      single() { return Promise.resolve(maybe(c)); },
      then(f, r) {
        if (c._op === 'delete' && c._t === 'opvolging_pogingen') {
          cap.pogingDeletes.push(true);
          return Promise.resolve({ data: null, error: cfg.deleteError || null }).then(f, r);
        }
        return Promise.resolve({ data: [], error: null }).then(f, r);
      },
    };
    return c;
  };
  return {
    from: (t) => chain(t),
    rpc: (name, args) => {
      cap.rpcCalls.push({ name, args });
      if (name === 'leadpot_verleng_reserveren') return Promise.resolve({ data: cfg.rpcResult, error: cfg.rpcError || null });
      return Promise.resolve({ data: null, error: null });
    },
    _cap: cap,
  };
}

function nepLms(cfg = {}) {
  const cap = { updates: [] };
  const chain = () => {
    const c = {
      _op: 'select', _vals: null,
      select() { return c; }, eq() { return c; }, ilike() { return c; }, limit() { return c; },
      update(v) { c._op = 'update'; c._vals = v; return c; },
      then(f, r) {
        if (c._op === 'update') {
          cap.updates.push(c._vals);
          return Promise.resolve({ data: null, error: cfg.updateError || null }).then(f, r);
        }
        return Promise.resolve({ data: cfg.labLead ? [cfg.labLead] : [], error: cfg.selectError || null }).then(f, r);
      },
    };
    return c;
  };
  return { from: () => chain(), _cap: cap };
}

async function laad({ uid = 'U1', db, lms } = {}) {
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
  const mod = await import(url('api/leadpot-lead-verlengen.js') + '?t=' + Math.random());
  return mod.default;
}

const req = (body, method = 'POST') => ({ method, headers: { authorization: 'Bearer x' }, body });
const baseCfg = () => ({
  lead: { id: LEAD, naam: 'Jan', email: 'jan@x.nl', telefoon: '0612', eigenaar_id: 'U1' },
  profile: { full_name: 'Mentor Mike', email: 'mike@x.nl' },
  taakLopend: { id: 'TAAK-1', status: 'open' },
  rpcResult: { ok: true, poging_id: 'POG-1', aantal: 1 },
});

test('GET -> 405', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb() });
  const r = nepRes();
  await h(req({}, 'GET'), r);
  assert.equal(r._uit.code, 405);
});

test('zonder uid -> 401', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ uid: null, db: nepDb() });
  const r = nepRes();
  await h(req({ lead_id: LEAD }), r);
  assert.equal(r._uit.code, 401);
});

test('ongeldig lead_id -> 400', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb() });
  const r = nepRes();
  await h(req({ lead_id: 'nope' }), r);
  assert.equal(r._uit.code, 400);
});

test('lead zonder e-mail -> 409 geen_account', async (t) => {
  t.after(() => mock.reset());
  const cfg = baseCfg(); cfg.lead = { ...cfg.lead, email: '' };
  const h = await laad({ db: nepDb(cfg) });
  const r = nepRes();
  await h(req({ lead_id: LEAD }), r);
  assert.equal(r._uit.code, 409);
  assert.equal(r._uit.body.reden, 'geen_account');
});

test('LMS niet geconfigureerd -> 503', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb(baseCfg()), lms: null });
  const r = nepRes();
  await h(req({ lead_id: LEAD }), r);
  assert.equal(r._uit.code, 503);
});

test('geen lab-lead -> 409 geen_account', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb(baseCfg()), lms: nepLms({ labLead: null }) });
  const r = nepRes();
  await h(req({ lead_id: LEAD }), r);
  assert.equal(r._uit.code, 409);
  assert.equal(r._uit.body.reden, 'geen_account');
});

test('happy -> rpc met auteur uit token, dan LMS-schrijf, 200 ok', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb(baseCfg());
  const lms = nepLms({ labLead: { id: 'LL-1', toegang_tot: '2030-01-01T00:00:00.000Z' } });
  const h = await laad({ db, lms });
  const r = nepRes();
  await h(req({ lead_id: LEAD }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.ok, true);
  // Nieuwe einddatum = max(toegang_tot, nu) + 7 dagen = 2030-01-08.
  assert.ok(String(r._uit.body.toegang_tot).startsWith('2030-01-08'));
  // Rpc eerst aangeroepen, met auteur uit profiles (nooit uit body).
  const call = db._cap.rpcCalls.find((c) => c.name === 'leadpot_verleng_reserveren');
  assert.ok(call);
  assert.equal(call.args.p_door_user_id, 'U1');
  assert.equal(call.args.p_door_naam, 'Mentor Mike');
  assert.equal(call.args.p_lead_id, LEAD);
  assert.equal(call.args.p_taak_id, 'TAAK-1');
  assert.match(call.args.p_resultaat, /2030-01-08/);
  // Daarna de LMS-schrijf met diezelfde datum.
  assert.equal(lms._cap.updates.length, 1);
  assert.equal(lms._cap.updates[0].toegang_tot, r._uit.body.toegang_tot);
  // Geen compensatie.
  assert.equal(db._cap.pogingDeletes.length, 0);
});

test('limiet -> 200 ok:false, geen LMS-schrijf', async (t) => {
  t.after(() => mock.reset());
  const cfg = baseCfg(); cfg.rpcResult = { ok: false, reden: 'limiet', aantal: 2 };
  const db = nepDb(cfg);
  const lms = nepLms({ labLead: { id: 'LL-1', toegang_tot: '2030-01-01T00:00:00.000Z' } });
  const h = await laad({ db, lms });
  const r = nepRes();
  await h(req({ lead_id: LEAD }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.ok, false);
  assert.equal(r._uit.body.reden, 'limiet');
  assert.equal(lms._cap.updates.length, 0);
});

test('LMS-schrijf faalt -> poging gecompenseerd (verwijderd) + 502', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb(baseCfg());
  const lms = nepLms({ labLead: { id: 'LL-1', toegang_tot: '2030-01-01T00:00:00.000Z' }, updateError: { message: 'lms kapot' } });
  const h = await laad({ db, lms });
  const r = nepRes();
  await h(req({ lead_id: LEAD }), r);
  assert.equal(r._uit.code, 502);
  // De zojuist geschreven poging is teruggedraaid.
  assert.equal(db._cap.pogingDeletes.length, 1);
});

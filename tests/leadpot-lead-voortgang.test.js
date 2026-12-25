// tests/leadpot-lead-voortgang.test.js
//
// Fase B wens e — GET /api/leadpot-lead-voortgang. Toetst auth/methode/validatie,
// dat alleen voortgang (geen ruwe quizantwoorden/kwalificatie) teruggegeven wordt,
// en dat de verlengteller beheerders uitsluit (zelfde regel als de DB-rpc).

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
  const maybe = (c) => {
    if (c._t === 'leads') return { data: cfg.lead ?? null, error: null };
    return { data: null, error: null };
  };
  const chain = (t) => {
    const c = {
      _t: t,
      select() { return c; }, eq() { return c; }, is() { return c; }, in() { return c; },
      order() { return c; }, limit() { return c; },
      maybeSingle() { return Promise.resolve(maybe(c)); },
      then(f, r) {
        if (c._t === 'opvolging_taken') return Promise.resolve({ data: cfg.taken || [], error: null }).then(f, r);
        if (c._t === 'opvolging_pogingen') return Promise.resolve({ data: cfg.pogingen || [], error: null }).then(f, r);
        return Promise.resolve({ data: [], error: null }).then(f, r);
      },
    };
    return c;
  };
  return {
    from: (t) => chain(t),
    rpc: (name, args) => {
      if (name === 'is_leadpot_beheerder') return Promise.resolve({ data: (cfg.beheerders || []).includes(args.p_uid), error: null });
      return Promise.resolve({ data: null, error: null });
    },
  };
}

async function laad({ uid = 'U1', db, dossier } = {}) {
  mock.module(url('api/supabase.js'), {
    namedExports: { supabaseAdmin: db, supabase: {}, createUserClient: () => ({}) },
  });
  mock.module(url('api/_lib/leadpot-scope.js'), {
    namedExports: {
      leadpotScope: async () => ({ uid, mentorScoped: true }),
      eisLeadEigenaarschap: async () => true,
    },
  });
  mock.module(url('api/_lib/lab-dossier.js'), {
    namedExports: { leesDossier: async () => dossier },
  });
  const mod = await import(url('api/leadpot-lead-voortgang.js') + '?t=' + Math.random());
  return mod.default;
}

const req = (lead_id, method = 'GET') => ({ method, headers: { authorization: 'Bearer x' }, query: { lead_id } });

const baseDossier = () => ({
  account: { toegang_tot: '2030-01-08T00:00:00.000Z', eerste_login_op: '2026-12-20T00:00:00.000Z', laatste_login_op: null, sessie_geboekt_op: null },
  status: { code: 'bezig', label: 'Lab gestart · stap 3 van 7' },
  sessie: { stap: 3, stappen: 7, voortgang: 42, minuten: 12, bijgewerkt_op: '2026-12-24T00:00:00.000Z', afgerond: false },
  // Deze mogen NIET naar buiten:
  vragen: [{ vraag: 'Wat is je winratio?', antwoord: '55%' }],
  kwalificatie: [{ vraag: 'Doel', antwoord: 'Bijverdienste' }],
});

test('POST -> 405', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb(), dossier: baseDossier() });
  const r = nepRes();
  await h(req(LEAD, 'POST'), r);
  assert.equal(r._uit.code, 405);
});

test('zonder uid -> 401', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ uid: null, db: nepDb(), dossier: baseDossier() });
  const r = nepRes();
  await h(req(LEAD), r);
  assert.equal(r._uit.code, 401);
});

test('ongeldig lead_id -> 400', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb(), dossier: baseDossier() });
  const r = nepRes();
  await h(req('nope'), r);
  assert.equal(r._uit.code, 400);
});

test('lead bestaat niet -> 404', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb({ lead: null }), dossier: baseDossier() });
  const r = nepRes();
  await h(req(LEAD), r);
  assert.equal(r._uit.code, 404);
});

test('happy -> voortgang zonder ruwe antwoorden, teller sluit beheerder uit', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb({
    lead: { id: LEAD, naam: 'Jan', email: 'jan@x.nl' },
    taken: [{ id: 'TAAK-1' }],
    // 2 verlengingen door mentor U1, 1 door beheerder A1 -> teller = 2.
    pogingen: [{ door_user_id: 'U1' }, { door_user_id: 'U1' }, { door_user_id: 'A1' }],
    beheerders: ['A1'],
  });
  const h = await laad({ db, dossier: baseDossier() });
  const r = nepRes();
  await h(req(LEAD), r);
  assert.equal(r._uit.code, 200);
  const b = r._uit.body;
  assert.equal(b.heeft_lab_account, true);
  assert.equal(b.toegang_tot, '2030-01-08T00:00:00.000Z');
  assert.equal(b.sessie.stap, 3);
  assert.equal(b.sessie.voortgang, 42);
  assert.equal(b.verleng_aantal, 2);
  assert.equal(b.verleng_max, 2);
  // Geen ruwe antwoorden of kwalificatie in de respons.
  assert.equal(b.vragen, undefined);
  assert.equal(b.kwalificatie, undefined);
});

test('geen lab-account -> heeft_lab_account false', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb({ lead: { id: LEAD, naam: 'Jan', email: 'jan@x.nl' }, taken: [], pogingen: [] });
  const h = await laad({ db, dossier: { account: null, status: { code: 'geen_account', label: 'Geen Lab-account' }, sessie: null } });
  const r = nepRes();
  await h(req(LEAD), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.heeft_lab_account, false);
  assert.equal(r._uit.body.verleng_aantal, 0);
});

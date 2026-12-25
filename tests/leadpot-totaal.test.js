// tests/leadpot-totaal.test.js
//
// Fase B wens a — GET /api/leadpot-totaal. Toetst auth/methode, de beheerder-gate
// (mentor krijgt 403), de dropdown-opties, de tellers per mentor, de
// eigenaar-naam + "bestond al sinds"-label en de verzet-naar-jezelf-markering.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = (p) => pathToFileURL(join(ROOT, p)).href;

function nepRes() {
  const uit = { code: null, body: null };
  return { setHeader() {}, status(c) { uit.code = c; return this; }, json(b) { uit.body = b; return this; }, _uit: uit };
}

function nepDb(cfg = {}) {
  const cap = { leadFilters: null };
  const resolve = (c) => {
    if (c._t === 'leads') return { data: c._sel === 'eigenaar_id, bron' ? (cfg.optRows || []) : (cfg.leadRows || []), error: cfg.leadsError || null };
    if (c._t === 'profiles') return { data: cfg.profiles || [], error: null };
    if (c._t === 'lead_eigenaar_audit') return { data: cfg.audit || [], error: null };
    return { data: [], error: null };
  };
  const chain = (t) => {
    const c = {
      _t: t, _sel: '',
      select(s) { c._sel = s || ''; return c; },
      is() { return c; },
      eq(k, v) { if (c._t === 'leads' && c._sel !== 'eigenaar_id, bron') { cap.leadFilters = cap.leadFilters || {}; cap.leadFilters[k] = v; } return c; },
      in() { return c; }, gte() { return c; }, lt() { return c; }, order() { return c; }, limit() { return c; },
      then(f, r) { return Promise.resolve(resolve(c)).then(f, r); },
    };
    return c;
  };
  return { from: (t) => chain(t), _cap: cap };
}

async function laad({ uid = 'JEF', isBeheerder = true, db } = {}) {
  mock.module(url('api/supabase.js'), {
    namedExports: { supabaseAdmin: db, supabase: {}, createUserClient: () => ({}) },
  });
  mock.module(url('api/_lib/leadpot-scope.js'), {
    namedExports: { leadpotBeheerder: async () => ({ uid, isBeheerder }) },
  });
  const mod = await import(url('api/leadpot-totaal.js') + '?t=' + Math.random());
  return mod.default;
}

const req = (query = {}, method = 'GET') => ({ method, headers: { authorization: 'Bearer x' }, query });

const baseCfg = () => ({
  leadRows: [
    { id: 'L1', naam: 'Jan', email: 'jan@x', telefoon: '06', bron: 'link', traject: 'the-lab', status: 'nieuw', aangemaakt: '2026-12-20T10:00:00Z', afspraak_op: null, eigenaar_id: 'U1', eigenaar_via_link_op: '2026-12-01T00:00:00Z' },
    { id: 'L2', naam: 'Piet', email: 'piet@x', telefoon: null, bron: 'kaart', traject: null, status: 'gewonnen', aangemaakt: '2026-12-19T10:00:00Z', afspraak_op: null, eigenaar_id: 'U2', eigenaar_via_link_op: null },
  ],
  optRows: [
    { eigenaar_id: 'U1', bron: 'link' }, { eigenaar_id: 'U2', bron: 'kaart' }, { eigenaar_id: 'U1', bron: 'link' },
  ],
  profiles: [
    { id: 'U1', full_name: 'Mentor A', email: null },
    { id: 'U2', full_name: null, email: 'b@x' },
  ],
  audit: [{ lead_id: 'L1', door_user_id: 'U1', naar_user_id: 'U1' }],
});

test('POST -> 405', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb() });
  const r = nepRes();
  await h(req({}, 'POST'), r);
  assert.equal(r._uit.code, 405);
});

test('zonder uid -> 401', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ uid: null, db: nepDb() });
  const r = nepRes();
  await h(req(), r);
  assert.equal(r._uit.code, 401);
});

test('mentor (geen beheerder) -> 403', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ uid: 'MENTOR', isBeheerder: false, db: nepDb() });
  const r = nepRes();
  await h(req(), r);
  assert.equal(r._uit.code, 403);
});

test('happy -> opties, tellers, eigenaar-naam, bestond-al-sinds, verzet-markering', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb(baseCfg()) });
  const r = nepRes();
  await h(req(), r);
  assert.equal(r._uit.code, 200);
  const b = r._uit.body;
  assert.equal(b.totaal, 2);
  // Dropdown-opties.
  // Locale-alfabetisch (hoofdletterongevoelig): 'b@x' < 'Mentor A'.
  assert.deepEqual(b.mentoren, [{ id: 'U2', naam: 'b@x' }, { id: 'U1', naam: 'Mentor A' }]);
  assert.deepEqual(b.bronnen, ['kaart', 'link']);
  // Tellers per mentor.
  const u1 = b.per_mentor.find((m) => m.id === 'U1');
  assert.equal(u1.totaal, 1);
  assert.equal(u1.nieuw, 1);
  // Eigenaar-naam + label + verzet-markering op de lead.
  const l1 = b.leads.find((l) => l.id === 'L1');
  assert.equal(l1.eigenaar_naam, 'Mentor A');
  assert.equal(l1.bestond_al_sinds, '2026-12-01T00:00:00Z');
  assert.equal(l1.verzet_naar_zichzelf, true);
  const l2 = b.leads.find((l) => l.id === 'L2');
  assert.equal(l2.eigenaar_naam, 'b@x');
  assert.equal(l2.bestond_al_sinds, null);
  assert.equal(l2.verzet_naar_zichzelf, false);
});

test('mentor-filter wordt server-side toegepast', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb(baseCfg());
  const h = await laad({ db });
  const r = nepRes();
  await h(req({ mentor: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', status: 'nieuw' }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.filters.mentor, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  assert.equal(r._uit.body.filters.status, 'nieuw');
  assert.equal(db._cap.leadFilters.eigenaar_id, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  assert.equal(db._cap.leadFilters.status, 'nieuw');
});

test('ongeldige filterwaarden worden genegeerd', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb(baseCfg()) });
  const r = nepRes();
  await h(req({ mentor: 'nope', status: 'warm', periode: 'eeuw' }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.filters.mentor, '');
  assert.equal(r._uit.body.filters.status, '');
  assert.equal(r._uit.body.filters.periode, '');
});

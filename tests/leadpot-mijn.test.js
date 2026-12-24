// tests/leadpot-mijn.test.js
//
// Fase B — "Mijn leadpot" lees-endpoint. Toetst: auth, methode, dat ALLEEN de
// eigen leads (eigenaar_id = uid) worden gelezen, de telling per status, en de
// eigen deel-link (met en zonder code).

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

/**
 * Minimale nep-DB: onthoudt de eq-filters per tabel en geeft de ingestelde
 * rijen terug. Ondersteunt de ketens die het endpoint gebruikt.
 */
function nepDb({ linkRij = null, leads = [] } = {}) {
  const filters = {};
  const from = (tabel) => {
    filters[tabel] = {};
    const k = {
      select() { return k; },
      eq(c, v) { filters[tabel][c] = v; return k; },
      is(c, v) { filters[tabel][c + '__is'] = v; return k; },
      order() { return k; },
      limit() { return Promise.resolve({ data: tabel === 'leads' ? leads : [], error: null }); },
      maybeSingle() { return Promise.resolve({ data: tabel === 'mentor_leadpot_links' ? linkRij : null, error: null }); },
    };
    return k;
  };
  return { from, _filters: filters };
}

async function laad({ uid = 'MENTOR-1', db } = {}) {
  mock.module(url('api/supabase.js'), {
    namedExports: { supabaseAdmin: db, supabase: {}, createUserClient: () => ({}) },
  });
  mock.module(url('api/_lib/leadpot-scope.js'), {
    namedExports: { leadpotScope: async () => ({ uid, mentorScoped: true }) },
  });
  mock.module(url('api/_lib/leadpot-link-url.js'), {
    namedExports: {
      leadpotLinkBasis: () => 'https://voorbeeld.test',
      bouwLinkUrl: (basis, code, bron) => `${basis}?m=${code}&bron=${bron}`,
    },
  });
  const mod = await import(url('api/leadpot-mijn.js') + '?t=' + Math.random());
  return mod.default;
}

const req = (method = 'GET') => ({ method, headers: { authorization: 'Bearer x' } });

test('zonder uid -> 401', async (t) => {
  t.after(() => mock.reset());
  const handler = await laad({ uid: null, db: nepDb() });
  const r = nepRes();
  await handler(req(), r);
  assert.equal(r._uit.code, 401);
});

test('POST -> 405', async (t) => {
  t.after(() => mock.reset());
  const handler = await laad({ db: nepDb() });
  const r = nepRes();
  await handler(req('POST'), r);
  assert.equal(r._uit.code, 405);
});

test('eigen leads per status + eigen link', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb({
    linkRij: { code: 'ABC12', actief: true },
    leads: [
      { id: '1', naam: 'A', status: 'nieuw' },
      { id: '2', naam: 'B', status: 'opgevolgd' },
      { id: '3', naam: 'C', status: 'gewonnen' },
      { id: '4', naam: 'D', status: 'nieuw' },
      { id: '5', naam: 'E', status: 'onbekend' }, // telt in geen bucket
    ],
  });
  const handler = await laad({ uid: 'MENTOR-1', db });
  const r = nepRes();
  await handler(req(), r);
  assert.equal(r._uit.code, 200);
  // Scoping: de leads-lezing filtert op eigenaar_id = uid en niet-verwijderd.
  assert.equal(db._filters.leads.eigenaar_id, 'MENTOR-1');
  assert.equal(db._filters.leads.verwijderd_op__is, null);
  assert.equal(r._uit.body.totaal, 5);
  assert.deepEqual(r._uit.body.per_status, { nieuw: 2, opgevolgd: 1, gewonnen: 1, verloren: 0 });
  assert.equal(r._uit.body.link.code, 'ABC12');
  assert.equal(r._uit.body.link.url, 'https://voorbeeld.test?m=ABC12&bron=link');
});

test('mentor zonder code -> link null', async (t) => {
  t.after(() => mock.reset());
  const handler = await laad({ db: nepDb({ linkRij: null, leads: [] }) });
  const r = nepRes();
  await handler(req(), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.link, null);
  assert.equal(r._uit.body.totaal, 0);
});

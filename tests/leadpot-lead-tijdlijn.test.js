// tests/leadpot-lead-tijdlijn.test.js
//
// Fase B c — GET /api/leadpot-lead-tijdlijn: tijdlijn + volgende stap van één lead.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { nepTijdlijnDb } from './_leadpot-tijdlijn-db.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = (p) => pathToFileURL(join(ROOT, p)).href;
const LEAD = '11111111-1111-1111-1111-111111111111';

function nepRes() {
  const uit = { code: null, body: null };
  return { setHeader() {}, status(c) { uit.code = c; return this; }, json(b) { uit.body = b; return this; }, _uit: uit };
}

async function laad({ uid = 'U1', eigenaar = true, db } = {}) {
  mock.module(url('api/supabase.js'), {
    namedExports: { supabaseAdmin: db, supabase: {}, createUserClient: () => ({}) },
  });
  mock.module(url('api/_lib/leadpot-scope.js'), {
    namedExports: {
      leadpotScope: async () => ({ uid, mentorScoped: true }),
      eisLeadEigenaarschap: async (req, res) => { if (!eigenaar) { res.status(403).json({ error: 'x' }); return false; } return true; },
    },
  });
  const mod = await import(url('api/leadpot-lead-tijdlijn.js') + '?t=' + Math.random());
  return mod.default;
}

const req = (lead_id, method = 'GET') => ({ method, headers: { authorization: 'Bearer x' }, query: { lead_id } });

test('zonder uid -> 401', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ uid: null, db: nepTijdlijnDb() });
  const r = nepRes();
  await h(req(LEAD), r);
  assert.equal(r._uit.code, 401);
});

test('POST -> 405', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepTijdlijnDb() });
  const r = nepRes();
  await h(req(LEAD, 'POST'), r);
  assert.equal(r._uit.code, 405);
});

test('ongeldig lead_id -> 400', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepTijdlijnDb() });
  const r = nepRes();
  await h(req('nope'), r);
  assert.equal(r._uit.code, 400);
});

test('andermans lead -> 403 (eigendoms-check)', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ eigenaar: false, db: nepTijdlijnDb({ lead: { id: LEAD } }) });
  const r = nepRes();
  await h(req(LEAD), r);
  assert.equal(r._uit.code, 403);
});

test('lead niet gevonden -> 404', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepTijdlijnDb({ lead: null }) });
  const r = nepRes();
  await h(req(LEAD), r);
  assert.equal(r._uit.code, 404);
});

test('happy -> 200, items met auteur + volgende stap', async (t) => {
  t.after(() => mock.reset());
  const db = nepTijdlijnDb({
    lead: { id: LEAD, naam: 'Jan', email: 'jan@x.nl', status: 'opgevolgd' },
    takenList: [{ id: 'TAAK-1', status: 'ingepland', leadpot_volgende_stap: '2026-12-28 14:00 - Zoom', created_at: '2026-12-24' }],
    pogingen: [
      { id: 'p2', soort: 'afspraak', tijdstip: '2026-12-24T10:00:00Z', resultaat: 'Vervolgafspraak: 2026-12-28 14:00 - Zoom', door_naam: 'Mentor Mike' },
      { id: 'p1', soort: 'notitie', tijdstip: '2026-12-24T09:00:00Z', resultaat: 'Eerste contact', door_naam: 'Mentor Mike' },
    ],
  });
  const h = await laad({ db });
  const r = nepRes();
  await h(req(LEAD), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.lead.naam, 'Jan');
  assert.equal(r._uit.body.volgende_stap, '2026-12-28 14:00 - Zoom');
  assert.equal(r._uit.body.items.length, 2);
  assert.equal(r._uit.body.items[0].soort, 'afspraak');
  assert.equal(r._uit.body.items[0].auteur, 'Mentor Mike');
  assert.equal(r._uit.body.items[1].tekst, 'Eerste contact');
});

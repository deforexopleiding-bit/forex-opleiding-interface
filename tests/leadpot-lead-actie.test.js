// tests/leadpot-lead-actie.test.js
//
// Fase B c+f — POST /api/leadpot-lead-actie: notitie / status / afspraak.
// Toetst auth, methode, validatie, en dat elke actie append-only een poging met
// auteur schrijft (plus de status- resp. afspraak-mutatie).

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

async function laad({ uid = 'U1', db } = {}) {
  mock.module(url('api/supabase.js'), {
    namedExports: { supabaseAdmin: db, supabase: {}, createUserClient: () => ({}) },
  });
  mock.module(url('api/_lib/leadpot-scope.js'), {
    namedExports: {
      leadpotScope: async () => ({ uid, mentorScoped: true }),
      eisLeadEigenaarschap: async () => true,
    },
  });
  const mod = await import(url('api/leadpot-lead-actie.js') + '?t=' + Math.random());
  return mod.default;
}

const req = (body, method = 'POST') => ({ method, headers: { authorization: 'Bearer x' }, body });

const baseCfg = () => ({
  lead: { id: LEAD, naam: 'Jan', email: 'jan@x.nl', telefoon: '0612', eigenaar_id: 'U1', status: 'nieuw' },
  profile: { full_name: 'Mentor Mike', email: 'mike@x.nl' },
  taakLopend: { id: 'TAAK-1', status: 'open' },
});

test('zonder uid -> 401', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ uid: null, db: nepTijdlijnDb() });
  const r = nepRes();
  await h(req({ lead_id: LEAD, actie: 'notitie', tekst: 'hoi' }), r);
  assert.equal(r._uit.code, 401);
});

test('GET -> 405', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepTijdlijnDb() });
  const r = nepRes();
  await h(req({}, 'GET'), r);
  assert.equal(r._uit.code, 405);
});

test('ongeldig lead_id -> 400', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepTijdlijnDb() });
  const r = nepRes();
  await h(req({ lead_id: 'nope', actie: 'notitie', tekst: 'x' }), r);
  assert.equal(r._uit.code, 400);
});

test('onbekende actie -> 400', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepTijdlijnDb() });
  const r = nepRes();
  await h(req({ lead_id: LEAD, actie: 'verwijder' }), r);
  assert.equal(r._uit.code, 400);
});

test('lege notitie -> 400 (niets geschreven)', async (t) => {
  t.after(() => mock.reset());
  const db = nepTijdlijnDb(baseCfg());
  const h = await laad({ db });
  const r = nepRes();
  await h(req({ lead_id: LEAD, actie: 'notitie', tekst: '   ' }), r);
  assert.equal(r._uit.code, 400);
  assert.equal(db._cap.pogingInserts.length, 0);
});

test('ongeldige status -> 400', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepTijdlijnDb(baseCfg()) });
  const r = nepRes();
  await h(req({ lead_id: LEAD, actie: 'status', status: 'warm' }), r);
  assert.equal(r._uit.code, 400);
});

test('afspraak ongeldige tijd -> 400', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepTijdlijnDb(baseCfg()) });
  const r = nepRes();
  await h(req({ lead_id: LEAD, actie: 'afspraak', datum: '2026-12-28', tijd: '25:00' }), r);
  assert.equal(r._uit.code, 400);
});

test('notitie happy -> 200, poging met auteur + soort=notitie', async (t) => {
  t.after(() => mock.reset());
  const db = nepTijdlijnDb(baseCfg());
  const h = await laad({ uid: 'U1', db });
  const r = nepRes();
  await h(req({ lead_id: LEAD, actie: 'notitie', tekst: 'Gebeld, terugbellen' }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.ok, true);
  assert.equal(db._cap.pogingInserts.length, 1);
  const p = db._cap.pogingInserts[0];
  assert.equal(p.soort, 'notitie');
  assert.equal(p.resultaat, 'Gebeld, terugbellen');
  assert.equal(p.door_user_id, 'U1');
  assert.equal(p.door_naam, 'Mentor Mike');
  assert.equal(p.taak_id, 'TAAK-1');
  // Bestaande lopende taak hergebruikt: geen nieuwe taak-insert.
  assert.equal(db._cap.taakInserts.length, 0);
});

test('status happy -> 200, leads-update + poging soort=status', async (t) => {
  t.after(() => mock.reset());
  const db = nepTijdlijnDb(baseCfg());
  const h = await laad({ db });
  const r = nepRes();
  await h(req({ lead_id: LEAD, actie: 'status', status: 'opgevolgd' }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(db._cap.leadUpdates.length, 1);
  assert.equal(db._cap.leadUpdates[0].status, 'opgevolgd');
  assert.equal(db._cap.pogingInserts[0].soort, 'status');
});

test('afspraak happy -> 200, taak-update (volgende stap+ingepland) + poging soort=afspraak', async (t) => {
  t.after(() => mock.reset());
  const db = nepTijdlijnDb(baseCfg());
  const h = await laad({ db });
  const r = nepRes();
  await h(req({ lead_id: LEAD, actie: 'afspraak', datum: '2026-12-28', tijd: '14:00', omschrijving: 'Zoom-call' }), r);
  assert.equal(r._uit.code, 200);
  // Eerste taak-update = de afspraak zelf (de tweede is de last-touch uit logPoging).
  const afspraakUpdate = db._cap.taakUpdates[0];
  assert.equal(afspraakUpdate.status, 'ingepland');
  assert.equal(afspraakUpdate.due, '2026-12-28');
  assert.match(afspraakUpdate.leadpot_volgende_stap, /2026-12-28 14:00 - Zoom-call/);
  assert.equal(db._cap.pogingInserts[0].soort, 'afspraak');
});

test('nieuwe taak wordt aangemaakt als er geen lopende is', async (t) => {
  t.after(() => mock.reset());
  const cfg = baseCfg();
  cfg.taakLopend = null; // geen lopende taak
  cfg.taakNew = { id: 'TAAK-NEW', status: 'open' };
  const db = nepTijdlijnDb(cfg);
  const h = await laad({ db });
  const r = nepRes();
  await h(req({ lead_id: LEAD, actie: 'notitie', tekst: 'eerste contact' }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(db._cap.taakInserts.length, 1);
  const t0 = db._cap.taakInserts[0];
  assert.equal(t0.lijst, 'leadpot');
  assert.equal(t0.reden, 'leadpot_opvolgen');
  assert.equal(t0.eigenaar_id, 'U1'); // erft lead.eigenaar_id
  assert.equal(db._cap.pogingInserts[0].taak_id, 'TAAK-NEW');
});

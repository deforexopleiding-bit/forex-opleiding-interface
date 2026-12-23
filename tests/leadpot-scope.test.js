// tests/leadpot-scope.test.js
//
// FASE A — LEADPOT-PRIVACY OP ENDPOINT-NIVEAU (MUST 3).
//
// De lead-lees-endpoints lezen via de service-role (supabaseAdmin), die RLS
// omzeilt. De mentor-scoping moet daarom in de code: een kale mentor (mentor
// zonder super_admin/admin/manager, OOK mét sales) mag alleen EIGEN leads
// terugkrijgen. De rol-beslissing zelf leeft in de DB-functie
// is_leadpot_mentor_scope (migratie a1/a1b); de JS past alleen toe wat die
// teruggeeft. Deze test dekt:
//   1. de pure beslisregel scopeFilterEigenaar;
//   2. fail-closed als de rol niet te bepalen is;
//   3. gedrag: mentor+sales krijgt via een lead-endpoint alleen eigen leads,
//      een manager krijgt alles;
//   4. bedrading: elk gescopet endpoint past het eigenaar_id-filter toe.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { maakNepDb } from './_nep-db.js';

const db = maakNepDb();
// Wat de DB-functies teruggeven; per test omgezet. mentor+sales → true
// (is_leadpot_mentor_scope laat 'sales' NIET meetellen, dus beperkt).
let rpcData = { is_leadpot_mentor_scope: true, is_leadpot_admin: false, is_leadpot_beheerder: false };
let authUser = { id: 'MENTOR' };

mock.module('../api/supabase.js', {
  namedExports: {
    createUserClient: () => ({ auth: { getUser: async () => ({ data: { user: authUser }, error: null }) } }),
    // De anon-client die leadpot-scope gebruikt om het token te lezen.
    supabase: { auth: { getUser: async () => ({ data: { user: authUser }, error: null }) } },
    supabaseAdmin: {
      from: (t) => db.client.from(t),
      rpc: async (naam) => ({ data: Object.prototype.hasOwnProperty.call(rpcData, naam) ? rpcData[naam] : null, error: null }),
    },
  },
});
mock.module('../api/_lib/requirePermission.js', {
  namedExports: { requirePermission: async () => true },
});

const scope = await import('../api/_lib/leadpot-scope.js');
const contactSearch = (await import('../api/leadsonderhoud-contact-search.js')).default;
const leadsVerwijder = (await import('../api/leads-verwijder.js')).default;

const lees = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

function fakeRes() {
  const r = { _status: 0, _json: null, headers: {} };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  r.status = (c) => { r._status = c; return r; };
  r.json = (b) => { r._json = b; return r; };
  r.send = (b) => { r._json = b; return r; };
  return r;
}

// ── 1 · DE PURE BESLISREGEL ────────────────────────────────────────────────
test('scopeFilterEigenaar: mentor beperkt → eigen uid; niet-mentor → null (ziet alles)', () => {
  assert.equal(scope.scopeFilterEigenaar({ uid: 'U1', mentorScoped: true }), 'U1');
  assert.equal(scope.scopeFilterEigenaar({ uid: 'U1', mentorScoped: false }), null);
  // Fail-closed: beperkt maar uid onbekend → een onbestaand uid, dus leeg,
  // nooit andermans leads.
  assert.equal(scope.scopeFilterEigenaar({ uid: null, mentorScoped: true }), scope.GEEN_EIGENAAR);
});

// ── 2 · FAIL-CLOSED OP ONBEKENDE ROL ───────────────────────────────────────
test('leadpotScope: zonder Bearer-token → mentorScoped true, uid null (fail-closed)', async () => {
  const s = await scope.leadpotScope({ headers: {} });
  assert.equal(s.mentorScoped, true);
  assert.equal(s.uid, null);
  // En dus een lege lijst i.p.v. alles:
  assert.equal(scope.scopeFilterEigenaar(s), scope.GEEN_EIGENAAR);
});

test('leadpotScope: mentor+sales (is_leadpot_mentor_scope=true) → beperkt tot eigen uid', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: true };
  authUser = { id: 'MENTOR' };
  const s = await scope.leadpotScope({ headers: { authorization: 'Bearer tok' } });
  assert.deepEqual(s, { uid: 'MENTOR', mentorScoped: true });
});

test('leadpotScope: manager (is_leadpot_mentor_scope=false) → geen scoping', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: false };
  authUser = { id: 'MAXIM' };
  const s = await scope.leadpotScope({ headers: { authorization: 'Bearer tok' } });
  assert.deepEqual(s, { uid: 'MAXIM', mentorScoped: false });
});

// ── 3 · GEDRAG: EEN LEAD-ENDPOINT GEEFT EEN KALE MENTOR ALLEEN EIGEN LEADS ──
function zaaiLeads() {
  db.reset({
    leads: [
      { id: 'L1', voornaam: 'Jan', achternaam: 'Eigen',  email: 'jan@x.nl',  telefoon: '111', eigenaar_id: 'MENTOR', customer_id: null, source_ref: null },
      { id: 'L2', voornaam: 'Jan', achternaam: 'Ander',  email: 'jan2@x.nl', telefoon: '222', eigenaar_id: 'ANDER',  customer_id: null, source_ref: null },
    ],
    customers: [],
  });
}

test('leadsonderhoud-contact-search: mentor+sales krijgt ALLEEN eigen lead', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: true };
  authUser = { id: 'MENTOR' };
  zaaiLeads();
  const res = fakeRes();
  await contactSearch({ method: 'GET', headers: { authorization: 'Bearer tok' }, query: { q: 'jan' } }, res);
  assert.equal(res._status, 200);
  const leadItems = (res._json.items || []).filter((i) => i.source === 'lead');
  assert.equal(leadItems.length, 1, 'maar één eigen lead');
  assert.equal(leadItems[0].lead_id, 'L1');
});

test('leadsonderhoud-contact-search: manager krijgt ALLE leads (geen scoping)', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: false };
  authUser = { id: 'MAXIM' };
  zaaiLeads();
  const res = fakeRes();
  await contactSearch({ method: 'GET', headers: { authorization: 'Bearer tok' }, query: { q: 'jan' } }, res);
  assert.equal(res._status, 200);
  const leadItems = (res._json.items || []).filter((i) => i.source === 'lead');
  assert.equal(leadItems.length, 2, 'beide leads');
});

// ── 4 · BEDRADING: ELK GESCOPET ENDPOINT PAST HET FILTER TOE ───────────────
// Een test die alleen de beslisregel dekt, bewaakt niet dat elk endpoint hem
// ook echt aanroept. Daarom per endpoint: importeert leadpot-scope, bepaalt de
// scope ná de rechtencheck, en past eigenaar_id toe op zijn lead-/taak-lezing.
const GESCOPET = [
  'api/leads-list.js',
  'api/leadsonderhoud-contact-search.js',
  'api/opvolging-taken.js',
  'api/opvolging-dag.js',
  'api/opvolging-weekbalk.js',
  // Reeds gescopet in de backend-commit van deze PR:
  'api/leads-detail.js',
  'api/opvolging-leads.js',
  'api/opvolging-leads-logboek.js',
  'api/opvolging-leads-kaart.js',
];

test('bedrading: elk gescopet endpoint importeert leadpot-scope en past eigenaar_id toe', () => {
  for (const p of GESCOPET) {
    const src = lees(p);
    assert.match(src, /_lib\/leadpot-scope\.js/, `${p} importeert leadpot-scope`);
    // Of direct op eigenaar_id, of via de scopeEigenaarId-parameter die aan de
    // query-bouwer in _lib wordt doorgegeven (opvolging-leads*).
    assert.match(src, /scopeEigenaarId|eigenaar_id/, `${p} past de eigenaar-scope toe`);
  }
});

test('bedrading: de whitelist voor lead-updates laat eigenaar_id NIET meer als key toe', () => {
  const wl = lees('api/_lib/leads-update-whitelist.js');
  // De harde whitelist bevat alleen status/notitie/id — eigenaar_id is er geen
  // key meer (de bestandskop noemt het wel, om uit te leggen waaróm het weg is).
  assert.match(wl, /ALLOWED_KEYS = new Set\(\['status', 'notitie', 'id'\]\)/);
});

// ── 5 · 403 VOOR MENTOREN OP TEAM-SCHERMEN (weigerVoorMentor) ───────────────
// Mentoren (ook mentor+sales) mogen de Opvolging-module/sales-daglijst,
// opvolging-rapport, -agenda en trial-overzicht NIET openen: 403, geen lege
// lijst. Echte sales/beheer gaan door.
test('weigerVoorMentor: mentor+sales → 403 en stop', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: true };
  authUser = { id: 'MENTOR' };
  const res = fakeRes();
  const gestopt = await scope.weigerVoorMentor({ headers: { authorization: 'Bearer tok' } }, res);
  assert.equal(gestopt, true);
  assert.equal(res._status, 403);
});

test('weigerVoorMentor: manager → geen 403, gaat door', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: false };
  authUser = { id: 'MAXIM' };
  const res = fakeRes();
  const gestopt = await scope.weigerVoorMentor({ headers: { authorization: 'Bearer tok' } }, res);
  assert.equal(gestopt, false);
  assert.equal(res._status, 0, 'geen response gestuurd');
});

// ── 6 · OWNERSHIP OP MUTATIES (eisLeadEigenaarschap / eisTaakEigenaarschap) ──
// Mentor+sales mag andermans lead/taak NIET wijzigen of verwijderen.
function zaaiEigendom() {
  db.reset({
    leads: [
      { id: 'L1', eigenaar_id: 'MENTOR' },
      { id: 'L2', eigenaar_id: 'ANDER' },
    ],
    opvolging_taken: [
      { id: 'T1', eigenaar_id: 'MENTOR' },
      { id: 'T2', eigenaar_id: 'ANDER' },
    ],
  });
}

test('eisLeadEigenaarschap: mentor+sales mag EIGEN lead (L1) muteren', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: true }; authUser = { id: 'MENTOR' };
  zaaiEigendom();
  const res = fakeRes();
  const ok = await scope.eisLeadEigenaarschap({ headers: { authorization: 'Bearer tok' } }, res, 'L1');
  assert.equal(ok, true);
  assert.equal(res._status, 0, 'geen 4xx');
});

test('eisLeadEigenaarschap: mentor+sales mag ANDERMANS lead (L2) NIET → 403', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: true }; authUser = { id: 'MENTOR' };
  zaaiEigendom();
  const res = fakeRes();
  const ok = await scope.eisLeadEigenaarschap({ headers: { authorization: 'Bearer tok' } }, res, 'L2');
  assert.equal(ok, false);
  assert.equal(res._status, 403);
});

test('eisLeadEigenaarschap: onbekende lead → 403 (niet stilzwijgend toestaan)', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: true }; authUser = { id: 'MENTOR' };
  zaaiEigendom();
  const res = fakeRes();
  const ok = await scope.eisLeadEigenaarschap({ headers: { authorization: 'Bearer tok' } }, res, 'BESTAAT-NIET');
  assert.equal(ok, false);
  assert.equal(res._status, 403);
});

test('eisLeadEigenaarschap: manager mag ELKE lead (geen scoping)', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: false }; authUser = { id: 'MAXIM' };
  zaaiEigendom();
  const res = fakeRes();
  const ok = await scope.eisLeadEigenaarschap({ headers: { authorization: 'Bearer tok' } }, res, 'L2');
  assert.equal(ok, true);
  assert.equal(res._status, 0);
});

test('eisTaakEigenaarschap: mentor+sales eigen taak ja, andermans taak 403', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: true }; authUser = { id: 'MENTOR' };
  zaaiEigendom();
  const resEigen = fakeRes();
  assert.equal(await scope.eisTaakEigenaarschap({ headers: { authorization: 'Bearer tok' } }, resEigen, 'T1'), true);
  const resAnder = fakeRes();
  assert.equal(await scope.eisTaakEigenaarschap({ headers: { authorization: 'Bearer tok' } }, resAnder, 'T2'), false);
  assert.equal(resAnder._status, 403);
});

// ── 7 · ENDPOINT-NIVEAU: mentor+sales kan andermans lead NIET verwijderen ───
// (Jeffrey's expliciete test.) UUID-ids want leads-verwijder valideert formaat.
const UUID_EIGEN = '11111111-1111-4111-8111-111111111111';
const UUID_ANDER = '22222222-2222-4222-8222-222222222222';
function zaaiVerwijder() {
  db.reset({
    leads: [
      { id: UUID_EIGEN, eigenaar_id: 'MENTOR', verwijderd_op: null },
      { id: UUID_ANDER, eigenaar_id: 'ANDER',  verwijderd_op: null },
    ],
  });
}
const bearer = { authorization: 'Bearer tok' };

test('leads-verwijder: mentor+sales mag ANDERMANS lead NIET verwijderen → 403, niets weg', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: true }; authUser = { id: 'MENTOR' };
  zaaiVerwijder();
  const res = fakeRes();
  await leadsVerwijder({ method: 'POST', headers: bearer, body: { id: UUID_ANDER } }, res);
  assert.equal(res._status, 403);
  assert.equal(db.rows('leads').find((r) => r.id === UUID_ANDER).verwijderd_op, null, 'niet verwijderd');
});

test('leads-verwijder: bulk met één vreemde id → 403, EIGEN lead blijft ook staan (geen deel-delete)', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: true }; authUser = { id: 'MENTOR' };
  zaaiVerwijder();
  const res = fakeRes();
  await leadsVerwijder({ method: 'POST', headers: bearer, body: { ids: [UUID_EIGEN, UUID_ANDER] } }, res);
  assert.equal(res._status, 403);
  assert.equal(db.rows('leads').find((r) => r.id === UUID_EIGEN).verwijderd_op, null, 'eigen lead ook niet weg');
});

test('leads-verwijder: mentor+sales mag EIGEN lead wél verwijderen → 200', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: true }; authUser = { id: 'MENTOR' };
  zaaiVerwijder();
  const res = fakeRes();
  await leadsVerwijder({ method: 'POST', headers: bearer, body: { id: UUID_EIGEN } }, res);
  assert.equal(res._status, 200);
  assert.ok(db.rows('leads').find((r) => r.id === UUID_EIGEN).verwijderd_op, 'wel verwijderd');
});

test('leads-verwijder: manager mag andermans lead verwijderen (geen scoping) → 200', async () => {
  rpcData = { ...rpcData, is_leadpot_mentor_scope: false }; authUser = { id: 'MAXIM' };
  zaaiVerwijder();
  const res = fakeRes();
  await leadsVerwijder({ method: 'POST', headers: bearer, body: { id: UUID_ANDER } }, res);
  assert.equal(res._status, 200);
});

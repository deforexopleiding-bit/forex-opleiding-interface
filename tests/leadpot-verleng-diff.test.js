// tests/leadpot-verleng-diff.test.js (B7)
//
// Het alleen-lezen voor/na-rapport: per mentor hoeveel studenten een andere
// calls_done krijgen door de koppel-bewuste telling, met min/max verschil en de
// mentornaam. 403 zonder recht, 503 als de telling niet leesbaar is.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const url = (p) => pathToFileURL(path.resolve(process.cwd(), p)).href;

const auth = { user: { id: 'super' }, toegestaan: true };
let telling; // { ruw, koppelLeden } of { ruw: null }

function koppelSom(ruw, koppel, id) {
  const sid = String(id);
  const leden = koppel.get(sid);
  if (leden && leden.length) {
    let a = 0; let n = 0;
    for (const l of leden) { const t = ruw.get(String(l)); if (t) { a += t.afgerond; n += t.noShow; } }
    return { afgerond: a, noShow: n };
  }
  return ruw.get(sid) || { afgerond: 0, noShow: 0 };
}

const STUDENTS = [
  { id: 'A', mentor_id: 'M1', calls_startsaldo: 2 },
  { id: 'B', mentor_id: 'M1', calls_startsaldo: 0 },
  { id: 'C', mentor_id: 'M2', calls_gedaan: 1 },
];

async function laad() {
  mock.restoreAll();
  mock.module(url('api/supabase.js'), {
    namedExports: {
      createUserClient: () => ({ auth: { getUser: async () => ({ data: { user: auth.user } }) } }),
      supabaseAdmin: {}, supabase: {},
    },
  });
  mock.module(url('api/_lib/requirePermission.js'), {
    namedExports: { requirePermission: async () => auth.toegestaan },
  });
  mock.module(url('api/_lib/mentorStudents.js'), {
    namedExports: {
      fetchAlleLmsStudenten: async () => STUDENTS,
      ruweTellingEnKoppels: async () => telling,
      koppelSom,
      personeelNamen: async () => new Map([['M1', 'Mentor Een'], ['M2', 'Mentor Twee']]),
      httpStatusVoor: () => 500,
    },
  });
  return import(url('api/leadpot-verleng-diff.js') + '?t=' + Math.random());
}

function nepRes() {
  const r = { _code: 200, _body: null, headers: {} };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  r.status = (c) => { r._code = c; return r; };
  r.json = (b) => { r._body = b; return r; };
  return r;
}

test('403 zonder recht', async () => {
  auth.toegestaan = false;
  const mod = await laad();
  const res = nepRes();
  await mod.default({ method: 'GET', query: {} }, res);
  assert.equal(res._code, 403);
  auth.toegestaan = true;
});

test('503 als de sessietelling niet leesbaar is', async () => {
  telling = { ruw: null, koppelLeden: new Map() };
  const mod = await laad();
  const res = nepRes();
  await mod.default({ method: 'GET', query: {} }, res);
  assert.equal(res._code, 503);
});

test('per mentor: aantal veranderd + min/max verschil + mentornaam', async () => {
  // A,B zijn een koppel; C is solo.
  telling = {
    ruw: new Map([['A', { afgerond: 1, noShow: 0 }], ['B', { afgerond: 2, noShow: 1 }], ['C', { afgerond: 0, noShow: 0 }]]),
    koppelLeden: new Map([['A', ['A', 'B']], ['B', ['A', 'B']]]),
  };
  const mod = await laad();
  const res = nepRes();
  await mod.default({ method: 'GET', query: {} }, res);
  assert.equal(res._code, 200);
  const b = res._body;
  // A: voor 2+1=3, na 2+(1+2)+(0+1)=6 -> +3. B: voor 0+2+1=3, na 0+3+1=4 -> +1. C: solo, +0.
  assert.equal(b.totaal_studenten, 3);
  assert.equal(b.totaal_veranderd, 2);
  assert.equal(b.mentoren.length, 1, 'alleen M1 heeft veranderingen');
  const m1 = b.mentoren[0];
  assert.equal(m1.mentor_naam, 'Mentor Een');
  assert.equal(m1.veranderd, 2);
  assert.equal(m1.totaal, 2);
  assert.equal(m1.min_verschil, 1);
  assert.equal(m1.max_verschil, 3);
});

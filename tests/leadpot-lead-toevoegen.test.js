// tests/leadpot-lead-toevoegen.test.js
//
// Fase B — handmatig een lead aan de eigen leadpot toevoegen. De DB-functie
// leadpot_mentor_lead_toevoegen en het 7-daagse provisioning-pad zijn gestubd;
// we toetsen de endpoint-logica: auth, toestemming, lege e-mail, dedup-antwoord
// en of de 7-daagse alleen voor een NIEUWE lead met de juiste crm_lead_id draait.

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
 * Laadt de handler met gestubde afhankelijkheden.
 * @param {{ uid?: string|null, rpc?: Function, provisioning?: Function }} opzet
 */
async function laad({ uid = 'MENTOR-1', rpc, provisioning } = {}) {
  const provCalls = [];
  mock.module(url('api/supabase.js'), {
    namedExports: {
      supabaseAdmin: {
        rpc: rpc || (async () => ({ data: { bestaat_al: false, lead_id: 'L1' }, error: null })),
      },
      supabase: {},
      createUserClient: () => ({}),
    },
  });
  mock.module(url('api/_lib/leadpot-scope.js'), {
    namedExports: { leadpotScope: async () => ({ uid, mentorScoped: true }) },
  });
  mock.module(url('api/_lib/dfo-lms-lab-account.js'), {
    namedExports: {
      zorgVoorLabAccount: provisioning || (async (p) => { provCalls.push(p); return { soort: 'nieuw' }; }),
    },
  });
  const mod = await import(url('api/leadpot-lead-toevoegen.js') + '?t=' + Math.random());
  return { handler: mod.default, provCalls };
}

const req = (body, method = 'POST') => ({ method, headers: { authorization: 'Bearer x' }, body });

test('zonder ingelogde mentor (geen uid) -> 401', async (t) => {
  t.after(() => mock.reset());
  const { handler } = await laad({ uid: null });
  const r = nepRes();
  await handler(req({ email: 'a@b.be', toestemming: true }), r);
  assert.equal(r._uit.code, 401);
});

test('verkeerde methode -> 405', async (t) => {
  t.after(() => mock.reset());
  const { handler } = await laad();
  const r = nepRes();
  await handler(req({}, 'GET'), r);
  assert.equal(r._uit.code, 405);
});

test('zonder toestemming -> 400, functie niet aangeroepen', async (t) => {
  t.after(() => mock.reset());
  let rpcAangeroepen = false;
  const { handler } = await laad({ rpc: async () => { rpcAangeroepen = true; return { data: {}, error: null }; } });
  const r = nepRes();
  await handler(req({ email: 'a@b.be', toestemming: false }), r);
  assert.equal(r._uit.code, 400);
  assert.equal(rpcAangeroepen, false);
});

test('lege e-mail: functie meldt email_verplicht -> 400', async (t) => {
  t.after(() => mock.reset());
  const { handler } = await laad({ rpc: async () => ({ data: { ok: false, reden: 'email_verplicht' }, error: null }) });
  const r = nepRes();
  await handler(req({ email: '  ', toestemming: true }), r);
  assert.equal(r._uit.code, 400);
});

test('nieuwe lead -> 200 bestaat_al:false met lead_id', async (t) => {
  t.after(() => mock.reset());
  const { handler, provCalls } = await laad({
    rpc: async (naam, args) => {
      assert.equal(naam, 'leadpot_mentor_lead_toevoegen');
      assert.equal(args.p_mentor_id, 'MENTOR-1'); // eigenaar = de mentor
      return { data: { bestaat_al: false, lead_id: 'L9' }, error: null };
    },
  });
  const r = nepRes();
  await handler(req({ voornaam: 'Sara', email: 'sara@b.be', toestemming: true }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.bestaat_al, false);
  assert.equal(r._uit.body.lead_id, 'L9');
  assert.equal(provCalls.length, 0); // geen 7-daagse gevraagd
});

test('bestaande lead -> 200 bestaat_al:true, geen provisioning ook met toegang', async (t) => {
  t.after(() => mock.reset());
  const { handler, provCalls } = await laad({
    rpc: async () => ({ data: { bestaat_al: true }, error: null }),
  });
  const r = nepRes();
  await handler(req({ email: 'bestaat@b.be', toestemming: true, toegang_7daagse: true }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.bestaat_al, true);
  assert.equal(provCalls.length, 0); // bestaande lead: niet opnieuw provisionen
});

test('nieuwe lead met toegang_7daagse -> provisioning met crm_lead_id', async (t) => {
  t.after(() => mock.reset());
  const { handler, provCalls } = await laad({
    rpc: async () => ({ data: { bestaat_al: false, lead_id: 'L42' }, error: null }),
  });
  const r = nepRes();
  await handler(req({ email: 'nieuw@b.be', voornaam: 'Tom', toestemming: true, toegang_7daagse: true }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(provCalls.length, 1);
  assert.equal(provCalls[0].crmLeadId, 'L42');
  assert.equal(provCalls[0].email, 'nieuw@b.be');
  assert.equal(r._uit.body.toegang.soort, 'nieuw');
});

test('provisioning faalt zacht -> lead staat er, toegang gemeld als mislukt', async (t) => {
  t.after(() => mock.reset());
  const { handler } = await laad({
    rpc: async () => ({ data: { bestaat_al: false, lead_id: 'L7' }, error: null }),
    provisioning: async () => { throw new Error('LMS onbereikbaar'); },
  });
  const r = nepRes();
  await handler(req({ email: 'x@b.be', toestemming: true, toegang_7daagse: true }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.bestaat_al, false);
  assert.equal(r._uit.body.toegang.fout, 'toegang_mislukt');
});

// tests/leadpot-deal-attributie.test.js
//
// sales-deal-create muteert geen lead en wordt NIET geweigerd voor mentoren,
// maar een mentor mag setter-attributie alleen afleiden uit zijn EIGEN bronlead.
// Bij een niet-eigen source_lead_id wordt de attributie-lookup overgeslagen
// (geen kruis-lead-lezing); de deal wordt wél gewoon vastgelegd.
//
// De nep-DB simuleert geen ilike-matching (no-op), dus we isoleren de GATE:
// één setter-afspraak + een klant zónder e-mail (zodat de klant-catch-all niets
// vindt). Dan toont setter_user_id op de deal precies of stap-2 wel/niet liep.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { maakNepDb } from './_nep-db.js';

const db = maakNepDb();
let rpcData = { is_leadpot_mentor_scope: true };
let authUser = { id: 'MENTOR' };

mock.module('../api/supabase.js', {
  namedExports: {
    createUserClient: () => ({ auth: { getUser: async () => ({ data: { user: authUser }, error: null }) } }),
    supabase: { auth: { getUser: async () => ({ data: { user: authUser }, error: null }) } },
    supabaseAdmin: {
      from: (t) => db.client.from(t),
      rpc: async (naam) => ({ data: Object.prototype.hasOwnProperty.call(rpcData, naam) ? rpcData[naam] : null, error: null }),
    },
  },
});
mock.module('../api/_lib/requirePermission.js', { namedExports: { requirePermission: async () => true } });

const salesDealCreate = (await import('../api/sales-deal-create.js')).default;

function fakeRes() {
  const r = { _status: 0, _json: null, headers: {} };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  r.status = (c) => { r._status = c; return r; };
  r.json = (b) => { r._json = b; return r; };
  r.send = (b) => { r._json = b; return r; };
  return r;
}

function zaai() {
  db.reset({
    leads: [
      { id: 'LEAD-EIGEN', eigenaar_id: 'MENTOR', email: 'eigen@x.nl', telefoon: null },
      { id: 'LEAD-ANDER', eigenaar_id: 'ANDER',  email: 'ander@x.nl', telefoon: null },
    ],
    follow_up_appointments: [
      { id: 'A1', lead_email: 'eigen@x.nl', lead_phone: null, setter_user_id: 'SETTER1', scheduled_at: '2026-01-01T00:00:00Z' },
    ],
    customers: [],
    deals: [],
    deal_line_items: [],
    company_entities: [],
  });
}

// Klant zonder e-mail/telefoon → de klant-catch-all (stap 3) vindt niets, dus
// de setter kan alléén uit stap 2 (de source_lead_id-lookup) komen.
function body(sourceLeadId) {
  return {
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: {
      customer_data: { first_name: 'K', last_name: 'Lant' },
      deal_data: { source_lead_id: sourceLeadId },
      products: [{ product_name: 'Cursus', price_per_unit: 100, quantity: 1, vat_percentage: 21 }],
      sync_to_tl: false,
    },
  };
}

function laatsteDealSetter() {
  const deals = db.rows('deals');
  return deals.length ? deals[deals.length - 1].setter_user_id : undefined;
}

test('mentor+sales + EIGEN bronlead → attributie loopt (setter gezet)', async () => {
  rpcData = { is_leadpot_mentor_scope: true }; authUser = { id: 'MENTOR' };
  zaai();
  const res = fakeRes();
  await salesDealCreate(body('LEAD-EIGEN'), res);
  assert.equal(res._status, 200);
  assert.equal(laatsteDealSetter(), 'SETTER1');
});

test('mentor+sales + NIET-eigen bronlead → lookup overgeslagen, deal toch vastgelegd (setter null)', async () => {
  rpcData = { is_leadpot_mentor_scope: true }; authUser = { id: 'MENTOR' };
  zaai();
  const res = fakeRes();
  await salesDealCreate(body('LEAD-ANDER'), res);
  assert.equal(res._status, 200, 'deal wordt wel aangemaakt');
  assert.ok(res._json.deal_id, 'deal_id aanwezig');
  assert.equal(laatsteDealSetter(), null, 'geen attributie uit andermans lead');
});

test('manager (geen scoping) + NIET-eigen bronlead → attributie loopt wel', async () => {
  rpcData = { is_leadpot_mentor_scope: false }; authUser = { id: 'MAXIM' };
  zaai();
  const res = fakeRes();
  await salesDealCreate(body('LEAD-ANDER'), res);
  assert.equal(res._status, 200);
  assert.equal(laatsteDealSetter(), 'SETTER1');
});

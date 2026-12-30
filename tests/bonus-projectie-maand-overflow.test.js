// tests/bonus-projectie-maand-overflow.test.js
//
// Regressietest voor de maand-overflow in de 43-maands projectie van
// computeBonusOverview (api/mentor-bonus-overview.js). De buckets werden
// gegenereerd met addMonths(now, i) via Date.setMonth. Op dag 29-31 vlak vóór
// een korte maand (bv. 29 dec + 2 mnd => 29 feb bestaat niet => 1 mrt) sloeg
// dat één maand-bucket over (februari ontbrak), met als gevolg een gat in de
// projectie en undefined-lookups in de frontend. Fix: maand-bucketing ankert
// op dag 1 (maandBasis), zodat addMonths nooit overflowt.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { maakNepDb } from './_nep-db.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = (p) => pathToFileURL(join(ROOT, p)).href;

const db = maakNepDb();
mock.module(url('api/supabase.js'), { namedExports: { supabaseAdmin: db.client, createUserClient: () => db.client } });
mock.module(url('api/_lib/requirePermission.js'), { namedExports: { requirePermission: async () => true } });
const { computeBonusOverview } = await import(url('api/mentor-bonus-overview.js'));

// Vaste klok op 29 dec: een dag-29 vlak vóór de korte maand februari. Precies
// het geval waar de oude addMonths(now, i) februari oversloeg. 09:00 UTC houdt
// lokaal en UTC op dezelfde maand in elke CI-tijdzone.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-29T09:00:00Z').getTime() });

const A = 'aaaaaaaa-0000-4000-8000-0000000000aa';
const K = '11111111-1111-4111-8111-111111111111';
const D = 'd1000000-0000-4000-8000-000000000001';
const EV = 'e0000000-0000-4000-8000-0000000000e1';

// 43 opeenvolgende maanden vanaf (deze maand - 6), berekend vanaf dag 1 zodat
// deze referentie zelf nooit de overflow-bug kan hebben.
function verwachteMaanden() {
  const now = new Date();
  const basis = new Date(now.getFullYear(), now.getMonth(), 1);
  const uit = [];
  for (let i = -6; i <= 36; i++) {
    const d = new Date(basis.getFullYear(), basis.getMonth() + i, 1);
    uit.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  return uit;
}

function assertGeenGaten(projection) {
  const maanden = projection.map((m) => m.month);
  assert.equal(maanden.length, 43, '43 buckets');
  assert.deepEqual(maanden, verwachteMaanden(), 'opeenvolgende maanden, geen overgeslagen maand');
  assert.ok(maanden.includes('2027-02'), 'februari 2027 staat in de buckets (werd vroeger overgeslagen)');
  assert.equal(new Set(maanden).size, 43, 'geen dubbele maand');
}

test('snelpad (geen bonussen): 43 opeenvolgende maand-buckets, februari niet overgeslagen', async () => {
  db.reset({});
  const out = await computeBonusOverview(A);
  assertGeenGaten(out.projection_12m);
});

test('hoofdpad (met bonus-entry): zelfde opeenvolgende buckets, geen gat', async () => {
  db.reset({
    events: [{ id: EV, title: 'Event', starts_at: '2026-01-10T09:00:00Z' }],
    customers: [{ id: K, first_name: 'Jan', last_name: 'P' }],
    deals: [{ id: D, customer_id: K }],
    subscriptions: [{ id: 's', deal_id: D, teamleader_subscription_id: 'tl', amount: 100, vat_percentage: 0, term_count: 1,
      billing_cycle: 'per_month', start_date: '2026-12-05', status: 'active' }],
    invoices: [{ id: 'f0', customer_id: K, deal_id: D, tl_subscription_id: 'tl', amount_total: 100, credited_amount: 0,
      due_date: '2026-12-05', amount_paid: 100, status: 'paid', paid_date: '2026-12-06' }],
    payments: [],
    mentor_payouts: [],
    mentor_payout_adjustments: [],
    mentor_ledger_entries: [{ id: 'p', mentor_user_id: A, event_id: EV, entry_type: 'bonus', customer_id: K, basis: 100,
      amount: 3, status: 'pending', parent_entry_id: null, source_quote_id: D, idempotency_key: 'k', created_at: '2026-01-10T00:00:00Z' }],
  });
  const out = await computeBonusOverview(A);
  assertGeenGaten(out.projection_12m);
});

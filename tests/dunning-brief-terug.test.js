import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../api/dunning-brief-terug.js';

const ID = '11111111-1111-4111-8111-111111111111';

function nepDb(brief, { updateRijen = 1 } = {}) {
  const log = { updates: [], inserts: [] };
  const db = {
    from(tabel) {
      const q = { tabel, filters: [] };
      return {
        select() { return this; },
        eq(k, v) { q.filters.push([k, v]); return this; },
        async maybeSingle() { return { data: brief, error: null }; },
        update(vals) {
          q.update = vals;
          const self = this;
          return {
            eq(k, v) { q.filters.push([k, v]); return this; },
            async select() { log.updates.push({ ...q }); return { data: Array.from({ length: updateRijen }, () => ({ id: ID })), error: null }; },
          };
        },
        async insert(rij) { log.inserts.push({ tabel, rij }); return { error: null }; },
      };
    },
  };
  return { db, log };
}

function res() {
  return { code: 0, body: null, setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
}

const basis = (db, extra = {}) => makeHandler({
  db, requirePermission: async () => true, gebruiker: async () => ({ id: 'u1', email: 'maxim@x' }),
  spiegelBrieven: async (ids) => ids.map((id) => ({ id, status: 'terug' })), ...extra,
});

test('verstuurde brief: velden leeg, voorwaardelijk op de oude sent_at, logboek met vorige stand, LMS volgt', async () => {
  const { db, log } = nepDb({ id: ID, customer_id: 'c1', sent_via: 'post', sent_at: '2026-12-01T10:00:00Z', sent_by_user_id: 'u0' });
  const r = res();
  await basis(db)({ method: 'POST', body: { brief_id: ID, reden: 'verkeerde klik' } }, r);
  assert.equal(r.code, 200);
  assert.deepEqual(log.updates[0].update, { sent_at: null, sent_via: null, sent_by_user_id: null });
  assert.deepEqual(log.updates[0].filters.slice(-2), [['id', ID], ['sent_at', '2026-12-01T10:00:00Z']]);
  const regel = log.inserts.find((i) => i.tabel === 'dunning_log').rij;
  assert.equal(regel.event_type, 'brief_terug_niet_verstuurd');
  assert.equal(regel.payload.vorige.sent_via, 'post');
  assert.equal(regel.payload.reden, 'verkeerde klik');
  assert.equal(r.body.lms.status, 'terug');
});

test('niet verstuurd: 400, niets gewijzigd', async () => {
  const { db, log } = nepDb({ id: ID, sent_at: null });
  const r = res();
  await basis(db)({ method: 'POST', body: { brief_id: ID } }, r);
  assert.equal(r.code, 400);
  assert.equal(r.body.code, 'NIET_VERSTUURD');
  assert.equal(log.updates.length, 0);
});

test('intussen gewijzigd: 409 en geen logboekregel', async () => {
  const { db, log } = nepDb({ id: ID, sent_at: '2026-12-01T10:00:00Z', sent_via: 'post' }, { updateRijen: 0 });
  const r = res();
  await basis(db)({ method: 'POST', body: { brief_id: ID } }, r);
  assert.equal(r.code, 409);
  assert.equal(log.inserts.length, 0);
});

test('zonder recht finance.incasso.manage: 403', async () => {
  const { db } = nepDb({ id: ID, sent_at: '2026-12-01T10:00:00Z' });
  const r = res();
  await basis(db, { requirePermission: async () => false })({ method: 'POST', body: { brief_id: ID } }, r);
  assert.equal(r.code, 403);
});

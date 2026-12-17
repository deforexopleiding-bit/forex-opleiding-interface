// tests/onboarding-gepland.test.js — geplande aanmelding (Maxim, 17 dec 2026):
// een onboarding (en dus de welkomstmail) pas op een latere dag.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  TABEL, isTeDoen, isVastgelopen, magOppakken, naMislukking, samenvatResultaat, voerUit, MAX_POGINGEN_CRON,
} from '../api/_lib/onboarding-gepland.js';

const lees = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const NU = new Date('2027-01-01T07:05:00Z');

// ── Een kleine nep-Supabase: één tabel, eq/in-filters, select/update ──────
function nepDb(rijen) {
  const tabel = rijen.map((r) => ({ ...r }));
  const updates = [];
  function bouw() {
    const f = []; let patch = null; let wilSelect = false;
    const pas = (r) => f.every(([k, v, op]) => (op === 'in' ? v.includes(r[k]) : r[k] === v));
    const q = {
      select() { wilSelect = true; return q; },
      update(p) { patch = p; return q; },
      eq(k, v) { f.push([k, v]); return q; },
      in(k, v) { f.push([k, v, 'in']); return q; },
      async maybeSingle() { return { data: tabel.find(pas) || null, error: null }; },
      then(res, rej) {
        let data = null;
        if (patch) {
          const geraakt = tabel.filter(pas);
          for (const r of geraakt) Object.assign(r, patch);
          updates.push({ patch, aantal: geraakt.length });
          data = wilSelect ? geraakt.map((r) => ({ id: r.id })) : null;
        } else data = tabel.filter(pas);
        return Promise.resolve({ data, error: null }).then(res, rej);
      },
    };
    return q;
  }
  return { tabel, updates, from(t) { assert.equal(t, TABEL); return bouw(); } };
}

const PLAN = {
  id: 'p1', customer_id: 'c1', traject_id: 't1', deal_id: 'd1', start_date: '2027-01-01',
  uitvoeren_op: '2027-01-01', status: 'gepland', pogingen: 0, aangemaakt_door: 'u1', gestart_op: null,
};

test('TE DOEN: pas op de dag zelf (Brussel), niet ervoor; vastgelopen bezig wordt opnieuw opgepakt', () => {
  assert.equal(isTeDoen(PLAN, '2026-12-31', NU), false, 'oudejaarsdag: nog niets');
  assert.equal(isTeDoen(PLAN, '2027-01-01', NU), true);
  assert.equal(isTeDoen(PLAN, '2027-01-02', NU), true, 'een dag te laat (cron lag stil) = alsnog');
  assert.equal(isTeDoen({ ...PLAN, status: 'uitgevoerd' }, '2027-01-01', NU), false);
  assert.equal(isTeDoen({ ...PLAN, status: 'mislukt' }, '2027-01-01', NU), false, 'mislukt = enkel met de knop');
  assert.equal(isTeDoen({ ...PLAN, status: 'geannuleerd' }, '2027-01-01', NU), false);
  const vers = { ...PLAN, status: 'bezig', pogingen: 1, gestart_op: '2027-01-01T07:00:00Z' };
  const oud = { ...PLAN, status: 'bezig', pogingen: 1, gestart_op: '2027-01-01T06:40:00Z' };
  assert.equal(isVastgelopen(vers, NU), false);
  assert.equal(isVastgelopen(oud, NU), true);
  assert.equal(isTeDoen(vers, '2027-01-01', NU), false, 'een lopende poging niet storen');
  assert.equal(isTeDoen(oud, '2027-01-01', NU), true);
  assert.equal(isTeDoen({ ...oud, pogingen: MAX_POGINGEN_CRON }, '2027-01-01', NU), false);
  assert.equal(magOppakken({ ...PLAN, status: 'mislukt' }, ['gepland', 'bezig'], NU), false);
  assert.equal(magOppakken({ ...PLAN, status: 'mislukt' }, ['gepland', 'mislukt', 'bezig'], NU), true);
});

test('NA EEN MISLUKKING: cron herkanst enkel een 5xx (max 3), nooit een 409; de knop zet altijd mislukt', () => {
  assert.equal(naMislukking({ status: 500, pogingen: 1, door: 'cron' }), 'gepland');
  assert.equal(naMislukking({ status: 502, pogingen: 2, door: 'cron' }), 'gepland');
  assert.equal(naMislukking({ status: 500, pogingen: 3, door: 'cron' }), 'mislukt');
  assert.equal(naMislukking({ status: 409, pogingen: 1, door: 'cron' }), 'mislukt', 'er loopt al een onboarding');
  assert.equal(naMislukking({ status: 400, pogingen: 1, door: 'cron' }), 'mislukt');
  assert.equal(naMislukking({ status: 500, pogingen: 1, door: 'u1' }), 'mislukt');
});

test('UITVOEREN: de gewone flow, met de startgrens overgeslagen en wachtend op de welkomstmail', async () => {
  const db = nepDb([PLAN]);
  const oproepen = [];
  const maak = async (a) => {
    oproepen.push(a);
    return { status: 200, json: { ok: true, onboarding: { id: 'ob9' }, dfo_lms: { ok: true, email: 'x' }, dfo_lms_uitnodiging: { ok: true }, invite: { sent: false, reason: 'no-template' } } };
  };
  const u = await voerUit(db, 'p1', { door: 'cron', maak, nu: NU });
  assert.equal(u.ok, true);
  assert.equal(oproepen.length, 1);
  assert.deepEqual(oproepen[0], {
    body: { customer_id: 'c1', traject_id: 't1', start_date: '2027-01-01', deal_id: 'd1', lms_provision: false },
    userId: 'u1', startGrensOverslaan: true, wachtOpAutomations: true,
  });
  const rij = db.tabel[0];
  assert.equal(rij.status, 'uitgevoerd');
  assert.equal(rij.onboarding_id, 'ob9');
  assert.equal(rij.pogingen, 1);
  assert.equal(rij.uitgevoerd_door, 'cron');
  assert.deepEqual(rij.resultaat, { onboarding_id: 'ob9', lms_student: 'ok', lms_uitnodiging: 'ok', whatsapp_invite: 'no-template' });
});

test('NOOIT DUBBEL: een tweede uitvoering vindt niets meer; een lopende claim wordt niet ingehaald', async () => {
  const db = nepDb([PLAN]);
  let n = 0;
  const maak = async () => { n++; return { status: 200, json: { onboarding: { id: 'ob9' } } }; };
  await voerUit(db, 'p1', { door: 'cron', maak, nu: NU });
  const tweede = await voerUit(db, 'p1', { door: 'u2', maak, vanStatussen: ['gepland', 'mislukt', 'bezig'], nu: NU });
  assert.equal(tweede.ok, false);
  assert.equal(tweede.code, 'AL_UITGEVOERD');
  assert.equal(n, 1, 'de flow (en dus de mail) draaide één keer');

  const db2 = nepDb([{ ...PLAN, status: 'bezig', pogingen: 1, gestart_op: '2027-01-01T07:00:00Z' }]);
  const r = await voerUit(db2, 'p1', { door: 'u2', maak, vanStatussen: ['gepland', 'mislukt', 'bezig'], nu: NU });
  assert.equal(r.code, 'AL_BEZIG');
  assert.equal(n, 1);
});

test('MISLUKT: fout bewaard, herkans bij een 5xx van de cron; een 409 blijft mislukt', async () => {
  const db = nepDb([PLAN]);
  const r = await voerUit(db, 'p1', { door: 'cron', maak: async () => ({ status: 500, json: { error: 'LMS weg' } }), nu: NU });
  assert.equal(r.ok, false);
  assert.equal(db.tabel[0].status, 'gepland');
  assert.equal(db.tabel[0].fout, 'LMS weg');
  assert.equal(db.tabel[0].pogingen, 1);

  const db2 = nepDb([PLAN]);
  await voerUit(db2, 'p1', { door: 'cron', maak: async () => ({ status: 409, json: { error: 'al een onboarding', code: 'onboarding_loopt', existing_id: 'obX' } }), nu: NU });
  assert.equal(db2.tabel[0].status, 'mislukt');
  assert.match(db2.tabel[0].fout, /onboarding_loopt/);
  assert.equal(db2.tabel[0].resultaat.existing_id, 'obX');

  const db3 = nepDb([PLAN]);
  await voerUit(db3, 'p1', { door: 'cron', maak: async () => { throw new Error('boem'); }, nu: NU });
  assert.equal(db3.tabel[0].status, 'gepland', 'een gegooide fout telt als 500');
});

test('samenvatResultaat bewaart enkel de stand, geen e-mail of naam', () => {
  const s = samenvatResultaat({ onboarding: { id: 'o' }, dfo_lms: { ok: true, email: 'geheim@x' }, dfo_lms_uitnodiging: null, invite: { sent: true } });
  assert.deepEqual(s, { onboarding_id: 'o', lms_student: 'ok', lms_uitnodiging: null, whatsapp_invite: 'verstuurd' });
  assert.equal(JSON.stringify(s).includes('geheim'), false);
});

test('BRON: één flow (maakOnboarding), cron + knop, recht onboarding.create, migratie alleen toevoegen', () => {
  const create = lees('api/onboarding-create.js');
  assert.match(create, /export async function maakOnboarding\(/);
  assert.match(create, /startGrensOverslaan \? null : assertStartDateNotTooEarly\(startDate\)/);
  assert.match(create, /if \(wachtOpAutomations\) await inschrijving;/);
  //  De knop Aanmelden gaat door dezelfde functie, met de grens.
  assert.match(create, /maakOnboarding\(\{ body: req\.body, userId: user\.id \}\)/);
  const lib = lees('api/_lib/onboarding-gepland.js');
  for (const verboden of ['mailer', 'onboarding-invite', 'dfo-lms-uitnodiging', 'meta-whatsapp', "from('onboardings')"]) {
    assert.equal(lib.includes(verboden), false, 'de planning zelf verstuurt of schrijft geen onboarding: ' + verboden);
  }
  const cron = lees('api/cron/onboarding-gepland.js');
  assert.match(cron, /maak: maakOnboarding/);
  assert.match(cron, /Bearer ' \+ secret/);
  const ep = lees('api/onboarding-gepland.js');
  assert.match(ep, /requirePermission\(req, 'onboarding\.create'\)/);
  const vercel = JSON.parse(lees('vercel.json'));
  assert.ok(vercel.crons.some((c) => c.path === '/api/cron/onboarding-gepland' && c.schedule === '5 7-17 * * *'));
  const mig = lees('docs/sql-migrations/2026-12-17-onboarding-gepland.sql');
  assert.match(mig, /create table if not exists public\.onboarding_geplande_aanmeldingen/);
  assert.match(mig, /check \(start_date >= uitvoeren_op\)/);
  assert.match(mig, /revoke all on public\.onboarding_geplande_aanmeldingen from anon, authenticated/);
  assert.equal(/^\s*(drop|delete\s+from|truncate|update)\b/im.test(mig.replace(/--[^\n]*/g, '')), false, 'enkel toevoegen');
  //  Het blok staat bovenaan Onboarding › Actief.
  assert.match(lees('modules/klanten-v2/views/onboarding-v2.js'), /window\.__onbGepland\.blok\(\)/);
  assert.match(lees('modules/klanten-v2/index.html'), /views\/onboarding-gepland-v2\.js\?v=1/);
});

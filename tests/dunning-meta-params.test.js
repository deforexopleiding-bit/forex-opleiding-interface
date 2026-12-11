// tests/dunning-meta-params.test.js
//
// De goedgekeurde Meta-mapping is leidend voor de parameters van de
// aanmaanmotor (10 dec 2026). Reproduceert de oktober-drift: de CRM-body van
// "Aanmaning dag 7" verloor de betaallink-zin → 4 parameters → Meta #132000.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bouwMetaParameters, leesBodyMapping, mappingSleutels, telUniekePlaceholders,
  benodigdeSleutels, previewTekst,
} from '../api/_lib/dunning-meta-params.js';
import {
  parseMaxPerTick, isRateLimitFout, restVanRonde, sentEventVoor, DEFAULT_MAX_PER_TICK,
} from '../api/_lib/dunning-tick-spreiding.js';

// Fictieve klant + factuur.
const customer = { id: 'c1', first_name: 'Linda', last_name: 'Test', email: 'x@example.invalid' };
const invoice = {
  id: 'i1', invoice_number: '2026 / 9999', amount_total: 160, amount_paid: 0,
  due_date: '2026-12-01', issue_date: '2026-11-24',
  payment_url: 'https://pay.example.invalid/abc',
};
const context = { customer, invoice, openInvoices: [invoice] };

// De CRM-body zoals die in productie stond (4 variabelen, zonder link).
const DRIFT_BODY =
  'Hoi {{klant.voornaam}},\n\nMisschien had je het gemist: factuur {{factuur.nummer}} van EUR {{factuur.bedrag}} '
  + 'staat nog open. De vervaldatum was {{factuur.vervaldatum}}.\n\nMet vriendelijke groeten,\n\nTeam';

// De goedgekeurde Meta-template (aanmaning_dag7) — 5 plekken + mapping.
const META_DAG7 = {
  name: 'aanmaning_dag7', language: 'nl', status: 'APPROVED',
  body_text: 'Hoi {{klant.voornaam}},\n\nMisschien had je het gemist: factuur {{factuur.nummer}} van EUR {{factuur.bedrag}} '
    + 'staat nog open. De vervaldatum was {{factuur.vervaldatum}}.\n\nHier is ook direct een link om de factuur te betalen '
    + '{{factuur.betaal_link}}\n\nMet vriendelijke groeten,\n\nTeam De Forex Opleiding',
  meta_param_mapping: { body: {
    1: 'klant.voornaam', 2: 'factuur.nummer', 3: 'factuur.bedrag', 4: 'factuur.vervaldatum', 5: 'factuur.betaal_link',
  } },
};

test('mapping leidend: gedrifte CRM-body (4) → toch 5 parameters, link op plek 5', () => {
  const r = bouwMetaParameters({ metaRij: META_DAG7, dunningBody: DRIFT_BODY, variablesUsed: {}, context });
  assert.equal(r.fout, null);
  assert.equal(r.bron, 'meta_mapping');
  assert.equal(r.variables.length, 5);
  assert.deepEqual(r.variables, ['Linda', '2026 / 9999', '160,00', '01-12-2026', 'https://pay.example.invalid/abc']);
  assert.deepEqual(r.keys.slice(-1), ['factuur.betaal_link']);
});

test('mapping met 4 terwijl de Meta-tekst 5 plekken heeft → fout, niets naar Meta', () => {
  const kapot = { ...META_DAG7, meta_param_mapping: { body: { 1: 'klant.voornaam', 2: 'factuur.nummer', 3: 'factuur.bedrag', 4: 'factuur.vervaldatum' } } };
  const r = bouwMetaParameters({ metaRij: kapot, dunningBody: DRIFT_BODY, variablesUsed: {}, context });
  assert.equal(r.fout.code, 'param_mismatch');
  assert.equal(r.variables.length, 0);
});

test('mapping met gat in de posities → fout', () => {
  assert.match(mappingSleutels({ 1: 'a.b', 3: 'c.d' }).fout, /aaneensluitend/);
  assert.match(mappingSleutels({ 1: 'a.b', 2: '' }).fout, /positie 2/);
  assert.equal(mappingSleutels({ 2: 'x.y', 1: 'a.b' }).keys.join(), 'a.b,x.y');
});

test('zonder mapping: body-scan, maar mismatch met de Meta-tekst → fout (geen #132000 meer)', () => {
  const zonder = { ...META_DAG7, meta_param_mapping: null };
  const r = bouwMetaParameters({ metaRij: zonder, dunningBody: DRIFT_BODY, variablesUsed: {}, context });
  assert.equal(r.bron, 'body_scan');
  assert.equal(r.fout.code, 'param_mismatch');
});

test('zonder Meta-rij: oud gedrag (body-scan), geen fout', () => {
  const r = bouwMetaParameters({ metaRij: null, dunningBody: DRIFT_BODY,
    variablesUsed: { 'klant.voornaam': 'Linda', 'factuur.nummer': 'n', 'factuur.bedrag': 'b', 'factuur.vervaldatum': 'v' }, context });
  assert.equal(r.fout, null);
  assert.equal(r.variables.length, 4);
});

test('benodigdeSleutels ziet de link in de mapping, ook als de CRM-body hem mist', () => {
  assert.ok(benodigdeSleutels(META_DAG7, DRIFT_BODY).has('factuur.betaal_link'));
  assert.ok(!benodigdeSleutels(null, DRIFT_BODY).has('factuur.betaal_link'));
});

test('previewTekst = de goedgekeurde Meta-tekst ingevuld (wat de klant ziet)', () => {
  const t = previewTekst({ metaRij: META_DAG7, context, terugval: 'x' });
  assert.ok(t.includes('Hoi Linda,'));
  assert.ok(t.includes('te betalen https://pay.example.invalid/abc'));
  assert.equal(/\{\{/.test(t), false);
  assert.equal(previewTekst({ metaRij: null, context, terugval: 'terug' }), 'terug');
});

test('telUniekePlaceholders telt named en positioneel', () => {
  assert.equal(telUniekePlaceholders(META_DAG7.body_text), 5);
  assert.equal(telUniekePlaceholders('{{1}} en {{2}} en {{1}}'), 2);
  assert.equal(leesBodyMapping({ meta_param_mapping: { body: {} } }), null);
});

test('tick-plafond: defaults en onzinwaarden', () => {
  const p = (v) => { const { whatsapp, email } = parseMaxPerTick(v); return { whatsapp, email }; };
  assert.deepEqual(p(null), { ...DEFAULT_MAX_PER_TICK });
  assert.deepEqual(p({ whatsapp: 5, email: 'x' }), { whatsapp: 5, email: DEFAULT_MAX_PER_TICK.email });
  assert.deepEqual(p({ whatsapp: -1, email: 0 }), { whatsapp: DEFAULT_MAX_PER_TICK.whatsapp, email: 0 });
});

test('429-herkenning', () => {
  assert.equal(isRateLimitFout({ log_payload: { http_status: 429 } }), true);
  assert.equal(isRateLimitFout({ log_payload: { meta_code: 131056 } }), true);
  assert.equal(isRateLimitFout({ log_payload: { meta_code: 132000, http_status: 400 } }), false);
  assert.equal(isRateLimitFout(null), false);
});

test('restVanRonde: na de WhatsApp volgt de e-mail van dezelfde ronde, niet de volgende ronde', () => {
  const steps = [
    { id: 's0', step_order: 0, step_type: 'whatsapp' },
    { id: 's1', step_order: 1, step_type: 'email' },
    { id: 's2', step_order: 2, step_type: 'wait' },
    { id: 's3', step_order: 3, step_type: 'whatsapp' },
  ];
  assert.deepEqual(restVanRonde(steps, steps[0]).map((s) => s.id), ['s1']);
  assert.deepEqual(restVanRonde(steps, steps[1]), []);
  // Twee WhatsApps na elkaar: de tweede hoort niet bij "de rest".
  const dubbel = [{ id: 'a', step_order: 0, step_type: 'whatsapp' }, { id: 'b', step_order: 1, step_type: 'whatsapp' }];
  assert.deepEqual(restVanRonde(dubbel, dubbel[0]), []);
  assert.equal(sentEventVoor('email'), 'email_sent');
  assert.equal(sentEventVoor('wait'), null);
});

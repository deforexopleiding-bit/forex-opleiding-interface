// tests/dunning-duwtje.test.js — regels van het vriendelijk duwtje (fictieve data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selecteerKandidaten, parseInstellingen, dagenTerug, DUWTJE_TEMPLATE, DEFAULT_INSTELLINGEN, kandidaatRegel,
} from '../api/_lib/dunning-duwtje.js';
import { buildComponents } from '../api/_lib/wa-template-components.js';
import { bouwMetaParameters, telUniekePlaceholders } from '../api/_lib/dunning-meta-params.js';

const VANDAAG = '2026-12-10';
let n = 0;
const fac = (over = {}) => ({
  id: 'i' + (++n), customer_id: over.customer_id || 'c' + n, status: 'open',
  amount_total: 250, amount_paid: 0, credited_amount: 0,
  issue_date: '2026-12-01', due_date: '2026-12-15', invoice_number: '2026 / ' + n,
  is_test: false, customers: { is_test: false, archived_at: null, anonymized_at: null, ...(over.customers || {}) },
  ...over,
});

const kies = (facturen, extra = {}) => selecteerKandidaten({ facturen, vandaagIso: VANDAAG, naDagen: 7, ...extra });

test('basis: 9 dagen oud, vervalt over 5 dagen, open → kandidaat', () => {
  const r = kies([fac()]);
  assert.equal(r.kandidaten.length, 1);
});

test('factuurdatum precies 7 dagen geleden telt mee, 6 dagen niet', () => {
  assert.equal(dagenTerug(VANDAAG, 7), '2026-12-03');
  assert.equal(kies([fac({ issue_date: '2026-12-03' })]).kandidaten.length, 1);
  assert.equal(kies([fac({ issue_date: '2026-12-04' })]).overgeslagen.te_recent, 1);
});

test('vervaldatum vandaag = nog niet vervallen; gisteren = vervallen', () => {
  assert.equal(kies([fac({ due_date: VANDAAG })]).kandidaten.length, 1);
  assert.equal(kies([fac({ due_date: '2026-12-09' })]).overgeslagen.vervallen, 1);
});

test('gecrediteerd, betaald, niet open, test, gearchiveerd → nooit', () => {
  const r = kies([
    fac({ credited_amount: 10 }),
    fac({ amount_paid: 250 }),
    fac({ status: 'paid' }),
    fac({ is_test: true }),
    fac({ customers: { is_test: true } }),
    fac({ customers: { archived_at: '2026-01-01' } }),
    fac({ due_date: null }),
  ]);
  assert.equal(r.kandidaten.length, 0);
  assert.deepEqual(r.overgeslagen, {
    gecrediteerd: 1, betaald: 1, niet_open: 1, testklant: 2, klant_gearchiveerd: 1, geen_vervaldatum: 1,
  });
});

test('al geduwd (max 1 per factuur) en klant-uitsluitingen', () => {
  const a = fac(); const b = fac(); const c = fac();
  const r = kies([a, b, c], {
    alGeduwd: new Set([a.id]),
    klantUitsluiting: new Map([[b.customer_id, 'lopende_aanmaanrun'], [c.customer_id, 'gesprek_gepauzeerd']]),
  });
  assert.equal(r.kandidaten.length, 0);
  assert.deepEqual(r.overgeslagen, { al_geduwd: 1, lopende_aanmaanrun: 1, gesprek_gepauzeerd: 1 });
});

test('klant met een vervallen factuur krijgt geen duwtje voor zijn andere factuur', () => {
  const r = kies([fac({ customer_id: 'k1', due_date: '2026-11-30' }), fac({ customer_id: 'k1' })]);
  assert.equal(r.kandidaten.length, 0);
  assert.equal(r.overgeslagen.klant_heeft_vervallen_factuur, 1);
  assert.equal(r.overgeslagen.vervallen, 1);
});

test('per klant 1 per dag (oudste eerst) + vandaag al WhatsApp → morgen', () => {
  const oud = fac({ customer_id: 'k2', issue_date: '2026-11-20' });
  const nieuw = fac({ customer_id: 'k2', issue_date: '2026-12-02' });
  const r = kies([nieuw, oud]);
  assert.deepEqual(r.kandidaten.map((x) => x.id), [oud.id]);
  assert.equal(r.overgeslagen.een_per_klant_per_dag, 1);
  const r2 = kies([fac({ customer_id: 'k3' })], { vandaagAlBericht: new Set(['k3']) });
  assert.equal(r2.overgeslagen.vandaag_al_whatsapp, 1);
});

test('max per ronde: rest in de wachtrij', () => {
  const r = kies([fac(), fac(), fac()], { max: 2 });
  assert.equal(r.kandidaten.length, 2);
  assert.equal(r.wachtrij.length, 1);
});

test('instellingen: standaard uit, onzin → default', () => {
  assert.equal(parseInstellingen(null).aan, false);
  assert.equal(parseInstellingen({ aan: 'ja' }).aan, false);
  assert.equal(parseInstellingen({ aan: true, max_per_tick: 999 }).max_per_tick, DEFAULT_INSTELLINGEN.max_per_tick);
  assert.equal(parseInstellingen({}).template_naam, 'betaalherinnering_vriendelijk_v1');
});

test('template: geen persoonsnaam als ondertekening, 5 variabelen, mapping = indienscherm', () => {
  assert.ok(!/Joost|Seppe|Maxim|Dave|Jeffrey/.test(DUWTJE_TEMPLATE.body_text));
  assert.match(DUWTJE_TEMPLATE.body_text, /Team De Forex Opleiding$/);
  assert.match(DUWTJE_TEMPLATE.body_text, /vervalt op \{\{factuur\.vervaldatum\}\}/);
  assert.equal(telUniekePlaceholders(DUWTJE_TEMPLATE.body_text), 5);
  const { meta_param_mapping } = buildComponents({ ...DUWTJE_TEMPLATE, header_type: 'NONE' });
  assert.deepEqual(meta_param_mapping.body, Object.fromEntries(Object.entries(DUWTJE_TEMPLATE.mapping).map(([k, v]) => [String(k), v])));
});

test('parameters voor een echte factuur: open bedrag, toekomstige vervaldatum, betaallink', () => {
  const inv = fac({ amount_paid: 50, payment_url: 'https://pay.example.invalid/x' });
  const metaRij = { body_text: DUWTJE_TEMPLATE.body_text, meta_param_mapping: { body: DUWTJE_TEMPLATE.mapping } };
  const r = bouwMetaParameters({ metaRij, dunningBody: '', variablesUsed: {}, context: { customer: { first_name: 'Linda' }, invoice: inv, openInvoices: [inv] } });
  assert.equal(r.fout, null);
  assert.deepEqual(r.variables.slice(1), [inv.invoice_number, 'EUR 200,00', '15-12-2026', 'https://pay.example.invalid/x']);
  assert.equal(kandidaatRegel(inv).open, 200);
});

// tests/incasso-klaarmaken.test.js — "Maak klaar voor incasso" (22 dec 2026).
//
// WAT HIER STIL KAN BREKEN
//   1. Een abonnement van een incasso-regeling wordt gestopt.
//   2. Een dubbele conceptfactuur (twee klikken, of een onbekend antwoord).
//   3. Een klant die binnen 14 dagen herriep gaat zonder menselijke blik door.
//   4. Een minderjarige of iemand zonder geboortedatum gaat door.
//   5. De factuur klopt niet op de cent, of het al betaalde zit erin.
//   6. Een administratiemedewerker crediteert.
//   7. Een vinkje staat groen terwijl het CRM iets anders zegt.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { maakNepDb } from './_nep-db.js';
import { bouwPlan, bundelFactuur, eigenTekst, factuurRegels, landVan, regelingSamenvatting, stappenStand, teStoppenAbonnementen, zoekBezwaren } from '../api/_lib/incasso-klaarmaken.js';
import { voerIncassoActieUit } from '../api/_lib/incasso-traject-server.js';
import { zetStatus } from '../api/_lib/klant-incassostatus.js';
import { samenvattingPdf } from '../api/_lib/incasso-dossier-bureau.js';

const K = '11111111-1111-4111-8111-111111111111';
const NU = new Date('2026-12-22T10:00:00Z');
const ADMIN = { email: 'm@x', naam: 'Maxim', rollen: ['admin'] };
const SEPPE = { email: 's@x', naam: 'Seppe', rollen: ['administratie'] };

function opzet({ klant = {}, subs, facturen, mails = [], traject = {} } = {}) {
  const db = maakNepDb();
  db.tables = {
    customers: [{ id: K, first_name: 'Proef', last_name: 'Klant', email: 'proef@x', date_of_birth: '1990-01-01', address_street: 'Straat', address_postal: '9000', address_city: 'Gent', is_company: false, ...klant }],
    deals: [{ id: 'd1', customer_id: K, total_amount: 7200, tl_quotation_status: 'accepted', tl_quotation_accepted_at: '2026-08-01T10:00:00Z', sale_type: 'domestic', tl_department_id: 'afd' }],
    deal_line_items: [{ deal_id: 'd1', quantity: 1, unit_price: 7200, vat_percentage: 21, price_includes_vat: true }],
    subscriptions: subs ?? [{ id: 's1', deal_id: 'd1', status: 'active', soort: 'origineel', teamleader_subscription_id: 'tl-s1' }],
    invoices: facturen ?? [
      { id: 'i1', customer_id: K, invoice_number: '2026 / 1', status: 'paid', amount_total: 400, amount_paid: 400, credited_amount: 0, tl_invoice_id: 'a', tl_department_id: 'afd' },
      { id: 'i2', customer_id: K, invoice_number: '2026 / 2', status: 'open', amount_total: 400, amount_paid: 0, credited_amount: 0, tl_invoice_id: 'b', tl_department_id: 'afd' },
      { id: 'i3', customer_id: K, invoice_number: '2026 / 3', status: 'overdue', amount_total: 400, amount_paid: 0, credited_amount: 0, tl_invoice_id: 'c', tl_department_id: 'afd' },
    ],
    email_messages: [{ id: 'm0', mailbox: 'administratie', from_address: 'iemand@y', date_received: '2026-12-22T08:00:00Z' }, ...mails],
    whatsapp_conversations: [], whatsapp_messages: [], audit_log: [], onboardings: [],
    profiles: [{ id: 'p', email: 'm@x' }],
    mentor_commissie_incasso: [{ id: 'st', customer_id: K, deal_id: null, status: 'bij_incasso', sinds: '2026-12-22', reden: 'Doorgezet naar incasso', opgeheven_op: null }],
    incasso_trajecten: [{ id: 't1', customer_id: K, checklist: {}, logboek: [], gesloten_op: null, bijgewerkt_op: '2026-12-22T09:00:00Z', ...traject }],
  };
  const log = [];
  const deps = {
    crm: db.client, zetStatus, nu: NU,
    tlStop: async (id) => { log.push(`stop:${id}`); },
    crediteer: async (id) => { log.push(`credit:${id}`); Object.assign(db.tables.invoices.find((f) => f.id === id), { status: 'credited', credited_amount: 400 }); return { tl_credit_note_id: 'cn' }; },
    maakFactuur: async (x) => {
      log.push(`factuur:${x.action}`); deps.laatste = x;
      db.tables.invoices.push({ id: 'nieuw', customer_id: K, invoice_number: 'CONCEPT-1', status: 'concept', amount_total: 6800, amount_paid: 0, credited_amount: 0, tl_invoice_id: 'n' });
      return { invoice_id: 'nieuw', tl_invoice_id: 'n' };
    },
    bureauVoorLand: async () => 'b-be',
  };
  const doe = (actie, meer = {}, actor = ADMIN) => voerIncassoActieUit(deps, { actie, actor, customer_id: K, ...meer });
  return { db, deps, log, doe };
}

test('de hele weg: stoppen, crediteren, één concept voor offerte min betaald; niets geboekt', async () => {
  const { db, deps, log, doe } = opzet();
  const plan = await doe('klaar_plan');
  assert.equal(plan.body.data.geld.te_vorderen, 6800);
  assert.deepEqual(log, [], 'het plan schrijft niets');
  for (const stap of ['abonnementen', 'crediteren', 'factuur']) assert.equal((await doe('klaar_stap', { stap })).status, 200, stap);
  assert.deepEqual(log, ['stop:tl-s1', 'credit:i2', 'credit:i3', 'factuur:draft']);
  const som = deps.laatste.lines.reduce((s, l) => s + Math.round(l.unit_price_excl * (100 + l.vat_percentage)) , 0);
  assert.equal(som, 680000);
  const t = db.tables.incasso_trajecten[0];
  assert.equal(t.checklist.restfactuur.invoice_id, 'nieuw');
  assert.equal(t.checklist.restfactuur_claim, undefined);
  assert.equal(t.bureau_id, 'b-be');
  assert.equal(db.tables.subscriptions[0].status, 'cancelled');
});

test('nog eens klikken maakt geen tweede factuur', async () => {
  const { log, doe } = opzet();
  for (const stap of ['abonnementen', 'crediteren', 'factuur', 'factuur']) await doe('klaar_stap', { stap });
  assert.equal(log.filter((x) => x.startsWith('factuur')).length, 1);
});

test('Teamleader antwoordt niet: de claim blijft staan en een nieuwe poging maakt niets', async () => {
  const { deps, doe } = opzet({ subs: [], facturen: [] });
  let n = 0;
  deps.maakFactuur = async () => { n += 1; throw Object.assign(new Error('time-out'), { stage: 'draft_network' }); };
  assert.equal((await doe('klaar_stap', { stap: 'factuur' })).status, 502);
  assert.equal((await doe('klaar_stap', { stap: 'factuur' })).status, 409);
  assert.equal(n, 1);
});

test('geweigerd door Teamleader: de claim gaat los, opnieuw proberen kan', async () => {
  const { deps, db, doe } = opzet({ subs: [], facturen: [] });
  deps.maakFactuur = async () => { throw Object.assign(new Error('HTTP 400'), { stage: 'draft' }); };
  await doe('klaar_stap', { stap: 'factuur' });
  assert.equal(db.tables.incasso_trajecten[0].checklist.restfactuur_claim, undefined);
});

test('de volgorde ligt vast: geen crediteren of factuur zolang er een abonnement loopt', async () => {
  const { log, doe } = opzet();
  assert.equal((await doe('klaar_stap', { stap: 'crediteren' })).body.code, 'volgorde');
  assert.equal((await doe('klaar_stap', { stap: 'factuur' })).body.code, 'volgorde');
  assert.deepEqual(log, []);
});

test('een incasso-regeling wordt nooit gestopt en houdt het klaarmaken tegen', async () => {
  const subs = [{ id: 'r', deal_id: 'd1', status: 'active', soort: 'incasso_regeling', teamleader_subscription_id: 'tl-r' }];
  assert.deepEqual(teStoppenAbonnementen(subs), []);
  const { log, doe } = opzet({ subs });
  assert.equal((await doe('klaar_stap', { stap: 'abonnementen' })).status, 422);
  assert.deepEqual(log, []);
  assert.equal(stappenStand({ subs }).items.abonnement_gestopt.stand, 'klaar', 'telt niet als "loopt nog"');
});

test('herroepen binnen 14 dagen: enkel verder met een geschreven reden, en die blijft bewaard', async () => {
  const mails = [{ id: 'm1', from_address: 'proef@x', customer_id: K, subject: 'Herroeping', date_received: '2026-08-05T10:00:00Z', body_text: 'Ik maak gebruik van mijn herroepingsrecht.' }];
  const { db, log, doe } = opzet({ mails });
  assert.equal((await doe('klaar_stap', { stap: 'abonnementen' })).body.code, 'herroeping');
  assert.equal((await doe('klaar_stap', { stap: 'abonnementen', bezwaar_bekeken: 'ok' })).body.code, 'herroeping');
  assert.deepEqual(log, []);
  assert.equal((await doe('klaar_stap', { stap: 'abonnementen', bezwaar_bekeken: 'Nagekeken met de jurist, mag door' })).status, 200);
  assert.match(db.tables.incasso_trajecten[0].checklist.klaarmaken.bezwaar_bekeken, /jurist/);
});

test('bezwaren: enkel de eigen tekst van de klant telt, niet onze geciteerde aanmaning', () => {
  assert.equal(eigenTekst('Ik betaal morgen\n\nVan: De Forex Opleiding\nannuleren'), 'Ik betaal morgen');
  assert.equal(zoekBezwaren([{ op: '2026-08-03', tekst: 'Betaald!\nOp vr 1 aug 2026 om 08:00 schreef DFO:\n> u kan herroepen' }], '2026-08-01').herroeping, null);
  const laat = zoekBezwaren([{ op: '2026-09-20', tekst: 'ik wil annuleren' }], '2026-08-01');
  assert.equal(laat.herroeping, null); assert.ok(laat.betwisting);
});

test('blokkades: minderjarig, geen geboortedatum, deels betaald', async () => {
  for (const [klant, code] of [[{ date_of_birth: '2010-01-01' }, 'minderjarig'], [{ date_of_birth: null }, 'geboortedatum']]) {
    const p = await opzet({ klant }).doe('klaar_plan');
    assert.ok(p.body.data.blokkades.some((b) => b.code === code), code);
  }
  const p = await opzet({ facturen: [{ id: 'x', customer_id: K, invoice_number: '2026 / 9', status: 'partially_paid', amount_total: 400, amount_paid: 100, credited_amount: 0, tl_invoice_id: 'z' }] }).doe('klaar_plan');
  assert.ok(p.body.data.blokkades.some((b) => b.code === 'deels_betaald'));
});

test('rechten: Seppe ziet het plan maar kan niets uitvoeren', async () => {
  const { log, doe } = opzet();
  assert.equal((await doe('klaar_plan', {}, SEPPE)).status, 200);
  assert.equal((await doe('klaar_stap', { stap: 'abonnementen' }, SEPPE)).status, 403);
  assert.deepEqual(log, []);
});

test('één factuur voor het volledige bedrag blijft staan; een bedrijf krijgt geen automatische factuur', () => {
  const facturen = [{ id: 'v', invoice_number: '2026 / 2069', status: 'open', amount_total: 7199.99, amount_paid: 0, credited_amount: 0, tl_invoice_id: 'q' }];
  assert.equal(bundelFactuur({ facturen, rest: 7200 }).id, 'v');
  const deals = [{ id: 'd', total_amount: 7200, tl_quotation_status: 'accepted' }];
  assert.deepEqual(bouwPlan({ klant: {}, fase: 'doorgezet', deals, facturen }).crediteren, []);
  assert.equal(bouwPlan({ klant: { is_company: true }, fase: 'doorgezet', deals }).factuur.soort, 'handmatig');
});

test('de vinkjes volgen het CRM: concept en gecrediteerd zijn geen groen vinkje', () => {
  const f = (over) => [{ id: 'b', invoice_number: '2026 / 2132', status: 'open', amount_total: 7200, amount_paid: 0, credited_amount: 0, ...over }];
  const reden = 'Overgedragen, overzicht 19/10/2026 (factuur 2026/2132)';
  assert.equal(stappenStand({ facturen: f(), statusReden: reden }).items.restfactuur.stand, 'klaar');
  assert.equal(stappenStand({ facturen: f({ status: 'credited', credited_amount: 7200 }), statusReden: reden, checklist: { restfactuur: { op: 'x' } } }).items.restfactuur.stand, 'let_op');
  const concept = stappenStand({ facturen: f({ status: 'concept' }), checklist: { restfactuur: { invoice_id: 'b' } }, bureauId: 'x' });
  assert.equal(concept.items.restfactuur.stand, 'let_op'); assert.equal(concept.dossierMag, false);
});

test('factuurregels komen altijd op de cent uit; land uit de postcode', () => {
  for (const b of [12000, 7199.99, 6800, 3703.01, 2540, 840, 99.99]) assert.equal(factuurRegels(b).totaal, b);
  assert.equal(landVan({ address_postal: '9160', address_country: 'NL' }), 'BE');
  assert.equal(landVan({ address_postal: '6413 LZ' }), 'NL');
});

test('regeling: termijnen, te laat en het verschil met de vordering', () => {
  const k = { abonnementen: [{ term_count: 15 }], totaal: { verwacht: 6000, ontvangen: 400, achterstand: 400 }, maanden: [
    { maand: '2026-11', stand: 'betaald', open: 0, gepland: 0, facturen: [{ nummer: 'a', open: 0, betaald: 400, due_date: '2026-11-20' }] },
    { maand: '2026-12', stand: 'achterstand', open: 400, gepland: 0, facturen: [{ nummer: 'b', open: 400, betaald: 0, due_date: '2026-12-20' }] },
    { maand: '2027-01', stand: 'gepland', open: 0, gepland: 400, facturen: [] }] };
  const s = regelingSamenvatting(k, { vandaag: '2026-12-22', bureauBedrag: 6800 });
  assert.equal(s.termijn_bedrag, 400); assert.equal(s.betaald_termijnen, 1); assert.equal(s.te_laat.length, 1);
  assert.equal(s.nog_te_ontvangen, 5600); assert.equal(s.volgende.maand, '2027-01'); assert.equal(s.verschil_met_vordering, 800);
});

test('het dossier is een geldige PDF en zegt wat ontbreekt', async () => {
  const b = await samenvattingPdf({ naam: 'Proef Klant', klant: { address_postal: '9000' }, vandaag: '2026-12-22', ontbreekt: ['factuur'], geld: { offerte: 7200, openstaand: 7200 }, betaald: 0, facturen: [], factuur: null, brieven: [], gebruik: { gelezen: true, account: true, logins: [], akkoorden: [], sessies: [], lessen_geopend: 0, lessen_afgerond: 0 }, getekendOp: '2026-08-01', herroeping: null, betwisting: null, berichtenGelezen: true, mailTot: '2026-12-22' });
  assert.ok((await PDFDocument.load(b)).getPageCount() >= 1);
});

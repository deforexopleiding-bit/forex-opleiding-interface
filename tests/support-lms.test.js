// tests/support-lms.test.js
//
// "Vraag het ons" in de 7-daagse omgeving (LMS) → de supportmodule.
//   - zonder LMS-sessie 401, zonder lab-lead 403, LMS weg 503;
//   - een vraag wordt een gewoon gesprek dat meteen op ons wacht (geen bot);
//   - een volgende vraag komt in hetzelfde gesprek, na afronden in een nieuw;
//   - niemand ziet het gesprek van een ander, ook niet via een nagemaakt
//     e-mailadres of een nagemaakte bron_url in de widget;
//   - meta (intern) gaat niet naar buiten.

import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { maakFakeDb } from './lab-fake-db.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = (p) => pathToFileURL(join(ROOT, p)).href;

let crm; let lms; let mails; let limiet;
const doorsturen = (get) => new Proxy({}, { get: (_t, k) => { const o = get(); const v = o[k]; return typeof v === 'function' ? v.bind(o) : v; } });
mock.module(url('api/supabase.js'), { namedExports: { supabaseAdmin: doorsturen(() => crm) } });
mock.module(url('api/_lib/dfo-lms-db.js'), { namedExports: { getDfoLmsClient: () => lms, isUniqueViolation: () => false } });
mock.module(url('api/_lib/rate-limit.js'), { namedExports: { checkRateLimit: async () => ({ limited: limiet }) } });
mock.module(url('api/_lib/send-email-core.js'), { namedExports: { sendEmailViaSmtp: async (m) => { mails.push(m); return { ok: true }; } } });

const { default: handler, tekstVoorTeam } = await import(url('api/support-lms.js'));
const { bouwTeamMail } = await import(url('api/_lib/support-alarm.js'));

const LEAD = { id: 'll-1', auth_id: 'auth-1', email: 'lien@voorbeeld.be', voornaam: 'Lien', achternaam: 'Peeters', telefoon: '+32470000000', product: '7-daagse' };

beforeEach(() => {
  crm = maakFakeDb({ support_gesprekken: [], support_berichten: [], app_settings: [] });
  lms = maakFakeDb({
    'auth.users': [{ id: 'auth-1', email: LEAD.email, token: 'lien' }, { id: 'auth-2', email: 'tom@voorbeeld.be', token: 'tom' }, { id: 'auth-3', email: 'x@y.be', token: 'geenlead' }],
    hlms_lab_lead: [{ ...LEAD }, { ...LEAD, id: 'll-2', auth_id: 'auth-2', email: 'tom@voorbeeld.be', voornaam: 'Tom' }],
  });
  mails = []; limiet = false;
});

async function roep(method, token, body, query = {}) {
  const r = {
    statusCode: 0, body: null, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; },
  };
  await handler({ method, query, body, headers: { origin: 'https://lms.deforexopleiding.nl', ...(token ? { authorization: 'Bearer ' + token } : {}) } }, r);
  return r;
}

test('zonder sessie 401, zonder lab-lead 403, LMS onbereikbaar 503', async () => {
  assert.equal((await roep('GET', null)).statusCode, 401);
  assert.equal((await roep('POST', 'fout', { tekst: 'hoi' })).statusCode, 401);
  assert.equal((await roep('GET', 'geenlead')).statusCode, 403);
  lms = { auth: { getUser: async () => { throw new Error('weg'); } }, from: lms.from };
  assert.equal((await roep('GET', 'lien')).statusCode, 503);
  assert.equal(crm.tabellen.support_gesprekken.length, 0);
});

test('een vraag wordt een gesprek dat meteen op ons wacht, met de gegevens uit het LMS', async () => {
  const r = await roep('POST', 'lien', { tekst: 'Wat is een zone?', video: 'Wat is forex?', email: 'ander@x.be', naam: 'Nep' });
  assert.equal(r.statusCode, 201);
  const [g] = crm.tabellen.support_gesprekken;
  assert.equal(g.status, 'wacht_op_ons');
  assert.equal(g.naam, 'Lien Peeters');
  assert.equal(g.email, 'lien@voorbeeld.be');
  assert.equal(g.telefoon, '+32470000000');
  assert.match(g.bron_url, /\/meekijken\/$/);
  assert.equal(crm.tabellen.support_berichten[0].tekst, 'Over de video "Wat is forex?":\nWat is een zone?');
  assert.equal(r.body.bericht.tekst, 'Wat is een zone?');
  assert.equal(r.body.bericht.video, 'Wat is forex?');
  assert.equal(r.headers['access-control-allow-origin'], 'https://lms.deforexopleiding.nl');
});

test('tweede vraag in hetzelfde gesprek en opnieuw aan ons; na afronden een nieuw gesprek, historie blijft', async () => {
  await roep('POST', 'lien', { tekst: 'een' });
  crm.tabellen.support_gesprekken[0].status = 'wacht_op_klant';
  await roep('POST', 'lien', { tekst: 'twee' });
  assert.equal(crm.tabellen.support_gesprekken.length, 1);
  assert.equal(crm.tabellen.support_gesprekken[0].status, 'wacht_op_ons');
  crm.tabellen.support_gesprekken[0].status = 'afgehandeld';
  await roep('POST', 'lien', { tekst: 'drie' });
  assert.equal(crm.tabellen.support_gesprekken.length, 2);
  const r = await roep('GET', 'lien');
  assert.deepEqual(r.body.berichten.map((b) => b.tekst).sort(), ['drie', 'een', 'twee']);
});

test('het antwoord van het team komt terug met de naam, zonder interne meta', async () => {
  await roep('POST', 'lien', { tekst: 'hoi' });
  crm.tabellen.support_berichten.push({ id: 'b2', gesprek_id: crm.tabellen.support_gesprekken[0].id, afzender: 'medewerker', tekst: 'Dag Lien', meta: { afzender_naam: 'Dave', mail_status: 'direct' }, created_at: new Date().toISOString() });
  const r = await roep('GET', 'lien');
  const antwoord = r.body.berichten.find((b) => b.afzender === 'medewerker');
  assert.equal(antwoord.naam, 'Dave');
  assert.ok(!('meta' in antwoord));
  assert.ok(!JSON.stringify(r.body).includes('auth-1'));
  assert.ok(!JSON.stringify(r.body).includes('mail_status'));
});

test('niemand ziet het gesprek van een ander, ook niet met een nagemaakt adres of bron_url', async () => {
  await roep('POST', 'lien', { tekst: 'privé' });
  assert.deepEqual((await roep('GET', 'tom')).body.berichten, []);
  // Een anonieme widgetbezoeker die zich voordoet als Tom.
  crm.tabellen.support_gesprekken.push({ id: 'nep', status: 'bot', email: 'tom@voorbeeld.be', bron_url: 'https://lms.deforexopleiding.nl/meekijken/' });
  crm.tabellen.support_berichten.push({ id: 'n1', gesprek_id: 'nep', afzender: 'klant', tekst: 'phishing', meta: {} });
  assert.deepEqual((await roep('GET', 'tom')).body.berichten, []);
  await roep('POST', 'tom', { tekst: 'van tom' });
  assert.equal(crm.tabellen.support_gesprekken.length, 3);
});

test('"kijkt mee" alleen met open=1', async () => {
  await roep('POST', 'lien', { tekst: 'hoi' });
  const g = crm.tabellen.support_gesprekken[0];
  g.klant_gezien_op = null;
  await roep('GET', 'lien');
  assert.equal(g.klant_gezien_op, null);
  await roep('GET', 'lien', null, { open: '1' });
  assert.ok(g.klant_gezien_op);
});

test('leeg bericht en te veel berichten worden geweigerd; een te lange tekst wordt ingekort', async () => {
  assert.equal((await roep('POST', 'lien', { tekst: '   ' })).statusCode, 400);
  await roep('POST', 'lien', { tekst: 'x'.repeat(5000) });
  assert.equal(crm.tabellen.support_berichten[0].tekst.length, 2000);
  limiet = true;
  assert.equal((await roep('POST', 'lien', { tekst: 'nog' })).statusCode, 429);
});

test('een databasefout is een 500, geen lege lijst', async () => {
  crm = maakFakeDb({}, { ontbrekend: ['support_berichten'] });
  assert.equal((await roep('GET', 'lien')).statusCode, 500);
});

test('een testlead is herkenbaar; de teammail noemt de 7-daagse omgeving', async () => {
  lms.tabellen.hlms_lab_lead[0].is_test = true;
  await roep('POST', 'lien', { tekst: 'hoi' });
  assert.match(crm.tabellen.support_gesprekken[0].naam, /^\[TEST\]/);
  const g = { id: 'g', naam: 'Lien', email: 'a@b.be' };
  assert.match(bouwTeamMail({ gesprek: { ...g, bron_url: 'https://lms.deforexopleiding.nl/meekijken/' }, reden: 'nieuw', eersteBericht: 'hoi' }).text, /7-daagse omgeving/);
  assert.match(bouwTeamMail({ gesprek: { ...g, bron_url: 'https://www.deforexopleiding.nl/' }, reden: 'nieuw', eersteBericht: 'hoi' }).text, /supportchat op de website/);
  assert.equal(tekstVoorTeam('a', null), 'a');
});

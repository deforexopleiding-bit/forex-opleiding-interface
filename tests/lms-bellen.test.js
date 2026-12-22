// tests/lms-bellen.test.js
//
// BELLEN VANUIT HET LMS-BORD (Maxim, 22 dec 2026).
// De regels van het belvenster /bel, de contextroute en de brug na het gesprek.
// Fictieve nummers en e-mailadressen; er wordt niemand gebeld.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const BelKern = (() => {
  const ctx = vm.createContext({ window: {}, URL });
  vm.runInContext(readFileSync('modules/bel/bel-kern.js', 'utf8'), ctx);
  return ctx.window.BelKern;
})();

const DOSSIER = '11111111-2222-4333-8444-555555555555';
const KLANT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

// ── Het belvenster ──────────────────────────────────────────────────────────

test('alleen het LMS mag het belvenster aansturen', () => {
  assert.equal(BelKern.isLmsOrigin('https://lms.deforexopleiding.nl'), true);
  assert.equal(BelKern.isLmsOrigin('https://dfo-lms-prototype-abc123-de-forex-opleiding-bv-s-projects.vercel.app'), true);
  assert.equal(BelKern.isLmsOrigin('http://localhost:3000'), true);
  assert.equal(BelKern.isLmsOrigin('https://crm.deforexopleiding.nl'), false);
  assert.equal(BelKern.isLmsOrigin('https://lms.deforexopleiding.nl.evil.example'), false);
  assert.equal(BelKern.isLmsOrigin('https://dfo-lms-prototype-x-ander-team.vercel.app'), false);
  assert.equal(BelKern.isLmsOrigin(''), false);
  assert.equal(BelKern.isLmsOrigin(null), false);
});

test('automatisch bellen enkel bij een verse, ongebruikte sleutel', () => {
  const nu = Date.UTC(2026, 11, 22, 10, 0, 0);
  const t = `${nu.toString(36)}-abc123`;
  assert.equal(BelKern.verseSleutel(t, nu + 5_000, []), true);
  assert.equal(BelKern.verseSleutel(t, nu + 5_000, [t]), false, 'herlaad belt niet opnieuw');
  assert.equal(BelKern.verseSleutel(t, nu + 16 * 60_000, []), false, 'te oud');
  assert.equal(BelKern.verseSleutel(t, nu + 14 * 60_000, []), true, 'na inloggen nog goed');
  assert.equal(BelKern.verseSleutel('', nu, []), false);
  assert.equal(BelKern.verseSleutel('zomaar', nu, []), false);
  assert.equal(BelKern.verseSleutel(`${(nu + 10 * 60_000).toString(36)}-x`, nu, []), false, 'uit de toekomst');
});

test('duur: opgenomen telt vanaf het opnemen, anders de hele duur', () => {
  const d = { started_at: '2026-12-22T10:00:00Z', ended_at: '2026-12-22T10:02:30Z', outcome: 'answered', meta: { opgenomen_op: '2026-12-22T10:00:16Z' } };
  assert.equal(BelKern.duurVanGesprek(d), 134);
  assert.equal(BelKern.duurVanGesprek({ ...d, outcome: 'no_answer' }), 150);
  assert.equal(BelKern.duurVanGesprek({ ...d, meta: {} }), 150);
  assert.equal(BelKern.duurVanGesprek({ ...d, ended_at: null }), 0);
  assert.equal(BelKern.klok(134), '02:14');
});

test('de zin na het gesprek zegt eerlijk wat er gelukt is', () => {
  const z = (lms, extra = {}) => BelKern.naGesprekZin({ gelogd: true, antwoord: { ok: true, lms }, ...extra }, false);
  assert.equal(z({ status: 'gelogd' }).soort, 'ok');
  assert.equal(z({ status: 'al_gelogd' }).soort, 'ok');
  assert.match(z({ status: 'geen_rechten' }).tekst, /geen rol administratie/);
  assert.match(z({ status: 'lms_migratie' }).tekst, /migratie/);
  assert.match(z({ status: 'fout' }).tekst, /met de hand/);
  assert.match(z(undefined).tekst, /met de hand/);
  assert.match(BelKern.naGesprekZin({ gelogd: false }, false).tekst, /niet gelogd/);
  assert.equal(BelKern.naGesprekZin({ niets_gebeurd: true }, false).soort, 'stil');
  assert.match(BelKern.naGesprekZin({ gelogd: true, antwoord: {} }, true).tekst, /niets naar het LMS/);
});

test('het bericht na het gesprek gaat nooit naar een wildcard', () => {
  assert.deepEqual([...BelKern.doelOrigins(null, '')], ['https://lms.deforexopleiding.nl']);
  assert.deepEqual([...BelKern.doelOrigins('http://localhost:3000', 'https://evil.example/x')], ['http://localhost:3000', 'https://lms.deforexopleiding.nl']);
  assert.ok(!BelKern.doelOrigins(null, '').includes('*'));
});

test('de pagina en de route bestaan, en /bel houdt de band met het LMS (COOP)', () => {
  const v = JSON.parse(readFileSync('vercel.json', 'utf8'));
  assert.ok(v.rewrites.some((r) => r.source === '/bel' && r.destination === '/modules/bel/index.html'));
  const regels = v.headers;
  const iBel = regels.findIndex((r) => r.source === '/(bel|modules/bel/index.html)');
  const iAlles = regels.findIndex((r) => r.source === '/(.*)');
  assert.ok(iBel > iAlles, 'de /bel-regel moet NA de algemene regel staan (de laatste wint)');
  assert.ok(regels[iBel].headers.some((h) => h.key === 'Cross-Origin-Opener-Policy' && h.value === 'unsafe-none'));
  const html = readFileSync('modules/bel/index.html', 'utf8');
  for (const s of ['sip.min.js', 'belvenster-kern.js', 'klx-softphone.js', 'bel-kern.js', 'bel.js', 'supabase-client.js']) {
    assert.ok(html.includes(s), s);
  }
});

// ── De softphone draagt het dossier mee, zonder ander gedrag ───────────────

test('klx-softphone: lms.-bron = klant, dossier in meta, proef nooit naar het LMS', () => {
  const src = readFileSync('modules/shared/klx-softphone.js', 'utf8');
  assert.match(src, /_srcHint\.startsWith\('lms\.'\)\)\s*\{\s*_clCustomerId = _ctxUuid;/);
  assert.match(src, /lms_dossier_id: _lmsDossier/);
  assert.match(src, /klx-softphone:gesprek-gelogd/);
  assert.match(src, /klx-softphone:audio-geblokkeerd/);
  assert.match(src, /opgenomen_op/);
  // followup blijft lead_id, niet customer_id
  assert.match(src, /_srcHint\.startsWith\('followup\.'\)\)\s*\{[\s\S]*?_clLeadId = _ctxUuid;/);
});

// ── De brug na het gesprek (pure delen) ────────────────────────────────────

const { lmsDossierUitMeta, gesprekDuur, bouwLmsGesprek, meldGesprekAanLms } = await import('../api/_lib/lms-gesprek.js');

test('alleen een geldig dossier in meta, en nooit bij een proefgesprek', () => {
  assert.equal(lmsDossierUitMeta({ lms_dossier_id: DOSSIER }), DOSSIER);
  assert.equal(lmsDossierUitMeta({ lms_dossier_id: DOSSIER, test: true }), null);
  assert.equal(lmsDossierUitMeta({ lms_dossier_id: 'x' }), null);
  assert.equal(lmsDossierUitMeta(null), null);
  assert.equal(lmsDossierUitMeta({ source: 'followup.x' }), null);
});

test('gesprekDuur en bouwLmsGesprek', () => {
  assert.equal(gesprekDuur({ startedAt: '2026-12-22T10:00:00Z', endedAt: '2026-12-22T10:02:30Z', opgenomenOp: '2026-12-22T10:00:16Z', uitkomst: 'answered' }), 134);
  assert.equal(gesprekDuur({ startedAt: '2026-12-22T10:00:00Z', endedAt: '2026-12-22T10:00:25Z', opgenomenOp: null, uitkomst: 'no_answer' }), 25);
  assert.equal(gesprekDuur({ startedAt: '2026-12-22T10:00:00Z', endedAt: null, uitkomst: null }), 0);
  const g = bouwLmsGesprek({ callLogId: 'log-1', uitkomst: 'onzin', duurSec: 12.4, lijn: 'be', doorNaam: ' Seppe ' });
  assert.deepEqual(g, { call_log_id: 'log-1', uitkomst: null, duur_sec: 12, lijn: 'be', door_naam: 'Seppe' });
});

test('meldGesprekAanLms gooit nooit en vertaalt de LMS-antwoorden', async () => {
  const lms = (data, error = null) => ({ rpc: async () => ({ data, error }) });
  assert.equal((await meldGesprekAanLms(lms('gelogd'), { dossierId: DOSSIER, email: 'A@proef.invalid', gesprek: {} })).status, 'gelogd');
  assert.equal((await meldGesprekAanLms(lms('geen_rechten'), { dossierId: DOSSIER, email: 'a', gesprek: {} })).status, 'geen_rechten');
  assert.equal((await meldGesprekAanLms(lms(null, { code: 'PGRST202', message: 'x' }), { dossierId: DOSSIER, gesprek: {} })).status, 'lms_migratie');
  assert.equal((await meldGesprekAanLms(lms(null, { code: 'XX', message: 'x' }), { dossierId: DOSSIER, gesprek: {} })).status, 'fout');
  assert.equal((await meldGesprekAanLms({ rpc: async () => { throw new Error('net'); } }, { dossierId: DOSSIER, gesprek: {} })).status, 'fout');
  assert.equal((await meldGesprekAanLms(null, { dossierId: DOSSIER, gesprek: {} })).status, 'geen_lms');
});

// ── De contextroute ─────────────────────────────────────────────────────────

const { maakHandler, magSoftphone } = await import('../api/lms-bel-context.js');

function nepCrm({ onboardingKlant = KLANT, telefoon = '+32 470 12 34 56' } = {}) {
  const q = (tabel) => {
    const st = { tabel };
    const o = {
      select() { return o; }, eq() { return o; }, not() { return o; }, ilike() { return o; }, limit() { return o; },
      maybeSingle: async () => {
        if (st.tabel === 'onboardings') return { data: onboardingKlant ? { customer_id: onboardingKlant } : null };
        if (st.tabel === 'customers') return { data: { phone: telefoon } };
        return { data: null };
      },
      then(res) { return Promise.resolve({ data: [] }).then(res); },
    };
    return o;
  };
  return { from: q };
}

async function roep(handler, query) {
  let uit = null;
  const res = { setHeader() { return res; }, status(c) { res.c = c; return res; }, json(b) { uit = { code: res.c, body: b }; return res; } };
  await handler({ method: 'GET', query, headers: {} }, res);
  return uit;
}
const ingelogd = () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1', email: 'Seppe@proef.invalid' } } }) } });

test('context: zonder softphonerecht 403, zonder LMS-rol 403, met rol naam + nummer + klant', async () => {
  let gevraagd = null;
  const lms = (ctx) => ({ rpc: async (fn, args) => { gevraagd = { fn, args }; return { data: ctx, error: null }; } });
  const basis = { userClient: ingelogd, crm: nepCrm() };

  let r = await roep(maakHandler({ ...basis, check: async () => false, lms: lms({ mag: true }) }), { dossier: DOSSIER });
  assert.equal(r.code, 403); assert.equal(r.body.code, 'geen_softphone');

  r = await roep(maakHandler({ ...basis, check: async () => true, lms: lms({ mag: false }) }), { dossier: DOSSIER });
  assert.equal(r.code, 403); assert.equal(r.body.code, 'geen_rechten_lms');
  assert.equal(gevraagd.args.p_email, 'seppe@proef.invalid', 'kleine letters');

  r = await roep(maakHandler({ ...basis, check: async () => true, lms: lms({ mag: true, gevonden: false }) }), { dossier: DOSSIER });
  assert.equal(r.code, 404);

  r = await roep(maakHandler({ ...basis, check: async () => true, lms: lms({ mag: true, gevonden: true, naam: 'Proef Student', telefoon: '+32 470 00 00 01', crm_onboarding_id: KLANT, spoor: 'betaling' }) }), { dossier: DOSSIER });
  assert.equal(r.code, 200);
  assert.equal(r.body.data.naam, 'Proef Student');
  assert.equal(r.body.data.telefoon, '+32 470 00 00 01');
  assert.equal(r.body.data.telefoon_bron, 'lms');
  assert.equal(r.body.data.customer_id, KLANT);
});

test('context: geen nummer in het LMS → het nummer van de CRM-klant; ongeldig dossier 400; niet ingelogd 401', async () => {
  const lms = { rpc: async () => ({ data: { mag: true, gevonden: true, naam: 'Proef', telefoon: null, crm_onboarding_id: KLANT }, error: null }) };
  let r = await roep(maakHandler({ userClient: ingelogd, crm: nepCrm(), check: async () => true, lms }), { dossier: DOSSIER });
  assert.equal(r.body.data.telefoon, '+32 470 12 34 56');
  assert.equal(r.body.data.telefoon_bron, 'crm');

  r = await roep(maakHandler({ userClient: ingelogd, crm: nepCrm(), check: async () => true, lms }), { dossier: 'nee' });
  assert.equal(r.code, 400);

  r = await roep(maakHandler({ userClient: () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }), crm: nepCrm(), check: async () => true, lms }), { dossier: DOSSIER });
  assert.equal(r.code, 401);

  const zonder = { rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'x' } }) };
  r = await roep(maakHandler({ userClient: ingelogd, crm: nepCrm(), check: async () => true, lms: zonder }), { dossier: DOSSIER });
  assert.equal(r.code, 503); assert.equal(r.body.code, 'lms_migratie');
});

test('softphonerecht: dezelfde drie sleutels als voys-sip-config', async () => {
  const gevraagd = [];
  await magSoftphone({}, async (_r, k) => { gevraagd.push(k); return false; });
  assert.deepEqual(gevraagd, ['softphone.use', 'sales.tab.retentie', 'sales.customer.view']);
  assert.equal(await magSoftphone({}, async (_r, k) => k === 'sales.customer.view'), true);
});

// tests/crediteerlijst.test.js
//
// De lijst-modus van de crediteerronde (30 dec 2026): 164 factuurnummers uit een
// CSV crediteren. Een creditnota is niet terug te draaien, dus hier draait de
// ECHTE keten (preview → execute → crediteerVeilig → creditInvoiceCore) tegen een
// nep-Teamleader die creditnota's onthoudt, en een nep-database.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = (p) => pathToFileURL(join(ROOT, p)).href;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ── Nep-database: schrijft echt, met filters. ────────────────────────────────
let T = {};
let leesfout = null;       // tabel die een fout geeft
let insertFout = null;     // (tabel, rij) => boolean
const db = {
  from(tabel) {
    const filters = [];
    let op = 'select', waarde = null;
    const pad = (r, c) => (c.includes('->>') ? r[c.split('->>')[0]]?.[c.split('->>')[1]] : r[c]);
    const f = (fn) => { filters.push(fn); return k; };
    const voer = () => {
      T[tabel] ||= [];
      if (op === 'insert') {
        const rijen = [].concat(waarde).map((r) => ({ id: r.id || uuid(900000 + Math.floor(Math.random() * 99999)), ...r }));
        if (insertFout?.(tabel, rijen[0])) return { data: null, error: { message: 'insert stuk' } };
        if (tabel === 'app_settings' && T[tabel].some((r) => r.key === rijen[0].key)) return { data: null, error: { code: '23505', message: 'dubbel' } };
        T[tabel].push(...rijen);
        return { data: rijen, error: null };
      }
      if (leesfout === tabel) return { data: null, error: { message: 'lezen stuk' } };
      const raak = T[tabel].filter((r) => filters.every((g) => g(r)));
      if (op === 'update') raak.forEach((r) => Object.assign(r, waarde));
      if (op === 'delete') T[tabel] = T[tabel].filter((r) => !raak.includes(r));
      return { data: raak.map((r) => ({ ...r })), error: null };
    };
    const k = {
      select: () => k, order: () => k, limit: () => k, range: () => k,
      eq: (c, v) => f((r) => pad(r, c) === v), in: (c, v) => f((r) => v.includes(r[c])), is: (c, v) => f((r) => (r[c] ?? null) === v), lt: (c, v) => f((r) => r[c] < v),
      insert(v) { op = 'insert'; waarde = v; return k; }, update(v) { op = 'update'; waarde = v; return k; }, delete() { op = 'delete'; return k; },
      maybeSingle: async () => { const u = voer(); return { data: u.data?.[0] ?? null, error: u.error }; },
      single: async () => { const u = voer(); return { data: u.data?.[0] ?? null, error: u.error }; },
      then: (a, b) => Promise.resolve(voer()).then(a, b),
    };
    return k;
  },
};

// ── Nep-Teamleader. ──────────────────────────────────────────────────────────
let tl;                    // { notas: [], calls: [], gedrag: { [tlId]: ... }, betaald: { [tlId]: bedrag } }
const antw = (status, data) => ({ ok: status < 400, status, json: async () => ({ data }), text: async () => JSON.stringify({ data }) });
async function tlFetch(pad, opts) {
  const b = JSON.parse(opts.body);
  tl.calls.push({ pad, b });
  if (pad === '/creditNotes.list') {
    if (tl.lijstStuk?.(tl.calls)) throw new Error('verbinding weg');
    // Het filter wordt hier genegeerd: de code moet zelf op invoice.id controleren.
    return antw(200, tl.notas);
  }
  if (pad === '/creditNotes.info') return antw(200, tl.notas.find((n) => n.id === b.id));
  const iv = T.invoices.find((r) => r.tl_invoice_id === b.id);
  if (pad === '/invoices.info') return antw(200, { status: 'outstanding', paid: false, total: { tax_inclusive: { amount: iv.amount_total }, due: { amount: iv.amount_total - (tl.betaald[b.id] || 0) } } });
  if (pad === '/invoices.credit') {
    const g = tl.gedrag[b.id];
    if (g === 'weigert') return antw(400, null);
    if (g === 'weg-niets') throw new Error('socket hang up');
    const nota = { id: 'cn-' + b.id, credit_note_number: `2026 / C${tl.notas.length + 1}`, credit_note_date: b.credit_note_date, invoice: { type: 'invoice', id: b.id },
      total: { tax_inclusive: { amount: iv.amount_total }, tax_exclusive: { amount: Math.round((iv.amount_total / 1.21) * 100) / 100 } } };
    tl.notas.push(nota);
    if (g === 'weg-gelukt') throw new Error('The operation was aborted due to timeout');
    return antw(201, { type: 'creditNote', id: nota.id });
  }
  throw new Error('onbekend pad ' + pad);
}

let rol = 'super_admin';
mock.module(url('api/supabase.js'), { namedExports: { supabaseAdmin: db, supabase: db, createUserClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }) } });
mock.module(url('api/_lib/requirePermission.js'), { namedExports: { requirePermission: async () => true } });
mock.module(url('api/_lib/audit-customer.js'), { namedExports: { getClientIp: () => '127.0.0.1' } });
mock.module(url('api/_lib/teamleader-token.js'), { namedExports: { tlFetch } });
mock.module(url('api/_lib/invoice-upsert.js'), { namedExports: { upsertInvoiceFromTl: async () => ({}) } });
mock.module(url('api/_lib/sales-bonus.js'), { namedExports: { voidBonusForCreditedInvoice: async () => ({}), earnBonusForPaidInvoice: async () => ({}) } });
mock.module(url('api/_lib/factuurstand-spiegel.js'), { namedExports: { spiegelFactuurstandNaWijziging: async () => ({}) } });
mock.module(url('api/_lib/subscription-postpone.js'), { namedExports: { postponeSubscription: async () => { throw new Error('mag nooit'); }, restoreSubscription: async () => { throw new Error('mag nooit'); } } });

const { default: execute } = await import(url('api/crediteer-ronde-execute.js'));
const { default: preview } = await import(url('api/crediteer-ronde-preview.js'));
const { wacht, lijktBureaufactuur, INCASSO_UITZONDERING } = await import(url('api/_lib/crediteer-veilig.js'));
const { todayAmsterdam } = await import(url('api/_lib/crediteer-ronde-core.js'));
wacht.tussenCalls = 0; wacht.naFout = [0, 0];

const K = [uuid(1), uuid(2)];
const F = (n) => uuid(100 + n);
const nr = (n) => `2026 / ${1500 + n}`;
const fac = (n, over = {}) => ({ id: F(n), customer_id: K[0], invoice_number: nr(n), status: 'open', is_test: false, tl_invoice_id: `tl${n}`, deal_id: 'd1', tl_subscription_id: null,
  amount_total: 121, amount_paid: 0, credited_amount: 0, vat_amount: 21, issue_date: '2026-06-01', due_date: '2026-07-01', ...over });

function reset(facturen = [fac(1), fac(2), fac(3, { customer_id: K[1] })], live = true) {
  leesfout = null; insertFout = null; rol = 'super_admin';
  tl = { notas: [], calls: [], gedrag: {}, betaald: {} };
  T = {
    profiles: [{ get role() { return rol; }, id: 'u1' }], user_roles: [],
    app_settings: live ? [{ key: 'crediteer_ronde_dry_run', value: { enabled: false } }] : [],
    customers: K.map((id, i) => ({ id, first_name: ['Anna', 'Bram'][i], last_name: 'Test', is_test: false })),
    invoices: facturen,
  };
}
async function roep(handler, body) {
  let status = 0, out = null;
  await handler({ method: 'POST', body, headers: {} }, { setHeader() {}, status(s) { status = s; return this; }, json(b) { out = b; return this; } });
  return { status, out };
}
const lijstVan = (...ns) => ns.map((n) => ({ factuurnummer: nr(n), bedrag: 121 }));
const kijk = async (lijst) => (await roep(preview, { mode: 'credit_only', only_overdue: true, lijst })).out;
/** Zoals het scherm: preview, dan de gevraagde facturen in één batch. */
async function batch(ns, extra = {}, lijstNs = ns) {
  const p = await kijk(lijstVan(...lijstNs));
  const per = new Map();
  for (const n of ns) { const iv = T.invoices.find((r) => r.id === F(n)); per.set(iv.customer_id, [...(per.get(iv.customer_id) || []), F(n)]); }
  const r = await roep(execute, { mode: 'credit_only', only_overdue: true, confirm: true, reden_code: 'vervangen', reden: 'Vervangen door nieuwe betaalafspraak (volgt)',
    verwachte_datum: p.vandaag, scope: { invoice_ids: p.lijst.map((l) => l.invoice_id), fingerprint: p.scope_check.fingerprint },
    bedragen: Object.fromEntries(p.lijst.map((l) => [l.invoice_id, 121])), items: [...per].map(([customer_id, invoice_ids]) => ({ customer_id, invoice_ids })), ...extra });
  r.per = Object.fromEntries((r.out?.customers || []).flatMap((c) => c.invoices.map((i) => [i.invoice_id, i])));
  return r;
}
const gecrediteerdInTl = () => tl.calls.filter((c) => c.pad === '/invoices.credit').map((c) => c.b.id);

test('preview: nummers → ids, elke regel verantwoord; onbekend, dubbel nummer en afwijkend bedrag vallen af', async () => {
  reset([fac(1), fac(2, { amount_total: 200 }), fac(3), fac(33, { invoice_number: nr(3), issue_date: '2025-01-01' })]);
  const out = await kijk([...lijstVan(1, 2, 3), { factuurnummer: '2026/9999', bedrag: 5 }]);
  assert.deepEqual(out.lijst.map((l) => l.status), ['kan', 'valt_af', 'valt_af', 'valt_af']);
  assert.match(out.lijst[1].reden, /bedrag wijkt af/);
  assert.match(out.lijst[2].reden, /2 facturen met dit nummer/);
  assert.match(out.lijst[3].reden, /niet gevonden/);
  assert.equal(out.vandaag, todayAmsterdam());
  assert.equal(out.mag_uitvoeren, true);
  assert.equal(tl.calls.length, 0);
});

test('preview én execute: deels betaald, deels gecrediteerd en alles wat bij incasso hoort valt af', async () => {
  const gevallen = {
    mentor_commissie_incasso: { customer_id: K[1], status: 'bij_incasso', reden: 'x', opgeheven_op: null },
    incasso_trajecten: { customer_id: K[1], checklist: {}, gesloten_op: null },
    dunning_incasso_dossiers: { customer_id: K[1], status: 'lopend' },
    onboardings: { customer_id: K[1], incasso_op: '2026-10-01', incasso_terug_op: null },
    dunning_pipeline_customers: { customer_id: K[1], stage_slug: 'incasso' },
  };
  for (const [tabel, rij] of Object.entries(gevallen)) {
    reset(); T[tabel] = [rij];
    assert.match((await kijk(lijstVan(3))).lijst[0].reden, /^klant: /, tabel);
    const r = await batch([3]);
    assert.equal(r.per[F(3)].status, 'geweigerd', tabel);
    assert.equal(tl.calls.length, 0, tabel);
  }
  reset([fac(1, { amount_paid: 21, status: 'partially_paid' }), fac(2, { credited_amount: 20 })]);
  const p = await roep(preview, { mode: 'credit_only', only_overdue: true, lijst: lijstVan(1, 2).map((l) => ({ factuurnummer: l.factuurnummer })) });
  assert.deepEqual(p.out.lijst.map((l) => l.reden), ['deels betaald', 'deels gecrediteerd']);
});

test('incasso: de bureaufactuur uit een OUDE incassostatus valt af, ook als de klant niet meer bij incasso staat', async () => {
  reset(); T.mentor_commissie_incasso = [{ customer_id: K[0], status: 'bij_incasso', reden: 'Overgedragen (factuur 2026/1501)', opgeheven_op: '2026-12-01' }];
  const out = await kijk(lijstVan(1, 2));
  assert.deepEqual(out.lijst.map((l) => l.status), ['valt_af', 'kan']);
  assert.match(out.lijst[0].reden, /incassobureau/);
});

// ── De vaste uitzonderingslijst (besluit Jeffrey 30 dec 2026). ───────────────
test('uitzonderingslijst: exact deze 40 nummers', () => {
  const wil = [2130, 2131, 2133, 2134, 2136, 2137, 2138, 2139, 2140, 2141, 2142, 2143, 2144, 2145, 2146, 2147, 2148, 2149, 2150, 2151, 1519, 1769, 1968, 2236, 2486, 2016, 2247, 2465, 2079, 2329, 2540,
    2052, 2069, 2359, 2413, 2570, 5031, 5039, 5056, 5058];
  assert.deepEqual([...INCASSO_UITZONDERING].sort(), wil.map((n) => `2026/${n}`).sort());
  assert.equal(INCASSO_UITZONDERING.size, 40);
});

// fac(630) = 2026 / 2130 (op de lijst), fac(632) = 2026 / 2132 (niet op de lijst); zelfde klant bij incasso.
const incassoKlant = () => { reset([fac(630), fac(632)]); T.mentor_commissie_incasso = [{ customer_id: K[0], status: 'bij_incasso', reden: 'Overgedragen (factuur 2026/2130)', opgeheven_op: null }]; };
const JA = { incasso_uitzondering: true, incasso_bevestiging: 'INCASSO' };

test('uitzondering: preview toont de factuur met de incassoreden; een andere factuur van dezelfde klant valt af', async () => {
  incassoKlant();
  const [a, b] = (await kijk(lijstVan(630, 632))).lijst;
  assert.deepEqual([a.status, a.incasso, b.status, b.reden], ['kan', 'factuur voor het incassobureau', 'valt_af', 'klant: bij incasso']);
});

test('uitzondering live: alleen met vinkje EN het woord INCASSO, en alleen voor nummers op de lijst', async () => {
  for (const extra of [{}, { incasso_uitzondering: true }, { incasso_bevestiging: 'INCASSO' }, { incasso_uitzondering: true, incasso_bevestiging: 'incasso' }]) {
    incassoKlant();
    const r = await batch([630, 632], extra);
    assert.deepEqual([r.per[F(630)].status, r.per[F(632)].status], ['geweigerd', 'geweigerd'], JSON.stringify(extra));
    assert.equal(tl.calls.length, 0);
  }
  incassoKlant();
  const r = await batch([630, 632], JA);
  assert.deepEqual([r.per[F(630)].status, r.per[F(632)].status], ['gecrediteerd', 'geweigerd']);
  assert.deepEqual(gecrediteerdInTl(), ['tl630']);
  const log = T.audit_log.find((l) => l.action === 'invoice.credit');
  assert.deepEqual([log.user_id, log.after_json.incasso_uitzondering.blokkade, log.after_json.incasso_uitzondering.bevestigd_met, log.after_json.incasso_uitzondering.door], ['u1', 'factuur voor het incassobureau', 'INCASSO', 'u1']);
  assert.match(log.reason_text, /bewust meegenomen ondanks incasso/);
  assert.equal(T.audit_log.find((l) => l.action === 'crediteer_ronde.batch_start').after_json.incasso_uitzondering, true);
});

test('uitzondering: droogloop werkt met alleen het vinkje en boekt niets', async () => {
  incassoKlant();
  const r = await batch([630, 632], { incasso_uitzondering: true, droogloop: true });
  assert.deepEqual([r.per[F(630)].status, r.per[F(632)].status], ['zou_crediteren', 'geweigerd']);
  assert.equal(gecrediteerdInTl().length, 0);
});

test('uitzondering: alle andere controles blijven (deels betaald in CRM of Teamleader, bestaande creditnota, afwijkend bedrag)', async () => {
  incassoKlant(); tl.betaald.tl630 = 50;
  assert.match((await batch([630], JA)).per[F(630)].reden, /deels betaald in Teamleader/);
  incassoKlant(); tl.notas.push({ id: 'cn-oud', credit_note_number: 'C9', invoice: { type: 'invoice', id: 'tl630' }, total: { tax_inclusive: { amount: 121 } } });
  assert.match((await batch([630], JA)).per[F(630)].reden, /al een creditnota/);
  incassoKlant(); T.invoices[0].amount_paid = 21;
  assert.equal((await batch([630], JA)).per[F(630)].reden, 'deels betaald');
  incassoKlant(); T.invoices[0].amount_total = 200;
  assert.match((await batch([630], JA)).per[F(630)].reden, /bedrag wijkt af/);
  assert.equal(gecrediteerdInTl().length, 0);
});

test('uitzondering geldt niet buiten de lijst-modus; een gewone factuur krijgt geen incasso-logregel', async () => {
  incassoKlant();
  const r = await roep(execute, { mode: 'credit_only', confirm: true, ...JA, items: [{ customer_id: K[0], invoice_ids: [F(630)] }] });
  assert.equal(r.out.customers[0].invoices[0].status, 'geweigerd');
  assert.equal(tl.calls.length, 0);
  reset(); await batch([1], JA);
  assert.equal(T.audit_log.find((l) => l.action === 'invoice.credit').after_json.incasso_uitzondering, null);
});

test('incassotabel niet leesbaar → preview 500 en execute 503, niets gecrediteerd', async () => {
  reset(); const p = await kijk(lijstVan(1));
  leesfout = 'incasso_trajecten';
  assert.equal((await roep(preview, { mode: 'credit_only', only_overdue: true, lijst: lijstVan(1) })).status, 500);
  const r = await roep(execute, { mode: 'credit_only', confirm: true, reden_code: 'vervangen', reden: 'Vervangen', verwachte_datum: p.vandaag, scope: { invoice_ids: [F(1)], fingerprint: p.scope_check.fingerprint }, items: [{ customer_id: K[0], invoice_ids: [F(1)] }] });
  assert.equal(r.status, 503);
  assert.equal(tl.calls.length, 0);
});

test('live: crediteert met de datum van vandaag en de reden; audit per factuur met nummer en bedragen', async () => {
  reset();
  const r = await batch([1, 3]);
  assert.equal(r.status, 200);
  assert.deepEqual(gecrediteerdInTl(), ['tl1', 'tl3']);
  for (const c of tl.calls.filter((x) => x.pad === '/invoices.credit')) assert.equal(c.b.credit_note_date, todayAmsterdam());
  assert.deepEqual([r.per[F(1)].status, r.per[F(1)].creditnotanummer, r.per[F(1)].bedrag_incl, r.per[F(1)].bedrag_excl], ['gecrediteerd', '2026 / C1', 121, 100]);
  const log = T.audit_log.filter((a) => a.action === 'invoice.credit');
  assert.equal(log.length, 2);
  assert.equal(log[0].entity_id, F(1));
  assert.deepEqual([log[0].after_json.reden_code, log[0].after_json.reden, log[0].after_json.creditnotanummer], ['vervangen', 'Vervangen door nieuwe betaalafspraak (volgt)', '2026 / C1']);
  assert.equal(T.credit_notes.length, 2);
  assert.ok(!T.app_settings.some((s) => s.key === 'crediteer_ronde_slot'), 'slot losgelaten');
});

test('na de ronde: lijst opnieuw laden geeft het verslag terug; dezelfde batch opnieuw crediteert niets', async () => {
  reset();
  await batch([1]);
  T.invoices[0].status = 'credited'; T.invoices[0].credited_amount = 121;
  const [l] = (await kijk(lijstVan(1, 2))).lijst;
  assert.deepEqual([l.status, l.via_ronde, l.creditnotanummer, l.bedrag_incl, l.bedrag_excl], ['eerder_gecrediteerd', true, '2026 / C1', 121, 100]);
  // Ook als het CRM het nog NIET weet: Teamleader wel.
  T.invoices[0].status = 'open'; T.invoices[0].credited_amount = 0;
  const r = await batch([1]);
  assert.equal(r.per[F(1)].status, 'overgeslagen');
  assert.match(r.per[F(1)].reden, /al een creditnota/);
  assert.deepEqual(gecrediteerdInTl(), ['tl1'], 'nog altijd maar één keer');
});

test('verbinding weg NA het boeken → gevonden in Teamleader, telt als gelukt, niet nog eens gecrediteerd', async () => {
  reset(); tl.gedrag.tl1 = 'weg-gelukt';
  const r = await batch([1, 2]);
  assert.deepEqual([r.per[F(1)].status, r.per[F(1)].hersteld, r.per[F(1)].creditnotanummer], ['gecrediteerd', true, '2026 / C1']);
  assert.deepEqual(gecrediteerdInTl(), ['tl1', 'tl2']);
  assert.equal(T.audit_log.filter((a) => a.action === 'invoice.credit').length, 2);
});

test('verbinding weg en niets te vinden → ONZEKER, de batch stopt, geen tweede poging', async () => {
  reset(); tl.gedrag.tl1 = 'weg-niets';
  const r = await batch([1, 2, 3]);
  assert.equal(r.per[F(1)].status, 'onzeker');
  assert.deepEqual([r.per[F(2)].status, r.per[F(3)].status], ['niet_uitgevoerd', 'niet_uitgevoerd']);
  assert.deepEqual(gecrediteerdInTl(), ['tl1']);
});

test('Teamleader weigert → mislukt met reden, de batch stopt', async () => {
  reset(); tl.gedrag.tl1 = 'weigert';
  const r = await batch([1, 2]);
  assert.equal(r.per[F(1)].status, 'mislukt');
  assert.equal(r.per[F(2)].status, 'niet_uitgevoerd');
});

test('controle vooraf lukt niet, of deels betaald in Teamleader → niet gecrediteerd', async () => {
  reset(); tl.lijstStuk = () => true;
  assert.equal((await batch([1])).per[F(1)].status, 'mislukt');
  reset(); tl.betaald.tl1 = 50;
  const r = await batch([1]);
  assert.equal(r.per[F(1)].status, 'overgeslagen');
  assert.match(r.per[F(1)].reden, /deels betaald in Teamleader/);
  assert.equal(gecrediteerdInTl().length, 0);
});

test('droogloop kijkt in Teamleader maar boekt niets, ook als live aan staat', async () => {
  reset(); tl.betaald.tl2 = 121;
  const r = await batch([1, 2], { droogloop: true });
  assert.equal(r.out.dry_run, true);
  assert.deepEqual([r.per[F(1)].status, r.per[F(2)].status], ['zou_crediteren', 'overgeslagen']);
  assert.equal(gecrediteerdInTl().length, 0);
  assert.ok(!T.dunning_credited_debt?.length && !T.audit_log.some((a) => a.action === 'invoice.credit'));
});

test('weigeren: geen super_admin, geen reden, andere dag, te veel facturen, er loopt al een batch', async () => {
  reset(); rol = 'manager';
  assert.equal((await batch([1])).status, 403);
  reset(); assert.equal((await batch([1], { reden: '' })).status, 400);
  assert.equal((await batch([1], { reden_code: 'iets' })).status, 400);
  assert.equal((await batch([1], { verwachte_datum: '2020-01-01' })).out.code, 'ANDERE_DAG');
  const elf = Array.from({ length: 11 }, (_, i) => i + 1);
  reset(elf.map((n) => fac(n)));
  assert.equal((await batch(elf)).status, 400);
  reset(); T.app_settings.push({ key: 'crediteer_ronde_slot', value: { run_id: 'x' }, updated_at: new Date().toISOString() });
  assert.equal((await batch([1])).out.code, 'LOOPT_AL');
  assert.equal(gecrediteerdInTl().length, 0);
  // Een vastgelopen slot (ouder dan 6 minuten) wordt overgenomen.
  T.app_settings.at(-1).updated_at = new Date(Date.now() - 7 * 60000).toISOString();
  assert.equal((await batch([1])).per[F(1)].status, 'gecrediteerd');
});

test('audit_log weigert: bij de start niets gecrediteerd; daarna stopt de batch na die ene factuur', async () => {
  reset(); insertFout = (t) => t === 'audit_log';
  assert.equal((await batch([1])).status, 503);
  assert.equal(gecrediteerdInTl().length, 0);
  reset(); insertFout = (t, r) => t === 'audit_log' && r.action === 'invoice.credit';
  const r = await batch([1, 2]);
  assert.equal(r.per[F(1)].status, 'gecrediteerd');
  assert.match(r.per[F(1)].reden, /niet vastgelegd/);
  assert.equal(r.per[F(2)].status, 'niet_uitgevoerd');
});

test('signaal bureaufactuur: alleen losse facturen, groot of van de bundeldag', () => {
  assert.equal(lijktBureaufactuur({ amount_total: 7200, issue_date: '2026-11-02' }), true);
  assert.equal(lijktBureaufactuur({ amount_total: 900, issue_date: '2026-10-19' }), true);
  assert.equal(lijktBureaufactuur({ amount_total: 7200, issue_date: '2026-10-19', deal_id: 'd' }), false);
  assert.equal(lijktBureaufactuur({ amount_total: 300, issue_date: '2026-06-01' }), false);
});

// ── Het scherm (pure functies uit het echte browserbestand) ──────────────────
const ui = () => {
  const ctx = { window: { addEventListener() {} }, console };
  vm.runInNewContext(readFileSync(join(ROOT, 'modules/shared/finance-crediteerlijst.js'), 'utf8'), ctx);
  return ctx.window.FinanceCrediteerLijst._puur;
};

test('scherm: uitzondering pas mee met het vinkje; gewone facturen eerst en nooit gemengd', () => {
  const { naarRij, volgendeBatch } = ui();
  const l = { status: 'kan', incasso: 'klant: bij incasso' };
  assert.deepEqual([naarRij(l, true, false).uitkomst, naarRij(l, false, true).uitkomst], ['overgeslagen', null]);
  assert.equal(naarRij(l, true, false).reden, 'niet meegenomen: klant: bij incasso');
  const i = (nr) => ({ nr, incasso: 'x' }), g = (nr) => ({ nr, incasso: null });
  const nrs = (rs, n) => [...volgendeBatch(rs, n)].map((r) => r.nr).join();
  assert.equal(nrs([i(1), g(2), i(3), g(4)], 1), '2');
  assert.equal(nrs([i(1), g(2), i(3), g(4)], 10), '2,4');
  assert.equal(nrs([i(1), i(3)], 10), '1,3');
});

test('CSV lezen: bedragen, aanhalingstekens, puntkomma, BOM; fouten stoppen de lijst', () => {
  const { leesLijst, bedragUit } = ui();
  const L = leesLijst('\uFEFFfactuurnummer,reden_code,reden,open_incl_btw\r\n2026 / 1519,vervangen,"Vervangen, volgt",300.00\r\n2026/2069,vervangen,"Vervangen, volgt",7199.99\r\n');
  assert.equal(L.fout, null);
  assert.equal(JSON.stringify(L.regels), '[{"factuurnummer":"2026 / 1519","bedrag":300},{"factuurnummer":"2026 / 2069","bedrag":7199.99}]');
  assert.equal([L.reden_code, L.reden, L.totaal].join('|'), 'vervangen|Vervangen, volgt|7499.99');
  assert.equal(leesLijst('factuurnummer;reden_code;reden;open_incl_btw\n2026 / 1;vervangen;Vervangen;7.199,99').regels[0].bedrag, 7199.99);
  assert.ok(Number.isNaN(bedragUit('abc')));
  const kop = 'factuurnummer,reden_code,reden,open_incl_btw\n';
  assert.match(leesLijst(kop + '2026 / 1,vervangen,Vervangen,1\n2026/1,vervangen,Vervangen,1').fout, /dubbel/);
  assert.match(leesLijst(kop + '2026 / 1,vervangen,Vervangen,1\n2026/2,anders,Vervangen,1').fout, /meer dan één reden/);
  assert.match(leesLijst('factuurnummer\n2026 / 1').fout, /Kolom ontbreekt/);
  assert.match(leesLijst(kop + 'abc,vervangen,Vervangen,1').fout, /geen factuurnummer/);
});

test('verslag: alle kolommen; bedragen alleen bij gelukt; geen formules in Excel', () => {
  const { maakVerslag, naarRij, verwerkUitkomst, maakBatch } = ui();
  const a = verwerkUitkomst(naarRij({ factuurnummer: '2026 / 1', klant: '=Anna; T', status: 'kan', bedrag_incl: 121, bedrag_excl: 100 }), { status: 'gecrediteerd', creditnotanummer: 'C1', creditnota_datum: '2026-12-31', bedrag_incl: 121, bedrag_excl: 100 });
  const b = naarRij({ factuurnummer: '2026 / 2', klant: 'Bram', status: 'valt_af', reden: 'klant: bij incasso', bedrag_incl: 50 });
  const c = naarRij({ factuurnummer: '2026 / 3', status: 'kan', let_op: 'lijkt een verzamelfactuur' });
  const r = maakVerslag([a, b, c]).slice(1).split('\r\n');
  assert.equal(r[0], 'factuurnummer;klant;gecrediteerd_incl_btw;gecrediteerd_excl_btw;creditnotanummer;datum;status;reden');
  assert.equal(r[1], '2026 / 1;"\'=Anna; T";121,00;100,00;C1;2026-12-31;gelukt;');
  assert.equal(r[2], '2026 / 2;Bram;;;;;overgeslagen;klant: bij incasso');
  assert.match(r[3], /overgeslagen;niet meegenomen/);
  assert.equal(naarRij({ status: 'kan', let_op: 'x' }, true).uitkomst, null);
  assert.equal(verwerkUitkomst(a, { status: 'niet_uitgevoerd' }).reden, null);
  assert.equal(JSON.stringify(maakBatch([{ customer_id: 'k', invoice_id: 1 }, { customer_id: 'k', invoice_id: 2 }, { customer_id: 'm', invoice_id: 3 }], 2)), '[{"customer_id":"k","invoice_ids":[1,2]}]');
});

test('stand vernieuwen: overgeslagen in de droogloop blijft; na mislukt of onzeker eerst opnieuw controleren', () => {
  const { behoud } = ui();
  const kan = { status: 'kan', uitkomst: null, droog: null };
  assert.deepEqual([behoud(kan, { uitkomst: 'overgeslagen', tl_reden: 'deels betaald in Teamleader' }).reden, behoud(kan, { droog: 'ok' }).droog], ['deels betaald in Teamleader', 'ok']);
  for (const u of ['mislukt', 'ONZEKER']) assert.equal(behoud(kan, { uitkomst: u, droog: 'ok' }).droog, null);
  assert.equal(behoud({ uitkomst: 'gelukt' }, { uitkomst: 'ONZEKER' }).uitkomst, 'gelukt');
});

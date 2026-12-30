// tests/leadpot-totaal.test.js
//
// Fase B wens a — GET /api/leadpot-totaal. Toetst auth/methode, de beheerder-gate
// (mentor krijgt 403), de dropdown-opties, de tellers per mentor, de
// eigenaar-naam + "bestond al sinds"-label en de verzet-naar-jezelf-markering.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { createClient } from '@supabase/supabase-js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = (p) => pathToFileURL(join(ROOT, p)).href;

function nepRes() {
  const uit = { code: null, body: null };
  return { setHeader() {}, status(c) { uit.code = c; return this; }, json(b) { uit.body = b; return this; }, _uit: uit };
}

function nepDb(cfg = {}) {
  const cap = { leadFilters: null, orUsed: null };
  const dataFor = (c) => {
    if (c._t === 'leads') return c._sel === 'eigenaar_id, bron' ? (cfg.optRows || []) : (cfg.leadRows || []);
    if (c._t === 'profiles') return cfg.profiles || [];
    if (c._t === 'lead_eigenaar_audit') return cfg.audit || [];
    return [];
  };
  const chain = (t) => {
    const c = {
      _t: t, _sel: '',
      select(s) { c._sel = s || ''; return c; },
      is() { return c; },
      eq(k, v) { if (c._t === 'leads' && c._sel !== 'eigenaar_id, bron') { cap.leadFilters = cap.leadFilters || {}; cap.leadFilters[k] = v; } return c; },
      or(expr) { cap.orUsed = expr; return c; },
      in() { return c; }, gte() { return c; }, lt() { return c; }, order() { return c; }, limit() { return c; },
      // Gepagineerde lezingen (leads): slice volgens range; to is inclusief.
      range(from, to) { return Promise.resolve({ data: dataFor(c).slice(from, to + 1), error: cfg.leadsError || null }); },
      // Directe lezingen (profiles/audit).
      then(f, r) { return Promise.resolve({ data: dataFor(c), error: null }).then(f, r); },
    };
    return c;
  };
  return { from: (t) => chain(t), _cap: cap };
}

/** Bouw n nep-leads voor dezelfde eigenaar, afwisselend nieuw/gewonnen. */
function veelLeads(n, eigenaar = 'U1') {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      id: 'L' + i, naam: 'n' + i, email: 'e' + i + '@x', telefoon: null,
      bron: 'link', traject: null, status: i % 2 === 0 ? 'nieuw' : 'gewonnen',
      aangemaakt: '2026-12-01T00:00:00Z', afspraak_op: null, eigenaar_id: eigenaar, eigenaar_via_link_op: null,
    });
  }
  return out;
}

async function laad({ uid = 'JEF', isBeheerder = true, db } = {}) {
  mock.module(url('api/supabase.js'), {
    namedExports: { supabaseAdmin: db, supabase: {}, createUserClient: () => ({}) },
  });
  mock.module(url('api/_lib/leadpot-scope.js'), {
    namedExports: { leadpotBeheerder: async () => ({ uid, isBeheerder }) },
  });
  const mod = await import(url('api/leadpot-totaal.js') + '?t=' + Math.random());
  return mod.default;
}

const req = (query = {}, method = 'GET') => ({ method, headers: { authorization: 'Bearer x' }, query });

const baseCfg = () => ({
  leadRows: [
    { id: 'L1', naam: 'Jan', email: 'jan@x', telefoon: '06', bron: 'link', traject: 'the-lab', status: 'nieuw', aangemaakt: '2026-12-20T10:00:00Z', afspraak_op: null, eigenaar_id: 'U1', eigenaar_via_link_op: '2026-12-01T00:00:00Z' },
    { id: 'L2', naam: 'Piet', email: 'piet@x', telefoon: null, bron: 'kaart', traject: null, status: 'gewonnen', aangemaakt: '2026-12-19T10:00:00Z', afspraak_op: null, eigenaar_id: 'U2', eigenaar_via_link_op: null },
  ],
  optRows: [
    { eigenaar_id: 'U1', bron: 'link' }, { eigenaar_id: 'U2', bron: 'kaart' }, { eigenaar_id: 'U1', bron: 'link' },
  ],
  profiles: [
    { id: 'U1', full_name: 'Mentor A', email: null },
    { id: 'U2', full_name: null, email: 'b@x' },
  ],
  audit: [{ lead_id: 'L1', door_user_id: 'U1', naar_user_id: 'U1' }],
});

test('POST -> 405', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb() });
  const r = nepRes();
  await h(req({}, 'POST'), r);
  assert.equal(r._uit.code, 405);
});

test('zonder uid -> 401', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ uid: null, db: nepDb() });
  const r = nepRes();
  await h(req(), r);
  assert.equal(r._uit.code, 401);
});

test('mentor (geen beheerder) -> 403', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ uid: 'MENTOR', isBeheerder: false, db: nepDb() });
  const r = nepRes();
  await h(req(), r);
  assert.equal(r._uit.code, 403);
});

test('happy -> opties, tellers, eigenaar-naam, bestond-al-sinds, verzet-markering', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb(baseCfg()) });
  const r = nepRes();
  await h(req(), r);
  assert.equal(r._uit.code, 200);
  const b = r._uit.body;
  assert.equal(b.totaal, 2);
  // Dropdown-opties.
  // Locale-alfabetisch (hoofdletterongevoelig): 'b@x' < 'Mentor A'.
  assert.deepEqual(b.mentoren, [{ id: 'U2', naam: 'b@x' }, { id: 'U1', naam: 'Mentor A' }]);
  assert.deepEqual(b.bronnen, ['kaart', 'link']);
  // Tellers per mentor.
  const u1 = b.per_mentor.find((m) => m.id === 'U1');
  assert.equal(u1.totaal, 1);
  assert.equal(u1.nieuw, 1);
  // Eigenaar-naam + label + verzet-markering op de lead.
  const l1 = b.leads.find((l) => l.id === 'L1');
  assert.equal(l1.eigenaar_naam, 'Mentor A');
  assert.equal(l1.bestond_al_sinds, '2026-12-01T00:00:00Z');
  assert.equal(l1.verzet_naar_zichzelf, true);
  const l2 = b.leads.find((l) => l.id === 'L2');
  assert.equal(l2.eigenaar_naam, 'b@x');
  assert.equal(l2.bestond_al_sinds, null);
  assert.equal(l2.verzet_naar_zichzelf, false);
});

test('mentor-filter wordt server-side toegepast', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb(baseCfg());
  const h = await laad({ db });
  const r = nepRes();
  await h(req({ mentor: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', status: 'nieuw' }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.filters.mentor, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  assert.equal(r._uit.body.filters.status, 'nieuw');
  assert.equal(db._cap.leadFilters.eigenaar_id, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  assert.equal(db._cap.leadFilters.status, 'nieuw');
});

test('ongeldige filterwaarden worden genegeerd', async (t) => {
  t.after(() => mock.reset());
  const h = await laad({ db: nepDb(baseCfg()) });
  const r = nepRes();
  await h(req({ mentor: 'nope', status: 'warm', periode: 'eeuw' }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.filters.mentor, '');
  assert.equal(r._uit.body.filters.status, '');
  assert.equal(r._uit.body.filters.periode, '');
});

test('meer dan 1000 leads -> tellers exact (paginatie), tabel begrensd', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb({
    leadRows: veelLeads(1500, 'U1'),
    optRows: [{ eigenaar_id: 'U1', bron: 'link' }],
    profiles: [{ id: 'U1', full_name: 'Mentor A', email: null }],
    audit: [],
  });
  const h = await laad({ db });
  const r = nepRes();
  await h(req(), r);
  assert.equal(r._uit.code, 200);
  const b = r._uit.body;
  // Teller telt ALLE 1500 (niet afgekapt op 1000).
  assert.equal(b.totaal, 1500);
  const u1 = b.per_mentor.find((m) => m.id === 'U1');
  assert.equal(u1.totaal, 1500);
  assert.equal(u1.nieuw, 750);
  assert.equal(u1.gewonnen, 750);
  // Tabel is wel begrensd + afgekapt-vlag staat aan.
  assert.equal(b.leads.length, 1000);
  assert.equal(b.afgekapt, true);
});

test('periode gebruikt de effectieve-datum .or()-filter', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb(baseCfg());
  const h = await laad({ db });
  const r = nepRes();
  await h(req({ periode: 'maand' }), r);
  assert.equal(r._uit.code, 200);
  assert.equal(r._uit.body.filters.periode, 'maand');
  assert.ok(r._uit.body.filters.periode_label);
  // Filter op coalesce(eigenaar_via_link_op, aangemaakt): beide takken aanwezig.
  assert.match(db._cap.orUsed, /eigenaar_via_link_op\.gte/);
  assert.match(db._cap.orUsed, /eigenaar_via_link_op\.is\.null/);
  assert.match(db._cap.orUsed, /aangemaakt\.gte/);
});

// ── Regressietoetsen bij de "laadt niet"-bug (dec 2026) ─────────────────────
// 1) De view toonde alleen "Kon het totaaloverzicht niet laden" — nietszeggend.
//    Nu geeft het beheerder-only endpoint de ECHTE Supabase-oorzaak terug.
// 2) De periode gebruikt een .or() met ISO-timestamps (met : en +). Deze toets
//    pint de EXACTE query-string vast die @supabase/supabase-js naar PostgREST
//    stuurt, inclusief de or()-encoding — zodat een stille encoding-breuk valt.
// 3) Een lezer mag geen leads-kolom vragen die de repo nergens kent (tikfout /
//    fantoomkolom), vergeleken met tests/vast/leads-kolommen.json.

test('databankfout wordt doorgegeven met de echte oorzaak (geen data)', async (t) => {
  t.after(() => mock.reset());
  const db = nepDb({
    ...baseCfg(),
    leadsError: { code: '42703', message: 'column leads.eigenaar_via_link_op does not exist', hint: null },
  });
  const h = await laad({ db });
  const r = nepRes();
  await h(req(), r);
  assert.equal(r._uit.code, 500);
  const b = r._uit.body;
  // De echte code + message staan in de (zichtbare) foutmelding.
  assert.match(b.error, /42703/);
  assert.match(b.error, /eigenaar_via_link_op does not exist/);
  // En apart, machine-leesbaar, in detail.
  assert.equal(b.detail.code, '42703');
  assert.equal(b.detail.bij, 'leads');
  assert.equal(b.detail.message, 'column leads.eigenaar_via_link_op does not exist');
  // Geen leaddata bij een fout.
  assert.equal(b.leads, undefined);
});

test('bouwt de exacte PostgREST-query incl. or()-encoding', async (t) => {
  t.after(() => mock.reset());
  const calls = [];
  const fetchSpy = async (u) => {
    calls.push(String(u));
    return new Response('[]', { status: 200, headers: { 'Content-Range': '*/0', 'Content-Type': 'application/json' } });
  };
  const admin = createClient('https://dummy.supabase.co', 'anon-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fetchSpy },
  });
  mock.module(url('api/supabase.js'), {
    namedExports: { supabaseAdmin: admin, supabase: {}, createUserClient: () => ({}) },
  });
  mock.module(url('api/_lib/leadpot-scope.js'), {
    namedExports: { leadpotBeheerder: async () => ({ uid: 'JEF', isBeheerder: true }) },
  });
  const h = (await import(url('api/leadpot-totaal.js') + '?t=' + Math.random())).default;
  await h(req({ periode: 'maand' }), nepRes());

  // De gefilterde leads-lezing is de enige met een or()-parameter.
  const rauw = calls.find((u) => /\/rest\/v1\/leads\?/.test(u) && /[?&]or=/.test(u));
  assert.ok(rauw, 'er moet een leads-lezing met or()-filter zijn');
  const qs = new URL(rauw).searchParams; // .get() geeft de GEDECODEERDE waarde terug

  assert.match(qs.get('select'), /eigenaar_via_link_op/);
  assert.equal(qs.get('verwijderd_op'), 'is.null');
  assert.equal(qs.get('order'), 'aangemaakt.desc,id.asc');

  const or = qs.get('or');
  // Twee takken: coalesce(eigenaar_via_link_op, aangemaakt) in [start, eind).
  assert.match(or, /^\(and\(eigenaar_via_link_op\.gte\.\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.match(or, /eigenaar_via_link_op\.lt\.\d{4}-\d{2}-\d{2}T/);
  assert.match(or, /and\(eigenaar_via_link_op\.is\.null,aangemaakt\.gte\.\d{4}-\d{2}-\d{2}T/);
  assert.match(or, /aangemaakt\.lt\.\d{4}-\d{2}-\d{2}T/);

  // De RAUWE url moet de :-tekens van de timestamps encoderen (%3A), nooit
  // letterlijk — dat was de verdachte voor een stille breuk.
  assert.ok(rauw.includes('%3A'), 'timestamps moeten url-geencodeerd zijn (%3A)');
  assert.ok(!/T\d{2}:\d{2}:\d{2}/.test(rauw.split('?')[1]), 'geen letterlijke : in de query-string');
});

test('leest geen leads-kolom die de kolom-dump niet kent', () => {
  const src = readFileSync(join(ROOT, 'api/leadpot-totaal.js'), 'utf8');
  const dump = JSON.parse(readFileSync(join(ROOT, 'tests/vast/leads-kolommen.json'), 'utf8'));
  const bekend = new Set(dump.leads);

  const selects = [];
  const m1 = src.match(/const LEAD_SELECT\s*=\s*'([^']+)'/);
  assert.ok(m1, 'LEAD_SELECT moet te vinden zijn');
  selects.push(m1[1]);
  for (const mm of src.matchAll(/from\('leads'\)\s*\.select\('([^']+)'\)/g)) selects.push(mm[1]);

  const kolommen = [...new Set(selects.flatMap((s) => s.split(',').map((x) => x.trim()).filter(Boolean)))];
  const onbekend = kolommen.filter((k) => !bekend.has(k));
  assert.deepEqual(onbekend, [], 'leads-kolommen zonder dekking in leads-kolommen.json: ' + onbekend.join(', '));
});

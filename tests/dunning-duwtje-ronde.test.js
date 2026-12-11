// tests/dunning-duwtje-ronde.test.js
//
// Een volledige ronde van het vriendelijk duwtje tegen een nep-databank in
// het geheugen: uitsluitingen, dry-run, claim, vers herlezen, verzenden,
// en nooit twee keer per factuur. Fictieve data.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const url = (p) => new URL('../' + p, import.meta.url).href;

// ── Nep-databank ──────────────────────────────────────────────────────────────
function maakDb(tabellen) {
  const T = tabellen;
  const rijen = (t) => (T[t] ||= []);
  function builder(tabel) {
    const filters = [];
    let modus = 'select'; let patch = null; let nieuw = null; let embed = false;
    let lim = null; let single = null; let selectNa = false;
    const b = {
      select(cols) { if (modus === 'select') { embed = /customers!inner/.test(cols || ''); } else selectNa = true; return b; },
      eq(c, v) { filters.push((r) => r[c] === v); return b; },
      in(c, vs) { filters.push((r) => vs.includes(r[c])); return b; },
      gte(c, v) { filters.push((r) => r[c] != null && r[c] >= v); return b; },
      lte(c, v) { filters.push((r) => r[c] != null && r[c] <= v); return b; },
      lt(c, v) { filters.push((r) => r[c] != null && r[c] < v); return b; },
      is(c, v) { filters.push((r) => (r[c] ?? null) === v); return b; },
      not(c, op, v) { filters.push((r) => (r[c] ?? null) !== v); return b; },
      or() { return b; },
      order() { return b; },
      range(a, z) { lim = [a, z]; return b; },
      limit(n) { lim = [0, n - 1]; return b; },
      maybeSingle() { single = 'maybe'; return b; },
      single() { single = 'one'; return b; },
      insert(row) { modus = 'insert'; nieuw = Array.isArray(row) ? row : [row]; return b; },
      update(p) { modus = 'update'; patch = p; return b; },
      then(ok, nok) { return Promise.resolve(run()).then(ok, nok); },
    };
    function run() {
      if (T.__fout?.[tabel]) return { data: null, error: T.__fout[tabel] };
      if (modus === 'insert') {
        if (tabel === 'dunning_duwtjes') {
          for (const n of nieuw) if (rijen(tabel).some((r) => r.invoice_id === n.invoice_id)) {
            return { data: null, error: { code: '23505', message: 'duplicate key' } };
          }
        }
        rijen(tabel).push(...nieuw.map((r) => ({ ...r })));
        return { data: selectNa ? nieuw : null, error: null };
      }
      let uit = rijen(tabel).filter((r) => filters.every((f) => f(r)));
      if (modus === 'update') {
        for (const r of uit) Object.assign(r, patch);
        return { data: selectNa ? uit : null, error: null };
      }
      if (embed) uit = uit.map((r) => ({ ...r, customers: rijen('customers').find((c) => c.id === r.customer_id) }))
        .filter((r) => r.customers);
      if (lim) uit = uit.slice(lim[0], lim[1] + 1);
      if (single) return { data: uit[0] || null, error: null };
      return { data: uit, error: null };
    }
    return b;
  }
  return { from: (t) => builder(t), tabellen: T };
}

// ── Data: vandaag = 10-12-2026 (Amsterdam), 12:00 ─────────────────────────────
const NU = new Date('2026-12-10T11:00:00Z');
const klant = (id, extra = {}) => ({ id, first_name: 'Test' + id, last_name: 'X', phone: '+32400000000', is_test: false, archived_at: null, anonymized_at: null, ...extra });
const factuur = (id, customer_id, extra = {}) => ({
  id, customer_id, status: 'open', amount_total: 100, amount_paid: 0, credited_amount: 0,
  issue_date: '2026-12-01', due_date: '2026-12-15', invoice_number: 'F-' + id, is_test: false,
  payment_url: 'https://pay.example.invalid/' + id, tl_subscription_id: null, ...extra,
});

function basisData() {
  return {
    app_settings: [
      { key: 'dunning_duwtje', value: { aan: true, indienen: false, max_per_tick: 8 } },
      { key: 'dunning_office_hours', value: { start: '08:00', end: '20:00', days: [0, 1, 2, 3, 4, 5, 6], tz: 'Europe/Amsterdam' } },
    ],
    whatsapp_meta_templates: [{ id: 'wmt1', name: 'betaalherinnering_vriendelijk_v1', language: 'nl', status: 'APPROVED', last_synced_at: NU.toISOString() }],
    dunning_templates: [{ id: 'dt1', meta_template_name: 'betaalherinnering_vriendelijk_v1', kind: 'whatsapp', is_active: true }],
    customers: [
      klant('A'), klant('B'), klant('C'), klant('D'), klant('E'), klant('T', { is_test: true }), klant('G'),
    ],
    invoices: [
      factuur('1', 'A'),                                        // ✔ kandidaat
      factuur('2', 'B'),                                        // ✘ lopende aanmaanrun
      factuur('3', 'C', { due_date: '2026-12-05' }),            // ✘ vervallen
      factuur('4', 'C'),                                        // ✘ klant heeft vervallen factuur
      factuur('5', 'D', { credited_amount: 20 }),               // ✘ gecrediteerd
      factuur('6', 'E', { issue_date: '2026-12-08' }),          // ✘ te recent
      factuur('7', 'T'),                                        // ✘ testklant
      factuur('8', 'G'),                                        // ✘ betaalafspraak
    ],
    dunning_workflow_runs: [{ id: 'r1', customer_id: 'B', status: 'active' }],
    payment_arrangements: [{ id: 'pa1', customer_id: 'G', status: 'ACTIEF' }],
    mentor_commissie_incasso: [], subscriptions: [], pending_actions: [],
    whatsapp_conversations: [], whatsapp_messages: [], joost_conversation_state: [],
    dunning_duwtjes: [], dunning_log: [],
  };
}

const verzonden = [];
const nepAntwoorden = [];
mock.module(url('api/supabase.js'), { namedExports: { supabaseAdmin: null, checkCronAuth: () => ({ ok: true }) } });
mock.module(url('api/_lib/lms-stilte.js'), {
  namedExports: {
    haalStilteStand: async () => ({ bron_status: 'gelezen', stiltes: new Map(), vangnet: new Set() }),
    stilteBlokkade: () => null,
  },
});
mock.module(url('api/_lib/iris/joost-pauze.js'), {
  namedExports: { haalIrisPauzeStand: async () => ({ aan: false, beloftes: new Map() }), irisPauzeBlokkade: () => null },
});
mock.module(url('api/_lib/dunning-step-executors.js'), {
  namedExports: {
    executeWhatsappStep: async (args) => {
      if (nepAntwoorden.length) return nepAntwoorden.shift();
      verzonden.push({ klant: args.customer.id, factuur: args.openInvoices[0].id, template: args.step.config.template_id });
      return { status: 'ok', log_event: 'whatsapp_sent', log_payload: { meta_wamid: 'wamid.' + verzonden.length, message_id: null, conversation_id: 'conv' } };
    },
  },
});

const { runDuwtje } = await import('../api/_lib/dunning-duwtje-server.js');

test('ronde: alleen de juiste factuur gaat weg, één keer, met spoor', async () => {
  const db = maakDb(basisData());
  const r = await runDuwtje({ db, nu: NU });
  assert.equal(r.niet_verzonden_omdat, null, JSON.stringify(r.template));
  assert.deepEqual(r.kandidaten.map((k) => k.invoice_id), ['1']);
  assert.deepEqual(verzonden.map((v) => v.factuur), ['1']);
  assert.equal(verzonden[0].template, 'dt1');
  assert.equal(db.tabellen.dunning_duwtjes[0].status, 'verstuurd');
  assert.equal(r.overgeslagen.lopende_aanmaanrun, 1);
  assert.equal(r.overgeslagen.vervallen, 1);
  assert.equal(r.overgeslagen.klant_heeft_vervallen_factuur, 1);
  assert.equal(r.overgeslagen.gecrediteerd, 1);
  assert.equal(r.overgeslagen.te_recent, 1);
  assert.equal(r.overgeslagen.testklant, 1);
  assert.equal(r.overgeslagen.betaalafspraak, 1);
  assert.ok(db.tabellen.dunning_log.some((l) => l.event_type === 'duwtje_sent'));
  assert.ok(db.tabellen.dunning_log.some((l) => l.event_type === 'duwtje_ronde'));

  // Tweede ronde: niets meer (max 1 per factuur).
  const r2 = await runDuwtje({ db, nu: NU });
  assert.equal(r2.kandidaten.length, 0);
  assert.equal(r2.overgeslagen.al_geduwd, 1);
  assert.equal(verzonden.length, 1);
});

test('dry-run: duwtje uit of template niet goedgekeurd → lijst wel, verzending niet', async () => {
  verzonden.length = 0;
  const d1 = basisData(); d1.app_settings[0].value.aan = false;
  const r1 = await runDuwtje({ db: maakDb(d1), nu: NU });
  assert.equal(r1.kandidaten.length, 1);
  assert.match(r1.niet_verzonden_omdat, /staat uit/);

  const d2 = basisData(); d2.whatsapp_meta_templates[0].status = 'SUBMITTED';
  d2.whatsapp_meta_templates[0].last_synced_at = null;
  const r2 = await runDuwtje({ db: maakDb(d2), nu: NU });
  assert.match(r2.niet_verzonden_omdat, /niet goedgekeurd/);

  const r3 = await runDuwtje({ db: maakDb(basisData()), nu: NU, forceerDryRun: true });
  assert.equal(r3.niet_verzonden_omdat, 'dry-run gevraagd');
  assert.equal(verzonden.length, 0);
});

test('buiten kantooruren, tabel ontbreekt, of vandaag al WhatsApp → niets', async () => {
  verzonden.length = 0;
  const nacht = new Date('2026-12-10T23:30:00Z');
  const r1 = await runDuwtje({ db: maakDb(basisData()), nu: nacht });
  assert.match(r1.niet_verzonden_omdat || '', /kantooruren|vervallen/);

  const d2 = basisData(); d2.__fout = { dunning_duwtjes: { code: '42P01', message: 'relation does not exist' } };
  const r2 = await runDuwtje({ db: maakDb(d2), nu: NU });
  assert.match(r2.niet_verzonden_omdat, /dunning_duwtjes ontbreekt/);

  const d3 = basisData();
  d3.whatsapp_conversations.push({ id: 'cA', customer_id: 'A' });
  d3.whatsapp_messages.push({ conversation_id: 'cA', direction: 'out', sent_at: '2026-12-10T08:00:00Z' });
  const r3 = await runDuwtje({ db: maakDb(d3), nu: NU });
  assert.equal(r3.kandidaten.length, 0);
  assert.equal(r3.overgeslagen.vandaag_al_whatsapp, 1);
  assert.equal(verzonden.length, 0);
});

test('factuur intussen betaald → niet sturen, rij overgeslagen', async () => {
  verzonden.length = 0;
  const d = basisData();
  const db = maakDb(d);
  // Betaal de factuur net na de selectie: herlezen vangt het.
  const orig = db.from;
  let geteld = 0;
  db.from = (t) => {
    if (t === 'invoices' && ++geteld === 2) d.invoices[0].amount_paid = 100;
    return orig(t);
  };
  const r = await runDuwtje({ db, nu: NU });
  assert.equal(verzonden.length, 0);
  assert.equal(d.dunning_duwtjes[0].status, 'overgeslagen');
  assert.equal(r.mislukt[0].reden, 'betaald');
});

test('wachtrij staat in het spoor (zelfde factuurdatum → op factuurnummer) en vervaldag vandaag telt morgen als vervallen', async () => {
  verzonden.length = 0;
  const d = basisData();
  d.app_settings[0].value = { aan: false, indienen: false, max_per_tick: 1 };
  d.invoices = [factuur('9', 'B', { invoice_number: '2026 / 2488' }), factuur('1', 'A', { invoice_number: '2026 / 2466' })];
  d.dunning_workflow_runs = [];
  const db = maakDb(d);
  const r = await runDuwtje({ db, nu: NU });
  assert.deepEqual(r.kandidaten.map((k) => k.factuur), ['2026 / 2466']);
  assert.deepEqual(r.wachtrij_lijst.map((k) => k.factuur), ['2026 / 2488']);
  const spoor = db.tabellen.dunning_log.find((l) => l.event_type === 'duwtje_ronde');
  assert.deepEqual(spoor.payload.wachtrij_lijst.map((k) => k.factuur), ['2026 / 2488']);

  const d2 = basisData();
  d2.invoices = [factuur('1', 'A', { due_date: '2026-12-10', issue_date: '2026-11-26' })];
  const vandaag = await runDuwtje({ db: maakDb(d2), nu: NU, forceerDryRun: true });
  assert.equal(vandaag.kandidaten.length, 1);
  const morgen = await runDuwtje({ db: maakDb(d2), nu: new Date('2026-12-11T09:00:00Z'), forceerDryRun: true });
  assert.equal(morgen.kandidaten.length, 0);
  assert.equal(verzonden.length, 0);
});

test('429 van het klantnummer: herkansing, en blijft het 429 dan telt de poging niet mee', async () => {
  verzonden.length = 0;
  const d = basisData();
  d.invoices = [factuur('1', 'A'), factuur('2', 'B', { invoice_number: 'F-zz' })];
  d.dunning_workflow_runs = [];
  const db = maakDb(d);
  const slaap = async () => {};
  const r429 = { status: 'failed', log_event: 'whatsapp_send_failed', log_payload: { http_status: 429, error: 'Too many requests for one number' } };
  nepAntwoorden.push({ ...r429 }, { ...r429 });
  const r = await runDuwtje({ db, nu: NU, slaap });
  assert.equal(r.uitgesteld.length, 1);
  assert.equal(r.mislukt.length, 0);
  assert.equal(verzonden.length, 0, 'na een blijvende 429 stopt de ronde');
  const rij = db.tabellen.dunning_duwtjes.find((x) => x.invoice_id === '1');
  assert.equal(rij.status, 'mislukt');
  assert.equal(rij.pogingen, 0, '429 telt niet als poging');

  // Volgende ronde: 429 → herkansing lukt → verstuurd; daarna de tweede.
  nepAntwoorden.push({ ...r429 });
  const r2 = await runDuwtje({ db, nu: NU, slaap });
  assert.deepEqual(r2.verstuurd.map((v) => v.invoice_id).sort(), ['1', '2']);
  assert.equal(db.tabellen.dunning_duwtjes.find((x) => x.invoice_id === '1').status, 'verstuurd');
  const spoor = db.tabellen.dunning_log.filter((l) => l.event_type === 'duwtje_ronde').pop();
  assert.equal(spoor.payload.wa_rem.opnieuw_gelukt, 1);
});

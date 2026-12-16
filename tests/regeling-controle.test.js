import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beoordeelRegeling, openFacturen, isOpen } from '../api/_lib/regeling-controle.js';
import { controleerRegelingen } from '../api/_lib/regeling-lms.js';

const f = (id, nr, due, over = {}) => ({ id, invoice_number: nr, status: 'open', due_date: due, amount_total: 500, amount_paid: 0, credited_amount: 0, is_test: false, ...over });

//  Wim (gemeten 16 dec): september 2026/1871 beloofd 23/11, oktober 2026/2114 beloofd 21/12.
const WIM = { afspraken: [
  { factuur_id: 'sep', nummer: '2026 / 1871', keuze: 'betalen', beloofd_op: '2026-11-23' },
  { factuur_id: 'okt', nummer: '2026 / 2114', keuze: 'betalen', beloofd_op: '2026-12-21' },
] };

test('vóór de beloofde dag: loopt, ook al tellen er twee vervallen facturen', () => {
  const r = beoordeelRegeling(WIM, [f('sep', '2026 / 1871', '2026-09-29'), f('okt', '2026 / 2114', '2026-10-29')], '2026-11-20');
  assert.deepEqual(r, { uitkomst: 'loopt', redenen: [] });
});

test('de beloofde dag voorbij en niet betaald: verbroken, met de factuur en de datum', () => {
  const r = beoordeelRegeling(WIM, [f('sep', '2026 / 1871', '2026-09-29'), f('okt', '2026 / 2114', '2026-10-29')], '2026-12-16');
  assert.equal(r.uitkomst, 'verbroken');
  assert.deepEqual(r.redenen, ['factuur 2026 / 1871 beloofd tegen 23-11-2026, nog niet betaald']);
});

test('de beloofde dag zelf telt nog niet als gebroken', () => {
  const r = beoordeelRegeling(WIM, [f('sep', '1871', '2026-09-29'), f('okt', '2114', '2026-10-29')], '2026-11-23');
  assert.equal(r.uitkomst, 'loopt');
});

test('september betaald, oktober nog op tijd: loopt; alles betaald: nagekomen', () => {
  const betaald = { status: 'paid', amount_paid: 500 };
  assert.equal(beoordeelRegeling(WIM, [f('sep', '1871', '2026-09-29', betaald), f('okt', '2114', '2026-10-29')], '2026-12-01').uitkomst, 'loopt');
  assert.equal(beoordeelRegeling(WIM, [f('sep', '1871', '2026-09-29', betaald), f('okt', '2114', '2026-10-29', betaald)], '2026-12-22').uitkomst, 'nagekomen');
});

test('een nieuwe factuur vervalt: verbroken, ook al lopen de beloftes nog', () => {
  const r = beoordeelRegeling(WIM, [f('sep', '1871', '2026-09-29'), f('okt', '2114', '2026-10-29'), f('nov', '2026 / 2400', '2026-11-15')], '2026-11-20');
  assert.equal(r.uitkomst, 'verbroken');
  assert.deepEqual(r.redenen, ['nieuwe factuur 2026 / 2400 vervallen op 15-11-2026']);
});

test('een nieuwe factuur die nog niet vervallen is: niets aan de hand', () => {
  const r = beoordeelRegeling(WIM, [f('sep', '1871', '2026-09-29'), f('okt', '2114', '2026-10-29'), f('dec', '2026 / 2600', '2026-12-29')], '2026-11-20');
  assert.equal(r.uitkomst, 'loopt');
});

test('gekrediteerd of verschoven telt niet als gebroken belofte; gecrediteerd/concept/test is niet open', () => {
  const reg = { afspraken: [{ factuur_id: 'a', keuze: 'gekrediteerd' }, { factuur_id: 'b', keuze: 'verschoven' }] };
  assert.equal(beoordeelRegeling(reg, [f('a', 'A', '2026-09-01'), f('b', 'B', '2026-09-01')], '2026-12-16').uitkomst, 'loopt');
  assert.equal(isOpen(f('x', 'X', '2026-09-01', { status: 'credited' })), false);
  assert.equal(isOpen(f('x', 'X', '2026-09-01', { status: 'concept' })), false);
  assert.equal(isOpen(f('x', 'X', '2026-09-01', { is_test: true })), false);
});

test('het venster: open facturen, oudste eerst, open bedrag na deelbetaling', () => {
  const lijst = openFacturen([f('okt', '2114', '2026-10-29'), f('sep', '1871', '2026-09-29', { amount_paid: 120 }), f('p', 'P', '2026-08-01', { status: 'paid' })], '2026-10-01');
  assert.deepEqual(lijst.map((x) => [x.id, x.open_bedrag, x.vervallen]), [['sep', 380, true], ['okt', 500, false]]);
});

function nepCrm(facturen) {
  return {
    from(tabel) {
      const q = { tabel, f: {} };
      const api = {
        select() { return api; },
        eq(k, v) { q.f[k] = v; return api; },
        not() { return api; },
        ilike() { return api; },
        limit() { return Promise.resolve({ data: tabel === 'onboardings' ? [{ customer_id: 'c1' }] : [], error: null }); },
        maybeSingle() { return Promise.resolve({ data: { customer_id: 'c1' }, error: null }); },
        then(ok) { return Promise.resolve({ data: tabel === 'invoices' ? facturen : [], error: null }).then(ok); },
      };
      return api;
    },
  };
}
function nepLms(regelingen) {
  const rpc = [];
  return {
    rpc_calls: rpc,
    from(tabel) {
      const api = {
        select() { return api; }, eq() { return api; },
        limit() { return Promise.resolve({ data: regelingen, error: null }); },
        maybeSingle() { return Promise.resolve({ data: { email: 'w@x' }, error: null }); },
      };
      return api;
    },
    async rpc(naam, args) { rpc.push({ naam, args }); return { data: args.p_uitkomst === 'verbroken' ? 'heropend' : 'nagekomen', error: null }; },
  };
}

test('ochtendcontrole: verbroken = dossier terug via hlms_admin_regeling_controle; dry schrijft niets', async () => {
  const facturen = [f('sep', '2026 / 1871', '2026-09-29'), f('okt', '2026 / 2114', '2026-10-29')];
  const reg = [{ id: 'r1', naam: 'Wim', student_id: 's1', crm_onboarding_id: '91ac9254-60fd-4b94-875d-5483de6a8e6e', ...WIM }];
  const lmsDry = nepLms(reg);
  const dry = await controleerRegelingen({ dry: true }, { crm: nepCrm(facturen), lms: lmsDry, vandaag: '2026-12-16' });
  assert.equal(dry.items[0].uitkomst, 'verbroken');
  assert.equal(lmsDry.rpc_calls.length, 0);
  const lms = nepLms(reg);
  const echt = await controleerRegelingen({}, { crm: nepCrm(facturen), lms, vandaag: '2026-12-16' });
  assert.equal(echt.items[0].lms, 'heropend');
  assert.equal(lms.rpc_calls[0].args.p_uitkomst, 'verbroken');
  assert.match(lms.rpc_calls[0].args.p_tekst, /^Regeling niet nagekomen: factuur 2026 \/ 1871 beloofd tegen 23-11-2026/);
});

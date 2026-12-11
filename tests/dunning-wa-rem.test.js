// Pauze tussen WhatsApps van het klantnummer + herkansing na 429 (11 dec 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maakWaRem, parseMaxPerTick, isRateLimitFout, DEFAULT_WA_PAUZE_MS } from '../api/_lib/dunning-tick-spreiding.js';

function nepKlok() {
  let t = 0;
  const geslapen = [];
  return { klok: () => t, slaap: async (ms) => { geslapen.push(ms); t += ms; }, geslapen, verder: (ms) => { t += ms; } };
}
const ok = () => ({ status: 'ok', log_event: 'whatsapp_sent', log_payload: {} });
const r429 = () => ({ status: 'failed', log_event: 'whatsapp_send_failed', log_payload: { http_status: 429, error: 'Too many requests for one number' } });

test('pauze tussen twee sends, eerste meteen', async () => {
  const k = nepKlok();
  const rem = maakWaRem({ pauzeMs: 10_000, slaap: k.slaap, klok: k.klok });
  await rem.verstuur(ok); k.verder(3000);
  await rem.verstuur(ok);
  assert.deepEqual(k.geslapen, [7000]);
});

test('429 → 30 s wachten, één herkansing, pauze verdubbeld', async () => {
  const k = nepKlok();
  const rem = maakWaRem({ pauzeMs: 10_000, slaap: k.slaap, klok: k.klok });
  const antwoorden = [r429(), ok()];
  const r = await rem.verstuur(() => antwoorden.shift());
  assert.equal(r.status, 'ok');
  assert.equal(r.log_payload.opnieuw_na_429, true);
  assert.equal(rem.stand().pauze_ms, 20_000);
  assert.deepEqual(k.geslapen, [30_000]);
});

test('429 ook na herkansing → afgeremd (geen gewone fout)', async () => {
  const k = nepKlok();
  const rem = maakWaRem({ slaap: k.slaap, klok: k.klok });
  const r = await rem.verstuur(r429);
  assert.equal(r.afgeremd, true);
  assert.equal(rem.stand().rate_limits, 2);
});

test('gewone fout → geen herkansing', async () => {
  const k = nepKlok();
  const rem = maakWaRem({ slaap: k.slaap, klok: k.klok });
  let n = 0;
  const r = await rem.verstuur(() => { n++; return { status: 'failed', log_payload: { meta_code: 132000 } }; });
  assert.equal(n, 1);
  assert.notEqual(r.afgeremd, true);
});

test('instelling wa_pauze_sec en herkenning van de 360dialog-tekst', () => {
  assert.equal(parseMaxPerTick({}).wa_pauze_ms, DEFAULT_WA_PAUZE_MS);
  assert.equal(parseMaxPerTick({ wa_pauze_sec: 15 }).wa_pauze_ms, 15_000);
  assert.equal(parseMaxPerTick({ wa_pauze_sec: 0 }).wa_pauze_ms, DEFAULT_WA_PAUZE_MS);
  assert.equal(isRateLimitFout({ log_payload: { error: 'Too many requests for one number' } }), true);
});

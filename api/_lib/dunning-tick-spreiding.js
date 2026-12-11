// api/_lib/dunning-tick-spreiding.js
//
// Spreiding en samenhang van de aanmaanmotor per uurlijkse tick. PURE helpers
// (+ één fail-soft settings-lezer).
//
// ── WAAROM ───────────────────────────────────────────────────────────────────
// 1) Spreiding. De dagcap (1 WhatsApp + 1 e-mail per klant per dag) beschermt
//    de KLANT, niet Meta: zet je 80 vastgelopen runs tegelijk weer op gang, dan
//    vertrekken er in één tick 80 WhatsApps — en Meta antwoordt met 429's. Een
//    plafond PER TICK (per kanaal) verdeelt zo'n golf over de kantooruren.
// 2) Rem bij 429. Zegt Meta "te veel", dan sturen we in deze tick geen
//    WhatsApp meer; de rest schuift door naar het volgende uur.
// 3) Mail los van een mislukte WhatsApp. Een ronde is WhatsApp → e-mail. Faalde
//    de WhatsApp, dan bleef de run op die stap staan en ging de e-mail nooit
//    weg (oktober–december 2026: van ~200 naar 0 mails per maand). De e-mail
//    van dezelfde ronde gaat nu meteen mee; komt de WhatsApp later alsnog door,
//    dan slaat de motor de al verstuurde e-mail over (zie isAlVerstuurd).

export const TICK_SETTING_KEY = 'dunning_max_sends_per_tick';
export const DEFAULT_MAX_PER_TICK = Object.freeze({ whatsapp: 15, email: 30 });

// ── Pauze tussen twee WhatsApps (11 dec 2026) ───────────────────────────────
// 360dialog weigert met HTTP 429 "Too many requests for one number" als één
// AFZENDERnummer te snel na elkaar verstuurt. Gemeten op 11 dec: berichten
// ~4 s uit elkaar → het 1e en 2e gaan, het 3e krijgt 429 (duwtje én motor).
// Het gaat dus om het klantnummer zelf, niet om de ontvanger. Daarom: een
// vaste pauze tussen twee sends, en bij een 429 even wachten, één keer
// opnieuw, en de pauze voor de rest van deze ronde verdubbelen.
// Instelbaar via app_settings dunning_max_sends_per_tick.wa_pauze_sec (1..60).
export const DEFAULT_WA_PAUZE_MS = 10_000;
export const WA_WACHT_NA_429_MS = 30_000;
export const MAX_WA_PAUZE_MS = 60_000;

/** { whatsapp, email, wa_pauze_ms } uit de app_settings-waarde; onzin → default. */
export function parseMaxPerTick(value) {
  const v = (value && typeof value === 'object') ? value : {};
  const lees = (k) => {
    const n = Number(v[k]);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_PER_TICK[k];
  };
  const sec = Number(v.wa_pauze_sec);
  const wa_pauze_ms = Number.isFinite(sec) && sec >= 1 && sec <= 60 ? Math.round(sec * 1000) : DEFAULT_WA_PAUZE_MS;
  return { whatsapp: lees('whatsapp'), email: lees('email'), wa_pauze_ms };
}

const echteSlaap = (ms) => new Promise((ok) => setTimeout(ok, Math.max(0, Number(ms) || 0)));

/**
 * Rem voor WhatsApp-sends vanaf één afzendernummer binnen één cron-aanroep.
 *   rem.wachttijd()      ms tot de volgende send mag (0 = meteen)
 *   rem.verstuur(fn)     wacht de pauze af, roept fn() (geeft een stepResult),
 *                        en bij een rate-limit: pauze ×2 (max 60 s), 30 s
 *                        wachten, één keer opnieuw. Blijft het een
 *                        rate-limit, dan krijgt het resultaat `afgeremd: true`:
 *                        dat is AFREMMEN, geen fout van de klant — de caller
 *                        telt het niet als mislukte poging.
 */
export function maakWaRem({
  pauzeMs = DEFAULT_WA_PAUZE_MS, wachtNa429Ms = WA_WACHT_NA_429_MS,
  slaap = echteSlaap, klok = () => Date.now(),
} = {}) {
  let laatste = null;
  let pauze = Math.max(0, Number(pauzeMs) || 0);
  let aantal429 = 0;
  let opnieuwGelukt = 0;
  const wachttijd = () => (laatste == null ? 0 : Math.max(0, laatste + pauze - klok()));
  const poging = async (fn) => {
    const w = wachttijd();
    if (w > 0) await slaap(w);
    try { return await fn(); } finally { laatste = klok(); }
  };
  return {
    wachttijd,
    stand: () => ({ pauze_ms: pauze, rate_limits: aantal429, opnieuw_gelukt: opnieuwGelukt }),
    async verstuur(fn) {
      const eerste = await poging(fn);
      if (!isRateLimitFout(eerste)) return eerste;
      aantal429++;
      pauze = Math.min(MAX_WA_PAUZE_MS, Math.max(pauze * 2, 1000));
      await slaap(wachtNa429Ms);
      const tweede = await poging(fn);
      if (!isRateLimitFout(tweede)) {
        opnieuwGelukt++;
        if (tweede && tweede.log_payload) tweede.log_payload = { ...tweede.log_payload, opnieuw_na_429: true };
        return tweede;
      }
      aantal429++;
      return { ...tweede, afgeremd: true };
    },
  };
}

export async function readMaxSendsPerTickSetting(db) {
  try {
    const { data } = await db.from('app_settings').select('value').eq('key', TICK_SETTING_KEY).maybeSingle();
    return data ? parseMaxPerTick(data.value) : { ...DEFAULT_MAX_PER_TICK };
  } catch (e) {
    console.warn('[dunning-tick-spreiding] setting fail-soft, default:', e?.message || e);
    return { ...DEFAULT_MAX_PER_TICK };
  }
}

// Meta-codes die "rustiger aan" betekenen: 4 (app-limiet), 80007 (WABA-limiet),
// 130429 (doorvoer), 131048 (spamlimiet), 131056 (te veel naar hetzelfde nummer).
const RATE_LIMIT_CODES = new Set([4, 80007, 130429, 131048, 131056]);

/** True als een mislukte stap een rate-limit van Meta was. */
export function isRateLimitFout(stepResult) {
  const p = (stepResult && stepResult.log_payload) || {};
  if (Number(p.http_status) === 429) return true;
  const code = Number(p.meta_code);
  if (Number.isFinite(code) && RATE_LIMIT_CODES.has(code)) return true;
  return /too many requests/i.test(String(p.error || p.meta_message || ''));
}

function kanaal(stepType) {
  if (stepType === 'whatsapp') return 'whatsapp';
  if (stepType === 'email') return 'email';
  return null;
}

/**
 * De send-stappen die direct na `stap` volgen (zonder wait/task ertussen) op
 * een ANDER kanaal — "de rest van dezelfde ronde". Voor de Aanmaningen-flow is
 * dat de e-mail na een WhatsApp.
 */
export function restVanRonde(steps, stap) {
  if (!stap) return [];
  const eigen = kanaal(stap.step_type);
  const na = (steps || [])
    .filter((s) => s.step_order > stap.step_order)
    .sort((a, b) => a.step_order - b.step_order);
  const uit = [];
  for (const s of na) {
    const k = kanaal(s.step_type);
    if (!k) break;            // wait/task/stop sluit de ronde af
    if (k === eigen) break;   // zelfde kanaal = volgende ronde, niet deze
    uit.push(s);
  }
  return uit;
}

/** Event-types die "dit bericht is echt weg" betekenen, per kanaal. */
export function sentEventVoor(stepType) {
  if (stepType === 'whatsapp') return 'whatsapp_sent';
  if (stepType === 'email') return 'email_sent';
  return null;
}

/**
 * Is deze stap van deze run al eens verstuurd? Fail-soft naar `false` zou een
 * dubbel bericht kunnen geven, dus bij een leesfout gooien we door: de caller
 * slaat de stap dan deze tick over (liever een uur later dan twee keer).
 */
export async function isAlVerstuurd(db, runId, step) {
  const evt = sentEventVoor(step && step.step_type);
  if (!evt || !runId || !step?.id) return false;
  const { data, error } = await db
    .from('dunning_log')
    .select('id')
    .eq('run_id', runId)
    .eq('step_id', step.id)
    .eq('event_type', evt)
    .limit(1);
  if (error) throw new Error(error.message);
  return Array.isArray(data) && data.length > 0;
}

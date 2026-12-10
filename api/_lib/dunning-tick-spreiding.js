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

/** { whatsapp, email } uit de app_settings-waarde; onzin → default per kanaal. */
export function parseMaxPerTick(value) {
  const v = (value && typeof value === 'object') ? value : {};
  const lees = (k) => {
    const n = Number(v[k]);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_PER_TICK[k];
  };
  return { whatsapp: lees('whatsapp'), email: lees('email') };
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
  return Number.isFinite(code) && RATE_LIMIT_CODES.has(code);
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

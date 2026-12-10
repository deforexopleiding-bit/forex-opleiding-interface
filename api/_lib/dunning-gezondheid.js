// api/_lib/dunning-gezondheid.js
//
// Rekenkern van de gezondheidscontrole van de aanmaanmotor. PURE.
//
// ── WAAROM ───────────────────────────────────────────────────────────────────
// Van 8 oktober tot 10 december 2026 verstuurde de motor nagenoeg niets: elke
// WhatsApp van ronde 1 faalde met #132000 en de e-mails erachter bleven
// hangen. Niemand zag het, want een motor die stil faalt ziet er van buiten
// net zo uit als een motor zonder werk. Deze controle maakt het verschil
// zichtbaar: er IS werk (runs die al uren klaarstaan) maar er gaat niets weg,
// of dezelfde template faalt keer op keer.
//
// Zelfde regel als cron-iris-gezondheid: een meting die niet lukte heet NIET
// GEMETEN, nooit 0 of ok.

export const DEFAULT_GRENZEN = Object.freeze({
  stil_uren: 24,              // zoveel uur geen enkel aanmaanbericht terwijl er werk klaarstaat
  template_fouten: 3,         // zoveel keer dezelfde template+foutcode in 24 uur
  rate_limits: 5,             // zoveel 429's van Meta in 24 uur
  nieuw_needs_attention: 1,   // zoveel runs die in 24 uur op "mens nodig" vielen
});

export function parseGrenzen(value) {
  const v = (value && typeof value === 'object') ? value : {};
  const uit = {};
  for (const [k, d] of Object.entries(DEFAULT_GRENZEN)) {
    const n = Number(v[k]);
    uit[k] = Number.isFinite(n) && n > 0 ? n : d;
  }
  return uit;
}

/** Groepeer mislukte WhatsApps per template + foutcode. */
export function groepeerFouten(rijen) {
  const per = new Map();
  for (const r of rijen || []) {
    const p = (r && r.payload) || {};
    const tpl = p.meta_template_name || p.template_id || 'onbekend';
    const code = p.meta_code != null ? String(p.meta_code) : (r.event_type || 'onbekend');
    const sleutel = tpl + ' · ' + code;
    per.set(sleutel, (per.get(sleutel) || 0) + 1);
  }
  return Array.from(per.entries())
    .map(([sleutel, aantal]) => ({ sleutel, aantal }))
    .sort((a, b) => b.aantal - a.aantal);
}

/**
 * @param {object} m  metingen; elk veld is een getal, of null = niet gemeten
 *   m.verstuurd_stil_venster  aanmaanberichten (WA+mail) in de laatste stil_uren
 *   m.klaarstaande_runs       actieve runs die al >2 uur klaarstaan (werk dat er is)
 *   m.fouten                  [{sleutel, aantal}] uit groepeerFouten (of null)
 *   m.rate_limits             aantal 429's in 24 uur
 *   m.nieuw_needs_attention   runs die in 24 uur op needs_attention vielen
 * @returns {{ gezond:boolean, problemen:string[], niet_gemeten:string[] }}
 */
export function beoordeel(m, grenzenRaw) {
  const g = parseGrenzen(grenzenRaw);
  const problemen = [];
  const nietGemeten = [];
  const leeg = (x) => x == null || (typeof x === 'number' && !Number.isFinite(x));

  if (leeg(m.verstuurd_stil_venster) || leeg(m.klaarstaande_runs)) {
    nietGemeten.push('verzendingen / klaarstaand werk');
  } else if (m.verstuurd_stil_venster === 0 && m.klaarstaande_runs > 0) {
    problemen.push(`De motor heeft ${g.stil_uren} uur geen enkel aanmaanbericht kunnen versturen, `
      + `terwijl er ${m.klaarstaande_runs} run(s) klaarstaan.`);
  }

  if (m.fouten == null) {
    nietGemeten.push('herhaalde template-fouten');
  } else {
    for (const f of m.fouten) {
      if (f.aantal >= g.template_fouten) {
        problemen.push(`Template faalt herhaald: ${f.sleutel} — ${f.aantal}× in 24 uur.`);
      }
    }
  }

  if (leeg(m.rate_limits)) nietGemeten.push('429 van Meta');
  else if (m.rate_limits >= g.rate_limits) {
    problemen.push(`Meta remt af: ${m.rate_limits}× een rate-limit (429) in 24 uur.`);
  }

  if (leeg(m.nieuw_needs_attention)) nietGemeten.push('runs die op een mens wachten');
  else if (m.nieuw_needs_attention >= g.nieuw_needs_attention) {
    problemen.push(`${m.nieuw_needs_attention} run(s) vielen in 24 uur op "mens nodig" (3× mislukt) en staan stil.`);
  }

  if (nietGemeten.length) problemen.push('NIET GEMETEN: ' + nietGemeten.join(', '));
  return { gezond: problemen.length === 0, problemen, niet_gemeten: nietGemeten };
}

export function alarmTekst(oordeel, cijfers) {
  if (!oordeel || oordeel.gezond) return null;
  const regels = ['Aanmaanmotor — punten die aandacht vragen:', ''];
  for (const p of oordeel.problemen) regels.push('• ' + p);
  if (cijfers) {
    regels.push('', 'Cijfers (24 uur):');
    for (const [k, v] of Object.entries(cijfers)) regels.push(`  ${k}: ${v == null ? 'NIET GEMETEN' : (typeof v === 'object' ? JSON.stringify(v) : v)}`);
  }
  return regels.join('\n');
}

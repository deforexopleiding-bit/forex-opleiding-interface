// api/_lib/dunning-meta-params.js
//
// Welke parameters stuurt de aanmaanmotor naar Meta? PURE — geen DB, geen HTTP.
//
// ── WAAROM ───────────────────────────────────────────────────────────────────
// Tot 10 dec 2026 bouwde de motor de positionele parameters uit de body van
// het eigen dunning_templates-record (body-scan). Die body is in het CRM
// bewerkbaar; Meta's goedgekeurde template niet. Zodra iemand de body
// aanpaste (de betaallink-zin eruit), stuurde de motor 4 parameters terwijl
// Meta er 5 verwachtte → #132000, elke dag opnieuw, voor elke klant. Twee
// keer gebeurd (juli en oktober), beide keren stil.
//
// Sindsdien is de MAPPING van de goedgekeurde Meta-template leidend
// (whatsapp_meta_templates.meta_param_mapping.body, vastgelegd bij indienen:
// {"1":"klant.voornaam", …, "5":"factuur.betaal_link"}). Dat is dezelfde bron
// die de inbox (inbox-send-template) al gebruikt. De body-scan blijft enkel
// als terugval voor templates zonder mapping.
//
// ── NOOIT STIL FOUT ──────────────────────────────────────────────────────────
// Klopt het aantal niet met de goedgekeurde Meta-tekst, dan sturen we NIETS
// naar Meta maar geven een fout terug met een leesbare reden. De executor
// maakt daar een 'failed' van (zichtbaar, retry, bewaking) — geen
// halflege berichten, geen lege parameters.

import { resolveVariableValue, resolveVariables } from './template-variables.js';
import {
  buildMetaTemplateVariables,
  diagnoseTemplatePlaceholders,
  ANY_PLACEHOLDER_RE,
} from './dunning-template-placeholders.js';

/** De body-mapping van een whatsapp_meta_templates-rij, of null. */
export function leesBodyMapping(metaRij) {
  const m = metaRij && metaRij.meta_param_mapping;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const body = (m.body && typeof m.body === 'object' && !Array.isArray(m.body)) ? m.body : null;
  if (!body) return null;
  const nums = Object.keys(body).filter((k) => /^\d+$/.test(k));
  return nums.length ? body : null;
}

/** Aantal UNIEKE {{…}}-plekken in een tekst (named of positioneel). */
export function telUniekePlaceholders(tekst) {
  const s = String(tekst || '');
  const gezien = new Set();
  ANY_PLACEHOLDER_RE.lastIndex = 0;
  let m;
  while ((m = ANY_PLACEHOLDER_RE.exec(s))) {
    const k = m[1].trim();
    if (k) gezien.add(k);
  }
  return gezien.size;
}

/**
 * Sleutels uit de mapping in positievolgorde. Fout als de posities niet
 * aaneensluitend 1..N zijn of een sleutel leeg is — zo'n mapping zou Meta
 * een verschoven bericht sturen.
 */
export function mappingSleutels(bodyMapping) {
  const posities = Object.keys(bodyMapping || {})
    .filter((k) => /^\d+$/.test(k))
    .map(Number)
    .sort((a, b) => a - b);
  for (let i = 0; i < posities.length; i++) {
    if (posities[i] !== i + 1) {
      return { keys: [], fout: `posities niet aaneensluitend (${posities.join(',')})` };
    }
  }
  const keys = posities.map((p) => bodyMapping[String(p)]);
  const leeg = keys.findIndex((k) => typeof k !== 'string' || !k.trim());
  if (leeg >= 0) return { keys: [], fout: `positie ${leeg + 1} heeft geen variabele` };
  return { keys: keys.map((k) => k.trim()), fout: null };
}

/**
 * Alle variabele-sleutels die deze verzending nodig heeft — mapping + eigen
 * body. Gebruikt om te beslissen of de betaallink vooraf opgehaald moet worden.
 */
export function benodigdeSleutels(metaRij, dunningBody) {
  const uit = new Set();
  const mapping = leesBodyMapping(metaRij);
  if (mapping) for (const v of Object.values(mapping)) if (typeof v === 'string') uit.add(v.trim());
  for (const k of diagnoseTemplatePlaceholders(dunningBody).matched) uit.add(k);
  return uit;
}

/**
 * Bouw de positionele Meta-parameters.
 *
 * @param {object}  a
 * @param {object?} a.metaRij        whatsapp_meta_templates-rij (body_text, meta_param_mapping) of null
 * @param {string}  a.dunningBody    dunning_templates.body (terugval)
 * @param {object}  a.variablesUsed  rendered.variables_used (terugval)
 * @param {object}  a.context        { customer, invoice, openInvoices } voor de mapping-resolve
 * @returns {{ bron:'meta_mapping'|'body_scan', variables:string[], keys:string[],
 *            verwacht:number|null, fout:null|{code:string, reden:string} }}
 */
export function bouwMetaParameters({ metaRij, dunningBody, variablesUsed, context }) {
  const verwacht = metaRij && metaRij.body_text ? telUniekePlaceholders(metaRij.body_text) : null;
  const mapping = leesBodyMapping(metaRij);

  if (mapping) {
    const { keys, fout } = mappingSleutels(mapping);
    if (fout) {
      return { bron: 'meta_mapping', variables: [], keys: [], verwacht,
        fout: { code: 'mapping_ongeldig', reden: `meta_param_mapping ongeldig: ${fout}` } };
    }
    if (verwacht != null && verwacht !== keys.length) {
      return { bron: 'meta_mapping', variables: [], keys, verwacht,
        fout: { code: 'param_mismatch',
          reden: `goedgekeurde Meta-tekst heeft ${verwacht} plekken, mapping ${keys.length}` } };
    }
    const variables = keys.map((k) => {
      const v = resolveVariableValue(k, context || {});
      return v == null ? '' : String(v);
    });
    return { bron: 'meta_mapping', variables, keys, verwacht, fout: null };
  }

  const variables = buildMetaTemplateVariables(dunningBody, variablesUsed || {});
  const keys = diagnoseTemplatePlaceholders(dunningBody).matched;
  if (verwacht != null && verwacht !== variables.length) {
    return { bron: 'body_scan', variables: [], keys, verwacht,
      fout: { code: 'param_mismatch',
        reden: `CRM-tekst heeft ${variables.length} variabelen, goedgekeurde Meta-tekst ${verwacht} — en er is geen mapping` } };
  }
  return { bron: 'body_scan', variables, keys, verwacht, fout: null };
}

/**
 * De tekst die de klant werkelijk ziet: de goedgekeurde Meta-tekst ingevuld.
 * Zonder Meta-tekst: de terugval (de gerenderde CRM-body).
 */
export function previewTekst({ metaRij, context, terugval }) {
  if (metaRij && metaRij.body_text) {
    const mapping = leesBodyMapping(metaRij);
    const r = resolveVariables(String(metaRij.body_text), mapping, context || {});
    if (r && r.text) return r.text;
  }
  return terugval == null ? '' : String(terugval);
}

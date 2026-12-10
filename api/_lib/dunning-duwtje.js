// api/_lib/dunning-duwtje.js
//
// "Vriendelijk duwtje" (10 dec 2026, Maxim): 7 dagen na de factuurdatum een
// WhatsApp als de factuur nog openstaat — ook als hij nog NIET vervallen is.
// Rekenkern, PURE: geen DB, geen HTTP. IO staat in dunning-duwtje-server.js.
//
// ── REGELS ───────────────────────────────────────────────────────────────────
//   * max 1 duwtje per FACTUUR, ooit (dunning_duwtjes.invoice_id is de sleutel);
//   * alleen open facturen die nog NIET vervallen zijn (vervaldatum ≥ vandaag);
//   * factuurdatum ≥ 7 dagen geleden;
//   * nooit naar: klanten in een lopende of gepauzeerde aanmaanrun, met een
//     betaalafspraak, on hold (LMS-stilte), bij incasso, met een gepauzeerd
//     gesprek, met een open actie (bv. "klant zegt al betaald"), testklanten,
//     gearchiveerde klanten; nooit voor gecrediteerde of intussen betaalde
//     facturen;
//   * klant met een VERVALLEN open factuur: geen duwtje — die zit in (of
//     gaat naar) de gewone aanmaanflow, twee verschillende tonen naast elkaar
//     zou verwarren;
//   * per klant max 1 WhatsApp per dag over alle stromen heen (dagcap): heeft
//     de klant vandaag al een WhatsApp van ons gekregen, dan morgen;
//   * per klant hoogstens één duwtje per ronde (de oudste factuur eerst).

import { openAmount } from './dunning-template-render.js';

export const DUWTJE_SETTING_KEY = 'dunning_duwtje';

// De nieuwe Meta-template. De tekst is gebaseerd op de bestaande "Vriendelijk
// duwtje"-tekst ("Misschien had je 'm gemist…"), aangevuld met factuurnummer,
// openstaand bedrag, de vervaldatum in de toekomst en de betaallink. Geen
// persoonsnaam als ondertekening.
export const DUWTJE_TEMPLATE = Object.freeze({
  name: 'betaalherinnering_vriendelijk_v1',
  language: 'nl',
  category: 'UTILITY',
  body_text:
    'Hoi {{klant.voornaam}},\n\n'
    + "Misschien had je 'm gemist: factuur {{factuur.nummer}} staat nog open, voor een bedrag van {{factuur.bedrag_open}}. "
    + 'Hij vervalt op {{factuur.vervaldatum}}.\n\n'
    + 'Wil je er even naar kijken? Via deze link betaal je hem meteen: {{factuur.betaal_link}}\n\n'
    + 'Heb je al betaald? Dan mag je dit bericht negeren.\n\n'
    + 'Met vriendelijke groet,\n'
    + 'Team De Forex Opleiding',
  mapping: Object.freeze({
    1: 'klant.voornaam',
    2: 'factuur.nummer',
    3: 'factuur.bedrag_open',
    4: 'factuur.vervaldatum',
    5: 'factuur.betaal_link',
  }),
  voorbeelden: Object.freeze(['Linda', '2026 / 2488', 'EUR 250,00', '15-12-2026', 'https://focus.teamleader.eu/invoice/pay/voorbeeld']),
});

export const DEFAULT_INSTELLINGEN = Object.freeze({
  aan: false,               // pas verzenden als dit true is ÉN de template goedgekeurd is
  indienen: false,          // template zelf bij 360dialog indienen als ze er nog niet staat
  na_dagen: 7,              // dagen na de factuurdatum
  max_per_tick: 8,          // zoveel per cronronde (elk halfuur)
  template_naam: DUWTJE_TEMPLATE.name,
  dunning_template_id: null, // dunning_templates-rij die de executor gebruikt
});

export function parseInstellingen(value) {
  const v = (value && typeof value === 'object' && !Array.isArray(value)) ? value : {};
  const getal = (k, min, max) => {
    const n = Number(v[k]);
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : DEFAULT_INSTELLINGEN[k];
  };
  return {
    aan: v.aan === true,
    indienen: v.indienen === true,
    na_dagen: getal('na_dagen', 1, 60),
    max_per_tick: getal('max_per_tick', 0, 50),
    template_naam: typeof v.template_naam === 'string' && v.template_naam.trim() ? v.template_naam.trim() : DUWTJE_TEMPLATE.name,
    dunning_template_id: typeof v.dunning_template_id === 'string' && v.dunning_template_id ? v.dunning_template_id : null,
  };
}

/** 'YYYY-MM-DD' min N dagen. */
export function dagenTerug(ymd, n) {
  const d = new Date(`${String(ymd).slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

const OPEN = new Set(['open', 'partially_paid', 'overdue']);

/**
 * Kies de facturen die vandaag een duwtje mogen krijgen.
 *
 * @param {object}   a
 * @param {object[]} a.facturen        open facturen met customers-embed (customer)
 * @param {string}   a.vandaagIso      'YYYY-MM-DD' (Europe/Amsterdam)
 * @param {number}   a.naDagen
 * @param {Map}      a.klantUitsluiting customer_id → reden (runs, afspraak, incasso, …)
 * @param {Set}      a.alGeduwd        invoice_ids met een dunning_duwtjes-rij
 * @param {Set}      a.vandaagAlBericht customer_ids met vandaag al een WhatsApp van ons
 * @param {number}   a.max             max aantal kandidaten
 * @returns {{ kandidaten: object[], wachtrij: object[], overgeslagen: Record<string, number>, redenen: object[] }}
 */
export function selecteerKandidaten({
  facturen, vandaagIso, naDagen = 7, klantUitsluiting = new Map(), alGeduwd = new Set(),
  vandaagAlBericht = new Set(), max = Infinity,
}) {
  const grensFactuurdatum = dagenTerug(vandaagIso, naDagen);
  const overgeslagen = {};
  const redenen = [];
  const sla = (inv, reden) => {
    overgeslagen[reden] = (overgeslagen[reden] || 0) + 1;
    redenen.push({ invoice_id: inv?.id || null, customer_id: inv?.customer_id || null, reden });
  };

  // Klanten met een vervallen open factuur → geen duwtje voor die klant.
  const klantMetVervallen = new Set();
  for (const inv of facturen || []) {
    const due = inv?.due_date ? String(inv.due_date).slice(0, 10) : null;
    if (inv?.customer_id && OPEN.has(String(inv.status)) && openAmount(inv) > 0.005 && due && due < vandaagIso) {
      klantMetVervallen.add(inv.customer_id);
    }
  }

  const geschikt = [];
  for (const inv of facturen || []) {
    const c = inv?.customers || inv?.customer || {};
    const due = inv?.due_date ? String(inv.due_date).slice(0, 10) : null;
    const issue = inv?.issue_date ? String(inv.issue_date).slice(0, 10) : null;
    if (!inv?.id || !inv.customer_id) { sla(inv, 'onvolledig'); continue; }
    if (!OPEN.has(String(inv.status))) { sla(inv, 'niet_open'); continue; }
    if (Number(inv.credited_amount) > 0) { sla(inv, 'gecrediteerd'); continue; }
    if (!(openAmount(inv) > 0.005)) { sla(inv, 'betaald'); continue; }
    if (inv.is_test === true || c.is_test === true) { sla(inv, 'testklant'); continue; }
    if (c.archived_at || c.anonymized_at) { sla(inv, 'klant_gearchiveerd'); continue; }
    if (!due) { sla(inv, 'geen_vervaldatum'); continue; }
    if (due < vandaagIso) { sla(inv, 'vervallen'); continue; }
    if (!issue) { sla(inv, 'geen_factuurdatum'); continue; }
    if (issue > grensFactuurdatum) { sla(inv, 'te_recent'); continue; }
    if (alGeduwd.has(inv.id)) { sla(inv, 'al_geduwd'); continue; }
    if (klantUitsluiting.has(inv.customer_id)) { sla(inv, klantUitsluiting.get(inv.customer_id)); continue; }
    if (klantMetVervallen.has(inv.customer_id)) { sla(inv, 'klant_heeft_vervallen_factuur'); continue; }
    if (vandaagAlBericht.has(inv.customer_id)) { sla(inv, 'vandaag_al_whatsapp'); continue; }
    geschikt.push(inv);
  }

  // Oudste factuur eerst; per klant één per ronde.
  geschikt.sort((a, b) => String(a.issue_date).localeCompare(String(b.issue_date))
    || String(a.invoice_number || '').localeCompare(String(b.invoice_number || '')));
  const perKlant = new Set();
  const kandidaten = [];
  const wachtrij = [];
  for (const inv of geschikt) {
    if (perKlant.has(inv.customer_id)) { sla(inv, 'een_per_klant_per_dag'); continue; }
    perKlant.add(inv.customer_id);
    if (kandidaten.length < max) kandidaten.push(inv);
    else wachtrij.push(inv);
  }
  return { kandidaten, wachtrij, overgeslagen, redenen };
}

/** Korte weergave van een kandidaat voor de dry-run-lijst (geen telefoon/e-mail). */
export function kandidaatRegel(inv) {
  return {
    invoice_id: inv.id,
    factuur: inv.invoice_number || null,
    customer_id: inv.customer_id,
    factuurdatum: inv.issue_date ? String(inv.issue_date).slice(0, 10) : null,
    vervaldatum: inv.due_date ? String(inv.due_date).slice(0, 10) : null,
    open: Math.round(openAmount(inv) * 100) / 100,
    status: inv.status,
  };
}

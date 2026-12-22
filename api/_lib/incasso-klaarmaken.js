// api/_lib/incasso-klaarmaken.js
//
// "MAAK KLAAR VOOR INCASSO" (Maxim, 22 dec 2026) — puur, zonder databank.
//
// Eén knop op de kaart in het LMS. Het CRM maakt eerst een PLAN (alleen lezen);
// pas na bevestiging worden de stappen uitgevoerd (incasso-klaarmaken-server.js):
//   1. abonnementen stoppen   (NOOIT soort incasso_regeling: dat is de regeling
//                              zelf, bv. termijnen via het bureau);
//   2. open facturen crediteren (behalve de ene factuur die al het volledige
//                              restbedrag draagt);
//   3. één CONCEPTfactuur voor het restbedrag = getekende offerte − alles wat
//                              betaald is. Boeken doet Maxim zelf in het CRM.
//
// STAPPEN ALS STATUS: de vinkjes van Doorgezet worden afgeleid uit wat er in
// het CRM staat (`stappenStand`). Enkel "Dossier verstuurd" blijft een klik.

import { openstaand } from './incasso-traject.js';
import { openBedrag, betaaldBedrag, isVolledigGecrediteerd } from './factuur-betaald.js';

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const dag = (d) => (d ? String(d).slice(0, 10) : null);
const laag = (s) => String(s || '').toLowerCase();

export const BEDENKTIJD_DAGEN = 14;
/** Restbedrag en factuur mogen enkele centen verschillen (btw-afronding). */
export const CENT_MARGE = 0.05;

export const isConceptFactuur = (f) => laag(f?.status) === 'concept' || /^CONCEPT-/.test(String(f?.invoice_number || ''));
export const isIncassoRegeling = (s) => laag(s?.soort) === 'incasso_regeling';
export const isActiefAbonnement = (s) => !!s && !['cancelled', 'canceled', 'ended', 'completed'].includes(laag(s.status));

/** Abonnementen die bij het klaarmaken stoppen. Een incasso-regeling nooit. */
export const teStoppenAbonnementen = (subs = []) => subs.filter((s) => isActiefAbonnement(s) && !isIncassoRegeling(s));

/** Open (geboekte) facturen: geen concept, niet gecrediteerd, er staat nog iets open. */
export const openFacturen = (facturen = []) =>
  facturen.filter((f) => !f.is_test && !isConceptFactuur(f) && !isVolledigGecrediteerd(f) && laag(f.status) !== 'credited' && openBedrag(f) > 0.005);

/** Land uit de postcode (het landveld klopt niet altijd), anders het landveld. */
export function landVan(klant) {
  const pc = String(klant?.address_postal || '').trim();
  if (/^\d{4}\s?[A-Za-z]{2}$/.test(pc)) return 'NL';
  if (/^(B-?)?\d{4}$/i.test(pc)) return 'BE';
  const l = String(klant?.address_country || '').trim().toUpperCase();
  return l === 'NL' || l === 'BE' ? l : null;
}

/**
 * DE FACTUUR VOOR HET BUREAU. In volgorde:
 *   1. de factuur die deze knop maakte (checklist.restfactuur.invoice_id);
 *   2. een factuurnummer in de reden van de incassostatus ("factuur 2026/2149",
 *      de bundeling van 19 okt 2026);
 *   3. precies één open factuur die het volledige restbedrag draagt.
 * Anders null: nooit raden.
 */
export function bundelFactuur({ checklist = {}, statusReden = null, facturen = [], rest = null } = {}) {
  const lijst = facturen.filter((f) => !f.is_test);
  const id = checklist?.restfactuur?.invoice_id;
  if (id) {
    const f = lijst.find((x) => x.id === id);
    if (f) return f;
  }
  const nr = /factuur\s+(\d{4})\s*\/\s*(\d+)/i.exec(String(statusReden || ''));
  if (nr) {
    const f = lijst.find((x) => String(x.invoice_number || '').replace(/\s+/g, '') === `${nr[1]}/${nr[2]}`);
    if (f) return f;
  }
  const open = openFacturen(lijst);
  if (rest != null && rest > 0 && open.length === 1 && Math.abs(openBedrag(open[0]) - rest) <= CENT_MARGE) return open[0];
  return null;
}

/**
 * De vinkjes als status, afgeleid uit het CRM. stand: 'klaar' | 'open' | 'let_op'.
 * Een vinkje dat vroeger met de hand gezet is blijft tellen als er niets tegen
 * spreekt; spreekt het CRM het tegen, dan wint het CRM ('let_op').
 */
export function stappenStand({ checklist = {}, bureauId = null, subs = [], facturen = [], statusReden = null, rest = null } = {}) {
  const bundel = bundelFactuur({ checklist, statusReden, facturen, rest });
  const lopend = teStoppenAbonnementen(subs);
  const open = openFacturen(facturen).filter((f) => f.id !== bundel?.id);
  const uit = {};

  uit.bureau_gekozen = bureauId || checklist.bureau_gekozen ? { stand: 'klaar', uitleg: null } : { stand: 'open', uitleg: null };
  uit.abonnement_gestopt = lopend.length
    ? { stand: 'open', uitleg: `${lopend.length} ${lopend.length === 1 ? 'abonnement loopt' : 'abonnementen lopen'} nog` }
    : { stand: 'klaar', uitleg: null };
  uit.facturen_gekrediteerd = open.length
    ? { stand: 'open', uitleg: `${open.length} open ${open.length === 1 ? 'factuur' : 'facturen'}` }
    : { stand: 'klaar', uitleg: null };

  if (bundel) {
    const nr = isConceptFactuur(bundel) ? null : bundel.invoice_number;
    if (isVolledigGecrediteerd(bundel) || laag(bundel.status) === 'credited') uit.restfactuur = { stand: 'let_op', uitleg: `Factuur ${nr || ''} is gecrediteerd: er staat niets meer open`.replace('  ', ' ') };
    else if (isConceptFactuur(bundel)) uit.restfactuur = { stand: 'let_op', uitleg: 'Concept klaar: nakijken en boeken in het CRM' };
    else if (openBedrag(bundel) <= 0.005) uit.restfactuur = { stand: 'let_op', uitleg: `Factuur ${nr} is betaald: sluit het dossier` };
    else uit.restfactuur = { stand: 'klaar', uitleg: `Factuur ${nr}` };
  } else uit.restfactuur = checklist.restfactuur && !checklist.restfactuur.invoice_id ? { stand: 'klaar', uitleg: 'Met de hand afgevinkt' } : { stand: 'open', uitleg: null };

  uit.dossier_verstuurd = checklist.dossier_verstuurd ? { stand: 'klaar', uitleg: null } : { stand: 'open', uitleg: null };
  const voorDossier = ['bureau_gekozen', 'facturen_gekrediteerd', 'restfactuur', 'abonnement_gestopt'];
  return {
    items: uit,
    dossierMag: voorDossier.every((i) => uit[i].stand === 'klaar'),
    af: Object.values(uit).filter((x) => x.stand === 'klaar').length,
    factuur: bundel ? { id: bundel.id, nummer: isConceptFactuur(bundel) ? null : bundel.invoice_number, concept: isConceptFactuur(bundel), bedrag: r2(bundel.amount_total) } : null,
  };
}

// ── Bezwaren van de klant ───────────────────────────────────────────────────

const HERROEP = /herroep|bedenk(?:tijd|termijn)|ontbind|annul(?:eer|eren|ering|atie)|stop\s?zet|stop te zetten/i;
const BETWIST = /betwist|bezwaar|oplicht|onder bewind|geen overeenkomst/i;

/** De eigen tekst van de klant: alles vanaf het geciteerde bericht eraf. */
export function eigenTekst(t) {
  const s = String(t || '').replace(/\r/g, '');
  const m = /(^|\n)\s*(_{8,}|-{4,}\s*(oorspronkelijk|original)|(van|from|de)\s*:\s|(op|on)\s.{5,120}(schreef|wrote)|>\s)/i.exec(s);
  return (m ? s.slice(0, m.index) : s).trim();
}

/**
 * Herroeping of betwisting in de berichten van de klant.
 * @param {Array} berichten [{ op, tekst, onderwerp?, kanaal }]
 * @returns {{ herroeping: object|null, betwisting: object|null }} het eerste bericht per soort
 */
export function zoekBezwaren(berichten = [], getekendOp = null) {
  const g = dag(getekendOp);
  const grens = g ? new Date(Date.parse(`${g}T00:00:00Z`) + BEDENKTIJD_DAGEN * 86400000).toISOString().slice(0, 10) : null;
  let herroeping = null; let betwisting = null;
  for (const b of [...berichten].sort((x, y) => String(x.op).localeCompare(String(y.op)))) {
    const op = dag(b.op);
    if (!op || (g && op < g)) continue;
    const eigen = eigenTekst(b.tekst);
    //  Het onderwerp van een antwoord ("Re: …") is van ons, niet van de klant.
    const onderwerp = /^\s*(re|fw|fwd|antw)\s*:/i.test(String(b.onderwerp || '')) ? '' : String(b.onderwerp || '');
    const tekst = `${onderwerp}\n${eigen}`;
    const treffer = { op, kanaal: b.kanaal || 'mail', fragment: eigen.replace(/\s+/g, ' ').slice(0, 180) || onderwerp.slice(0, 180) };
    if (HERROEP.test(tekst)) {
      if (grens && op <= grens) herroeping ||= { ...treffer, dagen: Math.round((Date.parse(op) - Date.parse(g)) / 86400000) };
      else betwisting ||= treffer;
    } else if (BETWIST.test(tekst)) betwisting ||= treffer;
  }
  return { herroeping, betwisting };
}

// ── De factuurregels ────────────────────────────────────────────────────────

/**
 * Twee regels (regel van Maxim, okt 2026): 2/3 aan 21% en 1/3 (e-book) aan 9%,
 * totaal incl. btw EXACT het bedrag. Prijzen excl. op de cent (Teamleader
 * rekent de btw per regel); we zoeken de combinatie die op de cent uitkomt.
 */
export function factuurRegels(totaal) {
  const doel = Math.round(Number(totaal) * 100);
  if (!(doel > 0)) return null;
  const incl = (excl, pct) => Math.round((excl * (100 + pct)) / 100);
  const a0 = Math.round((doel * 2) / 3 / 1.21);
  let beste = null;
  for (let d = 0; d <= 60 && !(beste && beste.fout === 0); d += 1) {
    for (const a of d ? [a0 - d, a0 + d] : [a0]) {
      const rest = doel - incl(a, 21);
      for (const b of [Math.floor(rest / 1.09), Math.ceil(rest / 1.09)]) {
        if (a <= 0 || b <= 0) continue;
        const f = Math.abs(incl(a, 21) + incl(b, 9) - doel);
        if (!beste || f < beste.fout) beste = { a, b, fout: f };
      }
    }
  }
  if (!beste) return null;
  return {
    totaal: r2((incl(beste.a, 21) + incl(beste.b, 9)) / 100),
    regels: [
      { description: 'Mentorship 1-1', quantity: 1, unit_price_excl: beste.a / 100, vat_percentage: 21 },
      { description: 'E-book', quantity: 1, unit_price_excl: beste.b / 100, vat_percentage: 9 },
    ],
  };
}

// ── Het plan ────────────────────────────────────────────────────────────────

/**
 * Wat er zou gebeuren, en wat het tegenhoudt. Schrijft niets.
 * `blokkades` = kan niet; `bezwaar` = een herroeping, enkel verder met een
 * uitdrukkelijke reden; `waarschuwingen` = lezen en verder.
 */
export function bouwPlan({
  klant, fase, minderjarig = false, deals = [], regelsPerDeal = new Map(), facturen = [], subs = [], checklist = {}, statusReden = null,
  ghlBetaald = null, ghlGevraagd = false, extraBetaald = 0, berichten = [], mailTot = null, vandaag,
} = {}) {
  const blokkades = []; const waarschuwingen = [];
  const extra = Math.max(0, r2(extraBetaald));
  const geld = openstaand({ deals, regelsPerDeal, facturen, ghlBetaald });
  const rest = geld.openstaand == null ? null : Math.max(0, r2(geld.openstaand - extra));
  const getekend = deals.filter((d) => !d.archived_at && !d.tl_quotation_declined_at && (['accepted', 'signed'].includes(laag(d.tl_quotation_status)) || d.tl_quotation_accepted_at));
  const getekendOp = getekend.map((d) => dag(d.tl_quotation_signed_at || d.tl_quotation_accepted_at)).filter(Boolean).sort().pop() || null;

  if (!['mag_naar_incasso', 'doorgezet'].includes(fase)) blokkades.push({ code: 'fase', tekst: 'Klaarmaken kan enkel in Mag naar incasso of Doorgezet.' });
  if (minderjarig) blokkades.push({ code: 'minderjarig', tekst: 'Minderjarig: geen incasso.' });
  else if (!klant?.is_company && !klant?.date_of_birth) blokkades.push({ code: 'geboortedatum', tekst: 'Geen geboortedatum in het CRM: vul ze eerst in, zo is minderjarigheid uitgesloten.' });
  if (!geld.offertes) blokkades.push({ code: 'offerte', tekst: 'Geen getekende offerte gevonden.' });
  else if (!(rest > 0)) blokkades.push({ code: 'niets_open', tekst: 'Er staat niets meer open: offerte min betaald is nul.' });
  if (!klant?.address_street || !klant?.address_postal || !klant?.address_city) blokkades.push({ code: 'adres', tekst: 'Het adres is niet volledig in het CRM.' });

  const bundel = bundelFactuur({ checklist, statusReden, facturen, rest });
  if (bundel && (isVolledigGecrediteerd(bundel) || laag(bundel.status) === 'credited')) {
    blokkades.push({ code: 'factuur_gecrediteerd', tekst: `De incassofactuur ${bundel.invoice_number || ''} is al gecrediteerd. Bekijk dit dossier eerst.` });
  }
  const crediteren = openFacturen(facturen).filter((f) => f.id !== bundel?.id);
  const deels = crediteren.filter((f) => betaaldBedrag(f) > 0.005 || Number(f.credited_amount) > 0.005);
  if (deels.length) blokkades.push({ code: 'deels_betaald', tekst: `Deels betaald of deels gecrediteerd: ${deels.map((f) => f.invoice_number).join(', ')}. Handel dit eerst met de hand af.` });
  if (crediteren.some((f) => !f.tl_invoice_id)) blokkades.push({ code: 'geen_tl', tekst: 'Een open factuur heeft geen Teamleader-koppeling.' });

  const { herroeping, betwisting } = zoekBezwaren(berichten, getekendOp);
  if (betwisting) waarschuwingen.push({ code: 'betwisting', tekst: `De klant betwist of wil stoppen (${betwisting.kanaal}, ${betwisting.op}): "${betwisting.fragment}"` });
  if (mailTot == null || (vandaag && dag(mailTot) < new Date(Date.parse(`${vandaag}T00:00:00Z`) - 2 * 86400000).toISOString().slice(0, 10))) {
    waarschuwingen.push({ code: 'mail_oud', tekst: `De mailbox administratie@ is in het CRM bijgewerkt tot ${mailTot ? dag(mailTot) : 'onbekend'}. Kijk recente mails zelf na op bezwaren.` });
  }
  if (getekend.length > 1) waarschuwingen.push({ code: 'meer_offertes', tekst: `${getekend.length} getekende offertes tellen mee. Klopt dat?` });
  if (getekendOp && getekendOp < '2026-01-01') waarschuwingen.push({ code: 'voor_2026', tekst: 'Getekend voor 2026: betalingen van toen staan niet in het CRM. Vul ze in bij Andere betalingen.' });
  if (ghlGevraagd && ghlBetaald == null) waarschuwingen.push({ code: 'ghl', tekst: 'GoHighLevel kon niet gelezen worden: oude online betalingen kunnen ontbreken.' });
  const oudeConcepten = facturen.filter((f) => !f.is_test && isConceptFactuur(f) && f.id !== bundel?.id);
  if (oudeConcepten.length) waarschuwingen.push({ code: 'oud_concept', tekst: `Er staat nog een oude conceptfactuur (${oudeConcepten.map((f) => `€ ${r2(f.amount_total)}`).join(', ')}). Die blijft onaangeroerd.` });
  const stoppen = teStoppenAbonnementen(subs);
  const regelingSubs = subs.filter((s) => isActiefAbonnement(s) && isIncassoRegeling(s));
  if (regelingSubs.length) blokkades.push({ code: 'regeling', tekst: 'Er loopt een incasso-regeling. Die stoppen we hier nooit.' });

  const factuur = !(rest > 0) ? null
    : bundel ? { soort: 'bestaand', nummer: isConceptFactuur(bundel) ? null : bundel.invoice_number, bedrag: r2(bundel.amount_total) }
      : klant?.is_company ? { soort: 'handmatig', bedrag: rest } : { soort: 'nieuw', bedrag: factuurRegels(rest)?.totaal ?? rest };
  if (factuur?.soort === 'handmatig') waarschuwingen.push({ code: 'bedrijf', tekst: 'Bedrijf: maak de factuur zelf in het CRM, want het btw-regime kan verlegd zijn.' });
  if (bundel && !isConceptFactuur(bundel) && Math.abs(openBedrag(bundel) - rest) > CENT_MARGE && rest > 0) {
    waarschuwingen.push({ code: 'bedrag_wijkt_af', tekst: `De incassofactuur (€ ${openBedrag(bundel)}) wijkt af van offerte min betaald (€ ${rest}).` });
  }

  return {
    mag: blokkades.length === 0,
    blokkades, waarschuwingen, herroeping, betwisting,
    getekend_op: getekendOp,
    geld: { ...geld, extra_betaald: extra, te_vorderen: rest },
    abonnementen: stoppen.map((s) => ({ id: s.id, omschrijving: s.description || 'Abonnement' })),
    crediteren: crediteren.map((f) => ({ id: f.id, nummer: f.invoice_number, bedrag: openBedrag(f) })),
    factuur,
    land: landVan(klant),
  };
}

/** Kort overzicht van één regeling, uit de maandlijst (bouwIncassoMaandlijst). */
export function regelingSamenvatting(k, { vandaag, bureauBedrag = null } = {}) {
  if (!k) return null;
  const maanden = k.maanden || [];
  const facturen = maanden.flatMap((m) => m.facturen || []).filter((f) => !f.gecrediteerd);
  const volgende = maanden.find((m) => m.stand === 'te_betalen' || m.stand === 'gepland') || null;
  const termijnen = (k.abonnementen || []).reduce((n, a) => n + (Number(a.term_count) || 0), 0);
  const teLaat = facturen.filter((f) => f.open > 0.005 && f.due_date && dag(f.due_date) < vandaag);
  const totaal = r2(k.totaal?.verwacht);
  return {
    zonder_abonnement: !!k.zonder_abonnement,
    termijnen,
    termijn_bedrag: termijnen ? r2(totaal / termijnen) : null,
    betaald_termijnen: facturen.filter((f) => f.open <= 0.005 && f.betaald > 0.005).length,
    totaal,
    ontvangen: r2(k.totaal?.ontvangen),
    nog_te_ontvangen: Math.max(0, r2(totaal - (k.totaal?.ontvangen || 0))),
    achterstand: r2(k.totaal?.achterstand),
    te_laat: teLaat.map((f) => ({ nummer: f.nummer, bedrag: r2(f.open), vervaldag: dag(f.due_date) })),
    volgende: volgende ? { maand: volgende.maand, bedrag: r2(volgende.open + volgende.gepland) } : null,
    //  Dekt het plan de hele vordering? Verschil groter dan een paar cent = tonen.
    verschil_met_vordering: bureauBedrag != null && Math.abs(bureauBedrag - totaal) > 1 ? r2(bureauBedrag - totaal) : null,
  };
}

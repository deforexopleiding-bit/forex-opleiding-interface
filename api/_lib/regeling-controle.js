// api/_lib/regeling-controle.js
//
// DE REGELING VAN HET BORD (Maxim, 24 nov 2026) — puur, geen IO.
//
// Seppe klikt op het administratiebord "Regeling afgesproken" en legt per open
// factuur vast wat er afgesproken is: betalen tegen een datum, gekrediteerd of
// verschoven. Het betaaldossier gaat dicht (uitkomst regeling). Het CRM is de
// bron voor "betaald": elke ochtend kijkt `beoordeelRegeling` per lopende
// regeling of een belofte gebroken is of er een nieuwe factuur vervallen is.
//
//   verbroken  → het dossier gaat terug open op het bord, met de reden;
//   nagekomen  → alle beloofde facturen betaald en niets anders vervallen;
//   loopt      → niets doen (ook niet als het bestaande vervallen-signaal
//                nog twee vervallen facturen telt: daar dekt de regeling).
//
// Bedragen: open = totaal − betaald − gecrediteerd (zoals de maandlijst).

const KEUZES = ['betalen', 'gekrediteerd', 'verschoven'];
export { KEUZES };

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

export function openBedrag(f) {
  return Math.max(0, r2(Number(f?.amount_total || 0) - Number(f?.amount_paid || 0) - Number(f?.credited_amount || 0)));
}

/** Telt deze factuur nog als open schuld? Betaald, gecrediteerd of concept: nee. */
export function isOpen(f) {
  if (!f) return false;
  if (f.is_test) return false;
  if (f.status !== 'open') return false;
  return openBedrag(f) > 0.009;
}

/** De open facturen voor het venster: oudste eerst, met het open bedrag. */
export function openFacturen(facturen, vandaag) {
  return (facturen || [])
    .filter(isOpen)
    .map((f) => ({
      id: f.id,
      nummer: f.invoice_number || null,
      vervaldatum: f.due_date ? String(f.due_date).slice(0, 10) : null,
      open_bedrag: openBedrag(f),
      vervallen: !!(f.due_date && String(f.due_date).slice(0, 10) < vandaag),
    }))
    .sort((a, b) => String(a.vervaldatum || '9999').localeCompare(String(b.vervaldatum || '9999')));
}

const dmy = (d) => (d ? `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}` : '?');

/**
 * @param {{ afspraken: Array<{factuur_id:string, nummer?:string, keuze:string, beloofd_op?:string|null}> }} regeling
 * @param {Array} facturen  alle facturen van de klant (invoices-rijen)
 * @param {string} vandaag  YYYY-MM-DD (Brussel)
 * @returns {{ uitkomst: 'loopt'|'verbroken'|'nagekomen', redenen: string[] }}
 */
export function beoordeelRegeling(regeling, facturen, vandaag) {
  const afspraken = Array.isArray(regeling?.afspraken) ? regeling.afspraken : [];
  const perId = new Map((facturen || []).map((f) => [f.id, f]));
  const inRegeling = new Set(afspraken.map((a) => a.factuur_id));
  const redenen = [];
  let allesBetaald = true;

  for (const a of afspraken) {
    if (a.keuze !== 'betalen') continue;
    const f = perId.get(a.factuur_id);
    //  Een factuur die niet meer gevonden wordt (verwijderd, op een ander
    //  klantrecord): geen uitspraak, de regeling blijft lopen.
    if (!f) { allesBetaald = false; continue; }
    if (!isOpen(f)) continue;
    allesBetaald = false;
    if (a.beloofd_op && a.beloofd_op < vandaag) {
      redenen.push(`factuur ${a.nummer || f.invoice_number || '?'} beloofd tegen ${dmy(a.beloofd_op)}, nog niet betaald`);
    }
  }

  //  Een NIEUWE factuur die vervalt (niet in de regeling): terug op het bord.
  for (const f of facturen || []) {
    if (inRegeling.has(f.id) || !isOpen(f)) continue;
    const verval = f.due_date ? String(f.due_date).slice(0, 10) : null;
    if (verval && verval < vandaag) {
      redenen.push(`nieuwe factuur ${f.invoice_number || '?'} vervallen op ${dmy(verval)}`);
    }
  }

  if (redenen.length) return { uitkomst: 'verbroken', redenen };
  if (allesBetaald) {
    const nogIetsVervallen = (facturen || []).some((f) => isOpen(f) && f.due_date && String(f.due_date).slice(0, 10) < vandaag);
    if (!nogIetsVervallen) return { uitkomst: 'nagekomen', redenen: [] };
  }
  return { uitkomst: 'loopt', redenen: [] };
}

// api/_lib/afspraak-bevestig-flow.js
//
// PURE kern van de "bevestig-of-vervalt"-flow: de deadline-rekensom, de
// per-categorie-schakelaar en de bericht-/variabele-builders. Geen DB, geen
// send — alles hier is zuiver en los te testen. De cron
// (api/cron-afspraak-bevestig.js) en het bevestig-endpoint gebruiken dit.
//
// DE REGELS (afspraak met Jeffrey, 2026-12-29):
//   • deadline = vroegste van (inplannen + 24u) of (gesprekstijd − 2u);
//   • staat het gesprek < ~2u na het inplannen? → wél bevestig-verzoek, maar
//     NIET automatisch annuleren (het team pakt last-minute live op);
//   • bevestigen kan via de WhatsApp-quick-reply "Ik ben erbij" (bestaand) óf
//     via de knop op de bevestig-pagina — allebei zetten bevestigd_at;
//   • niet bevestigd op de deadline → afspraak vervalt (status 'cancelled' +
//     reden-code 'niet-bevestigd'), slot vrij, lead krijgt een vervallen-
//     bericht met her-inplan-link, leads@ krijgt een interne melding.
//
// "inplannen" benaderen we met het moment waarop de cron de afspraak voor het
// eerst ziet (de stempel-tijd). Voor een verse boeking is dat ~minuten na het
// echte inplannen; voor een bestaande afspraak die pas onder de flow valt nadat
// je 'm aanzet, geeft dit 24u vanaf dat aanzetten — bewust, zodat oude rijen
// nooit met terugwerkende kracht meteen vervallen.

import { renderAfspraakMail, platteTekstAfspraak } from './mail-shell-afspraak.js';

export const MIN = 60 * 1000;
export const UUR = 60 * MIN;

export const BEVESTIG_VENSTER_VOOR_GESPREK = 2 * UUR; // gesprek − 2u
export const BEVESTIG_MAX_VOORUIT          = 24 * UUR; // inplannen + 24u
export const HERINNERING_VOOR_DEADLINE     = 2 * UUR;  // reminder ~2u vóór deadline

export const REDEN_CODE_NIET_BEVESTIGD = 'niet-bevestigd';

// ── Deadline-rekensom ───────────────────────────────────────────────────────

/**
 * De uiterste bevestig-tijd (ms). PURE.
 * = min(stempel + 24u, gesprek − 2u).
 */
export function berekenDeadlineMs(scheduledAtMs, stempelNowMs) {
  const viaInplan  = stempelNowMs + BEVESTIG_MAX_VOORUIT;
  const viaGesprek = scheduledAtMs - BEVESTIG_VENSTER_VOOR_GESPREK;
  return Math.min(viaInplan, viaGesprek);
}

/**
 * Mag deze afspraak automatisch vervallen? PURE.
 * Alleen als er op het stempelmoment nog een echt bevestig-venster ligt (de
 * deadline ligt in de toekomst). Last-minute gesprekken (deadline = nu of in
 * het verleden) vervallen nooit automatisch.
 */
export function magAutoAnnuleren(deadlineMs, stempelNowMs) {
  return deadlineMs > stempelNowMs;
}

/**
 * Is het nu tijd voor de herinnering? PURE.
 * Venster: [deadline − 2u, deadline). Alleen zinvol als de afspraak ook echt
 * kan vervallen (auto) en nog niet bevestigd is — dat checkt de cron.
 */
export function herinneringNuTebeurt(deadlineMs, nowMs) {
  return nowMs >= deadlineMs - HERINNERING_VOOR_DEADLINE && nowMs < deadlineMs;
}

// ── Per-categorie schakelaar ────────────────────────────────────────────────

/** booking_source → genormaliseerde slug (lowercase, trim). PURE. */
export function normaliseerBron(bron) {
  return String(bron || '').trim().toLowerCase();
}

/**
 * Staat de flow aan voor deze afspraak? PURE.
 * @param {object} appt                 heeft .booking_source
 * @param {object} cfg
 * @param {Map<string,boolean>} cfg.bronActiefMap  slug → bevestig_flow_actief
 * @param {boolean} cfg.globalDefault   voor NULL/onbekende bron
 */
export function flowActiefVoor(appt, { bronActiefMap, globalDefault } = {}) {
  const slug = normaliseerBron(appt?.booking_source);
  if (slug && bronActiefMap && bronActiefMap.has(slug)) return !!bronActiefMap.get(slug);
  return !!globalDefault;
}

// ── Berichten (mail) ─────────────────────────────────────────────────────────
// Dezelfde branded shell als de reminder-mails. ctx = bouwContext(appt) uit
// afspraak-berichten.js: { voornaam, momentNL, tijdNL, zoom, selfUrl }.
// selfUrl = https://deforexopleiding.nl/afspraak/<token> — de bevestig-pagina.

function bouwMail(args) {
  return { subject: args.subject, html: renderAfspraakMail(args), text: platteTekstAfspraak(args) };
}

function zoomRegel(zoom) {
  return zoom ? `<a href="${zoom}" style="color:#10284A">Deelnemen via Zoom</a>` : 'Via Zoom';
}

/** Bevestig-verzoek (bij het inplannen). */
export function verzoekMail(ctx) {
  return bouwMail({
    subject: 'Bevestig je gesprek even',
    titel: 'Bevestig je gesprek even 👍',
    inleiding: `Hoi ${ctx.voornaam}, je gesprek met De Forex Opleiding staat gepland. Kun je even bevestigen dat je erbij bent? Zo houden we je plek vrij.`,
    details: [
      { label: 'Wanneer', waarde: ctx.momentNL },
      { label: 'Waar', waarde: zoomRegel(ctx.zoom) },
    ],
    cta: { label: 'Ja, ik ben erbij', url: ctx.selfUrl },
    voetnoot: 'Komt het toch niet uit? Op dezelfde pagina kun je je gesprek verzetten of annuleren.',
  });
}

/** Herinnering ~2u vóór de deadline (alleen als er automatisch kan vervallen). */
export function herinneringMail(ctx) {
  return bouwMail({
    subject: 'Laatste check: bevestig je gesprek',
    titel: 'Bevestig je gesprek nog even',
    inleiding: `Hoi ${ctx.voornaam}, we houden je plek voor ${ctx.momentNL} nog vast. Bevestig je even dat je erbij bent? Zonder bevestiging komt de plek automatisch weer vrij.`,
    details: [
      { label: 'Wanneer', waarde: ctx.momentNL },
      { label: 'Waar', waarde: zoomRegel(ctx.zoom) },
    ],
    cta: { label: 'Ja, ik ben erbij', url: ctx.selfUrl },
    voetnoot: 'Past het niet meer? Dan kun je op dezelfde pagina een nieuw moment kiezen.',
  });
}

/** Vervallen-bericht (na automatische annulering), met her-inplan-link. */
export function vervallenMail(ctx, replanUrl) {
  return bouwMail({
    subject: 'Je gesprek is komen te vervallen',
    titel: 'Je gesprek is vervallen',
    inleiding: `Hoi ${ctx.voornaam}, je gesprek van ${ctx.momentNL} is komen te vervallen omdat we geen bevestiging ontvingen. Geen zorgen — je kunt zo een nieuw moment kiezen dat jou beter uitkomt.`,
    cta: { label: 'Plan een nieuw moment', url: replanUrl },
    voetnoot: 'Tot snel! Lukt het kiezen niet? Stuur ons gerust even een berichtje.',
  });
}

// ── WhatsApp-variabelen (positioneel, matchen de templates) ─────────────────
// afspraak_bevestig_verzoek_v1      body {{1}}=voornaam {{2}}=moment  (+quick-reply)
// afspraak_bevestig_herinnering_v1  body {{1}}=voornaam {{2}}=moment  (+quick-reply)
// afspraak_bevestig_vervallen_v1    body {{1}}=voornaam {{2}}=moment {{3}}=her-inplan-link
export function verzoekWaVars(ctx)     { return [ctx.voornaam, ctx.momentNL].map(String); }
export function herinneringWaVars(ctx) { return [ctx.voornaam, ctx.momentNL].map(String); }
export function vervallenWaVars(ctx, replanUrl) { return [ctx.voornaam, ctx.momentNL, replanUrl].map(String); }

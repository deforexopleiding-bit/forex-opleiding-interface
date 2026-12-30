// api/_lib/afspraak-bevestig-templates.js
//
// NIEUWE WhatsApp-templates voor de "bevestig-of-vervalt"-flow. Zelfde rij-vorm
// als afspraak-scan-templates.js / webinar-templates.js, zodat
// scripts/360-templates-upload.mjs ze kan indienen bij 360dialog zonder DB-rij.
//
// De quick-reply "Ik ben erbij" zit in het verzoek- en herinnering-template:
// tikt de lead die, dan zet de bestaande inbox-webhook bevestigd_at (via
// api/_lib/afspraak-bevestig.js) — dezelfde bevestiging als de knop op de
// bevestig-pagina. Eén bevestiging, twee wegen.
//
// GRACEFUL: de cron stuurt een template pas als 360dialog hem APPROVED meldt op
// de lijn; tot die tijd gaat alleen de mail (zie waMagVerstuurd in
// api/cron-afspraak-bevestig.js). Mail werkt dus meteen, WhatsApp zodra
// goedgekeurd.

const KNOP_ERBIJ = Object.freeze([Object.freeze({ type: 'QUICK_REPLY', text: 'Ik ben erbij' })]);

export const BEVESTIG_WA_TEMPLATES = Object.freeze({
  afspraak_bevestig_verzoek_v1: Object.freeze({
    name: 'afspraak_bevestig_verzoek_v1', language: 'nl', category: 'UTILITY', header_type: 'NONE',
    body_text:
      'Hoi {{1}}, je gesprek met De Forex Opleiding staat gepland voor {{2}}.\n\n'
      + 'Kun je even bevestigen dat je erbij bent? Zo houden we je plek vrij. Tik hieronder. 👇',
    body_examples: { 1: 'Paco', 2: 'dinsdag 9 september om 11:30' },
    footer_text: null, buttons: KNOP_ERBIJ,
  }),
  afspraak_bevestig_herinnering_v1: Object.freeze({
    name: 'afspraak_bevestig_herinnering_v1', language: 'nl', category: 'UTILITY', header_type: 'NONE',
    body_text:
      'Hoi {{1}}, we houden je plek voor {{2}} nog vast.\n\n'
      + 'Bevestig je even dat je erbij bent? Zonder bevestiging komt de plek automatisch weer vrij. Tik hieronder. 👇',
    body_examples: { 1: 'Paco', 2: 'dinsdag 9 september om 11:30' },
    footer_text: null, buttons: KNOP_ERBIJ,
  }),
  afspraak_bevestig_vervallen_v1: Object.freeze({
    name: 'afspraak_bevestig_vervallen_v1', language: 'nl', category: 'UTILITY', header_type: 'NONE',
    body_text:
      'Hoi {{1}}, je gesprek van {{2}} is komen te vervallen omdat we geen bevestiging ontvingen.\n\n'
      + 'Geen zorgen — kies hier een nieuw moment dat jou beter uitkomt: {{3}}',
    body_examples: { 1: 'Paco', 2: 'dinsdag 9 september om 11:30', 3: 'https://deforexopleiding.nl/agenda' },
    footer_text: null, buttons: null,
  }),
});

export const BEVESTIG_WA_NAMEN = Object.freeze(Object.keys(BEVESTIG_WA_TEMPLATES));

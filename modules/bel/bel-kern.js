/* modules/bel/bel-kern.js — de pure regels van het belvenster /bel (22 dec 2026).
   Klassiek script (zoals belvenster-kern.js): window.BelKern. Getoetst in
   tests/lms-bellen.test.js door het bestand zelf te draaien. */
(function (global) {
  'use strict';

  var LMS_VAST = ['https://lms.deforexopleiding.nl'];
  var LMS_PREVIEW = /^https:\/\/dfo-lms-prototype-[a-z0-9-]+-de-forex-opleiding-bv-s-projects\.vercel\.app$/;
  var LOKAAL = /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}$/;
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  /** Een klik is zo lang geldig om automatisch te bellen (ook na inloggen). */
  var SLEUTEL_MAX_MS = 15 * 60 * 1000;

  /** Mag dit origin het belvenster aansturen? Alleen het LMS (en previews/lokaal). */
  function isLmsOrigin(o) {
    if (typeof o !== 'string' || !o) return false;
    return LMS_VAST.indexOf(o) >= 0 || LMS_PREVIEW.test(o) || LOKAAL.test(o);
  }

  function isUuid(s) { return typeof s === 'string' && UUID.test(s); }

  /**
   * Mag deze klik automatisch bellen? Alleen een sleutel van het LMS (`<tijd36>-<toeval>`),
   * niet ouder dan 15 minuten en nog niet gebruikt. Een herlaad of de terugknop belt dus
   * nooit opnieuw.
   */
  function verseSleutel(t, nu, gebruikt) {
    if (typeof t !== 'string' || !/^[a-z0-9]{6,12}-[a-z0-9]{1,12}$/i.test(t)) return false;
    if (gebruikt && gebruikt.indexOf(t) >= 0) return false;
    var op = parseInt(t.split('-')[0], 36);
    if (!isFinite(op)) return false;
    var leeftijd = nu - op;
    return leeftijd >= -60 * 1000 && leeftijd <= SLEUTEL_MAX_MS;
  }

  /** Seconden voor het LMS: opgenomen = vanaf het opnemen, anders hoe lang het overging. */
  function duurVanGesprek(d) {
    if (!d || !d.ended_at) return 0;
    var eind = Date.parse(d.ended_at);
    var begin = Date.parse(d.started_at);
    var opgenomen = d.meta && d.meta.opgenomen_op ? Date.parse(d.meta.opgenomen_op) : NaN;
    if (d.outcome === 'answered' && isFinite(opgenomen) && opgenomen >= begin && opgenomen <= eind) begin = opgenomen;
    if (!isFinite(eind) || !isFinite(begin)) return 0;
    return Math.max(0, Math.round((eind - begin) / 1000));
  }

  function klok(sec) {
    var s = Math.max(0, Math.round(sec || 0));
    var m = Math.floor(s / 60);
    return (m < 10 ? '0' : '') + m + ':' + (s % 60 < 10 ? '0' : '') + (s % 60);
  }

  /** De zin na het gesprek, uit het antwoord van /api/softphone-call-log. */
  function naGesprekZin(d, proef) {
    if (!d || d.niets_gebeurd) return { soort: 'stil', tekst: 'Er is niet gebeld.' };
    if (!d.gelogd) return { soort: 'fout', tekst: 'Het gesprek kon niet gelogd worden in het CRM. Noteer het met de hand in het dossier.' };
    if (proef) return { soort: 'ok', tekst: 'Proefgesprek gelogd in het CRM (call_log). Er ging niets naar het LMS.' };
    var lms = d.antwoord && d.antwoord.lms;
    var st = lms && lms.status;
    if (st === 'gelogd' || st === 'al_gelogd') return { soort: 'ok', tekst: 'Gelogd in het CRM en op de tijdlijn van het dossier. Kies in het LMS wat er gebeurde.' };
    if (st === 'geen_rechten') return { soort: 'fout', tekst: 'Gelogd in het CRM, maar het LMS weigerde: je LMS-account heeft geen rol administratie, hoofdmentor of admin.' };
    if (st === 'onbekend') return { soort: 'fout', tekst: 'Gelogd in het CRM, maar dit dossier bestaat niet meer in het LMS.' };
    if (st === 'lms_migratie') return { soort: 'fout', tekst: 'Gelogd in het CRM; de LMS-tijdlijn volgt pas na de LMS-migratie hlms_admin_bellen.sql.' };
    return { soort: 'fout', tekst: 'Gelogd in het CRM, maar de LMS-tijdlijn kon niet bijgewerkt worden. Noteer het gesprek met de hand in het dossier.' };
  }

  /** Naar welke origins het "gesprek voorbij"-bericht gaat (postMessage met wildcard nooit). */
  function doelOrigins(bekend, referrer) {
    var uit = [];
    if (isLmsOrigin(bekend)) uit.push(bekend);
    try {
      var r = referrer ? new URL(referrer).origin : '';
      if (isLmsOrigin(r) && uit.indexOf(r) < 0) uit.push(r);
    } catch (e) { /* geen geldige referrer */ }
    if (uit.indexOf(LMS_VAST[0]) < 0) uit.push(LMS_VAST[0]);
    return uit;
  }

  global.BelKern = {
    isLmsOrigin: isLmsOrigin, isUuid: isUuid, verseSleutel: verseSleutel, duurVanGesprek: duurVanGesprek,
    klok: klok, naGesprekZin: naGesprekZin, doelOrigins: doelOrigins, SLEUTEL_MAX_MS: SLEUTEL_MAX_MS,
  };
})(typeof window !== 'undefined' ? window : globalThis);

/* modules/bel/bel.js — het belvenster voor het LMS-bord (Maxim, 22 dec 2026).
 *
 * Het LMS opent /bel?dossier=<id>&t=<sleutel> (of stuurt een bericht naar dit
 * venster als het al open staat). Deze pagina:
 *   1. vraagt een CRM-login (zonder login: inloggen in een nieuw tabblad, dit
 *      venster gaat daarna vanzelf verder — zo blijft de band met het LMS);
 *   2. haalt naam + nummer op (/api/lms-bel-context; het nummer staat NOOIT in de URL);
 *   3. belt met de gewone softphone (klx-softphone.js): zelfde lijnen, zelfde
 *      lijnkeuze per land, zelfde call_log-registratie;
 *   4. laat het LMS na het gesprek weten dat het klaar is (postMessage); het
 *      CRM-endpoint heeft de tijdlijn van het dossier dan al bijgewerkt.
 * Automatisch bellen enkel bij een verse, ongebruikte sleutel: een herlaad belt
 * nooit opnieuw. /bel?test=1 = proefgesprek zonder LMS (eigen nummer typen).
 */
(function () {
  'use strict';
  var K = window.BelKern;
  var $ = function (id) { return document.getElementById(id); };
  var params = new URLSearchParams(location.search);
  var PROEF = params.get('test') === '1';
  var GEBRUIKT_KEY = 'dfo-bel-gebruikt';
  var huidig = null;       // context van het dossier dat nu in het venster staat
  var lmsOrigin = null;    // het origin dat ons laatst aanstuurde

  //  Het LMS vindt dit venster terug onder deze naam.
  try { window.name = 'dfo-crm-bellen'; } catch (e) { /* ignore */ }

  // ── Thema (licht/donker, zelfde sleutel als de rest van het CRM) ─────────
  function zetThema(t) {
    document.documentElement.setAttribute('data-theme', t);
    $('belThema').textContent = t === 'dark' ? '☀' : '☾';
  }
  (function () {
    var t = 'dark';
    try {
      var s = localStorage.getItem('agency-cc-theme');
      if (s === 'light' || s === 'dark') t = s;
      else if (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches) t = 'light';
    } catch (e) { /* ignore */ }
    zetThema(t);
  })();
  $('belThema').addEventListener('click', function () {
    var t = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('agency-cc-theme', t); } catch (e) { /* ignore */ }
    zetThema(t);
  });

  // ── Kleine helpers ──────────────────────────────────────────────────────
  function melding(tekst) {
    var m = $('belMelding');
    m.textContent = tekst || '';
    m.hidden = !tekst;
  }
  function na(z) {
    var n = $('belNa');
    if (!z) { n.hidden = true; return; }
    n.textContent = z.tekst;
    n.className = 'bel-na bel-na-' + z.soort;
    n.hidden = false;
  }
  function info(naam, sub) {
    $('belNaam').textContent = naam;
    $('belSub').textContent = sub || '';
    document.title = naam && naam !== 'Laden…' ? 'Bellen · ' + naam : 'Bellen';
  }
  function gebruikt() {
    try { return JSON.parse(sessionStorage.getItem(GEBRUIKT_KEY) || '[]'); } catch (e) { return []; }
  }
  function markeer(t) {
    try {
      var l = gebruikt(); l.push(t);
      sessionStorage.setItem(GEBRUIKT_KEY, JSON.stringify(l.slice(-50)));
    } catch (e) { /* ignore */ }
  }
  function bezig() {
    var s = window.KlxSoftphone && window.KlxSoftphone.getStatus().state;
    return s === 'dialing' || s === 'ringing' || s === 'connected';
  }
  //  Het zwevende belvenster van de softphone hoort hier IN de pagina.
  function zetSheetOpZijnPlek() {
    var s = $('klxSoftphoneSheet');
    if (s && s.parentNode !== $('belSheetPlek')) $('belSheetPlek').appendChild(s);
  }

  // ── Inloggen ────────────────────────────────────────────────────────────
  async function wachtOpLogin() {
    await window._authSharedReady;
    var sessie = await window.AuthShared.getSession();
    if (sessie) return;
    info('Niet ingelogd', '');
    $('belLogin').hidden = false;
    await new Promise(function (klaar) {
      var id = setInterval(async function () {
        try {
          if (await window.AuthShared.getSession()) { clearInterval(id); klaar(); }
        } catch (e) { /* opnieuw */ }
      }, 2000);
    });
    $('belLogin').hidden = true;
  }

  // ── Een dossier laden en (eventueel) bellen ─────────────────────────────
  async function laadEnBel(dossierId, t) {
    melding(null); na(null);
    info('Laden…', '');
    var r, j = null;
    try {
      r = await window.AgentShared.apiFetch('/api/lms-bel-context?dossier=' + encodeURIComponent(dossierId));
      j = await r.json().catch(function () { return null; });
    } catch (e) {
      info('Geen verbinding', '');
      melding('Het CRM antwoordde niet. Controleer je verbinding en klik opnieuw op Bellen in het LMS.');
      return;
    }
    if (!r.ok || !j || !j.ok) {
      if (r.status === 401) { await wachtOpLogin(); return laadEnBel(dossierId, t); }
      info('Niet gelukt', '');
      melding((j && j.message) || ('Fout ' + r.status + '.'));
      return;
    }
    huidig = j.data;
    var sub = huidig.telefoon
      ? huidig.telefoon + (huidig.telefoon_bron === 'crm' ? ' · nummer uit het CRM' : '')
      : 'Geen telefoonnummer bekend (niet in het LMS, niet in het CRM).';
    info(huidig.naam, sub + (huidig.customer_id ? '' : ' · geen CRM-klant gevonden'));
    window.KlxSoftphone.open({
      phone: huidig.telefoon || '',
      name: huidig.naam,
      customerId: huidig.customer_id || null,
      source: 'lms.administratie',
      lmsDossierId: huidig.dossier_id,
    });
    zetSheetOpZijnPlek();
    if (!huidig.telefoon) return;
    if (!K.verseSleutel(t, Date.now(), gebruikt())) return; // Seppe klikt zelf op Bellen in het venster
    markeer(t);
    await window.KlxSoftphone.call(huidig.telefoon, { displayName: huidig.naam });
  }

  // ── Het LMS stuurt een volgende klik naar dit (al open) venster ─────────
  window.addEventListener('message', function (e) {
    if (!K.isLmsOrigin(e.origin)) return;
    var d = e.data;
    if (!d || d.type !== 'dfo-lms-bel' || !K.isUuid(d.dossierId)) return;
    lmsOrigin = e.origin;
    var loopt = bezig();
    try { e.source.postMessage({ type: 'dfo-crm-bel-ontvangen', dossierId: d.dossierId, bezig: loopt }, e.origin); } catch (x) { /* ignore */ }
    window.focus();
    if (loopt || PROEF) {
      if (loopt) melding('Er loopt nog een gesprek. Leg eerst in en klik dan opnieuw op Bellen in het LMS.');
      return;
    }
    try { history.replaceState(null, '', '/bel?dossier=' + encodeURIComponent(d.dossierId) + '&t=' + encodeURIComponent(String(d.t || ''))); } catch (x) { /* ignore */ }
    laadEnBel(d.dossierId, String(d.t || ''));
  });

  // ── Na het gesprek: het LMS laten weten ─────────────────────────────────
  function stuurNaarLms(bericht) {
    var doel = window.opener;
    if (!doel || doel.closed) return; // het LMS leest de tijdlijn dan zelf (om de paar seconden)
    K.doelOrigins(lmsOrigin, document.referrer).forEach(function (o) {
      try { doel.postMessage(bericht, o); } catch (e) { /* ander origin */ }
    });
  }
  window.addEventListener('klx-softphone:gesprek-gelogd', function (ev) {
    var d = ev.detail || {};
    $('belGeluid').hidden = true;
    na(K.naGesprekZin(d, PROEF));
    if (PROEF || !huidig || d.niets_gebeurd) return;
    stuurNaarLms({ type: 'dfo-crm-gesprek', dossierId: huidig.dossier_id, uitkomst: d.outcome || null, duurSec: K.duurVanGesprek(d) });
  });
  window.addEventListener('klx-softphone:gesprek-mislukt', function () {
    if (PROEF || !huidig) return;
    na({ soort: 'fout', tekst: 'Er is niet gebeld (zie de melding hierboven). Er staat niets op de tijdlijn.' });
    stuurNaarLms({ type: 'dfo-crm-gesprek', dossierId: huidig.dossier_id, uitkomst: 'failed', duurSec: 0 });
  });
  //  De browser hield het geluid tegen (venster zonder klik geopend): één klik herstelt het.
  window.addEventListener('klx-softphone:audio-geblokkeerd', function () { $('belGeluid').hidden = false; });
  $('belGeluid').addEventListener('click', function () {
    var a = $('klxSoftphoneAudio');
    if (a) { var p = a.play(); if (p && p.catch) p.catch(function () { /* nog steeds geblokkeerd */ }); }
    $('belGeluid').hidden = true;
  });

  // ── Start ───────────────────────────────────────────────────────────────
  (async function start() {
    await wachtOpLogin();
    if (PROEF) {
      $('belProef').hidden = false;
      $('belTitel').textContent = 'Proefgesprek';
      info('Proefgesprek', 'Alleen met je eigen nummer. Gelogd in het CRM, niet in het LMS.');
      window.KlxSoftphone.open({ phone: '', name: 'Proefgesprek', source: 'lms.test', test: true });
      zetSheetOpZijnPlek();
      return;
    }
    var dossier = params.get('dossier') || '';
    if (!K.isUuid(dossier)) {
      info('Geen dossier', '');
      melding('Open dit venster met de knop Bellen in het LMS (Administratie).');
      return;
    }
    await laadEnBel(dossier, params.get('t') || '');
  })();
})();

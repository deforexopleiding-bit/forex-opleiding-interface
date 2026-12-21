// api/_lib/brug-waakhond.js
//
// HET OORDEEL OVER DE HARTSLAG VAN DE BRUG, ALS PURE FUNCTIE.
//
// ── WAAROM DE DREMPEL ZO RUIM IS ───────────────────────────────────────────
// Een waakhond die blaft omdat het CRM even traag was, is binnen een week een
// waakhond waar niemand meer op reageert. Dat is een duurdere storing dan de
// storing die hij moet vangen, want dan mist hij óók de echte.
//
// Vandaar drie lagen tussen 'één hartslag gemist' en 'er gaat een mail uit':
//
//   1. De brug slaat elke 2 minuten.
//   2. De drempel ligt op 12 minuten stilte — zes gemiste slagen. Eén trage
//      levering, één herstart, één netwerkhikje: allemaal ruim binnen de marge.
//   3. En zelfs dan pas een mail na TWEE observaties achter elkaar. De cron
//      draait elke 5 minuten, dus er zit minstens 12 en in de praktijk 15-17
//      minuten tussen het laatste levensteken en de eerste mail.
//
// Die 12 minuten zijn geen meetfout maar een keuze: de brug mag een minuut of
// tien wegvallen zonder dat er iemand wakker wordt. Wat hij niet mag, is een
// uur wegvallen zonder dat iemand het weet — laat staan eenentwintig.
//
// ── EN NIET_GEMETEN IS HIER OOK SMAL ───────────────────────────────────────
// Zelfde regel als in opvolging-gezondheid.js: nooit een hartslag ontvangen is
// iets anders dan een hartslag die wegblijft. De eerste betekent dat de brug
// deze versie nog niet draait (of dat CRM_BASE_URL niet klopt); de tweede is
// een storing. Ze door elkaar halen laat een echte storing verdwijnen in de
// bak voor 'nog niet ingesteld' — dat is precies de fout van 7 september.

export const HARTSLAG_VERWACHT_MS = 120000;    // wat de brug doet
export const STIL_DREMPEL_MS      = 12 * 60 * 1000;
export const MIN_WAARNEMINGEN     = 2;         // niet mailen op één observatie

export const LEEFT        = 'leeft';
export const STIL         = 'stil';
export const NOOIT_GEZIEN = 'nooit_gezien';

/**
 * @param {object} p
 * @param {number} p.nuMs
 * @param {string|null} p.laatsteIso   laatste ontvangen hartslag
 * @param {number} p.stilWaarnemingen  hoe vaak op rij al stil bevonden
 * @param {boolean|null} p.verbonden   stand uit de laatste hartslag
 */
export function beoordeelHartslag({ nuMs, laatsteIso, stilWaarnemingen = 0,
                                    verbonden = null, drempelMs = STIL_DREMPEL_MS }) {
  if (!laatsteIso) {
    return { staat: NOOIT_GEZIEN, alarm: false, stil_ms: null, waarnemingen: 0,
      uitleg: 'Er is nog nooit een hartslag ontvangen. De brug draait deze versie waarschijnlijk nog niet.' };
  }
  const laatsteMs = Date.parse(laatsteIso);
  if (!Number.isFinite(laatsteMs)) {
    return { staat: NOOIT_GEZIEN, alarm: false, stil_ms: null, waarnemingen: 0,
      uitleg: 'De opgeslagen hartslag is onleesbaar: ' + String(laatsteIso) };
  }
  const stil = nuMs - laatsteMs;

  if (stil <= drempelMs) {
    // Leeft. De verbonden-vlag is een APARTE vraag: een brug die ademt maar
    // niet verbonden is, is nog steeds stuk — alleen op een andere manier.
    //
    // GEEN ALARM MEER OP DIT MOMENT ZELF. Dit mailde meteen bij de eerste
    // hartslag met verbonden=false, en omdat elke hartslag het meld-merk wiste
    // zou dat elke vijf minuten opnieuw zijn gebeurd. Of 'niet verbonden' een
    // storing is, beslist nu beoordeelVerbinding(): na 30 minuten, één mail
    // per storing.
    return verbonden === false
      ? { staat: LEEFT, alarm: false, stil_ms: stil, waarnemingen: 0, losgekoppeld: true,
          uitleg: 'De brug leeft maar is niet verbonden met WhatsApp. Er komt geen bericht binnen.' }
      : { staat: LEEFT, alarm: false, stil_ms: stil, waarnemingen: 0,
          uitleg: 'Laatste hartslag ' + Math.round(stil / 1000) + ' s geleden.' };
  }

  const n = Number(stilWaarnemingen || 0) + 1;
  return {
    staat: STIL, alarm: n >= MIN_WAARNEMINGEN, stil_ms: stil, waarnemingen: n,
    uitleg: n >= MIN_WAARNEMINGEN
      ? `Geen hartslag in ${Math.round(stil / 60000)} minuten, ${n} keer op rij vastgesteld. De brug ligt stil.`
      : `Geen hartslag in ${Math.round(stil / 60000)} minuten. Eén waarneming — nog geen alarm.`,
  };
}

/** De mailtekst. Draagt de getallen waarop het oordeel rust, net als de dagmail. */
export function bouwAlarmMail({ oordeel, nuIso, laatsteIso }) {
  const onderwerp = oordeel.losgekoppeld
    ? '[Brug] niet verbonden met WhatsApp'
    : '[Brug] geen hartslag — de brug ligt stil';
  const tekst =
    'WhatsApp-brug — ' + nuIso + '\n\n' +
    oordeel.uitleg + '\n\n' +
    'laatste hartslag = ' + (laatsteIso || 'nooit') + '\n' +
    'stil = ' + (oordeel.stil_ms === null ? 'onbekend' : Math.round(oordeel.stil_ms / 1000) + ' s') + '\n' +
    'waarnemingen op rij = ' + oordeel.waarnemingen + '\n' +
    'drempel = ' + Math.round(STIL_DREMPEL_MS / 60000) + ' min, hartslag elke ' +
      Math.round(HARTSLAG_VERWACHT_MS / 1000) + ' s\n\n' +
    '---\n' +
    'De brug probeert zichzelf te herstellen: opnieuw verbinden met oplopende\n' +
    'wachttijd, en na zes mislukte pogingen sluit het proces af zodat systemd\n' +
    'een verse start doet. Komt deze mail toch, dan is dat allemaal niet gelukt.\n';
  return { subject: onderwerp, text: tekst };
}

// ═══════════════════════════════════════════════════════════════════════════
// NIET VERBONDEN LANGER DAN 30 MINUTEN = ALARM
// ═══════════════════════════════════════════════════════════════════════════
//
// ── WAT ER MISGING (17 november – 21 december 2026) ───────────────────────
// De brug lag vijf weken stil zonder dat iemand het merkte. De waakhond keek
// alleen naar de HARTSLAG die de brug zelf duwt, en die stond in productie
// nergens (app_settings had geen rij 'whatsapp_brug_hartslag'). Dat is de
// toestand 'nooit gezien', en die gaf bewust geen alarm — 'de brug draait deze
// versie nog niet'. Een brug die nooit iets duwt, kon dus nooit alarm geven.
//
// Daarom kijkt de waakhond nu ZELF: elke vijf minuten /status bij de brug
// ophalen (zelfde route en geheim als de dagelijkse controle). De hartslag
// blijft de tweede bron, voor als de VPS niet bereikbaar is vanaf Vercel.
//
// De regel: is de brug niet verbonden — volgens /status, volgens een recente
// hartslag, of omdat hij helemaal niet te bereiken is — dan loopt er een klok.
// Na NIET_VERBONDEN_ALARM_MS gaat er één mail uit, en pas weer een volgende
// nadat de brug tussendoor verbonden was.

export const NIET_VERBONDEN_ALARM_MS = 30 * 60 * 1000;

const geldigeTijd = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);

/**
 * @param {object} p
 * @param {number} p.nuMs
 * @param {{ok:boolean, status?:object, fout?:string, configFout?:boolean}} p.pull   /status van de brug
 * @param {object} p.hartslag   de opgeslagen hartslag (app_settings-waarde)
 * @param {string|null} p.vorigeSinds  wat de waakhond vorige keer onthield
 */
export function beoordeelVerbinding({ nuMs, pull, hartslag, vorigeSinds = null,
                                      drempelMs = NIET_VERBONDEN_ALARM_MS }) {
  const nuIso = new Date(nuMs).toISOString();
  const hs = hartslag || {};
  const hsMs = Date.parse(hs.laatste_hartslag_iso || '');
  const hsVers = Number.isFinite(hsMs) && nuMs - hsMs <= STIL_DREMPEL_MS;

  let verbonden = null;
  let bron = null;
  let brugSinds = null;
  let extra = {};
  if (pull && pull.ok && pull.status) {
    verbonden = pull.status.verbonden === true;
    bron = 'status';
    brugSinds = geldigeTijd(pull.status.niet_verbonden_sinds);
    extra = {
      wacht_op_qr: pull.status.wacht_op_qr === true,
      laatste_afmelding: pull.status.laatste_afmelding && typeof pull.status.laatste_afmelding === 'object'
        ? { op: geldigeTijd(pull.status.laatste_afmelding.op), reden: String(pull.status.laatste_afmelding.reden || '').slice(0, 60) || null }
        : null,
      laatste_fout: pull.status.laatste_fout ? String(pull.status.laatste_fout).slice(0, 200) : null,
    };
  } else if (hsVers && typeof hs.verbonden === 'boolean') {
    verbonden = hs.verbonden;
    bron = 'hartslag';
    brugSinds = geldigeTijd(hs.niet_verbonden_sinds);
  } else if (pull && pull.configFout && !Number.isFinite(hsMs)) {
    // Geen brug ingesteld en nooit een hartslag: niets te meten.
    return { verbonden: null, sinds: null, alarm: false, bron: null, minuten: null,
      uitleg: 'Niet te meten: ' + (pull.fout || 'geen brug ingesteld') + ', en nooit een hartslag ontvangen.' };
  } else {
    // Niet te bereiken en geen verse hartslag: er komt hoe dan ook geen
    // WhatsApp binnen. Dat telt als niet verbonden.
    verbonden = false;
    bron = 'onbereikbaar';
    extra = { fout: pull && pull.fout ? String(pull.fout).slice(0, 200) : null };
  }

  if (verbonden) {
    return { verbonden: true, sinds: null, alarm: false, bron, minuten: 0,
      uitleg: 'De brug is verbonden met WhatsApp.' };
  }
  // De vroegste bekende start van deze storing.
  const kandidaten = [geldigeTijd(vorigeSinds), brugSinds, nuIso].filter(Boolean).sort();
  const sinds = kandidaten[0];
  const ms = nuMs - Date.parse(sinds);
  const minuten = Math.floor(ms / 60000);
  const alarm = ms >= drempelMs;
  const waarom = bron === 'onbereikbaar'
    ? 'De brug is niet te bereiken en stuurt geen hartslag' + (extra.fout ? ' (' + extra.fout + ')' : '')
    : 'De brug is niet verbonden met WhatsApp';
  return {
    verbonden: false, sinds, alarm, bron, minuten, ...extra,
    uitleg: waarom + ', al ' + minuten + ' minuten (sinds ' + sinds + ').'
      + (extra.wacht_op_qr ? ' Er staat een QR klaar: opnieuw koppelen via het CRM.' : '')
      + (alarm ? '' : ' Nog binnen de ' + Math.round(drempelMs / 60000) + ' minuten — geen alarm.'),
  };
}

/** De mail bij 'niet verbonden langer dan 30 minuten'. Alleen tijden, redenen en aantallen. */
export function bouwVerbindingMail({ oordeel, nuIso }) {
  const subject = '[Brug] WhatsApp-brug al ' + oordeel.minuten + ' min niet verbonden';
  const regels = [
    'WhatsApp-brug — ' + nuIso, '',
    oordeel.uitleg, '',
    'niet verbonden sinds = ' + oordeel.sinds,
    'gemeten via = ' + oordeel.bron,
  ];
  if (oordeel.laatste_afmelding) {
    regels.push('laatste afmelding = ' + (oordeel.laatste_afmelding.op || '?') + ' (' + (oordeel.laatste_afmelding.reden || '?') + ')');
  }
  if (oordeel.laatste_fout) regels.push('laatste fout = ' + oordeel.laatste_fout);
  regels.push('wacht op QR = ' + (oordeel.wacht_op_qr ? 'ja' : 'nee'));
  regels.push('', '---',
    'De brug probeert zichzelf te herstellen (opnieuw verbinden met oplopende',
    'wachttijd; een dode sessie wordt apart gezet zodat er een QR komt). Staat',
    'er een QR klaar, dan moet iemand opnieuw koppelen via het CRM.',
    'Deze mail komt één keer per storing.');
  return { subject, text: regels.join('\n') + '\n' };
}

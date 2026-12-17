// api/_lib/cadeau-mail.js
//
// Mail bij een cadeaupagina van de website (2026-11-25, Maxim): /checklist en
// sinds 17 dec 2026 /reken (de rekentafel); straks scan, funded, plan, regels. Bij het afronden van de oefening
// stuurt de website (server-to-server) een verzoek; het CRM bouwt de mail ZELF
// op uit deze vaste inhoud en verstuurt hem vanaf welkom@ in de opmaak van de
// bevestiging van de strategie-scan (mail-shell-afspraak.js).
//
// Pure kern (geen IO): inhoud per cadeau, mail bouwen, invoer controleren en de
// beslissing "mag er nog een mail weg" (één verstuurde mail per lead per
// cadeau). De route (api/public-cadeau-mail.js) doet de IO.
//
// Veiligheid: het verzoek draagt alleen cadeau + e-mail + score (checklist) of
// de twee schuifwaarden (reken: winratio + risico, binnen vaste grenzen; het CRM
// rekent het resultaat ZELF uit). Voornaam en
// adres komen uit de LEAD (bestaand, campagne = het cadeau), nooit vrije tekst
// uit het verzoek: zo kan de route niet misbruikt worden om andere inhoud of
// naar willekeurige adressen te mailen.

import { renderAfspraakMail, platteTekstAfspraak } from './mail-shell-afspraak.js';

export const MAIL_VAN = 'welkom@deforexopleiding.nl'; // zelfde afzender als de bevestiging van de strategie-scan
export const SITE = (process.env.SUPPORT_SITE_URL || 'https://www.deforexopleiding.nl').replace(/\/+$/, '');
export const DISCLAIMER = 'Geen garantie op resultaat; traden brengt risico op verlies mee.';

/** Inhoud per cadeau. Nieuw cadeau = een sleutel erbij (zelfde vorm). */
export const CADEAU_MAILS = Object.freeze({
  checklist: Object.freeze({
    onderwerp: 'Je checklist: de entry-check',
    titel: 'Je checklist: de entry-check',
    maxScore: 5,
    // Zelfde tekst als het eindscherm op /checklist (dfo-website lib/checklist-oefening.ts).
    regels: Object.freeze([
      ['Doorbraak', 'Een kaars sluit met haar lichaam door de vorige high of low. Een wiek telt niet.'],
      ['Sweep', 'De stops net onder een low of boven een high zijn opgehaald. Dat punt is je beschermde low of high.'],
      ['Volume', 'De doorbraak liet een gat achter in de kaarsen.'],
      ['Order block', 'De kaars net voor het gat is gemarkeerd.'],
      ['Meetlat', 'Van wiek tot wiek gemeten. De instap ligt op 0,71.'],
      ['Risico', 'Maximaal 1% per idee. De stop ligt onder het 1-niveau. Raakt prijs het nulniveau, dan gaat de stop naar de instap. Het doel ligt op −0,27.'],
    ]),
    inleiding: (voornaam, score, max) =>
      `Hoi ${voornaam}, hier is de checklist die wij bij elke trade openhouden. Je had er ${score} van de ${max} in één keer juist.<br><br>Eén leeg vakje betekent: geen trade.`,
    // Blok rond het gesprek met Dave (26 nov 2026, Maxim): LETTERLIJK dezelfde
    // tekst als het eindscherm van /checklist (dfo-website lib/checklist-oefening.ts,
    // GESPREK_BLOK). De zin over resultaat is een bewuste keuze: niet afzwakken.
    gesprek: Object.freeze({
      kop: 'Je bent al verder dan je denkt.',
      alineas: Object.freeze([
        'Je herkent nu de vijf criteria. Maar laat ons eerlijk zijn: bij traden komt veel meer kijken, en het is niet voor iedereen.',
        'Daarom zijn wij selectief met wie we samenwerken. Traden moet haalbaar zijn, en niet ieders dagindeling, werk of financiële situatie laat toe om de identiteit van een trader op te bouwen.',
        'Wil je een open gesprek met ons team, om te kijken of traden iets voor jou kan zijn en waarom wij wel resultaat behalen?',
      ]),
    }),
    knop: 'Plan een open gesprek met Dave',
    knopPad: '/agenda/strategiescan?cadeau=checklist',
    naKnop: 'Twintig minuten via Zoom.',
  }),
  // /reken (17 dec 2026, Maxim): de rekentafel bij de REKEN-reels. Invoer = de
  // twee schuiven; het resultaat rekent rekenTafel() hieronder (zelfde regels als
  // dfo-website lib/reken.ts, zelfde testgetallen in beide repo's).
  reken: Object.freeze({
    invoer: 'cijfers',
    onderwerp: 'Je rekentafel: wat blijft er over',
    titel: 'Je rekentafel: wat blijft er over',
    inleiding: (voornaam) =>
      `Hoi ${voornaam}, hier is je rekentafel met de cijfers die je zelf koos.<br><br>Dit is een gemiddelde over 100 trades, zonder kosten en zonder samengestelde groei. Echte reeksen schommelen rond dat gemiddelde.`,
    regels: (c) => {
      const u = rekenTafel(c);
      return [
        ['Winratio', `${procentTekst(c.winratio)} (${u.winnend} van de 100 trades winnend)`],
        ['Risico per trade', `${procentTekst(c.risico)} van je rekening`],
        ['Verhouding', '1:3 (vast): wat je riskeert, mag je drie keer terugwinnen'],
        ['Na 100 trades', `gemiddeld ${procentTekst(u.procent, true)} van je rekening (${u.winnend} × 3R − ${u.verliezend} × 1R = ${rTekst(u.r)})`],
        ['Verliezen op rij', `reken op een reeks van ongeveer ${u.reeks} verliezen na elkaar (${procentTekst(-u.reeksProcent, true)} bij ${procentTekst(c.risico)} risico)`],
        ['Break-even', `bij 1:3 blijft er vanaf ${BREAK_EVEN}% winratio gemiddeld iets over`],
      ];
    },
    // Zelfde Dave-blok als /checklist, enkel de eerste zin anders (Maxim, 17 dec).
    // De zin over resultaat blijft letterlijk: niet afzwakken.
    gesprek: Object.freeze({
      kop: 'Je bent al verder dan je denkt.',
      alineas: Object.freeze([
        'Je hebt nu zelf gerekend. Maar laat ons eerlijk zijn: bij traden komt veel meer kijken, en het is niet voor iedereen.',
        'Daarom zijn wij selectief met wie we samenwerken. Traden moet haalbaar zijn, en niet ieders dagindeling, werk of financiële situatie laat toe om de identiteit van een trader op te bouwen.',
        'Wil je een open gesprek met ons team, om te kijken of traden iets voor jou kan zijn en waarom wij wel resultaat behalen?',
      ]),
    }),
    knop: 'Plan een open gesprek met Dave',
    knopPad: '/agenda/strategiescan?cadeau=reken',
    naKnop: 'Twintig minuten via Zoom.',
  }),
});

// ── De rekentafel (/reken) ───────────────────────────────────────────────────
// Vaste verhouding 1:3, 100 trades, enkelvoudig (geen samengestelde groei, geen
// kosten). Verliezen op rij = de verwachte langste reeks verliezen in 100 trades
// (benadering van Schilling: ln(n·p) / ln(1/q), afgerond, minstens 1).
export const WINRATIO = Object.freeze({ min: 20, max: 70, stap: 1 });
export const RISICO = Object.freeze({ min: 0.25, max: 2, stap: 0.25 });
export const VERHOUDING = 3;
export const TRADES = 100;
export const BREAK_EVEN = 25; // 1 / (1 + 3)

/** Zijn dit geldige schuifwaarden? PURE. */
export function geldigeCijfers(c) {
  const w = Number(c?.winratio), r = Number(c?.risico);
  return Number.isInteger(w) && w >= WINRATIO.min && w <= WINRATIO.max
    && Number.isFinite(r) && Number.isInteger(r * 4) && r >= RISICO.min && r <= RISICO.max;
}

/** Het resultaat van de rekentafel. PURE. */
export function rekenTafel({ winratio, risico }) {
  const winnend = winratio, verliezend = TRADES - winratio;
  const r = winnend * VERHOUDING - verliezend;
  const p = winratio / 100, q = 1 - p;
  const reeks = Math.max(1, Math.round(Math.log(TRADES * p) / -Math.log(q)));
  return { winnend, verliezend, r, procent: r * risico, reeks, reeksProcent: reeks * risico };
}

const getal = (x) => String(Math.round(Math.abs(x) * 100) / 100).replace('.', ',');
/** 1 → "1%", 0.25 → "0,25%"; metTeken: "+60%", "−7%", "0%". PURE. */
export function procentTekst(x, metTeken = false) {
  const t = getal(x) + '%';
  if (!metTeken || x === 0) return t;
  return (x > 0 ? '+' : '−') + t;
}
const rTekst = (r) => (r > 0 ? '+' : r < 0 ? '−' : '') + Math.abs(r) + 'R';

export function isCadeauMail(c) { return typeof c === 'string' && Object.prototype.hasOwnProperty.call(CADEAU_MAILS, c); }

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Controleer het verzoek van de website. PURE. */
export function valideerCadeauMailVerzoek(body) {
  const b = body && typeof body === 'object' ? body : {};
  const cadeau = String(b.cadeau || '').trim().toLowerCase();
  if (!isCadeauMail(cadeau)) return { ok: false, fout: 'onbekend cadeau' };
  const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
  if (!EMAIL_RE.test(email)) return { ok: false, fout: 'geldig e-mailadres vereist' };
  if (CADEAU_MAILS[cadeau].invoer === 'cijfers') {
    const cijfers = { winratio: Number(b.winratio), risico: Number(b.risico) };
    if (!geldigeCijfers(cijfers)) return { ok: false, fout: `winratio ${WINRATIO.min}..${WINRATIO.max} en risico ${RISICO.min}..${RISICO.max} (per ${RISICO.stap}) vereist` };
    return { ok: true, cadeau, email, cijfers };
  }
  const max = CADEAU_MAILS[cadeau].maxScore;
  const score = Number(b.score);
  if (!Number.isInteger(score) || score < 0 || score > max) return { ok: false, fout: `score moet 0..${max} zijn` };
  return { ok: true, cadeau, email, score };
}

/** De voornaam uit de lead, veilig voor een aanhef (letters, spatie, - en '). PURE. */
export function veiligeVoornaam(v) {
  const s = String(v || '').normalize('NFC').replace(/[^\p{L}\s'’-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return s || 'daar';
}

/** De mail (onderwerp, html, tekst) voor een cadeau. PURE. */
export function bouwCadeauMail(cadeau, { voornaam, score, cijfers }) {
  const m = CADEAU_MAILS[cadeau];
  if (!m) throw new Error('onbekend cadeau: ' + cadeau);
  if (m.invoer === 'cijfers' && !geldigeCijfers(cijfers)) throw new Error('ongeldige cijfers voor ' + cadeau);
  const regels = typeof m.regels === 'function' ? m.regels(cijfers) : m.regels;
  const args = {
    subject: m.onderwerp,
    titel: m.titel,
    inleiding: m.inleiding(esc(veiligeVoornaam(voornaam)), score, m.maxScore),
    details: regels.map(([label, tekst]) => ({ label, waarde: esc(tekst) })),
    blok: m.gesprek || null, // ge-escaped door de shell
    cta: { label: m.knop, url: SITE + m.knopPad },
    voetnoot: `${esc(m.naKnop)}<br><br>${esc(DISCLAIMER)}`,
  };
  // Platte tekst: witregels i.p.v. <br> (stripHtml laat geen regeleinde achter).
  const tekstArgs = { ...args, inleiding: args.inleiding.replace(/<br><br>/g, '\n\n'), voetnoot: args.voetnoot.replace(/<br><br>/g, '\n\n') };
  return { subject: m.onderwerp, html: renderAfspraakMail(args), text: platteTekstAfspraak(tekstArgs) };
}

export const LOG_SOORT = (cadeau) => `cadeau-${cadeau}`;

/**
 * Mag er een mail weg? Eén VERSTUURDE mail per lead per cadeau; na een mislukte
 * poging mag het opnieuw, maar niet vaker dan 5 pogingen per uur. PURE.
 * @param {Array<{status:string, verstuurd_op:string}>} log  berichten_log-rijen van die lead + soort
 */
export function magCadeauMailWeg(log = [], nu = Date.now()) {
  if (log.some((r) => r.status === 'verstuurd')) return { mag: false, reden: 'al_verstuurd' };
  const uur = nu - 3600 * 1000;
  const recent = log.filter((r) => r.status === 'mislukt' && new Date(r.verstuurd_op).getTime() > uur).length;
  if (recent >= 5) return { mag: false, reden: 'te_veel_pogingen' };
  return { mag: true, reden: null };
}

// services/whatsapp-brug/lib/whatsapp.js
//
// De WhatsApp-client zelf: whatsapp-web.js met LocalAuth, zodat de ingelogde
// sessie op schijf blijft staan en een herstart geen nieuwe QR vraagt.
//
// HET PRIVACYFILTER ZIT HIER, ZO VROEG MOGELIJK
// Elke binnenkomende gebeurtenis wordt eerst tegen de leadlijst gehouden. Valt
// het nummer daarbuiten, dan keren we meteen terug: niet doorsturen, niet
// loggen, niets onthouden. Daves privécontacten lopen over dezelfde telefoon,
// en die mogen deze service niet verlaten. Er is bewust geen enkele plek waar
// een tekst langskomt vóór die controle.

import { maakHerverbinder } from './herverbinden.js';
import { maakWachthond } from './wachthond.js';
import { herkoppel as herkoppelKern } from './herkoppelen.js';
import { maakOpzoeker, START_WACHT_MS, RONDE_MAX, GELUKT as OPZ_GELUKT, LEEG as OPZ_LEEG, FOUT as OPZ_FOUT } from './opzoeker.js';
import { maakKaartbestand, standaardKaartPad } from './kaartbestand.js';
import { maakSessieBeheer } from './sessie.js';
import { beoordeelOnverwacht, korteMelding } from './onverwacht.js';
import { maakLogboek, standaardLogboekPad } from './logboek.js';
import { maakKoppelvenster } from './koppelvenster.js';
import pkg from 'whatsapp-web.js';
import qrcode from 'qrcode';
import { normaliseerNummer, naarChatId } from './nummers.js';
// De vorm van elke gebeurtenis staat apart en dependency-vrij, zodat hij te
// testen is zonder puppeteer of een gekoppelde telefoon.
import { bouwUitgaandeGebeurtenis, bouwAckGebeurtenis, bouwHistoriekBericht, isGroep, isEchtGesprek } from './gebeurtenis.js';
import { maakTellers, jidVorm } from './tellers.js';
import { maakLidkaart } from './lidkaart.js';
import { deelSleutel, sleutelVorm, beoordeelKandidaat } from './sleutel.js';
import { maakLandcodeZoeker, isLokaalGenoteerd, NIET_MEETBAAR } from './landcode.js';
import { berichtIdVan, berichtIdVorm } from './berichtid.js';
import { probeer, leegPerStatus, GELUKT, ONBRUIKBAAR, BESTAAT_NIET, FOUT } from './uitkomst.js';
import { createRequire } from 'node:module';

const { Client, LocalAuth } = pkg;

export function maakWhatsapp({ cfg, leadlijst, webhook }) {
  // ── DE SESSIEMAP WORDT NOOIT GEWIST ─────────────────────────────────────
  // whatsapp-web.js doet bij LOGOUT zelf `rm -rf` op de sessiemap
  // (LocalAuth.logout), midden in een navigatie. Op 17 november bleef daarna
  // een sessie achter waar elke start op vastliep. Vanaf nu: apart zetten via
  // de sessiebeheerder, nooit wissen. Zie lib/sessie.js.
  //
  // ── WAT ER GEBEURDE ─────────────────────────────────────────────────────
  // Het logboek (lib/logboek.js): de laatste 60 gebeurtenissen, alleen tijd,
  // soort en een korte reden. Gaat mee in /status en staat in het CRM-venster.
  const logboek = maakLogboek({ pad: cfg.logboekPad || standaardLogboekPad(cfg.sessiePad) });
  logboek.laad();
  const boek = (soort, reden) => { try { logboek.voeg(soort, reden); } catch (_) { /* nooit de brug breken */ } };

  const sessie = maakSessieBeheer({
    sessiePad: cfg.sessiePad,
    log: (...a) => console.warn(...a),
    bijApart: (reden, naar) => boek('sessie_apart', reden + ' → ' + naar),
  });

  // ── EEN AFMELDING: EERST DE BROWSER DICHT, DAN APART ZETTEN, DAN STARTEN ──
  // Na een LOGOUT roept whatsapp-web.js (src/Client.js ±550, framenavigated)
  // authStrategy.logout() aan, dan beforeBrowserInitialized() — dat maakt een
  // nieuwe, lege sessiemap — en dan opnieuw inject() IN DEZELFDE BROWSER. Tot
  // #2008 hernoemde logout() hier de sessiemap terwijl Chromium er nog in
  // draaide: de nieuwe QR kwam dan uit een browser die verder schreef in de
  // '.dood-'-map, en een scan daarvan kwam bij de volgende start niet terug.
  //
  // Nu doet logout() NIETS met de map. De 'disconnected'-handler zet
  // `afmeldingLoopt`; zolang dat staat wordt een QR uit die oude browser niet
  // getoond (hij is over enkele seconden weg). De herverbinder doet daarna
  // verbind(): browser dicht → sessie.voorStart() zet de map apart (hij is als
  // dood gemarkeerd) → verse browser met een lege map → QR.
  let afmeldingLoopt = false;
  class BewaarAuth extends LocalAuth {
    async logout() {
      afmeldingLoopt = true;
      sessie.markeerDood('LOGOUT');
      boek('afmelding', 'map blijft staan tot de browser dicht is');
    }
  }

  const staat = {
    // Deze brug ziet uitgaande berichten (message_create) én hun type. Het CRM
    // leest dit uit /status om te weten of het spraakberichten-blok echte
    // cijfers kan tonen of moet zeggen dat er nog niets gemeten wordt. Een
    // oudere brug op de VPS stuurt deze vlag niet mee, en dan blijft dat blok
    // leeg in plaats van nul te tonen alsof het gemeten is.
    ziet_uitgaand: true,
    verbonden   : false,
    nummer      : null,
    laatsteActie: null,      // wanneer zag ze voor het laatst iets
    qrDataUrl   : null,      // alleen gevuld zolang er nog niet gekoppeld is
    qrSindsIso  : null,
    laatsteFout : null,
    // Sinds wanneer er GEEN verbinding is. Bij de start meteen gezet: een brug
    // die nooit verbindt is ook 'niet verbonden', en dat moet na 30 minuten
    // gemeld worden (cron-brug-waakhond en de gezondheidscontrole).
    nietVerbondenSinds: new Date().toISOString(),
    gestartOp   : new Date().toISOString(),
    // De laatste afmelding: tijdstip en reden ('LOGOUT', 'CONFLICT', …).
    laatsteAfmelding: null,
  };

  const client = new Client({
    authStrategy: new BewaarAuth({ dataPath: cfg.sessiePad }),
    // Standaard 30 s in de bibliotheek. Die grens geldt ook voor de wachttijd
    // ná een scan (inject() wacht tot het koppelen voorbij is); zie
    // lib/koppelvenster.js en BRUG_AUTH_TIMEOUT_MS in lib/config.js.
    authTimeoutMs: cfg.authTimeoutMs,
    puppeteer: {
      headless: true,
      ...(cfg.chromiumPad ? { executablePath: cfg.chromiumPad } : {}),
      // Zonder deze twee valt Chromium op een kale VPS om: geen sandbox-
      // rechten in een container, en /dev/shm is er standaard te klein.
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
      ],
    },
  });

  // Meten zonder te kijken. Zie lib/tellers.js: alleen aantallen, nooit een
  // nummer en nooit tekst. Dit bestaat omdat een bericht stil gedropt is tussen
  // raakAan() en webhook.duw(), en het privacyfilter maakt dat gat per
  // definitie — wat we niet mogen loggen, kunnen we ook niet terugvinden.
  const tellers = maakTellers();

  const raakAan = () => { staat.laatsteActie = new Date().toISOString(); };

  /**
   * Tellen én, als BRUG_DEBUG aanstaat, één regel loggen.
   *
   * De logregel draagt alleen het event-type en de reden — twee woorden uit een
   * vaste lijst. Geen nummer, geen tekst, geen bericht-id. Dat is de hele reden
   * dat hij mag bestaan: hij vertelt dát er iets afviel en waarom, en verder
   * niets. Standaard uit, want op een drukke dag is dit ruis.
   */
  function negeer(type, reden, jid) {
    tellers.negeer(type, reden, jid);
    if (process.env.BRUG_DEBUG === '1') {
      // Alleen het type, de reden en de VORM van de identiteit — een domein en
      // een lengte. Nooit de jid zelf.
      console.debug('[brug] genegeerd:', type, reden, jidVorm(jid));
    }
  }

  // ── Wie is de tegenpartij? ────────────────────────────────────────────────
  // WhatsApp levert de tegenpartij niet altijd als telefoonnummer aan. In
  // sommige chats staat er een LID: 'iets@lid' met een getal dat niets met een
  // telefoonnummer te maken heeft. normaliseerNummer strijkt daar de cijfers
  // van af, en die staan uiteraard nergens op de leadlijst — dus viel alles
  // stil weg onder 'niet_op_leadlijst' terwijl het event, fromMe en de
  // aflevering alle drie klopten.
  //
  // Je kunt niet filteren op een nummer dat je niet kent. Vandaar dat de
  // identiteit hier wordt opgelost VOORDAT het filter draait.
  //
  // WAAROM DAT DE GRENS NIET VERPLAATST: dit leest de envelop, niet de inhoud —
  // dezelfde categorie als de fromMe-boolean. Er wordt niets gelogd, niets
  // onthouden en niets doorgestuurd voor wie niet op de lijst staat; het filter
  // staat nog altijd vóór elk gebruik van nummer of tekst. Het enige verschil
  // is dat het filter nu de juiste vraag krijgt.
  //
  // De nummerkaart onthoudt welke jid bij welk nummer hoort, zodat versturen en
  // historiek-ophalen dezelfde chat vinden. Deze kaart zelf leeft in geheugen;
  // de LID-koppelingen gaan sinds 21 december ook naar schijf via de opzoeker
  // (lib/opzoeker.js + lib/kaartbestand.js), zodat een herstart niet opnieuw
  // honderden vragen stelt. Beide alleen voor nummers op de leadlijst.
  const nummerkaart = new Map();

  // ── De LID-kaart, opgebouwd uit de leadlijst ──────────────────────────────
  // Zie lib/lidkaart.js. Kort: we vragen per BEKEND nummer welke identiteit
  // WhatsApp eraan hangt, in plaats van per binnenkomend bericht te vragen wie
  // de afzender is. Dat laatste vroeg ook iets op over mensen die géén lead
  // zijn; deze kant op wordt er niets gevraagd over wie niet op de lijst staat.
  const lidkaart = maakLidkaart();
  // De opwarmronde: één keer START_WACHT_MS na 'ready', daarna in het ritme
  // van de leadlijst. Zie warmOp().
  let opwarmStart = null;
  let opwarmTimer = null;
  let opwarmBezig = false;
  // Welke van de twee wegen de koppelingen opleverde, en wat de scan zag.
  // Alleen een woord en aantallen.
  let kaartBron = null;
  let laatsteScan = null;
  // De sleutelnamen en domeinen die we op het laatste ruwe bericht zagen. Namen
  // en achtervoegsels — protocolnamen, geen persoonsgegevens.
  let laatsteBerichtvormen = null;
  // Welke vorm het gesprek opleverde bij het ophalen van historiek. Alleen
  // aantallen per vorm, zodat zichtbaar blijft dat de @c.us-weg nog werkt voor
  // de leads zonder LID.
  const historiekVormen = {};

  // ── Welke bibliotheek draait hier eigenlijk? ─────────────────────────────
  // Dit had er vanaf het begin moeten staan. package.json zegt ^1.26.0, dus npm
  // kan elke 1.x geïnstalleerd hebben, en de interne opbouw verschilt daar sterk
  // tussen. Alle metingen tot nu toe zijn gedaan tegen de bron van 1.26.0 —
  // zonder te weten of dát is wat er draait.
  //
  // De probe wees uit dat window.Store vanuit onze evaluate niet bestaat, terwijl
  // versturen (dat óók via pupPage.evaluate loopt, maar dan naar window.WWebJS)
  // gewoon werkt. Dat past bij een nieuwere versie die Store niet meer als
  // globale variabele achterlaat. Vandaar dat we vanaf nu uitsluitend de
  // publieke API gebruiken: die werkt aantoonbaar, ongeacht waar de bibliotheek
  // haar interne opslag bewaart.
  const kunde = {
    onderzocht: false,
    fout: null,
    bibliotheek: null,     // versie uit node_modules
    wweb: null,            // versie van WhatsApp Web zelf
    globals: {},           // welke globals de pagina heeft
    wwebjs_keys: [],       // functienamen op window.WWebJS
    api: {},               // welke publieke methodes de client aanbiedt
  };

  async function tastKundeAf() {
    if (kunde.onderzocht) return kunde;
    kunde.onderzocht = true;

    // 1. De versie van de bibliotheek zelf, uit haar eigen package.json. Zonder
    //    dit blijven we bron lezen die misschien niet draait.
    try {
      const eis = createRequire(import.meta.url);
      kunde.bibliotheek = eis('whatsapp-web.js/package.json')?.version || null;
    } catch (_) { kunde.bibliotheek = 'onbekend'; }

    // 2. Welke publieke methodes bestaan er op de client? Dit is wat we vanaf nu
    //    gebruiken, dus dit is wat we moeten weten.
    for (const naam of ['getContacts', 'getChats', 'getNumberId', 'getContactById',
                        'getChatById', 'sendMessage', 'getWWebVersion']) {
      kunde.api[naam] = typeof client[naam] === 'function';
    }

    try {
      kunde.wweb = kunde.api.getWWebVersion ? await client.getWWebVersion() : null;
    } catch (_) { kunde.wweb = null; }

    // 3. En wat er in de pagina staat. Alleen namen — dit is de meting die
    //    vorige ronde 'alles false' opleverde, en die nu ook laat zien wát er
    //    dán wél is.
    try {
      const uit = await client.pupPage.evaluate(() => {
        const namen = (o) => {
          try {
            const uit = [];
            for (const k in o) { try { if (typeof o[k] === 'function') uit.push(k); } catch (_) {} }
            return uit.sort();
          } catch (_) { return []; }
        };
        return {
          globals: {
            Store  : typeof window.Store !== 'undefined',
            WWebJS : typeof window.WWebJS !== 'undefined',
            require: typeof window.require === 'function',
          },
          wwebjs_keys: namen(window.WWebJS),
        };
      });
      Object.assign(kunde, uit);
    } catch (e) {
      kunde.fout = 'pagina aftasten faalde: ' + (e?.message || 'onbekend');
    }

    console.log('[brug] bibliotheek:', kunde.bibliotheek, '· WhatsApp Web:', kunde.wweb || 'onbekend');
    console.log('[brug] globals in de pagina:',
      Object.entries(kunde.globals).filter(([, v]) => v).map(([k]) => k).join(', ') || '(geen)');
    console.log('[brug] publieke API:',
      Object.entries(kunde.api).filter(([, v]) => v).map(([k]) => k).join(', ') || '(geen)');
    return kunde;
  }

  // ── De wegen naar de koppeling, elk met een eigen teller ─────────────────
  // Elke weg houdt bij: hoe vaak geprobeerd, hoe vaak gelukt, en of hij
  // überhaupt beschikbaar is. Daarmee is 'stilte' onmogelijk geworden: na één
  // testbericht staat er welke weg werkte, en welke niet bestond.
  // ── Het bericht-id, en langs welk pad het gevonden werd ──────────────────
  // De vorm gaat naar /status: padnaam en lengte, nooit de waarde. In zo'n id
  // zit het nummer van de tegenpartij verwerkt.
  const berichtIdVormen = {};
  function bidVanEnTel(msg) {
    const uit = berichtIdVan(msg);
    telBerichtIdVorm(uit.pad, uit.id);
    return uit.id;
  }

  /** Padnaam plus lengte. Nooit de waarde. */
  function telBerichtIdVorm(pad, id) {
    const vorm = berichtIdVorm({ pad: pad || 'geen', id });
    berichtIdVormen[vorm] = (berichtIdVormen[vorm] || 0) + 1;
  }

  /**
   * Weiger wat geen gesprek is, en tel WELK type dat was.
   *
   * Staat op elk van de drie paden NA leadlijst.mag(): de privacyvolgorde
   * verschuift niet. Het filter blijft de eerste regel; dit is de tweede.
   */
  function isSysteemBericht(eventType, msg, jid) {
    if (isEchtGesprek(msg?.type)) return false;
    tellers.systeemtype(msg?.type);
    negeer(eventType, 'systeemtype', jid);
    return true;
  }

  const WEGEN = ['lokaal_lid', 'lokaal_pn', 'getNumberId', 'getChatById', 'getChats', 'getMessageById',
                 'msg_getchat', 'chat_contact', 'contact_data', 'msg_data'];
  const wegen = Object.fromEntries(WEGEN.map((w) => [w, { geprobeerd: 0, gelukt: 0, beschikbaar: null, statussen: {}, laatste_fout: null }]));
  const noteer = (weg, res) => {
    const t = wegen[weg];
    if (!t) return;
    t.geprobeerd += 1;
    // DE STATUS ZELF BEWAREN, niet alleen 'gelukt ja of nee'. Dit was een eigen
    // fout die een hele ronde kostte: probeer() rekent al uit óf iets niet
    // bestond, niets teruggaf, iets onbruikbaars gaf of wierp — en deze teller
    // gooide dat weg. Dan staat er 'geprobeerd 2, gelukt 0' en weet je nog
    // steeds niets. Precies de stilte die uitkomst.js moest wegnemen.
    if (res.status) t.statussen[res.status] = (t.statussen[res.status] || 0) + 1;
    // De foutmelding van de bibliotheek bewaren. Zonder die tekst is 'fout×2'
    // opnieuw een stilte — en dat is precies waar deze hele avond aan opging.
    if (res.status === FOUT && res.melding) t.laatste_fout = String(res.melding).slice(0, 300);
    if (res.status === GELUKT) t.gelukt += 1;
    if (res.status === BESTAAT_NIET) t.beschikbaar = false;
    else if (t.beschikbaar === null) t.beschikbaar = true;
  };

  /** De cijfers en het domein uit een wid, string of object. */
  function deelWid(v) {
    if (!v) return { user: '', server: '' };
    if (typeof v === 'string') {
      const st = v.split('@');
      return { user: String(st[0]).replace(/\D/g, ''), server: (st[1] || '').toLowerCase() };
    }
    const ser = v._serialized ? String(v._serialized).split('@') : null;
    return {
      user  : String(v.user || (ser ? ser[0] : '')).replace(/\D/g, ''),
      server: String(v.server || (ser ? ser[1] : '') || '').toLowerCase(),
    };
  }

  /**
   * WEG A — client.getNumberId(nummer).
   *
   * Letterlijk 'welke WhatsApp-identiteit hoort bij dit telefoonnummer'. Draait
   * de LID-migratie, dan is dit precies wat we zoeken. De kortste weg, en hij
   * staat gewoon in de publieke API.
   */
  // ── Lokaal genoteerde nummers ────────────────────────────────────────────
  // Zes van de 33 leads staan als 0472223752 of 06 57340618 in het CRM. Die
  // passeren het leadlijst-filter (staart-ingang op negen cijfers) maar
  // naarChatId() geeft er null op, en dan faalt zowel de lidkaart als het
  // versturen. We raden de landcode niet: we stellen de kandidaten op en laten
  // getNumberId beslissen, en accepteren alleen bij precies één treffer.
  //
  // Eén zoeker voor allebei de plekken, met één cache — zie lib/landcode.js.
  const landcodeTellers = { gevonden: 0, geen: 0, meerdere: 0, niet_lokaal: 0, mislukt: 0, niet_meetbaar: 0 };
  const landcode = maakLandcodeZoeker({
    bevestig: async (kandidaat) => {
      // 'deze bibliotheek kan het niet' is iets anders dan 'WhatsApp kent dit
      // nummer niet'. Zou dit false teruggeven, dan waren die twee niet uit
      // elkaar te houden — precies het onderscheid waar de hele LID-zoektocht
      // op is stukgelopen, en waar lib/uitkomst.js voor bestaat.
      if (!kunde.api.getNumberId) { const e = new Error('getNumberId bestaat niet'); e.code = NIET_MEETBAAR; throw e; }
      const w = await client.getNumberId(kandidaat + '@c.us');
      return !!(w && (w._serialized || w.user));
    },
    onMeting: (status, kandidaten, treffers) => {
      if (landcodeTellers[status] !== undefined) landcodeTellers[status] += 1;
      // Alleen woorden en aantallen; nooit het nummer of de kandidaat.
      console.log('[brug] landcode:', status, '·', treffers, 'van', kandidaten, 'kandidaten bevestigd');
    },
  });

  /**
   * Het nummer in internationale vorm, of null.
   *
   * Al internationaal → ongewijzigd terug. Lokaal → via de zoeker hierboven.
   * Niets bevestigd → null, en de aanroeper hoort dat als 'dit nummer kunnen we
   * niet gebruiken' te behandelen, niet als 'de brug is stuk'.
   */
  async function internationaal(nummer) {
    const r = await landcode.zoek(nummer);
    if (r.status === 'niet_lokaal') return r.nummer;
    return r.status === 'gevonden' ? r.nummer : null;
  }

  // ── Wat we al weten, vragen we niet opnieuw ──────────────────────────────
  //
  // Dit stond hier als een cache die alleen een ECHT antwoord onthield. Dat
  // maakte dat de ~17 leadnummers zonder resultaat elke vijf minuten opnieuw
  // werden gevraagd — en de opbouwronde die dat deed viel twee keer op twee
  // samen met een afmelding door WhatsApp (17 november). De regels staan nu op
  // één plek, in lib/opzoeker.js: een echt antwoord blijft, een leeg antwoord
  // pas na 24 uur opnieuw, een fout pas na 30 minuten en hooguit een paar keer
  // per dag, en altijd minstens drie seconden tussen twee vragen.

  /** Weg A als uitkomst, zodat de opzoeker leeg en fout uit elkaar kan houden. */
  async function lidViaNumberIdRes(nummer) {
    const chatId = naarChatId(nummer);
    const res = await probeer({
      bestaat : kunde.api.getNumberId,
      invoerOk: !!chatId,
      haal    : () => client.getNumberId(chatId),
      bruikbaar: (v) => deelWid(v).server === 'lid',
    });
    noteer('getNumberId', res);
    if (res.status !== GELUKT) return { res, jid: null };
    // De volledige serialisatie teruggeven, niet alleen de cijfers: die id
    // gebruiken we straks om de chat op te zoeken, en zelf iets heropbouwen is
    // precies waar het ophalen op stukliep.
    const w = res.waarde;
    const jid = w?._serialized || (deelWid(w).user ? deelWid(w).user + '@' + deelWid(w).server : null);
    return { res, jid };
  }

  async function lidViaNumberId(nummer) {
    return (await lidViaNumberIdRes(nummer)).jid;
  }

  /**
   * NUMMER → LID ZONDER NETWERK. WhatsApp Web houdt zelf een koppeltabel bij
   * van wat het apparaat al gezien heeft; die lezen we eerst. Kost geen vraag
   * aan de servers van WhatsApp.
   */
  async function lidLokaal(nummer) {
    const chatId = naarChatId(nummer);
    const res = await probeer({
      bestaat : !!client.pupPage,
      invoerOk: !!chatId,
      haal    : () => client.pupPage.evaluate((id) => {
        try {
          const wid = window.require('WAWebWidFactory').createWid(id);
          const lid = window.require('WAWebApiContact').getCurrentLid(wid);
          return lid ? (lid._serialized || null) : null;
        } catch (_) { return null; }
      }, chatId),
      bruikbaar: (v) => /@lid$/i.test(String(v)),
    });
    noteer('lokaal_lid', res);
    return res.status === GELUKT ? String(res.waarde) : null;
  }

  /**
   * LID → NUMMER ZONDER NETWERK, voor een binnenkomend bericht. Alleen de
   * lokale koppeltabel; er gaat geen vraag naar WhatsApp over wie dit is.
   * Wat eruit komt gaat meteen door het filter, en pas daarna wordt er iets
   * mee gedaan.
   */
  async function nummerLokaal(lidJid) {
    const res = await probeer({
      bestaat : !!client.pupPage,
      invoerOk: typeof lidJid === 'string' && /@lid$/i.test(lidJid),
      haal    : () => client.pupPage.evaluate((id) => {
        try {
          const wid = window.require('WAWebWidFactory').createWid(id);
          const pn = window.require('WAWebApiContact').getPhoneNumber(wid);
          return pn ? (pn._serialized || null) : null;
        } catch (_) { return null; }
      }, lidJid),
      bruikbaar: (v) => /@(c\.us|s\.whatsapp\.net)$/i.test(String(v)),
    });
    noteer('lokaal_pn', res);
    return res.status === GELUKT ? normaliseerNummer(String(res.waarde)) : null;
  }

  /**
   * DE ENIGE VRAAG DIE DE OPZOEKER STELT. Eerst lokaal, dan getNumberId.
   * Weg B (getChatById) zit hier bewust NIET in: 3 op 72 gelukt, en mogelijk
   * de aanleiding van de afmelding. Die blijft alleen in de probe voor één
   * nummer.
   */
  async function vraagLid(nummer) {
    if (!staat.verbonden) return { status: OPZ_FOUT };
    await tastKundeAf();
    try {
      // Lokaal genoteerd? Eerst de landcode bepalen (zie lib/landcode.js).
      const bruikbaar = (await internationaal(nummer)) || nummer;
      if (!naarChatId(bruikbaar)) return { status: OPZ_LEEG };
      const lokaal = await lidLokaal(bruikbaar);
      if (lokaal) return { status: OPZ_GELUKT, jid: lokaal, bron: 'lokaal' };
      const { res, jid } = await lidViaNumberIdRes(bruikbaar);
      if (jid) return { status: OPZ_GELUKT, jid, bron: 'getNumberId' };
      // Een uitzondering is een fout; niets of een @c.us-antwoord is leeg —
      // het nummer heeft (nog) geen LID, en dan werkt de gewone vorm.
      return { status: res.status === FOUT || res.status === BESTAAT_NIET ? OPZ_FOUT : OPZ_LEEG };
    } catch (_) {
      return { status: OPZ_FOUT };
    }
  }

  // ── De kaart op schijf ───────────────────────────────────────────────────
  const kaartbestand = maakKaartbestand({
    pad: cfg.kaartPad || standaardKaartPad(cfg.sessiePad),
    log: (...a) => console.warn(...a),
  });
  /** Wat er op schijf mag: alleen nummers die (nog) op de leadlijst staan. */
  const kaartVoorBestand = () => {
    const alles = opzoeker.alsBestand();
    if (!(typeof leadlijst.geladen === 'function' && leadlijst.geladen())) return alles;
    return Object.fromEntries(Object.entries(alles).filter(([n]) => leadlijst.mag(n)));
  };
  const opzoeker = maakOpzoeker({
    vraag: vraagLid,
    // Elke nieuwe koppeling telt mee in sleutel_opslag: de vorm waaronder we
    // wegschrijven, naast sleutel_zoek (de vorm waaronder we zoeken).
    bijGelukt: (nummer, jid) => {
      if (/@lid$/i.test(String(jid)) && lidkaart.zet(nummer, jid)) tellers.sleutelOpslag(sleutelVorm(String(jid)));
    },
    bijWijziging: () => kaartbestand.planBewaring(kaartVoorBestand),
  });
  const kaartGeladen = kaartbestand.laad(opzoeker).then((n) => {
    console.log('[brug] nummerkaart van schijf:', n, 'nummers');
    return n;
  }).catch(() => 0);

  /**
   * WEG B — client.getChatById(nummer + '@c.us') en dan chat.id uitlezen.
   *
   * Bewaart WhatsApp het gesprek onder een LID, dan geeft deze aanroep het
   * gesprek terug mét zijn echte id — en dan hebben we het paar zonder ook maar
   * iets van de interne store aan te raken.
   *
   * Een ontbrekend gesprek is hier geen storing maar 'nooit mee gechat'. Dat
   * onderscheid staat in de status: GEEN_RESULTAAT, niet FOUT.
   */
  async function lidViaChat(nummer) {
    const chatId = naarChatId(nummer);
    const res = await probeer({
      bestaat : kunde.api.getChatById,
      invoerOk: !!chatId,
      haal   : async () => {
        try { return await client.getChatById(chatId); } catch (_) { return null; }
      },
      bruikbaar: (c) => !!c,
    });
    noteer('getChatById', res);
    if (res.status !== GELUKT) return null;
    const chat = res.waarde;

    const eigen = deelWid(chat?.id);
    if (eigen.server === 'lid' && eigen.user) return eigen.user;

    // Het contact VAN HET GESPREK is altijd de tegenpartij — in beide
    // richtingen. Dat is het verschil met de contact-getter op het BERICHT: die
    // doet getContactById(author || from) en levert bij een uitgaand bericht
    // ons eigen nummer op. Die val zat er al in.
    const cres = await probeer({
      bestaat: typeof chat?.getContact === 'function',
      haal   : () => chat.getContact(),
      bruikbaar: (c) => !!c,
    });
    noteer('chat_contact', cres);
    if (cres.status !== GELUKT) return null;
    return lidUitContact(cres.waarde);
  }

  /**
   * Het LID op een contact — óók uit de ruwe laag.
   *
   * De Contact-klasse geeft maar een handvol velden door; `_data` draagt de
   * volledige serialisatie van het model. Bij een LID-contact staat het
   * telefoonnummer daar vaak gewoon in.
   */
  function lidUitContact(contact) {
    const kandidaten = [contact?.id, contact?.lid, contact?.phoneNumber, contact?.altId];
    const rauw = contact?._data;
    if (rauw && typeof rauw === 'object') {
      for (const k of Object.keys(rauw)) {
        if (/lid|phone|pn$|number/i.test(k)) kandidaten.push(rauw[k]);
      }
      kandidaten.push(rauw.id);
    }
    const res = { status: kandidaten.some(Boolean) ? GELUKT : ONBRUIKBAAR, waarde: null, lengte: null };
    noteer('contact_data', res);
    for (const k of kandidaten) {
      const d = deelWid(k);
      if (d.server === 'lid' && d.user) return d.user;
    }
    return null;
  }

  /**
   * WEG C — de RUWE gegevens op een binnenkomend bericht.
   *
   * De LID-migratie voegt daar velden aan toe zodat clients kunnen koppelen
   * (senderPn, recipientPn, participantPn en dergelijke). Zit daar het echte
   * nummer in, dan is het in één regel opgelost.
   *
   * Wat hiervan naar buiten gaat is uitsluitend de SLEUTELNAAM en, voor waarden
   * met een apenstaart, het achtervoegsel. Sleutelnamen zijn protocolnamen, geen
   * persoonsgegevens.
   */
  function bekijkRuweBericht(msg) {
    const rauw = msg && msg._data;
    if (!rauw || typeof rauw !== 'object') {
      noteer('msg_data', { status: BESTAAT_NIET });
      return null;
    }
    const vorm = {};
    let gevonden = null;
    for (const k of Object.keys(rauw)) {
      const v = rauw[k];
      const d = deelWid(v && (typeof v === 'string' || typeof v === 'object') ? v : null);
      if (d.server) vorm[k] = d.server + '/' + d.user.length;
      if (!gevonden && d.server === 'c.us' && d.user && /pn$|phone|number/i.test(k)) {
        gevonden = d.user;
      }
    }
    // BEWAREN GEBEURT NIET HIER. De vormen worden pas onthouden als het bericht
    // door het filter is — anders zou /status de opbouw van een bericht van een
    // privécontact tonen. Sleutelnamen zijn protocolnamen, maar dát er een
    // bericht was is dat niet.
    noteer('msg_data', { status: gevonden ? GELUKT : ONBRUIKBAAR });
    return { nummer: gevonden, vorm };
  }

  /** De vormen onthouden. Alleen aanroepen ná leadlijst.mag(). */
  function bewaarBerichtvormen(vorm) {
    if (vorm && Object.keys(vorm).length) laatsteBerichtvormen = vorm;
  }

  // ── De gesprekkenlijst, één keer opgehaald ────────────────────────────────
  // getChatById is dood in 1.34.7: 8 pogingen, 0 gelukt, ongeacht welke vorm we
  // hem voerden. getChats() loopt via window.WWebJS — dezelfde laag waar het
  // versturen langs gaat en die dus aantoonbaar werkt.
  //
  // Het is een zwaardere aanroep, dus we onthouden het resultaat en verversen
  // pas als er niets gevonden wordt. Een nieuw gesprek is precies het geval
  // waarin een miss betekent 'de lijst is verouderd'.
  let chatsCache = null;
  let chatsCacheAt = null;
  let chatsGeprobeerdAt = null;
  let chatsStatus = null;
  let chatsFout = null;

  async function haalChats(ververs = false) {
    if (chatsCache && !ververs) return chatsCache;
    const res = await probeer({
      bestaat: kunde.api.getChats,
      haal   : () => client.getChats(),
      bruikbaar: (v) => Array.isArray(v),
    });
    noteer('getChats', res);
    // Het moment van de póging, niet van het succes. Stond dit alleen op de
    // gelukte tak, dan zag een mislukte ronde eruit als 'nooit geprobeerd'.
    chatsGeprobeerdAt = new Date().toISOString();
    chatsStatus = res.status;

    chatsFout = res.melding || null;
    if (res.status !== GELUKT) {
      console.log('[brug] getChats:', res.status, '—', chatsFout || 'geen gesprekkenlijst gekregen');
      return chatsCache || [];
    }
    chatsCache = res.waarde;
    chatsCacheAt = chatsGeprobeerdAt;
    // Een AANTAL. Dat is de vraag die openstond: kwam de lijst leeg terug, of
    // ging het zoeken erin mis? Nul betekent dat dit gekoppelde apparaat geen
    // gesprekkenlijst heeft en er niets op te halen valt.
    console.log('[brug] getChats: gelukt —', chatsCache.length, 'gesprekken');
    return chatsCache;
  }

  /**
   * Het gesprek zoeken in de lijst, op elke vorm die we van dit nummer kennen.
   *
   * Vergelijkt op de volledige serialisatie én op de cijfers, zodat het niet
   * uitmaakt of WhatsApp het gesprek onder een LID of onder het nummer bewaart.
   */
  function zoekChatIn(chats, vormen) {
    const gezocht = new Set();
    for (const v of vormen) {
      if (!v) continue;
      gezocht.add(String(v));
      gezocht.add(String(v).split('@')[0].replace(/\D/g, ''));
    }
    for (const chat of (chats || [])) {
      const id = chat?.id;
      const ser = String(id?._serialized || '');
      const user = String(id?.user || ser.split('@')[0] || '').replace(/\D/g, '');
      if (ser && gezocht.has(ser)) return chat;
      if (user && gezocht.has(user)) return chat;
    }
    return null;
  }

  /**
   * De chat via een bericht dat we al kennen.
   *
   * LET OP — dit is niet de zekerheid die het lijkt. In de bron die ik kan lezen
   * (1.26.0) is Message.getChat() letterlijk
   * `this.client.getChatById(this._getChatId())`, dus dan loopt hij door
   * dezelfde dode deur. Op 1.34.7 kan dat anders liggen; daarom staat hij hier
   * mét een eigen teller in plaats van als aanname. Levert hij niets op, dan
   * zegt de teller dat en weten we het.
   */
  async function chatViaBericht(berichtId) {
    if (!berichtId) return null;
    const msg = await probeer({
      bestaat: typeof client.getMessageById === 'function',
      haal   : () => client.getMessageById(String(berichtId)),
      bruikbaar: (m) => !!m,
    });
    noteer('getMessageById', msg);
    if (msg.status !== GELUKT) return null;
    const chat = await probeer({
      bestaat: typeof msg.waarde.getChat === 'function',
      haal   : () => msg.waarde.getChat(),
      bruikbaar: (c) => !!c,
    });
    noteer('msg_getchat', chat);
    return chat.status === GELUKT ? chat.waarde : null;
  }

  /**
   * De probe, nu uitsluitend op de publieke API.
   *
   * Elke bron krijgt een eigen status. Dat is de hele les van de vorige twee
   * rondes: 'bestaat niet', 'gaf niets terug' en 'gaf iets onbruikbaars' zagen
   * er allemaal uit als null, en dus zaten we te raden. Nu staat er wat het is.
   *
   * Waarden komen er niet uit — alleen een status en een cijferlengte.
   *
   * Het nummer moet op de leadlijst staan, anders wordt dit een manier om over
   * een willekeurig nummer iets te weten te komen.
   */
  async function probeerLid(nummer) {
    const n = normaliseerNummer(nummer);
    if (!n) { const e = new Error('nummer onleesbaar'); e.code = 'NUMMER_ONGELDIG'; throw e; }
    if (!leadlijst.mag(n)) { const e = new Error('niet op de leadlijst'); e.code = 'NIET_TOEGESTAAN'; throw e; }
    if (!staat.verbonden) { const e = new Error('niet verbonden'); e.code = 'NIET_VERBONDEN'; throw e; }
    await tastKundeAf();

    const kort = (r) => ({ status: r.status, lengte: r.lengte });
    const pogingen = {};

    // getContactById op het nummer: welke id-vorm krijgen we terug, en welke
    // VELDNAMEN hangen er aan — inclusief die op de ruwe laag `_data`, want de
    // Contact-klasse geeft maar een handvol velden door.
    const contact = await probeer({
      bestaat: kunde.api.getContactById,
      haal   : () => client.getContactById(naarChatId(n)),
      bruikbaar: (c) => !!c,
    });
    pogingen['getContactById'] = { status: contact.status };
    if (contact.status === GELUKT) {
      const c = contact.waarde;
      pogingen['getContactById'].id_server = deelWid(c?.id).server || null;
      const namen = [];
      for (const k in c) { try { if (/lid|phone|number/i.test(k)) namen.push(k); } catch (_) {} }
      pogingen['getContactById'].veldnamen = [...new Set(namen)].sort();
      const rauw = c?._data;
      pogingen['getContactById'].heeft_data = !!rauw;
      if (rauw && typeof rauw === 'object') {
        // Sleutelnamen, en per waarde met een apenstaart alleen het domein.
        const vormen = {};
        for (const k of Object.keys(rauw)) {
          const d = deelWid(rauw[k] && typeof rauw[k] !== 'number' ? rauw[k] : null);
          if (d.server) vormen[k] = d.server + '/' + d.user.length;
        }
        pogingen['getContactById'].data_veldnamen = Object.keys(rauw).sort();
        pogingen['getContactById'].data_vormen = vormen;
      }
    }

    // De twee wegen los, voor dit ene nummer.
    pogingen['weg_A_getNumberId'] = { gevonden: !!(await lidViaNumberId(n)) };
    pogingen['weg_B_getChatById'] = { gevonden: !!(await lidViaChat(n)) };

    return {
      kunde: { ...kunde },
      pogingen,
      wegen: JSON.parse(JSON.stringify(wegen)),
      laatste_berichtvormen: laatsteBerichtvormen,
    };
  }

  /**
   * DE OPWARMRONDE — klein, gespreid, en zonder getChatById.
   *
   * Hier stond bouwLidkaart(): bij elke start alle leadnummers in één keer
   * opvragen (326 op 17 november, 501 op 21 december), langs getNumberId én
   * getChatById, elke vijf minuten opnieuw voor wat niets opleverde. Twee keer
   * op twee volgde binnen seconden een afmelding door WhatsApp.
   *
   * Nu: alleen de leads met een zoomcall vandaag en morgen (leadlijst.eerst()),
   * hooguit RONDE_MAX vragen, drie seconden ertussen, en pas START_WACHT_MS na
   * 'ready'. Al de rest wordt opgezocht op het moment dat er een bericht
   * vertrekt of binnenkomt. Het werk groeit dus niet meer mee met de leadlijst.
   */
  async function warmOp() {
    if (!staat.verbonden || opwarmBezig) return null;
    opwarmBezig = true;
    try {
      await tastKundeAf();
      await kaartGeladen;
      const eerst = typeof leadlijst.eerst === 'function' ? leadlijst.eerst() : [];
      const uit = await opzoeker.ronde(eerst, { max: RONDE_MAX, door: () => staat.verbonden });
      kaartBron = Object.keys(wegen).filter((w) => wegen[w].gelukt > 0).join(' + ') || null;
      laatsteScan = { bekeken: uit.bekeken, gevraagd: uit.gevraagd, koppelingen: lidkaart.status().koppelingen };
      // Alleen aantallen. Nooit een nummer, nooit een LID.
      if (uit.gevraagd > 0) {
        console.log('[brug] opwarmronde:', uit.gevraagd, 'gevraagd ·', uit.gelukt, 'gekoppeld ·',
          uit.overgeslagen, 'in wachttijd · van', uit.bekeken, 'zoomcall-nummers');
      }
      return uit;
    } catch (e) {
      console.warn('[brug] opwarmronde faalde:', korteMelding(e));
      return null;
    } finally {
      opwarmBezig = false;
    }
  }

  function stopOpwarmen() {
    if (opwarmStart) { clearTimeout(opwarmStart); opwarmStart = null; }
    if (opwarmTimer) { clearInterval(opwarmTimer); opwarmTimer = null; }
  }

  function planOpwarmen() {
    stopOpwarmen();
    opwarmStart = setTimeout(() => {
      opwarmStart = null;
      warmOp();
      opwarmTimer = setInterval(warmOp, cfg.nummersIntervalMs);
      if (typeof opwarmTimer.unref === 'function') opwarmTimer.unref();
    }, START_WACHT_MS);
    if (typeof opwarmStart.unref === 'function') opwarmStart.unref();
  }

  const isTelefoonJid = (jid) => typeof jid === 'string' && /@(c\.us|s\.whatsapp\.net)$/i.test(jid);

  /**
   * Een koppeling onthouden — ALLEEN voor een nummer op de leadlijst. Dit werd
   * vroeger vóór het filter gevuld, ook voor privécontacten (alleen in geheugen,
   * maar toch). Nu staat het filter er ook hier voor, want een LID-koppeling
   * gaat sinds 21 december ook naar schijf.
   */
  function onthoud(nummer, jid) {
    if (!nummer || !jid || !leadlijst.mag(nummer)) return;
    nummerkaart.set(nummer, jid);
    if (/@lid$/i.test(String(jid))) opzoeker.onthoud(nummer, jid);
  }

  /**
   * Het echte telefoonnummer achter een jid.
   *
   * Is de jid al een telefoonnummer, dan is er niets op te lossen. Anders vragen
   * we WhatsApp wie dit is. Mislukt dat — en dat is een netwerk-achtige oproep
   * naar de browser, dus het kán mislukken — dan vallen we terug op de cijfers
   * van de jid zelf. Dat is precies het gedrag van vóór deze wijziging, dus een
   * mislukte oplossing maakt het nooit slechter dan het was.
   */
  async function bepaalNummer(jid, eventType) {
    if (!jid) { tellers.oplossing('geen_jid'); return null; }
    if (isTelefoonJid(jid)) {
      const n = normaliseerNummer(jid);
      onthoud(n, jid);
      tellers.oplossing('jid', n);
      return n;
    }

    // Eerst de kaart uit de leadlijst. Die is opgebouwd uit nummers die we al
    // mogen kennen, kost geen oproep per bericht, en is de enige weg die een
    // LID écht naar een telefoonnummer vertaalt — WhatsApp biedt alleen de
    // richting nummer → LID, niet omgekeerd.
    //
    // zoekNummer probeert twee ingangen: de volledige cijferreeks, en daarna de
    // kale LID zonder apparaat-achtervoegsel. Welke van de twee raak was, wordt
    // apart geteld — dat aantal is de meting waarmee we zien of dat
    // achtervoegsel inderdaad de oorzaak was.
    const uitKaart = lidkaart.zoekNummer(jid);
    tellers.sleutelZoek(uitKaart.vorm, !!uitKaart.nummer, eventType);
    if (uitKaart.nummer) {
      onthoud(uitKaart.nummer, jid);
      tellers.oplossing(uitKaart.via === 'basis' ? 'lidkaart_basis' : 'lidkaart', uitKaart.nummer);
      return uitKaart.nummer;
    }

    // Dan de lokale koppeltabel van WhatsApp Web zelf: LID → nummer zonder
    // netwerkvraag. Sinds er geen bulkopbouw meer is, is dit de gewone weg
    // voor een LID dat nog niet in de kaart staat.
    try {
      const lokaal = await nummerLokaal(jid);
      if (lokaal) {
        onthoud(lokaal, jid);
        tellers.oplossing('lokaal', lokaal);
        return lokaal;
      }
    } catch (_) { /* terugval hieronder */ }

    // Terugval: vragen wie dit is.
    //
    // DEZE WEG GEEFT BIJ EEN LID HET LID TERUG. Dat werd geboekt als
    // opgelost.contact — succes dus — waarna leadlijst.mag() het terecht
    // weigerde met 'niet_op_leadlijst'. Zo viel op 7 september al het
    // WhatsApp-verkeer weg met een reden die klopte terwijl de oorzaak ergens
    // anders zat. Een fout antwoord telt vanaf nu als 'onbruikbaar', en wordt
    // ook niet meer teruggegeven.
    try {
      const contact = await client.getContactById(jid);
      const kandidaat = contact?.number || contact?.id?.user || null;
      const oordeel = beoordeelKandidaat(kandidaat, jid);
      if (oordeel.ok) {
        const n = normaliseerNummer(oordeel.nummer);
        if (n) { onthoud(n, jid); tellers.oplossing('contact', n); return n; }
        tellers.oplossing('contact_zonder_nummer');
      } else if (kandidaat) {
        tellers.oplossing('onbruikbaar');
        tellers.onbruikbaar(oordeel.reden);
      } else {
        tellers.oplossing('contact_zonder_nummer');
      }
    } catch (e) {
      // Geen tekst, geen jid in het log — alleen dát het niet lukte.
      tellers.oplossing('mislukt');
      if (process.env.BRUG_DEBUG === '1') console.debug('[brug] contact oplossen faalde');
    }

    // TERUGVAL, MAAR NIET MET EEN LID. Hier stond `return normaliseerNummer(jid)`,
    // en dat gaf bij een LID-jid de LID-cijfers door aan het filter — hetzelfde
    // foute antwoord, alleen langs een andere deur. Is de jid geen
    // telefoonnummer, dan is het eerlijke antwoord null: we weten niet wie dit
    // is. De aanroeper filtert dat weg als niet_op_leadlijst, en dat is dan ook
    // waar: we kunnen deze persoon niet thuisbrengen.
    const kaal = normaliseerNummer(jid);
    const oordeelKaal = beoordeelKandidaat(kaal, jid);
    if (oordeelKaal.ok) return kaal;
    tellers.onbruikbaar('jid_zelf_' + oordeelKaal.reden);
    return null;
  }

  /** De chat waar dit nummer onder bekend staat, of de gewone @c.us-vorm. */
  function chatIdVoor(nummer) {
    const n = normaliseerNummer(nummer);
    if (!n) return naarChatId(nummer);
    // Wat we bij een echt bericht gezien hebben is het meest betrouwbaar; daarna
    // de LID uit de kaart; en anders de gewone @c.us-vorm.
    const gezien = nummerkaart.get(n);
    if (gezien) return gezien;
    const lid = lidkaart.lidVoorNummer(n);
    if (lid) return lid + '@lid';
    return naarChatId(nummer);
  }

  // ── HET KOPPELVENSTER ───────────────────────────────────────────────────
  // Van de eerste QR tot 'ready', een 'disconnected' of 'auth_failure', met een
  // grens van tien minuten. Daarbinnen breekt niemand de browser af. Zie
  // lib/koppelvenster.js voor wat er op 21 december misging.
  const koppelvenster = maakKoppelvenster({
    bijVerlopen: ({ actie, reden }) => {
      boek('koppelen_verlopen', reden + ' → ' + actie);
      if (actie === 'herstel' && !staat.verbonden) herverbinder.verbroken('koppelen: ' + reden);
    },
  });
  const sluitKoppelvenster = (reden) => {
    const s = koppelvenster.sluit(reden);
    if (s) boek('koppelen_dicht', s.reden + ' na ' + s.duur_s + ' s');
  };

  /**
   * Herstellen, tenzij er gekoppeld wordt. Voor de 'zachte' aanleidingen: een
   * mislukte (her)start of een losgeslagen fout. Een echte verbreking
   * (disconnected, auth_failure) gaat altijd rechtstreeks naar de herverbinder.
   */
  function herstelTenzijKoppelen(reden) {
    if (koppelvenster.loopt()) {
      koppelvenster.onderdruk();
      boek('herstel_uitgesteld', String(reden || 'onbekend') + ' — koppelen loopt');
      return false;
    }
    herverbinder.verbroken(reden);
    return true;
  }

  client.on('qr', async (qr) => {
    // Een QR uit de browser die na een LOGOUT nog even doorloopt: niet tonen.
    // Over enkele seconden gaat die browser dicht en komt er een verse.
    if (afmeldingLoopt) {
      staat.qrDataUrl = null;
      staat.qrSindsIso = null;
      boek('qr_genegeerd', 'oude browser na afmelding');
      return;
    }
    if (koppelvenster.open()) boek('koppelen_open', 'eerste QR');
    boek('qr');
    try {
      staat.qrDataUrl = await qrcode.toDataURL(qr, { margin: 1, width: 320 });
      staat.qrSindsIso = new Date().toISOString();
      console.log('[brug] nieuwe QR beschikbaar — koppel via het CRM-scherm');
    } catch (e) {
      staat.laatsteFout = 'QR renderen faalde: ' + (e?.message || e);
      console.warn('[brug]', staat.laatsteFout);
    }
  });

  // ── Zelfherstel ──────────────────────────────────────────────────────────
  // whatsapp-web.js 1.34.7 doet bij een verbroken verbinding `destroy()` en
  // verder niets (src/Client.js 847-853). Het proces blijft dan draaien met
  // verbonden=false en systemd ziet een gezonde service — de brug ligt stil tot
  // iemand hem met de hand herstart. Dat gat dicht deze herverbinder.
  //
  // De hartslag hangt zich later aan via zetMelder(), vandaar het haakje.
  let melder = null;
  /** De client afbreken, met een grens: een vastgelopen browser mag niet blijven hangen. */
  async function veiligAfbreken() {
    stopOpwarmen();
    await Promise.race([
      Promise.resolve().then(() => client.destroy()).catch(() => {}),
      new Promise((r) => { const t = setTimeout(r, 15000); if (t.unref) t.unref(); }),
    ]);
    naAfbreken();
  }

  /** De browser is dicht: zijn QR is niet meer te scannen, en een nieuwe start begint vers. */
  function naAfbreken() {
    staat.qrDataUrl = null;
    staat.qrSindsIso = null;
    sluitKoppelvenster('browser dicht');
    afmeldingLoopt = false;
    boek('browser_dicht');
  }

  /**
   * Eén (her)start. Eerst de vorige browser weg (een mislukte initialize laat
   * er een achter die de sessiemap op slot houdt), dan — als de sessie dood is
   * — de sessiemap apart zetten zodat er een QR komt, en dan starten.
   */
  async function verbind() {
    await veiligAfbreken();
    const voor = await sessie.voorStart();
    if (voor.apart) staat.laatsteFout = 'sessie was dood (' + voor.reden + ') — apart gezet, wacht op QR';
    boek('client_start', voor.apart ? 'verse sessie' : 'herverbinden');
    await client.initialize();
  }

  const herverbinder = maakHerverbinder({
    verbind,
    bijMislukt: (e) => sessie.startMislukt(e),
    bijStap : (soort, reden) => boek(soort, reden),
    // Een poging mag niet eerder afgebroken worden dan de bibliotheek zelf
    // opgeeft (authTimeoutMs), anders breekt de herverbinder een start af die
    // nog gewoon aan het laden is.
    tijdslimietMs: Math.max(90000, cfg.authTimeoutMs + 60000),
    plan    : (ms, fn) => setTimeout(fn, ms),
    annuleer: (h) => clearTimeout(h),
    beeindig: (code) => {
      boek('proces_stop', 'herverbinder gaf op (exit ' + code + ')');
      logboek.bewaarNu();
      process.exit(code);
    },
    meld    : (soort, data) => { try { if (melder) melder(soort, data); } catch (_) {} },
    log     : (...a) => console.warn(...a),
  });

  // ── DE WACHTHOND ────────────────────────────────────────────────────────
  // De herverbinder hangt aan `disconnected` en `auth_failure`. Komt er geen
  // van beide — de pagina crasht stil, Chromium valt om — dan roept niemand
  // 'verbroken' en gebeurt er niets. Dat is de toestand van 23 september:
  // server leeft, client ligt eruit, geen QR, geen fout, twaalf uur stil.
  //
  // Deze kijkt naar de wérkelijke toestand in plaats van op een gebeurtenis te
  // wachten. Zie lib/wachthond.js voor wanneer hij wel en niet aan de bel trekt.
  const wachthond = maakWachthond({
    stand: () => ({
      verbonden   : staat.verbonden,
      heeftQr     : !!staat.qrDataUrl,
      koppelen    : koppelvenster.loopt(),
      herverbinden: herverbinder.stand(),
      // Zonder laatste actie (de client kwam nooit op) telt het startmoment.
      // Hier zat het gat van 26 november: laatsteActie bleef leeg, de
      // wachthond zag 'geen meting' en deed vijf weken lang niets.
      laatsteActie: staat.laatsteActie || staat.gestartOp,
    }),
    porren  : (reden) => { boek('wachthond_por', reden); herverbinder.verbroken('wachthond: ' + reden); },
    plan    : (ms, fn) => setTimeout(fn, ms),
    annuleer: (h) => clearTimeout(h),
    log     : (...a) => console.warn(...a),
  });
  wachthond.start();

  client.on('ready', () => {
    boek('ready');
    sluitKoppelvenster('ready');
    afmeldingLoopt = false;
    staat.verbonden = true;
    staat.qrDataUrl = null;      // gekoppeld; de QR is nergens meer goed voor
    staat.qrSindsIso = null;
    staat.laatsteFout = null;
    staat.nietVerbondenSinds = null;
    herverbinder.gelukt();
    sessie.gelukt();
    staat.nummer = normaliseerNummer(client.info?.wid?.user || client.info?.me?.user || '');
    raakAan();
    console.log('[brug] verbonden als', staat.nummer || '(nummer onbekend)');
    // Eerst aftasten wát deze versie aanbiedt, en dat meteen loggen. Dit stond
    // eerder verstopt in de kaartopbouw, dus het was pas gevuld nádat er een
    // poging gedaan was — precies het gegeven dat had moeten vertellen of de
    // functie überhaupt bestond vóór we hem gingen gebruiken.
    tastKundeAf();
    // GEEN bulkopbouw meer bij het verbinden. Eerst een minuut niets, dan een
    // kleine opwarmronde over de zoomcalls van vandaag en morgen. Al de rest
    // wordt per bericht opgezocht. Zie warmOp().
    planOpwarmen();
  });

  client.on('authenticated', () => {
    boek('authenticated');
    koppelvenster.activiteit();
    staat.laatsteFout = null; raakAan();
  });
  // Tijdens het koppelen is dit het enige teken van leven: 'authenticated'
  // komt in 1.34.8 pas na de eerste synchronisatie (onAppStateHasSyncedEvent).
  client.on('loading_screen', (procent) => {
    koppelvenster.activiteit();
    const p = Number(procent);
    boek('loading_screen', Number.isFinite(p) ? Math.round(p) + '%' : null);
  });
  client.on('change_state', (toestand) => {
    koppelvenster.activiteit();
    boek('change_state', String(toestand || '').slice(0, 40));
  });
  /** Een afmelding of verbroken verbinding vastleggen. Alleen tijd en reden. */
  function noteerAfmelding(reden) {
    const nu = new Date().toISOString();
    staat.verbonden = false;
    if (!staat.nietVerbondenSinds) staat.nietVerbondenSinds = nu;
    staat.laatsteAfmelding = { op: nu, reden: String(reden || 'onbekend').slice(0, 60) };
    stopOpwarmen();
  }

  client.on('auth_failure', (m) => {
    boek('auth_failure', korteMelding(m));
    sluitKoppelvenster('auth_failure');
    noteerAfmelding('auth_failure');
    // De bewaarde sessie wordt niet meer geaccepteerd: apart zetten, QR.
    sessie.markeerDood('auth_failure');
    staat.laatsteFout = 'authenticatie mislukt: ' + m;
    console.error('[brug] authenticatie mislukt — sessie mogelijk verlopen, scan opnieuw');
    if (melder) melder('verbinding_verbroken', { reden: 'auth_failure' });
    herverbinder.verbroken('auth_failure');
  });
  client.on('disconnected', (reden) => {
    boek('disconnected', String(reden || 'onbekend'));
    // Elke 'disconnected' sluit het koppelvenster: bij LOGOUT is het apparaat
    // afgemeld, bij een andere reden heeft de bibliotheek zelf al destroy()
    // gedaan. In beide gevallen is er niets meer te koppelen in deze browser.
    sluitKoppelvenster(String(reden || 'onbekend'));
    if (String(reden) === 'LOGOUT') afmeldingLoopt = true;
    noteerAfmelding(reden);
    // LOGOUT = WhatsApp heeft dit apparaat afgemeld. Die sessie komt niet meer
    // terug: niet opnieuw proberen te hervatten, maar apart zetten en een QR
    // tonen (zie lib/sessie.js).
    if (String(reden) === 'LOGOUT') sessie.markeerDood('LOGOUT');
    staat.laatsteFout = 'verbinding verbroken: ' + reden;
    console.warn('[brug] verbinding verbroken:', reden);
    // MELDEN OP HET MOMENT ZELF. Een verbroken verbinding is een gebeurtenis,
    // geen toestand die je pas bij de volgende meting ontdekt.
    if (melder) melder('verbinding_verbroken', { reden: String(reden || 'onbekend') });
    herverbinder.verbroken(reden);
  });

  // ── Binnenkomend antwoord ────────────────────────────────────────────────
  client.on('message', async (msg) => {
    raakAan();
    tellers.zag('message');
    try {
      const van = msg.from;
      if (isGroep(van)) { negeer('message', 'groep', van); return; }
      // Eerst weten WIE dit is — een jid is niet altijd een telefoonnummer — en
      // dan pas filteren. Weg C kijkt op de ruwe laag van het bericht: draagt
      // WhatsApp daar het echte nummer mee, dan is er niets op te zoeken.
      // Levert dat niets op, dan de omweg via de kaart en het contact.
      //
      // Allebei lezen ze de envelop, niet de inhoud; het filter staat nog altijd
      // vóór elk gebruik van nummer of tekst.
      const ruw = bekijkRuweBericht(msg);
      const nummer = ruw.nummer || await bepaalNummer(van, 'message');
      // FILTER. Alles hieronder raakt de tekst aan, en pas hierna wordt er iets
      // van dit bericht onthouden.
      if (!leadlijst.mag(nummer)) { negeer('message', 'niet_op_leadlijst', van); return; }
      // WhatsApp stuurt over deze stroom ook dingen die geen bericht zijn. Een
      // e2e_notification is een ververste sleutel, geen antwoord van de lead —
      // en het CRM maakte er een poging 'antwoord ontvangen' van. Zie
      // isEchtGesprek() in lib/gebeurtenis.js.
      if (isSysteemBericht('message', msg, van)) return;
      bewaarBerichtvormen(ruw.vorm);
      tellers.liet('message');
      await webhook.duw({
        soort    : 'antwoord_ontvangen',
        nummer,
        tijdstip : new Date((msg.timestamp || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
        tekst    : typeof msg.body === 'string' ? msg.body.slice(0, 4000) : '',
        // Een ingesproken bericht telt in de opvolging als spraakbericht, niet
        // als WhatsApp-tekst — dat is een ander soort moeite.
        media_type: msg.type || null,
        bericht_id: bidVanEnTel(msg),
      });
    } catch (e) {
      console.warn('[brug] inkomend bericht verwerken faalde:', e?.message || e);
    }
  });

  // ── Uitgaand: wat Dave zélf stuurt ───────────────────────────────────────
  // Het 'message'-event hierboven ziet dit NIET. whatsapp-web.js doet in
  // Client.js `if (msg.id.fromMe) return;` vlak voor het emit — eigen berichten
  // worden daar bewust overgeslagen. Alleen 'message_create' krijgt ze, en dat
  // geldt ook voor berichten die Dave vanaf zijn eigen telefoon stuurt: de hook
  // hangt aan de berichtenstore van het gekoppelde apparaat, en die synct mee.
  //
  // Dit is het enige pad waarlangs een spraakbericht dat hij zelf inspreekt
  // meetbaar wordt. Zonder deze handler is 'heeft deze lead vanmorgen een
  // spraakbericht gehad?' een vraag die het systeem niet kan beantwoorden.
  //
  // Let op het tijdstip: we nemen msg.timestamp, het moment van versturen. De
  // ack-events hieronder weten dat niet — die stempelen het moment waarop de
  // ontvangstbevestiging binnenkomt, en dat kan uren later zijn. Voor een
  // deadline van 09:00 is dat verschil het hele verhaal.
  client.on('message_create', async (msg) => {
    raakAan();
    tellers.zag('message_create');
    try {
      // Eerst 'is dit van ons'. Dat leest één boolean van de envelop — geen
      // nummer, geen tekst, en er wordt niets van gekopieerd, gelogd of
      // verstuurd. Het moet vóór het filter, want message_create vuurt óók
      // voor binnengekomen berichten, en daar is `to` óns eigen nummer: die
      // zouden anders allemaal als 'niet_op_leadlijst' geteld worden en het
      // beeld vertroebelen precies waar we naar kijken.
      if (msg?.fromMe !== true) { negeer('message_create', 'niet_van_ons', msg?.to); return; }
      if (isGroep(msg?.to)) { negeer('message_create', 'groep', msg?.to); return; }
      // Eerst de identiteit oplossen, dan filteren. Zonder deze stap filteren we
      // op de cijfers van een LID, en die staan nergens op de leadlijst.
      const ruw = bekijkRuweBericht(msg);
      const nummer = ruw.nummer || await bepaalNummer(msg?.to, 'message_create');
      // FILTER, en pas hierna wordt het nummer of de tekst ergens voor gebruikt.
      if (!leadlijst.mag(nummer)) { negeer('message_create', 'niet_op_leadlijst', msg?.to); return; }
      if (isSysteemBericht('message_create', msg, msg?.to)) return;
      bewaarBerichtvormen(ruw.vorm);
      const g = bouwUitgaandeGebeurtenis(msg);
      if (!g) { negeer('message_create', 'onbruikbaar', msg?.to); return; }
      // De vorm blijft BINNEN de brug: het pad gaat niet mee de draad op. Een
      // bestaande test bewaakt precies welke velden een gebeurtenis draagt, en
      // terecht — wat er niet in hoeft, hoort er niet in.
      bidVanEnTel(msg);
      tellers.liet('message_create');
      await webhook.duw({
        soort     : g.soort,
        nummer,
        tijdstip  : g.tijdstip,
        // De tekst gaat mee zodat het gesprek in het CRM van twee kanten te
        // lezen is. Dit staat NA leadlijst.mag() hierboven — dat is de grens,
        // en die blijft de eerste regel.
        tekst     : g.tekst,
        media_type: g.media_type,            // 'ptt' of 'audio' = spraakbericht
        bericht_id: g.bericht_id,
      });
    } catch (e) {
      console.warn('[brug] uitgaand bericht verwerken faalde:', e?.message || e);
    }
  });

  // ── Statusveranderingen op wat wij verstuurden ───────────────────────────
  client.on('message_ack', async (msg, ack) => {
    raakAan();
    tellers.zag('message_ack');
    // Alleen het getal. Zien we uitsluitend 0'en, dan weten we meteen waarom er
    // niets doorkomt zonder ook maar één bericht te hoeven bekijken.
    tellers.ack(ack);
    try {
      const jid = msg?.to || msg?.from;
      if (isGroep(jid)) { negeer('message_ack', 'groep', jid); return; }
      const nummer = await bepaalNummer(jid, 'message_ack');
      if (!leadlijst.mag(nummer)) { negeer('message_ack', 'niet_op_leadlijst', jid); return; }
      // Een ack op een e2e_notification is net zo min een verstuurd bericht als
      // die notification zelf er een was.
      if (isSysteemBericht('message_ack', msg, jid)) return;
      const g = bouwAckGebeurtenis(msg, ack);
      // ACK_SOORT kent -1 en 0 niet: dat zijn statussen die nog niets zeggen.
      if (!g) { negeer('message_ack', 'geen_ack_soort', jid); return; }
      bidVanEnTel(msg);
      tellers.liet('message_ack');
      await webhook.duw({
        soort     : g.soort,
        nummer,
        // Het moment van de bevestiging, niet van het bericht.
        tijdstip  : g.tijdstip,
        media_type: g.media_type,
        bericht_id: g.bericht_id,
      });
    } catch (e) {
      console.warn('[brug] ack verwerken faalde:', e?.message || e);
    }
  });

  return {
    staat,
    /** De tellers voor /status. Alleen aantallen; zie lib/tellers.js. */
    tellers: () => tellers.status(),
    /** Hoeveel nummer↔jid-koppelingen we geleerd hebben. Alleen het aantal. */
    nummerkaartAantal: () => nummerkaart.size,
    /** De LID-kaart: aantallen en een tijdstip, nooit de koppelingen zelf. */
    lidkaartStatus: () => ({
      ...lidkaart.status(),
      historiek_vormen: { ...historiekVormen },
      // Drie velden in plaats van één, want 'null' betekende hier drie dingen
      // tegelijk: nooit geprobeerd, mislukt, of leeg teruggekregen.
      chats_in_cache    : chatsCache ? chatsCache.length : null,
      chats_opgehaald   : chatsCacheAt,
      chats_geprobeerd  : chatsGeprobeerdAt,
      chats_status      : chatsStatus,
      chats_fout        : chatsFout,
      // Lokaal genoteerde nummers: hoeveel er opgelost zijn, en hoeveel er niet
      // te bepalen waren. Alleen aantallen.
      landcode          : { ...landcodeTellers, onthouden: landcode.aantalOnthouden() },
      // Langs welk pad het bericht-id gevonden werd, en hoe lang hij was.
      // 'geen/0' betekent dat er geen id was — en dan kan er niet ontdubbeld
      // worden, wat precies de oorzaak was van twaalf rijen voor zes
      // gebeurtenissen.
      bericht_id_vormen : { ...berichtIdVormen },
    }),
    /** Wat de geïnstalleerde whatsapp-web.js blijkt te kunnen. Functienamen. */
    lidKunde: () => ({ ...kunde }),
    /** Langs welke weg de kaart gevuld is, en wat de contactscan zag. */
    lidBron: () => ({
      bron: kaartBron,
      scan: laatsteScan,
      wegen: JSON.parse(JSON.stringify(wegen)),
      laatste_berichtvormen: laatsteBerichtvormen,
    }),
    /** De probe: wat levert elke variant op voor één bekend nummer? */
    lidProbe: probeerLid,
    /**
     * De opwarmronde nu, voor de routes /leadlijst/ververs en /lidkaart/herbouw.
     * Niet awaiten in een route: met drie seconden tussen de vragen kan hij
     * twee minuten duren.
     */
    warmOp,
    /** De opzoeker: aantallen per uur, cache en negatieve cache. Nooit een nummer. */
    opzoekStatus: () => ({ ...opzoeker.status(), bestand: kaartbestand.status() }),
    /** De sessiebeheerder en de laatste afmelding. Alleen tijden en redenen. */
    sessieStand: () => ({ ...sessie.stand(), laatste_afmelding: staat.laatsteAfmelding,
      niet_verbonden_sinds: staat.nietVerbondenSinds }),
    /**
     * Een fout die niemand opving (unhandledRejection / uncaughtException).
     * Geeft terug wat er gebeurt: 'herstel', 'negeer' of 'afsluiten'.
     */
    onverwachteFout(e, soort) {
      const melding = korteMelding(e);
      const koppelen = koppelvenster.loopt();
      const actie = beoordeelOnverwacht({ melding, soort, verbonden: staat.verbonden, koppelen });
      staat.laatsteFout = 'onverwachte fout (' + soort + '): ' + melding;
      console.error('[brug]', staat.laatsteFout, '→', actie);
      boek('onverwacht', melding + ' → ' + actie + (koppelen ? ' (koppelen loopt)' : ''));
      if (koppelen && actie === 'negeer' && !staat.verbonden) koppelvenster.onderdruk();
      if (actie === 'herstel') {
        // Niet als afmelding boeken: de echte reden (bv. LOGOUT) staat daar al.
        staat.verbonden = false;
        if (!staat.nietVerbondenSinds) staat.nietVerbondenSinds = new Date().toISOString();
        stopOpwarmen();
        herverbinder.verbroken('onverwachte fout');
      }
      return actie;
    },
    /** De hartslag hangt zich hier aan zodat de brug direct kan melden. */
    zetMelder(fn) { melder = typeof fn === 'function' ? fn : null; },
    /** Stand voor de hartslag: alleen tellers, geen persoonsdata. */
    herverbindStand: () => herverbinder.stand(),
    /** 'Wat er gebeurde': de laatste gebeurtenissen, oudste eerst. Nooit een nummer of tekst. */
    logboek: () => logboek.lijst(),
    logboekStand: () => logboek.stand(),
    /** Voor server.js: proces gestart / gestopt. Alleen soorten uit de vaste lijst. */
    noteer: boek,
    bewaarLogboek: () => logboek.bewaarNu(),
    /** Loopt er een koppeling? Zie lib/koppelvenster.js. */
    koppelStand: () => ({ ...koppelvenster.stand(), afmelding_loopt: afmeldingLoopt, auth_timeout_ms: cfg.authTimeoutMs }),
    /** Wat de wachthond gedaan heeft. Alleen tellingen en tijdstempels. */
    wachthondStand : () => wachthond.stand(),

    /**
     * HANDMATIG OPNIEUW KOPPELEN — de uitgang achter de koppelknop.
     *
     * Maxim klikte op koppelen en kreeg een leeg venster: er was geen QR, en
     * er was ook niets dat er een maakte. Deze route breekt de client af en
     * begint opnieuw, zodat er gegarandeerd óf een verbinding óf een QR komt.
     *
     * ── WISSEN IS EEN APARTE KEUZE ─────────────────────────────────────
     * Zonder wissen probeert whatsapp-web.js de bewaarde sessie te hervatten;
     * dat is het snelst en vraagt geen telefoon. Maar juist als díe sessie
     * stuk is blijft hij dan hangen. Met `wisSessie` gaat de sessiemap weg en
     * is een nieuwe QR onvermijdelijk — dat is de knop voor 'geef me gewoon
     * een code'.
     *
     * De herverbinder wordt eerst teruggezet: anders telt deze handmatige
     * poging door op een teller die misschien al bijna aan de afsluitgrens
     * zat, en sluit het proces af terwijl iemand staat te kijken.
     */
    async herkoppel({ wisSessie = false } = {}) {
      return herkoppelKern({
        staat,
        afbreken: async () => { try { await client.destroy(); } finally { naAfbreken(); } },
        // NOOIT WISSEN: de sessiemap wordt apart gezet ('<map>.dood-<tijd>').
        // De knop doet wat hij belooft — er komt een nieuwe QR — maar er valt
        // altijd iets terug te zetten.
        wis     : () => sessie.zetApart('handmatig herkoppelen'),
        // NIET awaiten tot het klaar is: initialize() loopt door tot de QR of
        // de verbinding er is, en dat kan tientallen seconden duren. De
        // aanroeper krijgt meteen antwoord en kijkt daarna op /status.
        start   : async () => {
          boek('client_start', 'handmatig herkoppelen');
          client.initialize().catch((e) => {
            staat.laatsteFout = 'herkoppelen faalde: ' + (e?.message || e);
            console.error('[brug]', staat.laatsteFout);
            herstelTenzijKoppelen('herkoppelen faalde');
          });
        },
        herverbinder,
        wisSessie,
        log: (...a) => console.log(...a),
      });
    },
    start() {
      console.log('[brug] WhatsApp-client starten…');
      // EEN MISLUKTE START MAG NIET STIL BLIJVEN HANGEN. Hier stond alleen een
      // logregel: zes herstarts tussen 26 november en 17 december eindigden op
      // 'Waiting failed: 30000ms exceeded' en daarna gebeurde er niets meer.
      // Nu telt de sessiebeheerder mee (twee keer op rij = dode sessie → QR)
      // en neemt de herverbinder het over met oplopende wachttijd.
      (async () => {
        try {
          await kaartGeladen;
          const voor = await sessie.voorStart();
          if (voor.apart) staat.laatsteFout = 'sessie was dood (' + voor.reden + ') — apart gezet, wacht op QR';
          boek('client_start', voor.apart ? 'verse sessie' : 'start');
          await client.initialize();
        } catch (e) {
          staat.laatsteFout = 'starten faalde: ' + korteMelding(e);
          console.error('[brug]', staat.laatsteFout);
          await sessie.startMislukt(e);
          // Kwam er al een QR en wordt er gescand, dan niet afbreken: de
          // framenavigated-handler van de bibliotheek injecteert zelf opnieuw.
          herstelTenzijKoppelen('starten faalde');
        }
      })();
    },
    async stop(reden = 'stop') {
      boek('proces_stop', reden);
      logboek.bewaarNu();
      stopOpwarmen();
      try { await kaartbestand.bewaarNu(kaartVoorBestand()); } catch (_) {}
      // Ook de wachthond: anders trekt hij tijdens het afsluiten nog aan de bel
      // en start hij een client die net netjes wordt neergelegd.
      wachthond.stop();
      try { await client.destroy(); } catch (_) {}
    },

    /**
     * Versturen. Ook hier geldt het filter: een nummer dat niet op de leadlijst
     * staat krijgt niets van ons, ook niet als het CRM erom vraagt.
     */
    async stuur(nummer, tekst) {
      if (!staat.verbonden) { const e = new Error('niet verbonden met WhatsApp'); e.code = 'NIET_VERBONDEN'; throw e; }
      if (!leadlijst.mag(nummer)) { const e = new Error('nummer staat niet op de leadlijst'); e.code = 'NIET_TOEGESTAAN'; throw e; }
      // Staat dit gesprek onder een LID, dan is '<nummer>@c.us' niet de chat
      // waar de draad in zit. chatIdVoor() pakt de jid die we bij dit nummer
      // gezien hebben, en valt anders terug op de gewone vorm.
      let chatId = chatIdVoor(nummer);
      // Nog geen koppeling bekend? Dan NU dit ene nummer opzoeken — met de
      // cache en de wachttijden van de opzoeker ervoor. Levert dat niets op,
      // dan blijft de gewone @c.us-vorm staan.
      const nv = normaliseerNummer(nummer);
      if (nv && !nummerkaart.get(nv) && !lidkaart.lidVoorNummer(nv)) {
        try {
          const jid = await opzoeker.zoek(nv);
          if (jid && /@lid$/i.test(jid)) chatId = jid;
        } catch (_) { /* gewone vorm */ }
      }
      if (!chatId) {
        // Zelfde regel als bij de lidkaart: kandidaten proberen, WhatsApp laten
        // beslissen, alleen bij precies één treffer accepteren. Zonder dit gooit
        // versturen NUMMER_ONGELDIG op zes van de 33 leads — de knop staat er,
        // het venster opent, en pas bij verzenden blijkt het niet te kunnen.
        const intl = await internationaal(nummer);
        if (intl) chatId = naarChatId(intl);
      }
      if (!chatId) {
        // De melding moet zeggen wát er aan de hand is. 'Ongeldig nummer' laat
        // Dave denken dat de brug stuk is, terwijl hij het nummer moet
        // aanvullen.
        const lokaal = isLokaalGenoteerd(nummer);
        const e = new Error(lokaal
          ? 'het nummer staat lokaal genoteerd en WhatsApp herkent geen van de landcodes die we geprobeerd hebben'
          : 'nummer mist een landcode');
        e.code = lokaal ? 'LANDCODE_ONBEKEND' : 'NUMMER_ONGELDIG';
        throw e;
      }
      const res = await client.sendMessage(chatId, String(tekst));
      raakAan();
      return { bericht_id: res?.id?._serialized || null };
    },

    /**
     * De geschiedenis van één gesprek, zoals WhatsApp die naar dit apparaat
     * gesynct heeft.
     *
     * DE BRUG SCHRIJFT NIETS. Ze geeft terug; het CRM beslist wat het bewaart.
     * Zo blijft er één plek waar rijen ontstaan, en die is idempotent op
     * bericht_id.
     *
     * Het filter blijft ook hier de eerste regel: staat het nummer niet op de
     * leadlijst, dan gaat er niets naar de chatstore en komt er niets terug.
     * Er wordt in dat geval ook niets gelogd — of een nummer wel of niet bekend
     * is, is zelf ook informatie.
     *
     * WAT ER TERUGKOMT IS NIET NOODZAKELIJK ALLES. Een gekoppeld apparaat
     * krijgt een beperkt venster van de telefoon gesynct, en fetchMessages
     * haalt alleen ouder werk op zolang de store het aanlevert. Wat Dave op
     * zijn toestel ziet kan dus méér zijn. Daarom geven we `oudste` mee: het
     * CRM kan dan zeggen tot wanneer het gekeken heeft in plaats van te doen
     * alsof dit het volledige gesprek is.
     */
    async historiek(nummer, limiet = 50, berichtId = null) {
      if (!staat.verbonden) { const e = new Error('niet verbonden met WhatsApp'); e.code = 'NIET_VERBONDEN'; throw e; }
      if (!leadlijst.mag(nummer)) { const e = new Error('nummer staat niet op de leadlijst'); e.code = 'NIET_TOEGESTAAN'; throw e; }
      // ── De vormen waaronder dit gesprek kan staan ────────────────────────
      const n0 = normaliseerNummer(nummer);
      // Per nummer, op het moment zelf: zie stuur().
      if (n0 && !lidkaart.jidVoorNummer(n0) && !nummerkaart.get(n0)) {
        try { await opzoeker.zoek(n0); } catch (_) { /* dan de gewone vorm */ }
      }
      const viaKaart = lidkaart.jidVoorNummer(n0);
      const viaBericht = n0 ? nummerkaart.get(n0) : null;
      const gewoon = naarChatId(nummer);
      const vormen = [viaKaart, viaBericht, gewoon].filter(Boolean);

      // 'Geen kandidaten' en 'kandidaten geprobeerd, niets gevonden' zijn twee
      // verschillende dingen. Ze zagen er allebei uit als {geen: 1}, en dat
      // maakte de vorige meting onleesbaar. Nu staat het er apart.
      if (vormen.length === 0) {
        historiekVormen.geen_kandidaten = (historiekVormen.geen_kandidaten || 0) + 1;
        const e = new Error('geen enkele vorm bekend voor dit nummer');
        e.code = 'GEEN_KOPPELING';
        e.kandidaten = 0;
        throw e;
      }

      const n = Math.max(1, Math.min(200, Number(limiet) || 50));

      // ── Weg 1: de gesprekkenlijst ────────────────────────────────────────
      // getChatById is dood in deze versie (8 pogingen, 0 gelukt), dus die weg
      // is er helemaal uit. getChats() loopt via window.WWebJS, de laag waar
      // ook het versturen langs gaat.
      let chat = zoekChatIn(await haalChats(false), vormen);
      let gebruikteVorm = chat ? 'getchats_cache' : null;

      // Niets gevonden? Dan is de lijst mogelijk verouderd — precies het geval
      // van een gesprek dat pas net bestaat. Eén keer opnieuw ophalen.
      if (!chat) {
        chat = zoekChatIn(await haalChats(true), vormen);
        if (chat) gebruikteVorm = 'getchats_vers';
      }

      // ── Weg 2: via een bericht dat we al kennen ──────────────────────────
      if (!chat && berichtId) {
        chat = await chatViaBericht(berichtId);
        if (chat) gebruikteVorm = 'via_bericht';
      }

      historiekVormen[gebruikteVorm || 'niets_gevonden'] =
        (historiekVormen[gebruikteVorm || 'niets_gevonden'] || 0) + 1;

      if (!chat) {
        const e = new Error('de chat bestaat niet op dit apparaat');
        e.code = 'GEEN_GESPREK';
        e.kandidaten = vormen.length;
        e.chats_bekeken = (chatsCache || []).length;
        throw e;
      }
      if (chat.isGroup) { const e = new Error('groepen niet'); e.code = 'NIET_TOEGESTAAN'; throw e; }

      const msgs = await chat.fetchMessages({ limit: n });
      raakAan();
      const berichten = (msgs || [])
        .map((m) => bouwHistoriekBericht(m))
        .filter(Boolean)
        .sort((a, b) => (a.tijdstip < b.tijdstip ? -1 : 1));

      return {
        berichten,
        // De chat bestaat en is gevonden, maar draagt niets. Dat is iets anders
        // dan 'niet gevonden': hier is niets misgegaan, er is alleen niets
        // gesynchroniseerd naar dit apparaat.
        leeg   : berichten.length === 0,
        vorm   : gebruikteVorm,
        aantal : berichten.length,
        oudste : berichten.length ? berichten[0].tijdstip : null,
        nieuwste: berichten.length ? berichten[berichten.length - 1].tijdstip : null,
        // Kwam de lijst tot aan de grens, dan is er waarschijnlijk méér. Dat is
        // iets anders dan 'dit is alles'.
        mogelijk_meer: berichten.length >= n,
      };
    },
  };
}

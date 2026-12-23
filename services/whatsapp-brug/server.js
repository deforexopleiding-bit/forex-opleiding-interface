// services/whatsapp-brug/server.js
//
// De WhatsApp-brug voor de opvolgmodule.
//
// Draait NIET op Vercel. Dit is een zelfstandige service op een eigen VPS,
// omdat whatsapp-web.js een echte browser en een blijvende sessie nodig heeft —
// allebei onmogelijk in een serverless functie die na elke aanvraag verdwijnt.
// Zie README.md voor de installatie.
//
// Endpoints, allemaal achter het gedeelde geheim (en een IP-allowlist als die
// gezet is):
//   GET  /status  — verbonden ja of nee, welk nummer, wanneer laatst iets gezien
//   GET  /qr      — de actuele QR als dataURL, zolang er nog niet gekoppeld is
//   POST /herkoppel — client afbreken en opnieuw starten; { wis_sessie } dwingt een nieuwe QR af
//   POST /send    — { nummer, tekst }
//   POST /leadlijst/ververs — de leadlijst NU ophalen (geeft alleen aantallen)
//
// En de brug duwt zelf gebeurtenissen naar het CRM: verzonden, afgeleverd,
// gelezen, antwoord ontvangen.
//
// PRIVACY
// Elke vijf minuten haalt de brug bij het CRM de lijst met bekende leadnummers
// op. Elk gesprek met een nummer dat daar niet in staat wordt genegeerd: niet
// doorgestuurd, niet gelogd, niet onthouden. Daves privécontacten lopen over
// dezelfde telefoon en die mogen deze service niet verlaten. Het filter staat
// in lib/whatsapp.js, vóór de eerste regel die een tekst aanraakt.

import express from 'express';
import { laadConfig } from './lib/config.js';
import { maakAuth } from './lib/auth.js';
import { maakLeadlijst } from './lib/leadlijst.js';
import { maakWebhook } from './lib/webhook.js';
import { maakWhatsapp } from './lib/whatsapp.js';
import { maakHartslag } from './lib/hartslag.js';

const cfg = laadConfig();
const leadlijst = maakLeadlijst(cfg);
const webhook = maakWebhook(cfg);
const wa = maakWhatsapp({ cfg, leadlijst, webhook });

// ── De hartslag ────────────────────────────────────────────────────────────
// De brug meldt zelf dat hij leeft, in plaats van te wachten tot iemand het
// hem vraagt. Alleen het feit dat hij leeft plus tellingen — nooit een nummer
// en nooit berichttekst. Zie lib/hartslag.js.
const hartslag = maakHartslag({
  duw  : (g) => webhook.duwNaar(cfg.hartslagPad, g),
  stand: () => {
    const t = wa.tellers ? wa.tellers() : {};
    const som = (o) => Object.values(o || {}).reduce((n, v) => n + (Number(v) || 0), 0);
    return {
      verbonden  : wa.staat.verbonden,
      gezien     : som(t.gezien),
      doorgelaten: som(t.doorgelaten),
      sinds      : wa.staat.laatsteActie || null,
      // Sinds wanneer er geen verbinding is (null = verbonden). Het CRM meldt
      // na 30 minuten; zie api/_lib/brug-waakhond.js.
      niet_verbonden_sinds: wa.staat.nietVerbondenSinds || null,
      herverbinden: wa.herverbindStand ? wa.herverbindStand() : null,
    };
  },
  intervalMs: cfg.hartslagIntervalMs,
  log: (...a) => console.warn(...a),
});
// Zodat een verbroken verbinding op het moment zelf gemeld wordt.
wa.zetMelder((soort, extra) => hartslag.meld(soort, extra));

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

const auth = maakAuth(cfg);

// Losse levenscheck zonder geheim, zodat een monitor of systemd kan zien dat
// het proces draait. Verklapt niets: geen nummer, geen status, geen QR.
app.get('/healthz', (_req, res) => res.status(200).json({ ok: true }));

app.get('/status', auth, (_req, res) => {
  res.json({
    verbonden      : wa.staat.verbonden,
    // Ziet deze brug uitgaande berichten en hun type? Het CRM gebruikt dit om
    // te bepalen of het spraakberichten-blok echte cijfers heeft. Ontbreekt de
    // vlag, dan draait er een oudere brug en toont het CRM 'nog niet gemeten'.
    ziet_uitgaand  : wa.staat.ziet_uitgaand === true,
    nummer         : wa.staat.nummer,
    laatste_actie  : wa.staat.laatsteActie,
    wacht_op_qr    : !wa.staat.verbonden && !!wa.staat.qrDataUrl,
    laatste_fout   : wa.staat.laatsteFout,
    // Sinds wanneer niet verbonden (null = verbonden), en de laatste afmelding
    // met tijdstip en reden. Zie lib/sessie.js voor wat er met een dode
    // sessie gebeurt.
    niet_verbonden_sinds: wa.staat.nietVerbondenSinds || null,
    laatste_afmelding: wa.staat.laatsteAfmelding || null,
    sessie         : wa.sessieStand(),
    // Loopt er een koppeling (eerste QR tot ready, max 10 min)? Zolang dat zo
    // is breekt niemand de browser af. Zie lib/koppelvenster.js.
    koppelen       : wa.koppelStand(),
    // 'Wat er gebeurde': de laatste 60 gebeurtenissen, oudste eerst. Alleen
    // tijd, soort en een korte reden — nooit een nummer of tekst. Het CRM toont
    // dit in het venster WhatsApp-brug. Zie lib/logboek.js.
    logboek        : wa.logboek(),
    // Hoeveel vragen we WhatsApp stelden, per uur (gelukt/leeg/fout), en hoe
    // groot de (negatieve) cache is. Alleen aantallen; zie lib/opzoeker.js.
    opzoekingen    : wa.opzoekStatus(),
    // ── WAAROM DE CLIENT ERUIT LIGT, EN WAT ERAAN GEDAAN WORDT ────────────
    // Dit stond alleen in de hartslag en was dus nergens op te vragen. Op
    // 23 september lag de client eruit zonder fout en zonder QR, en er was
    // geen enkele manier om te zien of de herverbinder nog iets deed.
    // Aantallen, tijdstempels en een foutregel van de bibliotheek — nooit een
    // nummer en nooit berichttekst.
    herverbinden   : wa.herverbindStand ? wa.herverbindStand() : null,
    wachthond      : wa.wachthondStand ? wa.wachthondStand() : null,
    leadlijst      : leadlijst.status(),
    webhook        : webhook.status(),
    // Meten zonder te kijken: aantallen per gebeurtenis en per reden waarom er
    // iets afvalt. Nooit een nummer, nooit tekst. Zie lib/tellers.js.
    gebeurtenissen : wa.tellers(),
    // Hoeveel gesprekken we onder een andere identiteit dan een telefoonnummer
    // kennen. Alleen een aantal — de kaart zelf blijft binnen.
    nummerkaart    : wa.nummerkaartAantal(),
    // De LID-kaart uit de leadlijst, en wat de geïnstalleerde whatsapp-web.js
    // blijkt te kunnen. Aantallen en booleans; nooit een nummer of een LID.
    lidkaart       : wa.lidkaartStatus(),
    lid_kunde      : wa.lidKunde(),
    lid_bron       : wa.lidBron(),
  });
});

app.get('/qr', auth, (_req, res) => {
  if (wa.staat.verbonden) return res.json({ gekoppeld: true, qr: null });
  if (!wa.staat.qrDataUrl) {
    return res.status(503).json({ gekoppeld: false, qr: null, melding: 'Nog geen QR — de client start op. Probeer het over enkele seconden opnieuw.' });
  }
  res.json({ gekoppeld: false, qr: wa.staat.qrDataUrl, sinds: wa.staat.qrSindsIso });
});

/**
 * Opnieuw koppelen — de uitgang achter de koppelknop in het CRM.
 *
 * Maxim klikte op koppelen en kreeg een leeg venster: er was geen QR, en er
 * was ook niets dat er een maakte. Deze route breekt de client af en begint
 * opnieuw, zodat er gegarandeerd óf een verbinding óf een QR komt.
 *
 * `wis_sessie: true` gooit de bewaarde sessie weg. Dan is een nieuwe QR
 * onvermijdelijk — dat is de knop voor 'geef me gewoon een code'. Zonder
 * wissen wordt eerst geprobeerd de bestaande sessie te hervatten, wat sneller
 * is en geen telefoon vraagt.
 *
 * Antwoordt zodra het starten IN GANG is gezet, niet als het klaar is:
 * initialize() loopt door tot de QR of de verbinding er is en dat kan
 * tientallen seconden duren. De aanroeper kijkt daarna op /status.
 */
app.post('/herkoppel', auth, async (req, res) => {
  const wisSessie = req.body?.wis_sessie === true;
  try {
    const uit = await wa.herkoppel({ wisSessie });
    if (!uit.gestart) return res.status(500).json({ error: uit.fout || 'Herkoppelen mislukt' });
    return res.json({ ok: true, ...uit });
  } catch (e) {
    console.error('[brug] herkoppelen:', e?.message || e);
    return res.status(500).json({ error: 'Herkoppelen mislukt' });
  }
});

app.post('/send', auth, async (req, res) => {
  const nummer = req.body?.nummer;
  const tekst  = req.body?.tekst;
  if (!nummer) return res.status(400).json({ error: 'nummer ontbreekt' });
  if (typeof tekst !== 'string' || !tekst.trim()) return res.status(400).json({ error: 'tekst ontbreekt' });
  try {
    const uit = await wa.stuur(nummer, tekst);
    res.json({ ok: true, ...uit });
  } catch (e) {
    // Het nummer staat niet op de leadlijst → 403, en met opzet zonder verdere
    // uitleg: of een nummer wel of niet bekend is, is zelf ook informatie.
    if (e?.code === 'NIET_TOEGESTAAN')  return res.status(403).json({ error: 'Niet toegestaan' });
    if (e?.code === 'NIET_VERBONDEN')   return res.status(503).json({ error: 'De brug is niet verbonden met WhatsApp' });
    if (e?.code === 'NUMMER_ONGELDIG')  return res.status(400).json({ error: 'Nummer mist een landcode' });
    // Anders dan NUMMER_ONGELDIG: dit nummer IS geprobeerd. De kandidaten zijn
    // aan WhatsApp voorgelegd en geen ervan bestaat daar. Dat is iets wat Dave
    // kan oplossen door het nummer aan te vullen, en dat moet de melding zeggen
    // — 'ongeldig nummer' laat hem denken dat de brug stuk is.
    if (e?.code === 'LANDCODE_ONBEKEND') return res.status(400).json({
      error: 'Dit nummer staat lokaal genoteerd (zonder landcode) en WhatsApp herkent ' +
             'geen van de landcodes die we geprobeerd hebben. Vul het nummer aan met de ' +
             'juiste landcode, dan kan er weer verstuurd worden.',
      code : 'LANDCODE_ONBEKEND',
    });
    console.error('[brug] versturen faalde:', e?.message || e);
    res.status(500).json({ error: 'Versturen mislukt' });
  }
});

// De geschiedenis van één gesprek, zoals WhatsApp die naar dit apparaat heeft
// gesynct. LEZEN, niet schrijven: de brug geeft terug en het CRM beslist wat
// het bewaart. Zo blijft er één plek waar rijen ontstaan.
//
// Het filter zit in wa.historiek() en staat daar vóór de chatstore aangeraakt
// wordt. Een nummer buiten de leadlijst krijgt 403 zonder verdere uitleg — net
// als bij /send, want of een nummer bekend is, is zelf ook informatie.
app.get('/historiek', auth, async (req, res) => {
  const nummer = req.query?.nummer;
  if (!nummer) return res.status(400).json({ error: 'nummer ontbreekt' });
  try {
    // bericht_id is optioneel: het CRM kent van dit nummer al een bericht en
    // geeft dat mee, zodat de brug de chat ook langs die weg kan vinden.
    const uit = await wa.historiek(nummer, req.query?.limiet, req.query?.bericht_id || null);
    res.json({ ok: true, ...uit });
  } catch (e) {
    if (e?.code === 'NIET_TOEGESTAAN') return res.status(403).json({ error: 'Niet toegestaan' });
    if (e?.code === 'NIET_VERBONDEN')  return res.status(503).json({ error: 'De brug is niet verbonden met WhatsApp' });
    if (e?.code === 'NUMMER_ONGELDIG') return res.status(400).json({ error: 'Nummer mist een landcode' });
    // Drie uitkomsten die iets heel anders betekenen; alleen de laatste is een
    // echte fout. Ze delen daarom niet langer één code.
    if (e?.code === 'GEEN_KOPPELING') {
      return res.status(404).json({
        error: 'Dit nummer heeft geen LID-koppeling, en onder het nummer zelf bestaat er geen gesprek op dit apparaat',
        code : 'GEEN_KOPPELING',
        kandidaten: e.kandidaten ?? null,
      });
    }
    if (e?.code === 'GEEN_GESPREK') {
      return res.status(404).json({
        error: 'Het gesprek bestaat niet op dit apparaat',
        code : 'GEEN_GESPREK',
        kandidaten   : e.kandidaten ?? null,
        chats_bekeken: e.chats_bekeken ?? null,
      });
    }
    console.error('[brug] historiek ophalen faalde:', e?.message || e);
    res.status(500).json({ error: 'Ophalen mislukt' });
  }
});

// De leadlijst NU verversen, in plaats van op de volgende ronde van vijf
// minuten te wachten. Het CRM roept dit aan vlak nadat er een kaart bijkwam
// (Leads bellen, Agenda doorsturen): zonder dit weigert /send dat nummer nog
// tot vijf minuten lang.
//
// GEEN LID-OPBOUW MEER HIER. Dit draaide vroeger de volledige lidkaart-opbouw
// over de hele leadlijst — precies het werk waar WhatsApp het apparaat op
// 17 november voor afmeldde. Een nieuw nummer wordt nu opgezocht op het moment
// dat er een bericht vertrekt of binnenkomt; de opwarmronde (zoomcalls van
// vandaag en morgen) loopt los in de achtergrond.
//
// Geeft alleen aantallen terug — nooit een nummer. Een fout bij het ophalen
// laat de vorige lijst staan (zie lib/leadlijst.js); dat staat dan in
// laatste_fout.
app.post('/leadlijst/ververs', auth, async (_req, res) => {
  try {
    await leadlijst.ververs();
    const st = leadlijst.status();
    res.json({ ok: !st.laatste_fout, aantal: st.aantal, laatste_ophaal: st.laatste_ophaal, laatste_fout: st.laatste_fout });
  } catch (e) {
    console.error('[brug] leadlijst verversen faalde:', e?.message || e);
    res.status(500).json({ error: 'Verversen mislukt' });
  }
});

// De opwarmronde nu starten, zonder te wachten op de volgende ronde. Dat is
// GEEN volledige opbouw meer: alleen de zoomcalls van vandaag en morgen, hooguit
// 40 vragen, drie seconden ertussen, met de wachttijden van de opzoeker. Loopt
// in de achtergrond; het antwoord geeft de stand van dit moment (aantallen).
app.post('/lidkaart/herbouw', auth, async (_req, res) => {
  try {
    wa.warmOp();
    res.json({ ok: true, gestart: true, lidkaart: wa.lidkaartStatus(), opzoekingen: wa.opzoekStatus(), lid_kunde: wa.lidKunde() });
  } catch (e) {
    console.error('[brug] lidkaart herbouwen faalde:', e?.message || e);
    res.status(500).json({ error: 'Herbouwen mislukt' });
  }
});

// De probe: draai alle varianten voor één nummer en zeg per stuk wat eruit
// kwam. Alleen vormen — een domein en een lengte — nooit een waarde.
//
// Het nummer moet op de leadlijst staan; anders zou deze route een manier
// worden om over een willekeurig nummer iets te weten te komen.
app.get('/lid/probe', auth, async (req, res) => {
  const nummer = req.query?.nummer;
  if (!nummer) return res.status(400).json({ error: 'nummer ontbreekt' });
  try {
    res.json({ ok: true, ...(await wa.lidProbe(nummer)) });
  } catch (e) {
    if (e?.code === 'NIET_TOEGESTAAN') return res.status(403).json({ error: 'Niet toegestaan' });
    if (e?.code === 'NIET_VERBONDEN')  return res.status(503).json({ error: 'De brug is niet verbonden met WhatsApp' });
    if (e?.code === 'NUMMER_ONGELDIG') return res.status(400).json({ error: 'Nummer onleesbaar' });
    console.error('[brug] lid-probe faalde:', e?.message || e);
    res.status(500).json({ error: 'Probe mislukt' });
  }
});

app.use((_req, res) => res.status(404).json({ error: 'Onbekende route' }));

// ── FOUTEN DIE NIEMAND OPVING ──────────────────────────────────────────────
// Na de afmelding van 17 november gooide whatsapp-web.js 'Execution context was
// destroyed' in een handler waar niemand op wachtte; Node stopte het proces en
// systemd startte het opnieuw met de dode sessie. Nu: vastleggen in /status
// (laatste_fout) en beheerst herstellen. Zie lib/onverwacht.js.
process.on('unhandledRejection', (e) => {
  try { wa.onverwachteFout(e, 'unhandledRejection'); } catch (_) {}
});
process.on('uncaughtException', (e) => {
  let actie = 'afsluiten';
  try { actie = wa.onverwachteFout(e, 'uncaughtException'); } catch (_) {}
  if (actie === 'afsluiten') {
    // De staat van het proces is onbekend: netjes afsluiten, systemd start vers.
    Promise.race([wa.stop('uncaughtException buiten de browser'), new Promise((r) => setTimeout(r, 5000))])
      .finally(() => process.exit(1));
  }
});

// Het begin van een proces in het logboek: zo is na een herstart te zien dát
// er herstart werd, en uit de regel ervoor (proces_stop met reden, of niets)
// waaróm. Niets ervoor = het proces werd hard gestopt (kill -9, OOM, reboot).
wa.noteer('proces_start', 'pid ' + process.pid);
leadlijst.start();
wa.start();
hartslag.start();

const server = app.listen(cfg.port, cfg.bind, () => {
  console.log(`[brug] luistert op ${cfg.bind}:${cfg.port}`);
  console.log('[brug] CRM:', cfg.crmBase);
  console.log('[brug] IP-allowlist:', cfg.toegestaneIps.length ? cfg.toegestaneIps.join(', ') : '(uit)');
});

// Netjes afsluiten, zodat LocalAuth zijn sessie op schijf kan wegschrijven en
// een herstart geen nieuwe QR vraagt.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    console.log('[brug]', sig, 'ontvangen — afsluiten');
    leadlijst.stop();
    server.close();
    // SIGTERM = systemd (systemctl restart/stop, of een pakketupdate die de
    // service herstart). Zo staat in het logboek wie het proces stopte.
    await wa.stop(sig + ' ontvangen');
    process.exit(0);
  });
}

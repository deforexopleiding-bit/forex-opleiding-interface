// api/cron-brug-waakhond.js
//
// DE WAAKHOND. Draait elke 5 minuten en mailt zodra de brug stil valt.
//
// Dit is de tweede helft van het zelfherstel: de brug probeert het eerst zelf
// (opnieuw verbinden met oplopende wachttijd, daarna het proces verversen zodat
// systemd een verse Chromium start). Lukt dat allemaal niet, dan hoort er
// binnen een kwartier een mens te weten dat het mis is — niet de volgende
// ochtend om zeven uur.
//
// WAAROM DIT NIET VALS ALARM GEEFT, zie api/_lib/brug-waakhond.js: hartslag
// elke 2 min, drempel op 12 min stilte, en pas mailen na twee waarnemingen op
// rij. Er zit dus minstens een kwartier tussen het laatste levensteken en de
// eerste mail, en een trage of mislukte levering haalt die drempel nooit.
//
// ── TWEEDE WACHT: DE STILTE-BRON ───────────────────────────────────────────
// Sinds de stilte-brug kijkt deze cron ook of de aanmaanmotor de afspraken
// uit het LMS nog KAN lezen. Kan hij dat niet, dan houdt de motor zich in bij
// elke klant met een LMS-koppeling — precies zoals bedoeld, maar dat mag niet
// dagenlang stil doorgaan: dan wordt er niemand gemaand en weet niemand het.
// Drempel: een etmaal. Korter is een hikje dat zichzelf herstelt.
//
// Bewust in DEZE cron en niet in een eigen: het is dezelfde vraag ("staat de
// verbinding met het LMS nog?"), hij draait al elke vijf minuten, en hij
// mailt al maar één keer per storing. Een tweede waakhond zou een tweede
// filterregel in Outlook worden.
//
// EN HIJ MAILT MAAR EEN KEER PER STORING. Een waakhond die elke vijf minuten
// dezelfde mail stuurt, wordt een filterregel in Outlook en daarna niets meer.
// Zodra er weer een hartslag binnenkomt, wist de ontvangkant het meld-merk en
// mag hij bij een volgende storing opnieuw blaffen.

import { checkCronAuth, supabaseAdmin } from './supabase.js';
import { sendEmailViaSmtp } from './_lib/send-email-core.js';
import {
  beoordeelHartslag, bouwAlarmMail, STIL, LEEFT,
  beoordeelVerbinding, bouwVerbindingMail,
} from './_lib/brug-waakhond.js';
import { brugConfig, brugFetch } from './_lib/whatsapp-brug-client.js';
import { SLEUTEL } from './brug-hartslag.js';
import {
  beoordeelStilteBron, BRON_SETTING_KEY as STILTE_BRON_KEY,
} from './_lib/lms-stilte.js';

const MAIL_VAN = 'leads@deforexopleiding.nl';

/**
 * /status bij de brug zelf ophalen. Niet wachten tot de brug iets duwt: van
 * 17 november tot 21 december duwde hij niets (geen hartslag in de databank),
 * en dan kon de waakhond nooit alarm geven. Injecteerbaar voor de test.
 */
export async function haalBrugStatus(haal = brugFetch, cfg = brugConfig()) {
  if (!cfg.ok) return { ok: false, configFout: true, fout: cfg.melding };
  try {
    return { ok: true, status: await haal('/status', { timeoutMs: 10000 }) };
  } catch (e) {
    return { ok: false, configFout: e?.code === 'GEEN_CONFIG',
      fout: String(e?.message || e).slice(0, 200) + (e?.status ? ` (HTTP ${e.status})` : '') };
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const auth = checkCronAuth(req);
  if (!auth.ok) return res.status(auth.status).json(auth.body);

  const nu = new Date();
  const { data, error } = await supabaseAdmin
    .from('app_settings').select('value').eq('key', SLEUTEL).maybeSingle();
  if (error) {
    console.error('[brug-waakhond] lezen faalde:', error.message);
    return res.status(500).json({ error: 'Lezen faalde' });
  }
  const stand = data?.value || {};
  const oordeel = beoordeelHartslag({
    nuMs: nu.getTime(),
    laatsteIso: stand.laatste_hartslag_iso || null,
    stilWaarnemingen: Number(stand.stil_waarnemingen) || 0,
    verbonden: typeof stand.verbonden === 'boolean' ? stand.verbonden : null,
  });

  // ── Verbonden? Zelf gaan kijken, niet alleen op de hartslag wachten ──────
  const pull = await haalBrugStatus();
  const verbinding = beoordeelVerbinding({
    nuMs: nu.getTime(), pull, hartslag: stand,
    vorigeSinds: stand.verbinding?.niet_verbonden_sinds || null,
  });

  // De teller bijhouden, ook als er nog niet gemaild wordt: hij is het geheugen
  // tussen twee cron-runs en daarmee de reden dat één hikje geen mail wordt.
  //
  // Het meld-merk voor 'niet verbonden' staat APART (verbinding.gemeld_op) en
  // gaat alleen weg als de brug weer verbonden is. Het oude merk (gemeld_op)
  // werd bij ELKE hartslag gewist — ook bij een hartslag met verbonden=false —
  // en dan had deze cron elke vijf minuten opnieuw gemaild.
  const nieuweStand = {
    ...stand,
    stil_waarnemingen: oordeel.staat === STIL ? oordeel.waarnemingen : 0,
    verbinding: {
      niet_verbonden_sinds: verbinding.verbonden === false ? verbinding.sinds : null,
      bron: verbinding.bron,
      gemeten_op: nu.toISOString(),
      gemeld_op: verbinding.verbonden === true ? null : (stand.verbinding?.gemeld_op || null),
    },
  };

  let mail = { verstuurd: false, reden: 'geen alarm' };
  const alGemeld = !!stand.gemeld_op;
  // Bevestigt /status dat de brug verbonden is, dan is een uitblijvende
  // hartslag een leveringsprobleem (bv. CRM_BASE_URL), geen stille brug.
  const hartslagAlarm = oordeel.alarm && verbinding.verbonden !== true;
  const verbindingGemeld = !!nieuweStand.verbinding.gemeld_op;
  if (verbinding.alarm && !verbindingGemeld) {
    // ÉÉN mail per storing, ook als ook de hartslag stil is: dit is de
    // duidelijkste van de twee, en twee mails over hetzelfde is ruis.
    const ontvanger = process.env.OPVOLGING_GEZONDHEID_MAIL_TO || '';
    if (!ontvanger) {
      console.error('[brug-waakhond] brug ' + verbinding.minuten + ' min niet verbonden, maar OPVOLGING_GEZONDHEID_MAIL_TO ontbreekt');
      mail = { verstuurd: false, reden: 'geen ontvanger ingesteld' };
    } else {
      const { subject, text } = bouwVerbindingMail({ oordeel: verbinding, nuIso: nu.toISOString() });
      const r = await sendEmailViaSmtp({ fromMailbox: MAIL_VAN, to: ontvanger, subject, text });
      mail = r?.ok ? { verstuurd: true, to: ontvanger, subject } : { verstuurd: false, reden: r?.reason || 'onbekend' };
      if (r?.ok) {
        nieuweStand.verbinding.gemeld_op = nu.toISOString();
        // De hartslag-mail hoort bij dezelfde storing.
        nieuweStand.gemeld_op = nieuweStand.gemeld_op || nu.toISOString();
      } else console.error('[brug-waakhond] mail faalde:', r?.reason);
    }
  } else if (verbinding.alarm && verbindingGemeld) {
    mail = { verstuurd: false, reden: 'niet verbonden: al gemeld op ' + nieuweStand.verbinding.gemeld_op };
  } else if (hartslagAlarm && alGemeld) {
    mail = { verstuurd: false, reden: 'al gemeld op ' + stand.gemeld_op };
  } else if (hartslagAlarm) {
    const ontvanger = process.env.OPVOLGING_GEZONDHEID_MAIL_TO || '';
    if (!ontvanger) {
      console.error('[brug-waakhond] OPVOLGING_GEZONDHEID_MAIL_TO ontbreekt — alarm niet verstuurd');
      mail = { verstuurd: false, reden: 'geen ontvanger ingesteld' };
    } else {
      const { subject, text } = bouwAlarmMail({
        oordeel, nuIso: nu.toISOString(), laatsteIso: stand.laatste_hartslag_iso || null,
      });
      const r = await sendEmailViaSmtp({ fromMailbox: MAIL_VAN, to: ontvanger, subject, text });
      mail = r?.ok ? { verstuurd: true, to: ontvanger, subject } : { verstuurd: false, reden: r?.reason || 'onbekend' };
      if (r?.ok) nieuweStand.gemeld_op = nu.toISOString();
      else console.error('[brug-waakhond] mail faalde:', r?.reason);
    }
  }

  // UPSERT, geen update: zonder hartslag bestond deze rij in productie niet,
  // en dan schreef de waakhond zijn geheugen nergens heen.
  const { error: schrijfFout } = await supabaseAdmin.from('app_settings')
    .upsert({ key: SLEUTEL, value: nieuweStand, updated_at: nu.toISOString() }, { onConflict: 'key' });
  if (schrijfFout) console.error('[brug-waakhond] stand bewaren faalde:', schrijfFout.message);

  // ── De stilte-bron, als tweede en onafhankelijke wacht ─────────────────
  // Faalzacht en apart gemeld: een storing hier mag de hartslag-wacht
  // hierboven niet omgooien, en andersom ook niet.
  let stilte = { alarm: false, staat: 'niet_gemeten' };
  try {
    const { data: sData } = await supabaseAdmin
      .from('app_settings').select('value').eq('key', STILTE_BRON_KEY).maybeSingle();
    const sStand = sData?.value || null;
    stilte = beoordeelStilteBron({ nuMs: nu.getTime(), stand: sStand });
    const alGemeldStilte = !!sStand?.gemeld_op;
    if (stilte.alarm && !alGemeldStilte) {
      const ontvanger = process.env.OPVOLGING_GEZONDHEID_MAIL_TO || '';
      if (!ontvanger) {
        console.error('[brug-waakhond] stilte-bron al ' + stilte.uren_stil
          + 'u onleesbaar, maar OPVOLGING_GEZONDHEID_MAIL_TO ontbreekt');
      } else {
        const r = await sendEmailViaSmtp({
          fromMailbox: MAIL_VAN, to: ontvanger,
          subject: 'Aanmaanmotor: afspraken uit het LMS al ' + stilte.uren_stil + 'u onleesbaar',
          text: 'De aanmaanmotor kan hlms_crm_stilte niet lezen sinds '
            + stilte.sinds_iso + ' (' + stilte.uren_stil + ' uur).\n\n'
            + 'Gevolg: er gaat NIETS uit naar klanten met een LMS-koppeling — '
            + 'dat is met opzet zo (liever een dag later manen dan manen tegen '
            + 'een afspraak in), maar het hoort geen dagen te duren.\n\n'
            + 'Laatste fout: ' + (stilte.laatste_fout || 'onbekend') + '\n',
        });
        if (r?.ok) {
          await supabaseAdmin.from('app_settings').upsert({
            key: STILTE_BRON_KEY,
            value: { ...sStand, gemeld_op: nu.toISOString() },
          }, { onConflict: 'key' });
        } else {
          console.error('[brug-waakhond] stilte-alarmmail faalde:', r?.reason);
        }
      }
    }
    console.log('[brug-waakhond] stilte-bron:', stilte.staat,
      '| alarm=' + stilte.alarm, '| uren=' + (stilte.uren_stil ?? '—'));
  } catch (e) {
    console.error('[brug-waakhond] stilte-bron beoordelen faalde:', e?.message || e);
  }

  console.log('[brug-waakhond]', oordeel.staat, '—', oordeel.uitleg,
    '| verbinding=' + (verbinding.verbonden === null ? 'onbekend' : verbinding.verbonden) + ' via ' + verbinding.bron
    + (verbinding.verbonden === false ? ' (' + verbinding.minuten + ' min)' : ''),
    '| alarm=' + (hartslagAlarm || verbinding.alarm), '| mail=' + mail.verstuurd);
  return res.status(200).json({ ok: true, oordeel, verbinding, mail, leeft: oordeel.staat === LEEFT, stilte_bron: stilte });
}

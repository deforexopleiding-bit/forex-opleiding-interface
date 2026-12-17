// api/_lib/onboarding-gepland.js
//
// GEPLANDE AANMELDING (Maxim, 17 dec 2026) — een onboarding pas op een latere
// dag aanmaken, omdat aanmaken METEEN de welkomstmail, de WhatsApp en de
// LMS-uitnodiging stuurt. Tabel `onboarding_geplande_aanmeldingen` (migratie
// docs/sql-migrations/2026-12-17-onboarding-gepland.sql).
//
// Er is maar ÉÉN flow: `maakOnboarding` uit api/onboarding-create.js, dezelfde
// als de knop Aanmelden. Deze module claimt de planning, roept die flow aan
// en schrijft de uitkomst terug. Nooit zelf een onboarding-rij invoegen.
//
// Uitvoeren gebeurt door de cron (api/cron/onboarding-gepland.js, elk uur van
// 08:05 tot 18:05 Brussel) of met de knop "Nu aanmaken" (api/onboarding-gepland.js).
//
// NOOIT DUBBEL: de claim zet status 'gepland' → 'bezig' voorwaardelijk op de
// gelezen status en het aantal pogingen. En de flow zelf weigert een tweede
// lopende onboarding (409), dus ook een herkansing na een 500 die toch al een
// onboarding maakte, stuurt geen tweede welkomstmail.

import { dagBrussel } from './onboarding-auto-afronden.js';

export const TABEL = 'onboarding_geplande_aanmeldingen';
export const MAX_POGINGEN_CRON = 3;
export const OPEN_STATUSSEN = ['gepland', 'bezig', 'mislukt'];

export const isTabelOntbreekt = (err) =>
  ['42P01', 'PGRST205'].includes(String(err?.code || ''))
  || /could not find the table|does not exist/i.test(String(err?.message || ''));

// Een 'bezig' die ouder is dan dit, is een afgebroken poging (functie gestopt
// tussen claim en uitkomst) en mag opnieuw worden opgepakt. Veilig: de flow
// weigert een tweede onboarding (409), dus nooit een tweede welkomstmail.
export const BEZIG_VERLOOPT_MIN = 15;
export function isVastgelopen(rij, nu = new Date()) {
  if (!rij || rij.status !== 'bezig') return false;
  const t = Date.parse(rij.gestart_op || '');
  return !Number.isFinite(t) || (nu.getTime() - t) > BEZIG_VERLOOPT_MIN * 60000;
}

// Moet de cron deze rij vandaag uitvoeren? (puur)
export function isTeDoen(rij, vandaag = dagBrussel(), nu = new Date()) {
  if (!rij || !rij.uitvoeren_op || String(rij.uitvoeren_op).slice(0, 10) > vandaag) return false;
  if (rij.status === 'gepland') return true;
  return isVastgelopen(rij, nu) && (Number(rij.pogingen) || 0) < MAX_POGINGEN_CRON;
}

// Mag deze uitvoerder de rij oppakken? 'bezig' telt enkel als hij vastliep.
export function magOppakken(rij, vanStatussen, nu = new Date()) {
  if (!rij) return false;
  if (rij.status === 'bezig') return vanStatussen.includes('bezig') && isVastgelopen(rij, nu);
  return vanStatussen.includes(rij.status);
}

// Wat gebeurt er na een mislukte poging? (puur)
//  · 409 (er loopt al een onboarding) of een 4xx = nooit vanzelf opnieuw;
//  · een 5xx van de cron mag opnieuw tot MAX_POGINGEN_CRON (volgend uur);
//  · met de knop: altijd 'mislukt' (de mens ziet de fout meteen).
export function naMislukking({ status, pogingen, door }) {
  const herkans = door === 'cron' && Number(status) >= 500 && Number(pogingen) < MAX_POGINGEN_CRON;
  return herkans ? 'gepland' : 'mislukt';
}

// Wat bewaren we van een geslaagde aanmelding? Enkel de stand van de stappen,
// geen persoonsgegevens. (puur)
export function samenvatResultaat(json) {
  const j = json || {};
  return {
    onboarding_id: j.onboarding?.id || null,
    lms_student: j.dfo_lms ? (j.dfo_lms.ok === true ? 'ok' : (j.dfo_lms.error || 'mislukt')) : null,
    lms_uitnodiging: j.dfo_lms_uitnodiging == null ? null : (j.dfo_lms_uitnodiging.ok === true ? 'ok' : (j.dfo_lms_uitnodiging.fout || j.dfo_lms_uitnodiging.reden || 'mislukt')),
    whatsapp_invite: j.invite ? (j.invite.sent ? 'verstuurd' : (j.invite.reason || 'niet')) : null,
  };
}

// Voer één planning uit. `maak` = maakOnboarding (meegegeven voor de tests).
// `vanStatussen`: welke standen deze uitvoerder mag oppakken ('bezig' enkel
// als hij vastliep, zie isVastgelopen). Cron: gepland + bezig; knop: ook mislukt.
// Geeft { ok, status, rij?, fout?, code? }.
export async function voerUit(sb, id, { door, maak, vanStatussen = ['gepland', 'bezig'], nu = new Date() }) {
  const { data: rij, error: lErr } = await sb.from(TABEL).select('*').eq('id', id).maybeSingle();
  if (lErr) return { ok: false, status: isTabelOntbreekt(lErr) ? 503 : 500, code: isTabelOntbreekt(lErr) ? 'GEPLAND_NIET_ACTIEF' : 'LEESFOUT', fout: lErr.message };
  if (!rij) return { ok: false, status: 404, code: 'NIET_GEVONDEN', fout: 'Planning niet gevonden' };
  if (!magOppakken(rij, vanStatussen, nu)) {
    return { ok: false, status: 409, code: 'AL_' + String(rij.status).toUpperCase(), fout: 'Deze planning staat op "' + rij.status + '"' };
  }

  //  CLAIM — voorwaardelijk op wat we lazen. Een tweede uitvoerder vindt niets.
  const pogingen = (Number(rij.pogingen) || 0) + 1;
  const { data: claim, error: cErr } = await sb.from(TABEL)
    .update({ status: 'bezig', pogingen, gestart_op: nu.toISOString(), fout: null })
    .eq('id', id).eq('status', rij.status).eq('pogingen', rij.pogingen || 0)
    .select('id');
  if (cErr) return { ok: false, status: 500, code: 'CLAIM', fout: cErr.message };
  if (!claim || !claim.length) return { ok: false, status: 409, code: 'AL_BEZIG', fout: 'Iemand anders voert deze planning al uit' };

  let uit;
  try {
    uit = await maak({
      body: {
        customer_id: rij.customer_id,
        traject_id: rij.traject_id,
        start_date: String(rij.start_date).slice(0, 10),
        ...(rij.deal_id ? { deal_id: rij.deal_id } : {}),
        lms_provision: false,
      },
      userId: rij.aangemaakt_door,
      startGrensOverslaan: true,
      wachtOpAutomations: true,
    });
  } catch (e) {
    uit = { status: 500, json: { error: e?.message || 'aanmelden gooide een fout' } };
  }

  if (uit && uit.status === 200) {
    const resultaat = samenvatResultaat(uit.json);
    const { error: uErr } = await sb.from(TABEL).update({
      status: 'uitgevoerd',
      onboarding_id: resultaat.onboarding_id,
      resultaat,
      uitgevoerd_op: new Date().toISOString(),
      uitgevoerd_door: String(door || 'onbekend'),
    }).eq('id', id).eq('status', 'bezig');
    if (uErr) console.error('[onboarding-gepland] uitkomst bewaren (onboarding IS aangemaakt):', id, uErr.message);
    return { ok: true, status: 200, resultaat, onboarding_id: resultaat.onboarding_id };
  }

  const status = Number(uit?.status) || 500;
  const fout = (uit?.json?.error || ('HTTP ' + status)) + (uit?.json?.code ? ' [' + uit.json.code + ']' : '');
  const nieuw = naMislukking({ status, pogingen, door });
  const { error: fErr } = await sb.from(TABEL)
    .update({ status: nieuw, fout: fout.slice(0, 1000), resultaat: { http: status, existing_id: uit?.json?.existing_id || null } })
    .eq('id', id).eq('status', 'bezig');
  if (fErr) console.error('[onboarding-gepland] fout bewaren:', id, fErr.message);
  console.error('[onboarding-gepland] mislukt (' + status + ', poging ' + pogingen + ', nu ' + nieuw + '):', id, fout);
  return { ok: false, status, code: 'AANMELDEN_MISLUKT', fout, nieuweStatus: nieuw };
}

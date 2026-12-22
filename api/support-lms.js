// api/support-lms.js
//
// "VRAAG HET ONS" in de 7-daagse omgeving van het LMS (/meekijken/) komt binnen
// als een gewoon gesprek in de supportmodule. Zelfde wachtrij, zelfde rinkelende
// balk, zelfde teammail, en een antwoord gaat ook per mail als de meekijker de
// chat niet open heeft (support-antwoord.js). Er is dus geen tweede inbox.
//
//   GET  /api/support-lms            → de berichten van deze meekijker
//        ?open=1                     → de chat staat open ("kijkt mee")
//   POST /api/support-lms { tekst, video? } → een vraag stellen
//
// WIE IS HET? Niet het widget-token maar zijn LMS-sessie (bearer), die bij het
// LMS-project zelf gecontroleerd wordt (lmsGebruikerUitToken). Naam, e-mail en
// gsm komen uit zijn lab-lead-rij; de browser stuurt ze niet mee.
//
// WELK GESPREK IS VAN HEM? Elk bericht dat hier binnenkomt draagt
// meta.lms_auth_id, door de SERVER gezet. Bewust niet zoeken op e-mailadres of
// bron_url: die vult een anonieme bezoeker van de widget zelf in, en dan kon hij
// een gesprek in andermans omgeving laten verschijnen.
//
// GEEN BOT: het scherm belooft dat ons team antwoordt. Een nieuw gesprek start
// daarom meteen op 'wacht_op_ons'.

import { supabaseAdmin } from './supabase.js';
import { applyLabCors, labPreflight } from './_lib/lab-cors.js';
import { lmsGebruikerUitToken } from './_lib/dfo-lms-lab-account.js';
import { checkRateLimit } from './_lib/rate-limit.js';
import { hashToken, maakKenmerk, maakSessieToken, publiekBericht, schrijfBericht } from './_lib/support-sessie.js';
import { meldTeam, inAchtergrond } from './_lib/support-alarm.js';

const MAX_TEKST = 2000;
const MAX_BERICHTEN = 200;
const GEZIEN_THROTTLE_MS = 15 * 1000;
export const MEEKIJKEN_URL = 'https://lms.deforexopleiding.nl/meekijken/';

function bearer(req) {
  const h = String(req.headers?.authorization || '');
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null;
}

/** Wat het team leest: de vraag, met de video erboven als ze daarover gaat. PURE. */
export function tekstVoorTeam(tekst, video) {
  return video ? `Over de video "${video}":\n${tekst}` : tekst;
}

/** Wat de meekijker zelf terugziet: zijn eigen woorden, met de video apart. PURE. */
export function berichtVoorLms(b) {
  const uit = publiekBericht(b);
  if (b.afzender === 'klant' && b.meta?.lms_tekst) {
    return { ...uit, tekst: b.meta.lms_tekst, video: b.meta.lms_video || null };
  }
  return { ...uit, video: null };
}

async function gesprekkenVan(authId) {
  const { data: eigen, error } = await supabaseAdmin
    .from('support_berichten')
    .select('gesprek_id, created_at')
    .eq('meta->>lms_auth_id', authId)
    .order('created_at', { ascending: false })
    .limit(MAX_BERICHTEN);
  if (error) throw new Error('eigen berichten: ' + error.message);
  const ids = [...new Set((eigen || []).map((r) => r.gesprek_id))];
  if (!ids.length) return [];
  const { data, error: ge } = await supabaseAdmin.from('support_gesprekken').select('*').in('id', ids);
  if (ge) throw new Error('gesprekken: ' + ge.message);
  // Nieuwste eerst, op het laatste bericht van de meekijker zelf.
  return (data || []).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
}

const lopend = (gesprekken) => gesprekken.find((g) => g.status !== 'afgehandeld') || null;

async function markeerGezien(g) {
  if (!g || !('klant_gezien_op' in g)) return;
  if (Date.now() - (Date.parse(g.klant_gezien_op || '') || 0) < GEZIEN_THROTTLE_MS) return;
  const { error } = await supabaseAdmin.from('support_gesprekken')
    .update({ klant_gezien_op: new Date().toISOString() }).eq('id', g.id);
  if (error) console.warn('[support-lms] gezien bijwerken (soft):', error.message);
}

async function nieuwGesprek(lab, req) {
  const naam = [lab.voornaam, lab.achternaam].filter(Boolean).join(' ') || lab.email;
  const { data, error } = await supabaseAdmin.from('support_gesprekken').insert({
    kenmerk: maakKenmerk(),
    soort: 'bezoeker',
    onderwerp: 'lms',
    status: 'wacht_op_ons',
    naam: lab.is_test === true ? `[TEST] ${naam}` : naam,
    email: lab.email,
    telefoon: lab.telefoon || null,
    // Niemand krijgt dit token: dit gesprek loopt via de LMS-sessie. De kolom
    // is er voor de widget, die het via de mailcode kan overnemen.
    sessie_token_hash: hashToken(maakSessieToken()),
    bron_url: MEEKIJKEN_URL,
    user_agent: String(req.headers?.['user-agent'] || '').slice(0, 300) || null,
    laatste_bericht_op: new Date().toISOString(),
  }).select().maybeSingle();
  if (error || !data) throw new Error('gesprek aanmaken: ' + (error?.message || 'geen rij terug'));
  return data;
}

export default async function handler(req, res) {
  applyLabCors(req, res, 'GET, POST, OPTIONS');
  if (labPreflight(req, res, ['GET', 'POST'])) return;

  let wie;
  try {
    wie = await lmsGebruikerUitToken(bearer(req));
  } catch (e) {
    console.error('[support-lms] LMS-sessie controleren:', e?.message || e);
    return res.status(503).json({ ok: false, code: 'lms_onbereikbaar' });
  }
  if (!wie) return res.status(401).json({ ok: false, code: 'geen_sessie' });
  if (!wie.labLead) return res.status(403).json({ ok: false, code: 'geen_lab_lead' });
  const lab = wie.labLead;

  try {
    const gesprekken = await gesprekkenVan(wie.authId);

    if (req.method === 'GET') {
      if (!gesprekken.length) return res.status(200).json({ ok: true, berichten: [] });
      if (req.query?.open === '1') await markeerGezien(lopend(gesprekken));
      const { data, error } = await supabaseAdmin
        .from('support_berichten')
        .select('id, afzender, tekst, meta, created_at')
        .in('gesprek_id', gesprekken.map((g) => g.id))
        .order('created_at', { ascending: false })
        .limit(MAX_BERICHTEN);
      if (error) throw new Error('berichten: ' + error.message);
      return res.status(200).json({ ok: true, berichten: (data || []).reverse().map(berichtVoorLms) });
    }

    const tekst = String(req.body?.tekst ?? '').trim().slice(0, MAX_TEKST);
    const video = String(req.body?.video ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || null;
    if (!tekst) return res.status(400).json({ ok: false, code: 'leeg' });
    const rl = await checkRateLimit({ req, bucket: 'support-lms', maxHits: 30, withinSeconds: 300 }).catch(() => ({ limited: false }));
    if (rl?.limited) return res.status(429).json({ ok: false, code: 'te_veel' });

    const gesprek = lopend(gesprekken) || await nieuwGesprek(lab, req);
    const bericht = await schrijfBericht({
      gesprekId: gesprek.id,
      afzender: 'klant',
      tekst: tekstVoorTeam(tekst, video),
      meta: { kanaal: 'lms', lms_auth_id: wie.authId, lms_tekst: tekst, lms_video: video },
    });
    if (!bericht) throw new Error('bericht niet opgeslagen');
    if (gesprek.status !== 'wacht_op_ons') {
      const { error } = await supabaseAdmin.from('support_gesprekken').update({ status: 'wacht_op_ons' }).eq('id', gesprek.id);
      if (error) console.error('[support-lms] status zetten:', error.message);
    }
    inAchtergrond(meldTeam({ gesprekId: gesprek.id }));
    return res.status(201).json({ ok: true, bericht: berichtVoorLms(bericht) });
  } catch (e) {
    console.error('[support-lms] mislukt', { lab_lead_id: lab.id, fout: e?.message || e });
    return res.status(500).json({ ok: false, code: 'fout' });
  }
}

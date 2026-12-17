// api/onboarding-create.js
//
// ADMIN — maakt een nieuwe onboarding aan voor een bestaande customer +
// traject. Status start op 'aangemeld'. Token = crypto.randomUUID() →
// gebruikt door /modules/onboarding.html?t=<token> (publieke vragenlijst-
// pagina, komt in Fase 1).
//
// Permission: onboarding.create.
//
// Body:
//   { customer_id (uuid), traject_id (uuid),
//     start_date?  (yyyy-mm-dd; optioneel, ongeldig → null),
//     deal_id?     (uuid; de getekende offerte waar deze aanmelding uit komt —
//                   sinds 10 nov 2026, faalzacht zonder kolom onboardings.deal_id) }
//
// Validaties:
//   - customer_id en traject_id moeten bestaan → anders 400/404.
//   - Guard: er mag GEEN bestaande onboarding zijn voor (customer_id) waarvan
//     status != 'gearchiveerd'. Anders 409 met existing_id zodat de UI naar
//     die bestaande kan navigeren. Loopt die bestaande nog (10 nov 2026), dan
//     zegt de 409 `kan_vervangen: true`: de UI biedt dan "Deze offerte vervangt
//     de lopende onboarding" aan (api/onboarding-offerte-wissel.js) in plaats
//     van een doodlopende melding.
//
// Response 200:
//   { ok:true, onboarding:{id, token, status}, link }
//
// Geen Bubble: sinds 9 okt 2026 gaat een onboarding alleen nog naar het LMS
// (dfo-lms, hlms_student) + de LMS-uitnodiging.

import crypto from 'node:crypto';
import { createUserClient, supabaseAdmin } from './supabase.js';
import { requirePermission } from './_lib/requirePermission.js';
import { provisionTrialSiteToegang } from './_lib/onboarding-provision.js';
import { provisionDfoLmsStudent, noteerUitnodiging } from './_lib/dfo-lms-student.js';
import { stuurLmsUitnodiging } from './_lib/dfo-lms-uitnodiging.js';
import { sendOnboardingInvite } from './_lib/onboarding-invite.js';
import { enrollForTrigger as enrollOnboardingAutomations } from './_lib/onboarding-automation-engine.js';
import { assertStartDateNotTooEarly } from './_lib/onboarding-start-date.js';
import { spiegelNaActie } from './_lib/onboarding-spiegel.js';
import { kenStartcodeToe } from './_lib/onboarding-startcode.js';
import { linkVoorOnboarding } from './_lib/onboarding-link.js';
import { onboardingLoopt, isDealKolomOntbreekt } from './_lib/onboarding-offerte-wissel.js';
import { vulHandmatigAan } from './_lib/onboarding-handmatig.js';
import { vulIncassoAan } from './_lib/onboarding-incasso-stand.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Normaliseer een start_date input. Accepteert yyyy-mm-dd OF een ISO-
// datetime; ongeldig/leeg → null. Returnt een yyyy-mm-dd-string (Postgres
// date-kolom verwacht dat formaat).
function normalizeStartDate(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  // ISO-datum (yyyy-mm-dd) direct.
  if (DATE_RE.test(s)) {
    const d = new Date(s + 'T00:00:00Z');
    if (Number.isFinite(d.getTime())) return s;
    return null;
  }
  // ISO-datetime: pak het date-deel.
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return null;
  const yyyy = d.getUTCFullYear();
  const mm   = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd   = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

const uitkomst = (status, json) => ({ status, json });

function customerDisplayName(c) {
  if (!c) return null;
  if (c.is_company && c.company_name) return c.company_name;
  const fn = (c.first_name || '').trim();
  const ln = (c.last_name  || '').trim();
  const full = `${fn} ${ln}`.trim();
  return full || c.company_name || null;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'POST only' });
  }

  const supabase = createUserClient(req);
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Niet geauthenticeerd' });
  if (!(await requirePermission(req, 'onboarding.create'))) {
    return res.status(403).json({ error: 'Geen rechten (onboarding.create)' });
  }

  const uit = await maakOnboarding({ body: req.body, userId: user.id });
  return res.status(uit.status).json(uit.json);
}

// DE AANMELDING ZELF — gedeeld door deze knop en de geplande aanmelding
// (api/_lib/onboarding-gepland.js, cron api/cron/onboarding-gepland.js,
// 17 dec 2026). Eén flow: studentrij in het LMS, LMS-uitnodiging, WhatsApp-
// invite, automation on_onboarding_created (de welkomstmail), spiegel.
// `startGrensOverslaan` enkel voor een geplande aanmelding: die grens (start ≥
// vandaag + 3) is gecontroleerd op het moment van plannen; op de dag zelf zou
// hij een start op die dag weigeren.
// Geeft { status, json } terug; de aanroeper zet dat op de respons.
export async function maakOnboarding({ body: rawBody, userId, startGrensOverslaan = false, wachtOpAutomations = false }) {
  const user = { id: userId };
  const body = (rawBody && typeof rawBody === 'object') ? rawBody : null;
  if (!body) return uitkomst(400, { error: 'Body ontbreekt' });

  const customerId = typeof body.customer_id === 'string' ? body.customer_id.trim() : '';
  const trajectId  = typeof body.traject_id  === 'string' ? body.traject_id.trim()  : '';
  // start_date is optioneel: lege/ongeldige input → null (provisioning valt
  // dan terug op now, identiek aan het oude gedrag).
  const startDate  = normalizeStartDate(body.start_date);
  // Per-klant trial-site-toegang: operator-vinkje uit de v1-aanmeld-modal.
  // Afwezig of niet-true → false (standaard UIT). Bepaalt of onboarding-
  // provision.js een trial-site-grant zet (NIET het dfo-lms).
  const lmsProvision = body.lms_provision === true;
  if (!UUID_RE.test(customerId)) return uitkomst(400, { error: 'customer_id (uuid) vereist' });
  if (!UUID_RE.test(trajectId))  return uitkomst(400, { error: 'traject_id (uuid) vereist' });
  // De offerte waar deze aanmelding uit komt (optioneel). Ongeldig → genegeerd.
  const dealId = (typeof body.deal_id === 'string' && UUID_RE.test(body.deal_id.trim())) ? body.deal_id.trim() : null;

  // Ondergrens: startdatum moet >= vandaag + 3 kalenderdagen (NL-tijd) liggen.
  // Niet stil clampen: de user moet zien dat 'ie te vroeg koos zodat 'ie
  // bewust een andere datum kiest.
  const startTooEarly = startGrensOverslaan ? null : assertStartDateNotTooEarly(startDate);
  if (startTooEarly) {
    return uitkomst(400, {
      error: startTooEarly.message,
      code:  startTooEarly.code,
      min:   startTooEarly.min,
      got:   startTooEarly.got,
    });
  }

  try {
    // 1) Customer bestaat?
    const { data: cust, error: custErr } = await supabaseAdmin
      .from('customers')
      .select('id, first_name, last_name, company_name, is_company')
      .eq('id', customerId)
      .maybeSingle();
    if (custErr) throw new Error('customer lookup: ' + custErr.message);
    if (!cust)  return uitkomst(404, { error: 'Klant niet gevonden' });

    // 2) Traject bestaat (en is_active)?
    const { data: traj, error: trajErr } = await supabaseAdmin
      .from('onboarding_trajecten')
      .select('id, is_active')
      .eq('id', trajectId)
      .maybeSingle();
    if (trajErr) throw new Error('traject lookup: ' + trajErr.message);
    if (!traj)  return uitkomst(404, { error: 'Traject niet gevonden' });
    if (!traj.is_active) return uitkomst(400, { error: 'Traject is niet actief' });

    // 3) Guard: bestaande, niet-gearchiveerde onboarding voor deze klant?
    const { data: existing, error: existErr } = await supabaseAdmin
      .from('onboardings')
      .select('id, status, archived_at, auto_afgerond_op, auto_afgerond_sessie_id')
      .eq('customer_id', customerId)
      .neq('status', 'gearchiveerd')
      .limit(1)
      .maybeSingle();
    if (existErr) throw new Error('onboarding lookup: ' + existErr.message);
    if (existing) {
      await vulHandmatigAan(supabaseAdmin, existing);
      await vulIncassoAan(supabaseAdmin, existing);
      const loopt = onboardingLoopt(existing);
      return uitkomst(409, {
        error       : loopt
          ? 'Er loopt al een onboarding voor deze klant. Komt deze aanmelding uit een nieuwe offerte, kies dan "Deze offerte vervangt de lopende onboarding".'
          : 'Er bestaat al een actieve onboarding voor deze klant',
        code        : loopt ? 'onboarding_loopt' : 'onboarding_bestaat',
        existing_id : existing.id,
        existing_status: existing.status || null,
        kan_vervangen: loopt,
      });
    }

    // 4) Insert.
    const token = crypto.randomUUID();
    const customerName = customerDisplayName(cust) || '';
    const baseRow = {
      customer_id  : customerId,
      customer_name: customerName,
      traject_id   : trajectId,
      token,
      status       : 'aangemeld',
      start_date   : startDate,
      created_by   : user.id,
    };
    // Defensief tegen een nog-niet-gedraaide migratie: als de kolom
    // lms_provision nog niet bestaat, faalt de HELE insert met een
    // column-error (zie CLAUDE.md lesson #789/#801). Dit is een live
    // betaalsysteem, dus we mogen onboarding-create daar niet op laten
    // breken. Eerste poging mét de kolom; bij een unknown-column-fout
    // opnieuw zonder (fail-soft: LMS-vinkje wordt dan simpelweg niet
    // opgeslagen totdat de migratie is gedraaid).
    let inserted = null;
    let insErr = null;
    {
      const attempt = await supabaseAdmin
        .from('onboardings')
        .insert({ ...baseRow, lms_provision: lmsProvision })
        .select('id, token, status')
        .single();
      inserted = attempt.data;
      insErr   = attempt.error;
      if (insErr && /lms_provision/i.test(insErr.message || '')) {
        console.warn('[onboarding-create] lms_provision-kolom ontbreekt nog — insert zonder LMS-vinkje (draai de migratie):', insErr.message);
        const retry = await supabaseAdmin
          .from('onboardings')
          .insert(baseRow)
          .select('id, token, status')
          .single();
        inserted = retry.data;
        insErr   = retry.error;
      }
    }
    if (insErr) throw new Error('onboarding insert: ' + insErr.message);

    // De offerte erbij (10 nov 2026). Een aparte, faalzachte update: zonder de
    // kolom (migratie 2026-11-10-onboardings-deal-id.sql) mag de aanmelding
    // niet omvallen — zie CLAUDE.md, lessons #789/#801.
    if (dealId) {
      const { error: dealErr } = await supabaseAdmin.from('onboardings')
        .update({ deal_id: dealId }).eq('id', inserted.id);
      if (dealErr) {
        if (isDealKolomOntbreekt(dealErr)) console.warn('[onboarding-create] deal_id-kolom ontbreekt nog — offerte niet gekoppeld (draai de migratie)');
        else console.error('[onboarding-create] deal_id zetten: ' + dealErr.message);
      }
    }

    // Startcode voor de portal op de website (XXXX-XXXX in de welkomstmail).
    // Meteen na de insert, vóór de uitnodiging en de automations: die mails
    // tonen de code. Faalzacht — zonder kolom (migratie nog niet gedraaid)
    // blijft hij null en gaat de aanmelding gewoon door.
    inserted.startcode = await kenStartcodeToe(supabaseAdmin, inserted.id);

    // Trial-site-toegang (alleen bij het lms_provision-vinkje). Fail-soft.
    let provision = { ok: true, skipped: true };
    try {
      provision = await provisionTrialSiteToegang(inserted.id);
    } catch (e) {
      console.error('[onboarding-create] trial-toegang threw:', e?.message || e);
      provision = { ok: false, error: e?.message || 'trial-toegang-threw' };
    }

    // Fase 1 dfo-lms — studentrij in het NIEUWE LMS (hlms_student). Staat
    // LOS van het lms_provision-blok
    // (trial-site); zie api/_lib/dfo-lms-db.js voor het waarom van de naam.
    // Fail-soft en awaited: een LMS-fout mag de aanmelding niet 500'en, maar
    // we willen 'm wel afgerond hebben voor we de respons sturen zodat de
    // admin-UI direct de juiste status toont. De helper schrijft een
    // mislukking zelf naar dfo_lms_provision_error.
    let dfoLms = { ok: false, error: 'unknown' };
    try {
      dfoLms = await provisionDfoLmsStudent(inserted.id);
    } catch (e) {
      console.error('[onboarding-create] dfo-lms threw:', e?.message || e);
      dfoLms = { ok: false, error: e?.message || 'dfo-lms-threw' };
    }

    // Spoor A stap 1 — LMS-uitnodiging. Draait ALLEEN als de studentrij
    // hierboven gelukt is; zonder rij is er niets om uit te nodigen.
    // Faalzacht: een mislukte uitnodiging mag de aanmelding niet raken —
    // een klant zonder mail is herstelbaar, een mislukte aanmelding niet.
    // De grendel op uitnodiging_verstuurd_op zit in de helper zelf.
    let dfoLmsUitnodiging = null;
    // Via de CONTACTPERSOON van een bedrijf gekoppeld (7 okt 2026)? Dan geen
    // automatische uitnodiging: die student bestond al, en deze koppeling mag
    // niets nieuws naar een klant sturen.
    if (dfoLms && dfoLms.ok === true && dfoLms.email && dfoLms.reason !== 'bestond-al-via-contactpersoon') {
      try {
        dfoLmsUitnodiging = await stuurLmsUitnodiging({ email: dfoLms.email });
      } catch (e) {
        console.error('[onboarding-create] lms-uitnodiging threw:', e?.message || e);
        dfoLmsUitnodiging = { ok: false, fout: e?.message || 'uitnodiging-threw' };
      }
      await noteerUitnodiging(inserted.id, dfoLmsUitnodiging);
    }

    // Fase C1 — Onboarding-invite (WhatsApp-template). Fail-soft: helper
    // gooit NOOIT door (alle fouten als {sent:false, reason}). Geen send
    // wanneer module of template niet geconfigureerd is — dat is verwacht
    // gedrag, geen error. Reden komt mee in response zodat de admin-UI
    // de status kan tonen.
    let invite = { sent: false, reason: 'unknown' };
    try {
      invite = await sendOnboardingInvite({
        onboardingId: inserted.id,
        force:        false,
        sentByUserId: user.id,
        source:       'auto-after-provision',
      });
    } catch (e) {
      console.error('[onboarding-create] invite threw:', e?.message || e);
      invite = { sent: false, reason: 'invite-threw', error: e?.message || 'unknown' };
    }

    // Fase 1 onboarding-automations — fire-and-forget hook voor
    // 'on_onboarding_created'. NIET awaited zodat een automation-fout
    // de aanmelding nooit kan vertragen. Cron-poll vangt eventuele
    // missers binnen 1 minuut alsnog op via enrollDueOnboardings().
    // Een geplande aanmelding (cron) WACHT er wel op: na de respons kan Vercel
    // de functie bevriezen, en de welkomstmail is daar net het punt.
    const inschrijving = Promise.resolve(
      enrollOnboardingAutomations({
        onboardingId: inserted.id,
        triggerType:  'on_onboarding_created',
      }),
    ).catch((e) => {
      console.error('[onboarding-create] automation enroll fail:', e?.message || e);
    });
    if (wachtOpAutomations) await inschrijving;

    // Is er in deze aanmelding meteen geprovisioneerd, dan bestaat
    // dfo_lms_student_id nu al en hoort de student direct in het oppak-blok.
    // Is dat niet zo, dan doet de spiegel niets (geen student-id = geen rij)
    // en komt hij vanzelf zodra de provisioning alsnog draait.
    await spiegelNaActie(inserted.id, 'onboarding-create');

    return uitkomst(200, {
      ok         : true,
      onboarding : inserted,
      // `link` blijft het relatieve pad van de klassieke wizard (de schermen
      // plakken er location.origin voor). `persoonlijke_link` is de link die de
      // klant krijgt: achter de vlag onboarding_portal_live de portal met de
      // startcode, anders de klassieke wizard (api/_lib/onboarding-link.js).
      link       : '/modules/onboarding.html?t=' + encodeURIComponent(inserted.token),
      persoonlijke_link: (await linkVoorOnboarding(supabaseAdmin, inserted)).link,
      provision  : provision,
      dfo_lms    : dfoLms,
      dfo_lms_uitnodiging: dfoLmsUitnodiging,
      invite     : invite,
    });
  } catch (e) {
    console.error('[onboarding-create]', e?.message || e);
    return uitkomst(500, { error: e?.message || 'Interne fout' });
  }
}

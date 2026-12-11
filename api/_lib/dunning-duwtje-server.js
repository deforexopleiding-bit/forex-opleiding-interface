// api/_lib/dunning-duwtje-server.js
//
// IO-kant van het vriendelijk duwtje (zie dunning-duwtje.js voor de regels).
//
// Elke ronde (cron-dunning-duwtje, elk halfuur):
//   1. Template: staat `betaalherinnering_vriendelijk_v1` bij 360dialog
//      (klantnummer)? Status bijwerken in whatsapp_meta_templates. Staat ze er
//      nog niet en mag het (instelling `indienen`), dan zelf indienen.
//   2. Selectie: alle open facturen → kandidaten volgens de regels, met de
//      uitsluitingen per klant. Altijd, ook als het duwtje uit staat: de
//      ronde laat de lijst achter in dunning_log ('duwtje_ronde') zodat ze
//      vooraf te controleren is (dry-run).
//   3. Verzenden ALLEEN als: instelling `aan`, template APPROVED, binnen
//      kantooruren, tabel dunning_duwtjes bestaat. Per factuur eerst claimen
//      (PK invoice_id = nooit twee keer), dan de factuur vers herlezen, dan
//      via de gewone WhatsApp-executor (zelfde lijn, gesprek in de
//      wanbetalers-inbox, Meta-mapping leidend, betaallink fail-closed).
//      Gespreid: max N per ronde, 2 s ertussen, stop na een 429.
//
// Fail-CLOSED waar een fout een bericht te veel zou geven (al-geduwd,
// vandaag-al-bericht, uitsluitingen): dan wordt er die ronde niets verstuurd.

import { supabaseAdmin as defaultDb } from '../supabase.js';
import {
  DUWTJE_SETTING_KEY, DUWTJE_TEMPLATE, parseInstellingen, selecteerKandidaten, kandidaatRegel,
} from './dunning-duwtje.js';
import { OPEN_INVOICE_STATUSES } from './dunning-pipeline.js';
import { laadIncassoUitsluiting, filterIncassoTermijnfacturen } from './incasso-termijnfacturen.js';
import { loadOpenActionsByCustomer, hasOpenBlockingAction } from './pending-actions-guard.js';
import { haalStilteStand, stilteBlokkade } from './lms-stilte.js';
import { haalIrisPauzeStand, irisPauzeBlokkade } from './iris/joost-pauze.js';
import { readOfficeHoursSetting, isWithinOfficeHours } from './dunning-office-hours.js';
import { todayIsoInTz, zonedDayStartIso } from './dunning-overdue-guard.js';
import { isRateLimitFout, maakWaRem, readMaxSendsPerTickSetting, WA_WACHT_NA_429_MS } from './dunning-tick-spreiding.js';
import { openAmount } from './dunning-template-render.js';

const CHUNK = 200;
const PAGE = 1000;
const MAX_POGINGEN = 3;
// Tijdsbudget van één ronde (de functie mag 300 s; marge voor het spoor).
const BUDGET_MS = 240_000;


function brokken(arr, n = CHUNK) {
  const uit = [];
  for (let i = 0; i < arr.length; i += n) uit.push(arr.slice(i, i + n));
  return uit;
}

async function leesInstellingen(db) {
  const { data, error } = await db.from('app_settings').select('value').eq('key', DUWTJE_SETTING_KEY).maybeSingle();
  if (error) throw new Error('instellingen: ' + error.message);
  return { bestaat: !!data, inst: parseInstellingen(data?.value) };
}

// ── 1. Template bij 360dialog ────────────────────────────────────────────────

function mapStatus(s) {
  const u = String(s || '').toUpperCase();
  if (u === 'APPROVED') return 'APPROVED';
  if (u === 'REJECTED') return 'REJECTED';
  if (u === 'PAUSED') return 'PAUSED';
  if (u === 'DISABLED') return 'DISABLED';
  if (!u) return null;
  return 'SUBMITTED';
}

async function d360(apiKey, pad, init = {}) {
  const { D360_BASE_URL } = await import('./wa-nummers.js');
  const res = await fetch(D360_BASE_URL + pad, {
    ...init,
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const tekst = await res.text();
  let json = null;
  try { json = tekst ? JSON.parse(tekst) : null; } catch { /* tekst houden */ }
  return { ok: res.ok, status: res.status, json, tekst };
}

/** Payload voor 360dialog, gebouwd met dezelfde functie als het CRM-indienscherm. */
export async function bouwIndienPayload(rij) {
  const { buildComponents } = await import('./wa-template-components.js');
  const { components, meta_param_mapping } = buildComponents({ ...rij, header_type: rij.header_type || 'NONE' });
  const body = components.find((c) => c.type === 'BODY');
  if (body && body.example && Array.isArray(body.example.body_text?.[0])
      && body.example.body_text[0].length === DUWTJE_TEMPLATE.voorbeelden.length
      && rij.name === DUWTJE_TEMPLATE.name) {
    body.example.body_text[0] = [...DUWTJE_TEMPLATE.voorbeelden];
  }
  return {
    payload: { name: rij.name, language: rij.language || 'nl', category: rij.category || 'UTILITY', components },
    meta_param_mapping,
  };
}

async function templateBijwerken(db, inst, log) {
  const { data: rij, error } = await db
    .from('whatsapp_meta_templates')
    .select('id, name, language, category, header_type, header_content, body_text, body_examples, footer_text, buttons, status, rejection_reason, meta_template_id, meta_param_mapping, last_synced_at')
    .eq('name', inst.template_naam)
    .eq('language', 'nl')
    .maybeSingle();
  if (error) return { status: null, fout: 'whatsapp_meta_templates: ' + error.message };
  if (!rij) return { status: 'ONTBREEKT', fout: 'template-rij bestaat nog niet (migratie)' };

  // Goedgekeurd en recent gesynct → niet elke ronde bij 360dialog navragen.
  const recent = rij.last_synced_at && (Date.now() - Date.parse(rij.last_synced_at)) < 6 * 3600 * 1000;
  if (rij.status === 'APPROVED' && recent) return { status: 'APPROVED', rij };

  const { nummerOpSleutel, apiKeyVan } = await import('./wa-nummers.js');
  const nummer = nummerOpSleutel('klantnummer');
  const apiKey = nummer ? apiKeyVan(nummer) : null;
  if (!apiKey) return { status: rij.status, rij, fout: 'geen 360dialog-sleutel voor het klantnummer' };

  // Staat ze al bij 360dialog?
  let gevonden = null;
  let pad = '/message_templates?limit=100';
  for (let i = 0; i < 30 && pad; i++) {
    const r = await d360(apiKey, pad);
    if (!r.ok) return { status: rij.status, rij, fout: `360dialog-lijst: HTTP ${r.status}` };
    for (const t of (r.json?.data || r.json?.waba_templates || [])) {
      if (t.name === rij.name && (t.language || 'nl') === (rij.language || 'nl')) gevonden = t;
    }
    if (gevonden) break;
    const na = r.json?.paging?.cursors?.after;
    pad = r.json?.paging?.next && na ? `/message_templates?limit=100&after=${encodeURIComponent(na)}` : null;
  }

  const nu = new Date().toISOString();
  if (gevonden) {
    const status = mapStatus(gevonden.status) || rij.status;
    const upd = { status, last_synced_at: nu, updated_at: nu };
    if (gevonden.id) upd.meta_template_id = String(gevonden.id);
    if (status === 'APPROVED' && rij.status !== 'APPROVED') upd.approved_at = nu;
    if (status === 'REJECTED') upd.rejection_reason = String(gevonden.rejected_reason || gevonden.reason || 'afgekeurd').slice(0, 500);
    const { error: uErr } = await db.from('whatsapp_meta_templates').update(upd).eq('id', rij.id);
    if (uErr) return { status: rij.status, rij, fout: 'status bijwerken: ' + uErr.message };
    if (status !== rij.status) log.push(`template ${rij.name}: ${rij.status} → ${status}`);
    return { status, rij: { ...rij, ...upd } };
  }

  if (!inst.indienen) return { status: rij.status, rij, fout: 'nog niet ingediend (instelling indienen=false)' };
  if (!['LOCAL', 'REJECTED'].includes(rij.status)) {
    return { status: rij.status, rij, fout: `staat niet bij 360dialog maar status is ${rij.status}` };
  }

  const { payload, meta_param_mapping } = await bouwIndienPayload(rij);
  const r = await d360(apiKey, '/message_templates', { method: 'POST', body: JSON.stringify(payload) });
  if (!r.ok) {
    const reden = String(r.json?.error?.message || r.json?.meta?.developer_message || r.tekst || '').slice(0, 300);
    log.push(`indienen ${rij.name} mislukt: HTTP ${r.status} ${reden}`);
    try {
      await db.from('agent_audit_log').insert({
        agent_name: 'dunning-duwtje', action: 'whatsapp_meta_template.submit_360',
        payload: { name: rij.name, http_status: r.status }, result: {}, status: 'error',
        error_message: reden, triggered_by: 'cron',
      });
    } catch (_) { /* audit is best effort */ }
    return { status: rij.status, rij, fout: 'indienen mislukt: ' + reden };
  }
  const status = mapStatus(r.json?.status) || 'SUBMITTED';
  const upd = { status, submitted_at: nu, last_synced_at: nu, updated_at: nu, rejection_reason: null };
  if (meta_param_mapping) upd.meta_param_mapping = meta_param_mapping;
  if (r.json?.id) upd.meta_template_id = String(r.json.id);
  if (status === 'APPROVED') upd.approved_at = nu;
  await db.from('whatsapp_meta_templates').update(upd).eq('id', rij.id);
  try {
    await db.from('agent_audit_log').insert({
      agent_name: 'dunning-duwtje', action: 'whatsapp_meta_template.submit_360',
      payload: { name: rij.name, meta_template_id: upd.meta_template_id || null, status }, result: {},
      status: 'success', triggered_by: 'cron',
    });
  } catch (_) { /* audit is best effort */ }
  log.push(`template ${rij.name} ingediend bij 360dialog → ${status}`);
  return { status, rij: { ...rij, ...upd } };
}

// ── 2. Selectie ──────────────────────────────────────────────────────────────

async function laadOpenFacturen(db) {
  const uit = [];
  for (let from = 0; from < 50 * PAGE; from += PAGE) {
    const { data, error } = await db
      .from('invoices')
      .select('id, customer_id, tl_subscription_id, amount_total, amount_paid, credited_amount, due_date, issue_date, status, invoice_number, is_test, payment_url, customers!inner(id, first_name, last_name, company_name, is_company, email, phone, archived_at, anonymized_at, is_test)')
      .in('status', OPEN_INVOICE_STATUSES)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error('facturen: ' + error.message);
    uit.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return uit;
}

/** customer_id → reden. Gooit bij een leesfout (fail-closed). */
async function laadKlantUitsluiting(db, klantIds) {
  const reden = new Map();
  const zet = (id, r) => { if (id && !reden.has(id)) reden.set(id, r); };
  if (!klantIds.length) return reden;

  for (const deel of brokken(klantIds)) {
    const { data: runs, error } = await db.from('dunning_workflow_runs')
      .select('customer_id, status').in('customer_id', deel).in('status', ['active', 'paused']);
    if (error) throw new Error('runs: ' + error.message);
    for (const r of runs || []) zet(r.customer_id, r.status === 'paused' ? 'aanmaanrun_gepauzeerd' : 'lopende_aanmaanrun');

    const { data: afspr, error: aErr } = await db.from('payment_arrangements')
      .select('customer_id, status').in('customer_id', deel)
      .in('status', ['VOORGESTELD', 'ACTIEF', 'voorgesteld', 'actief']);
    if (aErr) throw new Error('betaalafspraken: ' + aErr.message);
    for (const a of afspr || []) zet(a.customer_id, 'betaalafspraak');
  }

  const uitsl = await laadIncassoUitsluiting(db, { customerIds: klantIds });
  if (!uitsl.ok) throw new Error('incasso-status niet leesbaar');
  for (const id of uitsl.klanten || []) zet(id, 'incasso');

  // On hold (LMS-stilte, incl. menselijke holds). Bron onleesbaar → wie een
  // LMS-koppeling heeft, wordt overgeslagen (stilteBlokkade doet dat).
  const stilte = await haalStilteStand();
  for (const id of klantIds) if (stilteBlokkade(stilte, id)) zet(id, 'on_hold');

  const iris = await haalIrisPauzeStand({ db });
  for (const id of klantIds) if (irisPauzeBlokkade(iris, id)) zet(id, 'iris_belofte');

  const acties = await loadOpenActionsByCustomer(klantIds, db);
  for (const id of klantIds) if (hasOpenBlockingAction(acties.get(id) || [])) zet(id, 'open_actie');

  // Gepauzeerd gesprek (Joost-pauze op een gesprek van deze klant).
  const nuIso = new Date().toISOString();
  for (const deel of brokken(klantIds)) {
    const { data: convs, error: cErr } = await db.from('whatsapp_conversations')
      .select('id, customer_id').in('customer_id', deel);
    if (cErr) throw new Error('gesprekken: ' + cErr.message);
    const klantVanConv = new Map((convs || []).map((c) => [c.id, c.customer_id]));
    for (const cdeel of brokken(Array.from(klantVanConv.keys()))) {
      const { data: st, error: sErr } = await db.from('joost_conversation_state')
        .select('conversation_id, autonomy_paused_reason, autonomy_paused_until')
        .in('conversation_id', cdeel).not('autonomy_paused_reason', 'is', null);
      if (sErr) throw new Error('gesprek-pauze: ' + sErr.message);
      for (const s of st || []) {
        if (s.autonomy_paused_until && s.autonomy_paused_until < nuIso) continue;
        zet(klantVanConv.get(s.conversation_id), 'gesprek_gepauzeerd');
      }
    }
  }
  return reden;
}

/** invoice_ids die niet (meer) in aanmerking komen: verstuurd/geclaimd/overgeslagen of te vaak mislukt. */
async function laadAlGeduwd(db, invoiceIds) {
  const set = new Set();
  for (const deel of brokken(invoiceIds)) {
    const { data, error } = await db.from('dunning_duwtjes').select('invoice_id, status, pogingen').in('invoice_id', deel);
    if (error) {
      const e = new Error('dunning_duwtjes: ' + error.message);
      e.code = error.code;
      throw e;
    }
    for (const r of data || []) {
      if (r.status === 'mislukt' && (Number(r.pogingen) || 0) < MAX_POGINGEN) continue;
      set.add(r.invoice_id);
    }
  }
  return set;
}

/** Klanten die vandaag (Amsterdam) al een uitgaande WhatsApp van ons kregen — elke stroom. */
async function laadVandaagAlBericht(db, klantIds, dagStartIso) {
  const set = new Set();
  for (const deel of brokken(klantIds)) {
    const { data: convs, error } = await db.from('whatsapp_conversations').select('id, customer_id').in('customer_id', deel);
    if (error) throw new Error('gesprekken: ' + error.message);
    const klantVanConv = new Map((convs || []).map((c) => [c.id, c.customer_id]));
    for (const cdeel of brokken(Array.from(klantVanConv.keys()))) {
      const { data: msgs, error: mErr } = await db.from('whatsapp_messages')
        .select('conversation_id').in('conversation_id', cdeel).eq('direction', 'out').gte('sent_at', dagStartIso);
      if (mErr) throw new Error('berichten: ' + mErr.message);
      for (const m of msgs || []) set.add(klantVanConv.get(m.conversation_id));
    }
  }
  return set;
}

// ── 3. Eén ronde ─────────────────────────────────────────────────────────────

export async function runDuwtje({ db = defaultDb, forceerDryRun = false, nu = new Date(), slaap, klok = () => Date.now() } = {}) {
  const startOp = klok();
  const log = [];
  const uit = { modus: 'dry_run', template: null, kandidaten: [], wachtrij: 0, overgeslagen: {}, verstuurd: [], mislukt: [], uitgesteld: [], log };

  const { bestaat, inst } = await leesInstellingen(db);
  uit.instellingen = { ...inst, bestaat };

  const tpl = await templateBijwerken(db, inst, log).catch((e) => ({ status: null, fout: e?.message || String(e) }));
  uit.template = { naam: inst.template_naam, status: tpl.status, fout: tpl.fout || null };

  const vandaagIso = todayIsoInTz(nu);
  const dagStartIso = zonedDayStartIso(vandaagIso);

  const ruw = await laadOpenFacturen(db);
  const klantIdsAll = Array.from(new Set(ruw.map((f) => f.customer_id).filter(Boolean)));
  const incassoUitsl = await laadIncassoUitsluiting(db, { customerIds: klantIdsAll });
  const gefilterd = filterIncassoTermijnfacturen(ruw, incassoUitsl);
  const facturen = gefilterd.over || [];
  if (gefilterd.uitgesloten) uit.overgeslagen.incasso = gefilterd.uitgesloten;

  // Enkel klanten met minstens één nog-niet-vervallen open factuur doen mee
  // in de (duurdere) uitsluitingen.
  const kansKlanten = Array.from(new Set(facturen
    .filter((f) => f.due_date && String(f.due_date).slice(0, 10) >= vandaagIso)
    .map((f) => f.customer_id)));
  const kansSet = new Set(kansKlanten);
  const kansFacturen = facturen.filter((f) => kansSet.has(f.customer_id));

  let klantUitsluiting; let alGeduwd; let vandaagAlBericht;
  let blokkade = incassoUitsl.ok ? null : 'incasso-status niet leesbaar';
  try { klantUitsluiting = await laadKlantUitsluiting(db, kansKlanten); }
  catch (e) { blokkade = 'uitsluitingen niet leesbaar: ' + (e?.message || e); klantUitsluiting = new Map(); }
  try { alGeduwd = await laadAlGeduwd(db, kansFacturen.map((f) => f.id)); }
  catch (e) {
    blokkade = blokkade || (e.code === '42P01' ? 'tabel dunning_duwtjes ontbreekt (migratie nog niet gedraaid)' : 'al-geduwd niet leesbaar: ' + e.message);
    alGeduwd = new Set();
  }
  try { vandaagAlBericht = await laadVandaagAlBericht(db, kansKlanten, dagStartIso); }
  catch (e) { blokkade = blokkade || 'vandaag-al-bericht niet leesbaar: ' + (e?.message || e); vandaagAlBericht = new Set(); }

  const sel = selecteerKandidaten({
    facturen: kansFacturen, vandaagIso, naDagen: inst.na_dagen, klantUitsluiting, alGeduwd,
    vandaagAlBericht, max: inst.max_per_tick,
  });
  uit.kandidaten = sel.kandidaten.map(kandidaatRegel);
  uit.wachtrij = sel.wachtrij.length;
  uit.wachtrij_lijst = sel.wachtrij.map(kandidaatRegel);
  for (const [k, v] of Object.entries(sel.overgeslagen)) uit.overgeslagen[k] = (uit.overgeslagen[k] || 0) + v;
  uit.uitgesloten_klanten = Array.from(klantUitsluiting.entries()).map(([customer_id, reden]) => ({ customer_id, reden }));

  // Mag er verstuurd worden?
  const officeCfg = await readOfficeHoursSetting(db);
  const redenNiet = forceerDryRun ? 'dry-run gevraagd'
    : !bestaat ? 'instelling dunning_duwtje ontbreekt'
    : !inst.aan ? 'duwtje staat uit (instelling aan=false)'
    : tpl.status !== 'APPROVED' ? `template niet goedgekeurd (${tpl.status || 'onbekend'})`
    : blokkade ? blokkade
    : !isWithinOfficeHours(nu, officeCfg) ? 'buiten kantooruren'
    : null;
  uit.niet_verzonden_omdat = redenNiet;

  if (!redenNiet && sel.kandidaten.length) {
    uit.modus = 'live';
    let templateId = inst.dunning_template_id;
    if (!templateId) {
      const { data: dt } = await db.from('dunning_templates').select('id')
        .eq('meta_template_name', inst.template_naam).eq('kind', 'whatsapp').eq('is_active', true).limit(1).maybeSingle();
      templateId = dt?.id || null;
    }
    if (!templateId) {
      uit.niet_verzonden_omdat = 'geen dunning_templates-rij voor ' + inst.template_naam;
    } else {
      const { executeWhatsappStep } = await import('./dunning-step-executors.js');
      // Zelfde rem als de motor: pauze tussen twee WhatsApps van het
      // klantnummer, bij een 429 wachten + één herkansing (maakWaRem).
      const tick = await readMaxSendsPerTickSetting(db);
      const waRem = maakWaRem({ pauzeMs: tick.wa_pauze_ms, ...(slaap ? { slaap } : {}), klok });
      for (const inv of sel.kandidaten) {
        if (klok() - startOp + waRem.wachttijd() + WA_WACHT_NA_429_MS > BUDGET_MS) {
          log.push('tijdsbudget van de ronde op — de rest volgt de volgende ronde');
          break;
        }
        const r = await verstuurEen(db, { inv, templateId, templateNaam: inst.template_naam, vandaagIso, executeWhatsappStep, waRem });
        if (r.status === 'verstuurd') uit.verstuurd.push({ ...kandidaatRegel(inv), wamid: r.wamid || null });
        else if (r.status === 'uitgesteld') uit.uitgesteld.push({ ...kandidaatRegel(inv), reden: r.reden });
        else uit.mislukt.push({ ...kandidaatRegel(inv), status: r.status, reden: r.reden });
        if (r.rateLimit) { log.push('429 van het klantnummer, ook na herkansing — rest van deze ronde gestopt'); break; }
      }
      uit.wa_rem = waRem.stand();
    }
  }

  // Spoor van elke ronde (ook dry-run) — de lijst is daarmee vooraf te controleren.
  try {
    await db.from('dunning_log').insert({
      run_id: null, step_id: null, event_type: 'duwtje_ronde',
      payload: {
        modus: uit.modus, niet_verzonden_omdat: uit.niet_verzonden_omdat, template: uit.template,
        kandidaten: uit.kandidaten, wachtrij: uit.wachtrij, wachtrij_lijst: uit.wachtrij_lijst,
        overgeslagen: uit.overgeslagen,
        verstuurd: uit.verstuurd, mislukt: uit.mislukt, uitgesteld: uit.uitgesteld, wa_rem: uit.wa_rem || null, log,
      },
    });
  } catch (e) { console.warn('[dunning-duwtje] rondelog mislukt:', e?.message || e); }
  return uit;
}

async function verstuurEen(db, { inv, templateId, templateNaam, vandaagIso, executeWhatsappStep, waRem = null }) {
  // Claim: nieuwe rij, of een eerder mislukte opnieuw opnemen (voorwaardelijk).
  const nu = new Date().toISOString();
  let pogingen = 1;
  const { error: insErr } = await db.from('dunning_duwtjes').insert({
    invoice_id: inv.id, customer_id: inv.customer_id, status: 'geclaimd', pogingen: 1,
    geclaimd_op: nu, meta_template_name: templateNaam,
  });
  if (insErr) {
    if (insErr.code !== '23505') return { status: 'mislukt', reden: 'claim: ' + insErr.message };
    const { data: bestaand } = await db.from('dunning_duwtjes').select('status, pogingen').eq('invoice_id', inv.id).maybeSingle();
    if (!bestaand || bestaand.status !== 'mislukt' || (Number(bestaand.pogingen) || 0) >= MAX_POGINGEN) {
      return { status: 'overgeslagen', reden: 'al geclaimd' };
    }
    pogingen = (Number(bestaand.pogingen) || 0) + 1;
    const { data: her, error: herErr } = await db.from('dunning_duwtjes')
      .update({ status: 'geclaimd', pogingen, geclaimd_op: nu, fout: null, updated_at: nu })
      .eq('invoice_id', inv.id).eq('status', 'mislukt').eq('pogingen', bestaand.pogingen).select('invoice_id');
    if (herErr || !her?.length) return { status: 'overgeslagen', reden: 'al geclaimd' };
  }

  const zet = async (patch) => {
    const { error } = await db.from('dunning_duwtjes').update({ ...patch, updated_at: new Date().toISOString() }).eq('invoice_id', inv.id);
    if (error) console.error('[dunning-duwtje] status bijwerken mislukt:', inv.id, error.message);
  };

  // Factuur vers herlezen: intussen betaald, gecrediteerd of vervallen → niet sturen.
  const { data: vers, error: vErr } = await db.from('invoices')
    .select('id, customer_id, amount_total, amount_paid, credited_amount, due_date, issue_date, status, invoice_number, payment_url, is_test')
    .eq('id', inv.id).maybeSingle();
  if (vErr || !vers) { await zet({ status: 'mislukt', fout: 'factuur niet herleesbaar' }); return { status: 'mislukt', reden: 'factuur niet herleesbaar' }; }
  const due = vers.due_date ? String(vers.due_date).slice(0, 10) : null;
  const reden = !OPEN_INVOICE_STATUSES.includes(vers.status) ? 'niet_meer_open'
    : Number(vers.credited_amount) > 0 ? 'gecrediteerd'
    : !(openAmount(vers) > 0.005) ? 'betaald'
    : (!due || due < vandaagIso) ? 'vervallen'
    : vers.is_test ? 'testklant' : null;
  if (reden) { await zet({ status: 'overgeslagen', fout: reden }); return { status: 'overgeslagen', reden }; }

  let res;
  try {
    const stuur = () => executeWhatsappStep({
      supabaseAdmin: db,
      run: { id: null, customer_id: inv.customer_id },
      step: { id: null, step_type: 'whatsapp', config: { template_id: templateId } },
      customer: inv.customers || { id: inv.customer_id },
      openInvoices: [vers],
    });
    res = waRem ? await waRem.verstuur(stuur) : await stuur();
  } catch (e) {
    await zet({ status: 'mislukt', fout: 'executor: ' + (e?.message || e) });
    return { status: 'mislukt', reden: 'executor: ' + (e?.message || e) };
  }

  const p = res?.log_payload || {};
  const dryRun = p.dry_run === true || String(p.meta_wamid || '').startsWith('dry-run');
  if (res?.status === 'ok' && res.log_event === 'whatsapp_sent' && !dryRun) {
    await zet({
      status: 'verstuurd', verstuurd_op: new Date().toISOString(), wamid: p.meta_wamid || null,
      message_id: p.message_id || null, conversation_id: p.conversation_id || null, fout: null,
    });
    try {
      await db.from('dunning_log').insert({
        run_id: null, step_id: null, event_type: 'duwtje_sent',
        payload: { customer_id: inv.customer_id, invoice_id: inv.id, invoice_number: vers.invoice_number, ...p },
      });
    } catch (_) { /* spoor is best effort; de duwtjes-rij is leidend */ }
    return { status: 'verstuurd', wamid: p.meta_wamid || null };
  }
  if (dryRun) {
    await zet({ status: 'mislukt', fout: 'dry-run van de WhatsApp-executor staat aan' });
    return { status: 'mislukt', reden: 'dry-run actief' };
  }
  const fout = `${res?.log_event || 'onbekend'}${p.meta_code ? ':' + p.meta_code : ''} ${p.reason || p.error || ''}`.trim().slice(0, 500);
  if (res?.status === 'skipped') {
    await zet({ status: 'overgeslagen', fout });
    return { status: 'overgeslagen', reden: fout };
  }
  // 429 = afremmen, geen fout van de klant: de poging telt niet mee (pogingen
  // terug), zodat de factuur gewoon in een volgende ronde opnieuw aan de beurt is.
  if (res?.afgeremd === true || isRateLimitFout(res)) {
    await zet({ status: 'mislukt', pogingen: pogingen - 1, fout: 'uitgesteld (429): ' + fout });
    return { status: 'uitgesteld', reden: fout, rateLimit: true };
  }
  await zet({ status: 'mislukt', fout });
  return { status: 'mislukt', reden: fout, rateLimit: false };
}

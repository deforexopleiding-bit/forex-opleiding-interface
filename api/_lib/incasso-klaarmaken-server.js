// api/_lib/incasso-klaarmaken-server.js
//
// IO voor "Maak klaar voor incasso" (regels: incasso-klaarmaken.js). Ingang:
// api/lms-incasso.js, acties klaar_plan / klaar_stap / klaar_dossier.
//
//   maakPlan(deps, { customerId, ... })   → alleen lezen
//   voerStapUit(deps, { stap, ... })      → één stap, hervatbaar: elke aanroep
//       maakt het plan opnieuw uit de databank en doet enkel wat nog moet. De
//       browser roept aan tot `nog` 0 is (korte aanroepen, geen time-out).
//
// VOLGORDE afgedwongen: abonnementen → crediteren → factuur. De factuur is een
// CONCEPT in Teamleader; boeken en versturen doet Maxim in het CRM. Er vertrekt
// nooit een mail. Een abonnement van soort incasso_regeling wordt nooit gestopt.
//
// GEEN DUBBELE FACTUUR: vóór de aanmaak claimt de stap het traject
// (checklist.restfactuur_claim, voorwaardelijk op bijgewerkt_op). Lukt de claim
// niet, dan is er een tweede klik bezig → 409. Is de uitkomst onbekend (Teamleader
// onbereikbaar), dan blijft de claim staan tot iemand het nakeek.

import { bouwPlan, bundelFactuur, factuurRegels, teStoppenAbonnementen } from './incasso-klaarmaken.js';
import { isMinderjarig, logRegel, vandaagBrussel } from './incasso-traject.js';

const TIJD_MS = 14_000;
const CLAIM_MINUTEN = 15;
export const STAPPEN = ['abonnementen', 'crediteren', 'factuur'];
export const CREDIT_REDEN = 'Dossier overgedragen aan incassobureau. Volledig resterend saldo wordt gevorderd via een nieuwe factuur.';

const fout = (status, code, message, extra = {}) => ({ status, body: { ok: false, code, message, ...extra } });
const goed = (message, data) => ({ status: 200, body: { ok: true, code: 'ok', message, data } });

async function alle(q, wat) {
  const { data, error } = await q;
  if (error) throw new Error(`${wat}: ${error.message}`);
  return data || [];
}

/** Alle gegevens van één klant die het plan nodig heeft. */
export async function laadKlantVoorPlan(crm, customerId) {
  const { data: klant, error } = await crm.from('customers').select('*').eq('id', customerId).maybeSingle();
  if (error) throw new Error('klant: ' + error.message);
  if (!klant) return null;
  const [deals, facturen] = await Promise.all([
    alle(crm.from('deals').select('*').eq('customer_id', customerId), 'deals'),
    alle(crm.from('invoices').select('*').eq('customer_id', customerId), 'facturen'),
  ]);
  const dealIds = deals.map((d) => d.id);
  const [regels, subs] = dealIds.length
    ? await Promise.all([
      alle(crm.from('deal_line_items').select('*').in('deal_id', dealIds), 'offerteregels'),
      alle(crm.from('subscriptions').select('*').in('deal_id', dealIds), 'abonnementen'),
    ])
    : [[], []];
  const regelsPerDeal = new Map();
  for (const r of regels) { if (!regelsPerDeal.has(r.deal_id)) regelsPerDeal.set(r.deal_id, []); regelsPerDeal.get(r.deal_id).push(r); }
  return { klant, deals, facturen, regelsPerDeal, subs };
}

/** Mails en WhatsApps VAN de klant (voor de bezwaren). Mislukt lezen = een waarschuwing, nooit stil. */
export async function laadBerichten(crm, klant) {
  const uit = { berichten: [], mailTot: null, gelezen: true };
  try {
    const mail = String(klant.email || '').trim().toLowerCase();
    const rijen = new Map();
    const kolommen = 'id, from_address, subject, date_received, body_text, snippet';
    for (const q of [
      crm.from('email_messages').select(kolommen).eq('customer_id', klant.id).order('date_received', { ascending: false }).limit(200),
      ...(mail ? [crm.from('email_messages').select(kolommen).ilike('from_address', mail).order('date_received', { ascending: false }).limit(200)] : []),
    ]) for (const m of await alle(q, 'mails')) rijen.set(m.id, m);
    for (const m of rijen.values()) {
      //  Enkel wat van de klant zelf komt: nooit onze eigen aanmaning.
      if (/@deforexopleiding\.nl$|teamleader/i.test(String(m.from_address || ''))) continue;
      uit.berichten.push({ op: m.date_received, tekst: m.body_text || m.snippet, onderwerp: m.subject, kanaal: 'mail' });
    }
    const [laatste] = await alle(crm.from('email_messages').select('date_received').eq('mailbox', 'administratie').order('date_received', { ascending: false }).limit(1), 'laatste mail');
    uit.mailTot = laatste?.date_received || null;
    const gesprekken = await alle(crm.from('whatsapp_conversations').select('id').eq('customer_id', klant.id), 'gesprekken');
    if (gesprekken.length) {
      const wa = await alle(crm.from('whatsapp_messages').select('body, created_at, direction').in('conversation_id', gesprekken.map((g) => g.id))
        .in('direction', ['inbound', 'in']).order('created_at', { ascending: false }).limit(300), 'whatsapp');
      for (const w of wa) if (w.body) uit.berichten.push({ op: w.created_at, tekst: w.body, kanaal: 'WhatsApp' });
    }
  } catch (e) {
    console.error('[incasso-klaarmaken] berichten:', e?.message || e);
    uit.gelezen = false;
  }
  return uit;
}

/** Het plan. ctx = { customerId, fase, traject, statusReden, minderjarig, extraBetaald, nu } */
export async function maakPlan(deps, ctx) {
  const { crm } = deps;
  const vandaag = vandaagBrussel(ctx.nu || new Date());
  const d = await laadKlantVoorPlan(crm, ctx.customerId);
  if (!d) return null;
  const ghlGevraagd = !!d.klant.ghl_contact_id && !!deps.ghl;
  const [b, g] = await Promise.all([
    laadBerichten(crm, d.klant),
    ghlGevraagd ? deps.ghl(d.klant.ghl_contact_id).catch(() => null) : null,
  ]);
  const plan = bouwPlan({
    klant: d.klant, fase: ctx.fase, minderjarig: ctx.minderjarig || isMinderjarig(d.klant.date_of_birth, vandaag),
    deals: d.deals, regelsPerDeal: d.regelsPerDeal, facturen: d.facturen, subs: d.subs,
    checklist: ctx.traject?.checklist || {}, statusReden: ctx.statusReden,
    ghlBetaald: g?.ok ? g.bedrag : null, ghlGevraagd,
    extraBetaald: ctx.extraBetaald ?? ctx.traject?.checklist?.klaarmaken?.extra_betaald ?? 0,
    berichten: b.berichten, mailTot: b.mailTot, vandaag,
  });
  if (!b.gelezen) plan.waarschuwingen.push({ code: 'berichten', tekst: 'De mails en WhatsApps van de klant konden niet gelezen worden. Kijk zelf na of er bezwaar is.' });
  return { plan, data: d };
}

/** Stop één abonnement: Teamleader eerst, dan lokaal (zoals sales-subscription-delete). */
async function stopAbonnement(deps, sub, actorId) {
  if (sub.teamleader_subscription_id) await deps.tlStop(sub.teamleader_subscription_id);
  const { data, error } = await deps.crm.from('subscriptions').update({ status: 'cancelled' }).eq('id', sub.id).select('id');
  if (error || !data?.length) throw new Error(`Abonnement stopt in Teamleader, maar het CRM bewaarde het niet${error ? `: ${error.message}` : ''}.`);
  await audit(deps.crm, { user_id: actorId, action: 'subscription.cancelled', entity_type: 'subscription', entity_id: sub.id, before_json: { status: sub.status }, after_json: { status: 'cancelled', via: 'incasso-klaarmaken' }, reason_text: 'Gestopt bij klaarmaken voor incasso' });
}

async function audit(crm, rij) {
  try { await crm.from('audit_log').insert(rij); } catch (e) { console.error('[incasso-klaarmaken] audit:', e?.message || e); }
}

/** Checklist + logboek bewaren op een VERSE lezing (de stappen schrijven na elkaar). */
async function bewaarStap(crm, trajectId, wijzig, regel, extra = {}) {
  const { data: t, error } = await crm.from('incasso_trajecten').select('*').eq('id', trajectId).maybeSingle();
  if (error || !t) throw new Error('traject lezen: ' + (error?.message || 'weg'));
  const checklist = wijzig({ ...(t.checklist || {}) });
  const { error: e2 } = await crm.from('incasso_trajecten').update({
    ...extra, checklist, logboek: [...(Array.isArray(t.logboek) ? t.logboek : []), ...(regel ? [regel] : [])].slice(-200), bijgewerkt_op: new Date().toISOString(),
  }).eq('id', trajectId);
  if (e2) throw new Error('traject bewaren: ' + e2.message);
}

/**
 * Eén stap. ctx = { customerId, fase, traject, statusReden, minderjarig, stap,
 *   extraBetaald, bezwaarBekeken, door, actorId, nu }
 */
export async function voerStapUit(deps, ctx) {
  const { crm } = deps;
  const klok = deps.klok || Date.now;
  const start = klok();
  const nu = ctx.nu || new Date();
  const vandaag = vandaagBrussel(nu);
  if (!STAPPEN.includes(ctx.stap)) return fout(400, 'stap', 'Onbekende stap.');
  if (ctx.fase !== 'doorgezet' || !ctx.traject) return fout(409, 'fase', 'Zet de klant eerst op Doorgezet.');
  const t = ctx.traject;
  const uitPlan = await maakPlan(deps, ctx);
  if (!uitPlan) return fout(404, 'klant_onbekend', 'Klant niet gevonden.');
  const { plan, data } = uitPlan;
  if (!plan.mag) return fout(422, 'geblokkeerd', plan.blokkades.map((b) => b.tekst).join(' '), { data: { plan } });

  const bekeken = String(ctx.bezwaarBekeken || t.checklist?.klaarmaken?.bezwaar_bekeken || '').trim();
  if (plan.herroeping && bekeken.length < 10) {
    return fout(422, 'herroeping', `De klant herriep op ${plan.herroeping.op}, ${plan.herroeping.dagen} dagen na het tekenen. Schrijf eerst waarom dit toch naar incasso mag.`, { data: { plan } });
  }
  const regel = (tekst) => logRegel({ door: ctx.door, tekst, soort: 'klaarmaken', nu: new Date() });
  const bewaarInvoer = (c) => ({ ...c, klaarmaken: { ...(c.klaarmaken || {}), ...(plan.geld.extra_betaald ? { extra_betaald: plan.geld.extra_betaald } : {}), ...(plan.herroeping ? { bezwaar_bekeken: bekeken } : {}) } });

  if (ctx.stap === 'abonnementen') {
    const lijst = teStoppenAbonnementen(data.subs);
    let gedaan = 0;
    for (const s of lijst) {
      if (gedaan && klok() - start > TIJD_MS) break;
      try { await stopAbonnement(deps, s, ctx.actorId); gedaan += 1; } catch (e) {
        await bewaarStap(crm, t.id, bewaarInvoer, regel(`Abonnement stoppen mislukt: ${e.message}`));
        return fout(502, 'abonnement', `Abonnement niet gestopt: ${e.message}`, { data: { gedaan, nog: lijst.length - gedaan } });
      }
    }
    const nog = lijst.length - gedaan;
    const bureau = !t.bureau_id && plan.land && deps.bureauVoorLand ? await deps.bureauVoorLand(plan.land) : null;
    await bewaarStap(crm, t.id, (c) => {
      const n = bewaarInvoer(c);
      if (!nog) n.abonnement_gestopt = n.abonnement_gestopt || { op: vandaag, door: ctx.door, automatisch: true };
      if (bureau) n.bureau_gekozen = { op: vandaag, door: ctx.door, automatisch: true };
      return n;
    }, gedaan || !lijst.length ? regel(gedaan ? `${gedaan} abonnement(en) gestopt.` : 'Er liep geen abonnement meer.') : null, bureau ? { bureau_id: bureau } : {});
    return goed(nog ? 'Nog bezig.' : 'Abonnementen gestopt.', { stap: ctx.stap, gedaan, nog });
  }

  if (teStoppenAbonnementen(data.subs).length) return fout(409, 'volgorde', 'Stop eerst de abonnementen: anders komen er nieuwe facturen bij.');

  if (ctx.stap === 'crediteren') {
    let gedaan = 0; const nummers = [];
    for (const f of plan.crediteren) {
      if (gedaan && klok() - start > TIJD_MS) break;
      try {
        const u = await deps.crediteer(f.id, { description: CREDIT_REDEN, userId: ctx.actorId });
        gedaan += 1; nummers.push(f.nummer);
        await audit(crm, { user_id: ctx.actorId, action: 'invoice.credit', entity_type: 'invoice', entity_id: f.id, after_json: { tl_credit_note_id: u?.tl_credit_note_id || null, via: 'incasso-klaarmaken' }, reason_text: `Factuur ${f.nummer} gecrediteerd bij klaarmaken voor incasso` });
        //  De databank moet de creditnota kennen vóór de volgende ronde, anders
        //  zou een herhaling dezelfde factuur nog eens crediteren.
        const { data: na } = await crm.from('invoices').select('status, credited_amount, amount_total').eq('id', f.id).maybeSingle();
        if (na && String(na.status).toLowerCase() !== 'credited' && !(Number(na.credited_amount) >= Number(na.amount_total) - 0.01)) {
          await bewaarStap(crm, t.id, bewaarInvoer, regel(`Factuur ${f.nummer} gecrediteerd in Teamleader, nog niet zichtbaar in het CRM.`));
          return fout(502, 'sync', `Factuur ${f.nummer} is gecrediteerd in Teamleader, maar het CRM ziet dat nog niet. Wacht een paar minuten en open het venster opnieuw.`);
        }
      } catch (e) {
        await bewaarStap(crm, t.id, bewaarInvoer, regel(`Crediteren van ${f.nummer} mislukt: ${e.message}${nummers.length ? ` (wel gelukt: ${nummers.join(', ')})` : ''}`));
        return fout(502, 'crediteren', `Factuur ${f.nummer} niet gecrediteerd: ${e.message}`, { data: { gedaan, nog: plan.crediteren.length - gedaan } });
      }
    }
    const nog = plan.crediteren.length - gedaan;
    await bewaarStap(crm, t.id, (c) => {
      const n = bewaarInvoer(c);
      if (!nog) n.facturen_gekrediteerd = n.facturen_gekrediteerd || { op: vandaag, door: ctx.door, automatisch: true };
      return n;
    }, regel(gedaan ? `Gecrediteerd: ${nummers.join(', ')}.` : 'Er stond geen factuur open om te crediteren.'));
    return goed(nog ? 'Nog bezig.' : 'Open facturen gecrediteerd.', { stap: ctx.stap, gedaan, nog });
  }

  // ── De conceptfactuur ────────────────────────────────────────────────────
  if (plan.crediteren.length) return fout(409, 'volgorde', 'Crediteer eerst de open facturen.');
  if (plan.factuur?.soort === 'bestaand') {
    await bewaarStap(crm, t.id, (c) => ({ ...bewaarInvoer(c), restfactuur: c.restfactuur || { op: vandaag, door: ctx.door, automatisch: true, bestaand: true, invoice_id: bundelFactuur({ checklist: t.checklist || {}, statusReden: ctx.statusReden, facturen: data.facturen, rest: plan.geld.te_vorderen })?.id || null } }),
      regel(`Er is al één factuur voor het volledige bedrag: ${plan.factuur.nummer || 'concept'}.`));
    return goed('Er is al één factuur voor het volledige bedrag.', { stap: ctx.stap, gedaan: 0, nog: 0, factuur: plan.factuur });
  }
  if (plan.factuur?.soort !== 'nieuw') return goed('Maak de factuur zelf in het CRM.', { stap: ctx.stap, gedaan: 0, nog: 0, factuur: plan.factuur });

  const { data: vers } = await crm.from('incasso_trajecten').select('*').eq('id', t.id).maybeSingle();
  const claim = vers?.checklist?.restfactuur_claim;
  if (claim) {
    const oud = nu.getTime() - Date.parse(claim.op) > CLAIM_MINUTEN * 60_000;
    return fout(409, 'factuur_bezig', oud
      ? 'Een vorige poging om de factuur te maken gaf geen duidelijk antwoord. Kijk in het CRM of er al een concept staat; zo niet, maak de factuur daar en vink het hier af.'
      : 'De factuur wordt al gemaakt. Wacht even en open het venster opnieuw.');
  }
  const gelezen = vers?.bijgewerkt_op ?? null;
  const q = crm.from('incasso_trajecten').update({ checklist: { ...bewaarInvoer(vers?.checklist || {}), restfactuur_claim: { op: nu.toISOString(), door: ctx.door } }, bijgewerkt_op: new Date(nu.getTime() + 1).toISOString() }).eq('id', t.id);
  const { data: geclaimd, error: claimFout } = await (gelezen === null ? q.is('bijgewerkt_op', null) : q.eq('bijgewerkt_op', gelezen)).select('id');
  if (claimFout) throw new Error('claim: ' + claimFout.message);
  if (!geclaimd?.length) return fout(409, 'factuur_bezig', 'Iemand anders is met dit dossier bezig. Open het venster opnieuw.');

  const zonderClaim = (c) => { const n = { ...c }; delete n.restfactuur_claim; return n; };
  const bron = [...data.facturen].filter((f) => f.tl_department_id).sort((x, y) => String(y.issue_date || '').localeCompare(String(x.issue_date || '')))[0];
  const deal = data.deals.find((d) => d.tl_quotation_accepted_at || String(d.tl_quotation_status).toLowerCase() === 'accepted');
  const afdeling = bron?.tl_department_id || deal?.tl_department_id || null;
  if (!afdeling) {
    await bewaarStap(crm, t.id, zonderClaim, null);
    return fout(422, 'afdeling', 'Geen Teamleader-entiteit gevonden voor deze klant: maak de factuur in het CRM.');
  }
  let u;
  try {
    u = await deps.maakFactuur({ customer: data.klant, departmentId: afdeling, lines: factuurRegels(plan.geld.te_vorderen).regels, action: 'draft', opts: { language: 'nl', saleType: 'domestic', deal_id: deal?.id || null } });
  } catch (e) {
    //  Geweigerd vóór er iets bestond = claim los. Geen antwoord of geen id = onbekend: claim blijft.
    const zeker = ['validate', 'customer_link', 'customer_link_heal', 'draft'].includes(e.stage);
    await bewaarStap(crm, t.id, zeker ? zonderClaim : (c) => c, regel(`Conceptfactuur maken mislukt: ${e.message}`));
    return fout(502, 'factuur', zeker ? `De conceptfactuur is niet gemaakt: ${e.message}` : `Teamleader gaf geen duidelijk antwoord (${e.message}). Kijk eerst in het CRM of er een concept staat.`);
  }
  await bewaarStap(crm, t.id, (c) => ({ ...zonderClaim(c), restfactuur: { op: vandaag, door: ctx.door, automatisch: true, invoice_id: u.invoice_id || null, tl_invoice_id: u.tl_invoice_id, bedrag: plan.factuur.bedrag } }),
    regel(`Conceptfactuur gemaakt: € ${plan.factuur.bedrag.toFixed(2).replace('.', ',')}. Nog nakijken en boeken in het CRM.`));
  await audit(crm, { user_id: ctx.actorId, action: 'invoice.create', entity_type: 'invoice', entity_id: u.invoice_id || null, after_json: { tl_invoice_id: u.tl_invoice_id, action: 'draft', bedrag: plan.factuur.bedrag, via: 'incasso-klaarmaken' }, reason_text: 'Conceptfactuur restbedrag voor incasso' });
  return goed('De conceptfactuur staat klaar. Kijk ze na en boek ze in het CRM.', { stap: ctx.stap, gedaan: 1, nog: 0, factuur: { soort: 'nieuw', bedrag: plan.factuur.bedrag } });
}

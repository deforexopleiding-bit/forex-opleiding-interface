// api/leads-list.js
// GET → lijst leads met filters + zoek. Bron: view public.leads_overzicht.
// Permission: leads.view.
//
// Query-params (alle optioneel):
//   soort          herkomst, exacte match ('instagram' | 'facebook' | ...)
//   traject        traject-type, CASE-INSENSITIVE match ('7-daagse' | 'Membership' | ...)
//   kwalificatie   'toegang' | 'geen toegang' | 'geen'  ('geen' → leeg-filter)
//   bron           'website' | 'funnel' | 'meta' | 'handmatig'
//   status         'nieuw' | 'opgevolgd' | 'gewonnen' | 'verloren'
//   afspraak       'ja' (afspraak_op gezet) | 'nee' (leeg) — "Call gepland"-filter
//   q              zoek op naam OR email (ilike)
//   import_batch   1..99 — GHL-importbatch (2026-10-26). Leest dan uit de TABEL
//                  leads (de view kent de importkolommen niet); geeft per rij ook
//                  import_batch, ghl_tag, ghl_created, uitgenodigd_op.
//   uitgenodigd    'ja' | 'nee' — alleen samen met import_batch
//   limit          default 50, clamp [1..500]
//   offset         default 0
//
// Response:
//   { items: [...], total, has_more, limit, offset }
//
// Nieuwste bovenaan: order by aangemaakt desc.

import { createUserClient, supabaseAdmin } from './supabase.js';
import { requirePermission } from './_lib/requirePermission.js';
import { leadpotScope, scopeFilterEigenaar } from './_lib/leadpot-scope.js';
// BP2 v3 (2026-09-01): setter-scope hier VERWIJDERD — Romy doet nu álle
// gesprekken/contacten, dus ongefilterd zoals andere rollen. Scope blijft
// alleen op opstartsessies-list.
//
// Leadpot (2026-12-23): een mentor (ook mentor+sales) ziet alleen eigen leads.
// De view leads_overzicht heeft geen eigenaar_id-kolom, dus we halen eerst de
// eigen lead-ids uit de ruwe leads-tabel (eigenaar_id = uid) en filteren de view
// op .in('id', ...). Zo is geen wijziging aan de view nodig. Voor niet-mentoren
// (scopeEigenaarId = null) verandert er niets.

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });

  const supabase = createUserClient(req);
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Niet geauthenticeerd' });
  if (!(await requirePermission(req, 'leads.view'))) {
    return res.status(403).json({ error: 'Geen rechten (leads.view)' });
  }

  const q = req.query || {};
  const soort = q.soort ? String(q.soort).trim() : null;
  // traject-type staat sinds Feature 2 los van soort (= herkomst). CI-filter.
  const traject = q.traject ? String(q.traject).trim() : null;
  const kwal  = q.kwalificatie ? String(q.kwalificatie).trim() : null;
  const bron  = q.bron ? String(q.bron).trim() : null;
  const status = q.status ? String(q.status).trim() : null;
  // Call gepland: 'ja' → afspraak_op gezet, 'nee' → leeg. Anders geen filter.
  const afspraak = q.afspraak ? String(q.afspraak).trim() : null;
  const search = q.q ? String(q.q).trim() : null;
  const limit  = Math.max(1, Math.min(500, Number(q.limit)  || 50));
  const offset = Math.max(0, Number(q.offset) || 0);
  // v=fase3: warmte-score range voor leadsonderhoud-bulk segment-builder.
  // Additief: als niet gezet -> geen filter. Beide inclusive.
  const scoreMinRaw = q.score_min != null && q.score_min !== '' ? Number(q.score_min) : null;
  const scoreMaxRaw = q.score_max != null && q.score_max !== '' ? Number(q.score_max) : null;
  const scoreMin = Number.isFinite(scoreMinRaw) ? scoreMinRaw : null;
  const scoreMax = Number.isFinite(scoreMaxRaw) ? scoreMaxRaw : null;
  // Multi-traject via ?traject_in=slug1,slug2 (comma-separated). Werkt naast
  // de bestaande ?traject=<single>. Als beide gezet zijn wint traject_in.
  const trajectInRaw = q.traject_in ? String(q.traject_in).trim() : '';
  const trajectIn = trajectInRaw
    ? trajectInRaw.split(',').map(s => s.trim()).filter(Boolean)
    : [];
  // GHL-importbatch (+ uitgenodigd ja/nee).
  const importBatchRaw = Number(q.import_batch);
  const importBatch = Number.isInteger(importBatchRaw) && importBatchRaw >= 1 && importBatchRaw <= 99 ? importBatchRaw : null;
  const uitgenodigd = ['ja', 'nee'].includes(String(q.uitgenodigd || '')) ? String(q.uitgenodigd) : null;
  // Soft-delete: standaard alleen actieve leads; ?archief=1 toont het archief.
  const archief = q.archief === '1' || q.archief === 'true';

  // Mag deze gebruiker leads (de)archiveren? Bepaalt of de UI de knoppen toont
  // (de echte afdwinging zit server-side in leads-verwijder/-herstel).
  const canDelete = await requirePermission(req, 'leads.delete');

  // Leadpot-mentor: alleen eigen leads.
  const scopeEigenaarId = scopeFilterEigenaar(await leadpotScope(req));

  try {
    if (importBatch != null) {
      return res.status(200).json(await importBatchLijst({ importBatch, uitgenodigd, archief, search, status, limit, offset, canDelete, scopeEigenaarId }));
    }

    // Mentor-scope: eigen lead-ids uit de ruwe tabel (de view kent eigenaar_id
    // niet). Geen eigen leads -> meteen lege lijst.
    let eigenIds = null;
    if (scopeEigenaarId) {
      let iq = supabaseAdmin.from('leads').select('id').eq('eigenaar_id', scopeEigenaarId).limit(10000);
      iq = archief ? iq.not('verwijderd_op', 'is', null) : iq.is('verwijderd_op', null);
      const { data: idRows, error: idErr } = await iq;
      if (idErr) throw new Error('eigen leads: ' + idErr.message);
      eigenIds = (idRows || []).map((r) => r.id);
      if (eigenIds.length === 0) {
        return res.status(200).json({ items: [], total: 0, has_more: false, limit, offset, can_delete: canDelete, archief });
      }
    }

    let qy = supabaseAdmin
      .from('leads_overzicht')
      .select('id, naam, email, telefoon, soort, bron, traject, kwalificatie, score, drempel, status, aangemaakt, tag, afspraak_op', { count: 'exact' })
      .order('aangemaakt', { ascending: false })
      .range(offset, offset + limit - 1);
    if (eigenIds) qy = qy.in('id', eigenIds);

    // Actief vs. archief.
    qy = archief ? qy.not('verwijderd_op', 'is', null) : qy.is('verwijderd_op', null);

    if (soort)   qy = qy.eq('soort', soort);
    // Multi-traject wint van single-traject als beide gezet zijn.
    if (trajectIn.length) qy = qy.in('traject', trajectIn);
    // CASE-INSENSITIVE: trajectwaarden zijn gemengd ('Membership'). ilike zonder
    // %/_ = exacte, hoofdletter-ongevoelige match. Escape wildcards uit de input.
    else if (traject) qy = qy.ilike('traject', traject.replace(/[%_]/g, m => '\\' + m));
    // Warmte-score range.
    if (scoreMin != null) qy = qy.gte('score', scoreMin);
    if (scoreMax != null) qy = qy.lte('score', scoreMax);
    if (bron)   qy = qy.eq('bron',   bron);
    if (status) qy = qy.eq('status', status);
    // v=3 (2026-08-29) REVERT: leads_overzicht is een VIEW zonder 'afwijzer'-
    // kolom (dat veld leeft alleen op de raw leads-tabel binnen antwoorden-
    // jsonb). Filter op afwijzer breekt de view-query → 500. Post-filter
    // 'knock-out' + 'onder-drempel' moet in JS na een aparte fetch op leads,
    // niet hier in de view-query. Voorlopig accepteren we die filter-keys
    // stil als 'geen toegang' zodat de UI niet crasht; badge-onderscheid
    // gebeurt client-side + in detail-view (waar antwoorden beschikbaar zijn).
    if (kwal === 'geen') qy = qy.is('kwalificatie', null);
    else if (kwal === 'knock-out')     qy = qy.eq('kwalificatie', 'geen toegang');
    else if (kwal === 'onder-drempel') qy = qy.eq('kwalificatie', 'geen toegang');
    else if (kwal)                     qy = qy.eq('kwalificatie', kwal);
    if (afspraak === 'ja')      qy = qy.not('afspraak_op', 'is', null);
    else if (afspraak === 'nee') qy = qy.is('afspraak_op', null);
    if (search) {
      const like = `%${search.replace(/[%_]/g, m => '\\' + m)}%`;
      qy = qy.or(`naam.ilike.${like},email.ilike.${like}`);
    }

    const { data, error, count } = await qy;
    if (error) throw new Error('leads_overzicht: ' + error.message);
    const items = data || [];
    return res.status(200).json({
      items,
      total: count || items.length,
      has_more: (offset + items.length) < (count || 0),
      limit, offset,
      can_delete: canDelete,
      archief,
    });
  } catch (e) {
    console.error('[leads-list]', e.message);
    return res.status(500).json({ error: e.message });
  }
}

/**
 * Lijst van één GHL-importbatch, rechtstreeks uit de tabel leads (de view
 * leads_overzicht kent de importkolommen niet). Zelfde vorm als de gewone lijst,
 * plus de importvelden. Fout 42703 = migratie 2026-10-26-leads-ghl-import.sql niet gedraaid.
 */
async function importBatchLijst({ importBatch, uitgenodigd, archief, search, status, limit, offset, canDelete, scopeEigenaarId = null }) {
  let qy = supabaseAdmin
    .from('leads')
    .select('id, voornaam, achternaam, email, telefoon, soort, bron, traject, kwalificatie, score, drempel, status, aangemaakt, afspraak_op, import_batch, ghl_tag, ghl_created, uitgenodigd_op, uitgenodigd_campagne', { count: 'exact' })
    .eq('import_batch', importBatch)
    .order('aangemaakt', { ascending: false })
    .range(offset, offset + limit - 1);
  if (scopeEigenaarId) qy = qy.eq('eigenaar_id', scopeEigenaarId);
  qy = archief ? qy.not('verwijderd_op', 'is', null) : qy.is('verwijderd_op', null);
  if (uitgenodigd === 'ja') qy = qy.not('uitgenodigd_op', 'is', null);
  else if (uitgenodigd === 'nee') qy = qy.is('uitgenodigd_op', null);
  if (status) qy = qy.eq('status', status);
  if (search) {
    const like = `%${search.replace(/[%_]/g, m => '\\' + m)}%`;
    qy = qy.or(`voornaam.ilike.${like},achternaam.ilike.${like},email.ilike.${like}`);
  }
  const { data, error, count } = await qy;
  if (error) {
    if (['42703', 'PGRST204'].includes(String(error.code))) throw new Error('Importkolommen ontbreken: draai eerst 2026-10-26-leads-ghl-import.sql');
    throw new Error('leads (import): ' + error.message);
  }
  const items = (data || []).map((l) => ({
    ...l,
    naam: [l.voornaam, l.achternaam].filter(Boolean).join(' ') || null,
    tag: null,
  }));
  return { items, total: count || items.length, has_more: (offset + items.length) < (count || 0), limit, offset, can_delete: canDelete, archief, import_batch: importBatch };
}

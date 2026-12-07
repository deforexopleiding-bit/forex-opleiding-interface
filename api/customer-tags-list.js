// /api/customer-tags-list — overzicht van alle beschikbare klant-tags + telling.
//
// GET → { tags: [{ slug, label, color, display_order, count }, ...] }
//
// `count` is het aantal klanten met deze tag die ALS KLANT een e-mail hebben
// (customers.email IS NOT NULL AND <> ''). Dit matcht de verwachting in de
// Massabericht-dropdown: hoeveel klanten zou een filter op deze tag opleveren
// voor een mail-campagne. De uiteindelijke verzendcount kan iets lager zijn
// (plus dedup op e-mail + afmeldingen in planCampagne), dit getal is
// bedoeld als vooraf-inschatting.
//
// Auth: verifyAdmin(req) — consistent met customer-tag.js en de andere
// customer-endpoints (ADMIN_ROLES).

import { supabaseAdmin, verifyAdmin } from './supabase.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: `Method ${req.method} not allowed` });
  }

  const admin = await verifyAdmin(req);
  if (!admin) return res.status(403).json({ error: 'Toegang geweigerd. Admin-rol vereist.' });

  try {
    // 1) Alle tag-definitions (ook de nog-niet-gekoppelde — count=0).
    const { data: defs, error: defErr } = await supabaseAdmin
      .from('customer_tag_definitions')
      .select('slug, label, color, display_order')
      .order('display_order', { ascending: true })
      .order('label', { ascending: true });
    if (defErr) {
      console.error('[customer-tags-list] defs error:', defErr.message);
      return res.status(500).json({ error: defErr.message });
    }

    // 2) Alle (customer_id, tag_slug) rijen — join customer.email om leeg uit
    //    te filteren. Dedup op customer_id per tag (al via UNIQUE constraint,
    //    maar de inner-join kan alsnog meerdere rijen geven als customer twee
    //    keer gekoppeld zou zijn; we deduppen defensief in JS).
    const { data: links, error: linkErr } = await supabaseAdmin
      .from('customer_tags')
      .select('tag_slug, customers!inner(id, email, archived_at, anonymized_at)')
      .not('customers.email', 'is', null)
      .is('customers.archived_at', null)
      .is('customers.anonymized_at', null);
    if (linkErr) {
      console.error('[customer-tags-list] links error:', linkErr.message);
      return res.status(500).json({ error: linkErr.message });
    }

    // 3) Tel klanten per tag (dedup op customer_id, skip lege e-mails).
    const perTag = new Map();
    for (const row of links || []) {
      const email = String(row?.customers?.email || '').trim();
      if (!email) continue;
      const slug = row.tag_slug;
      const cid  = row?.customers?.id;
      if (!slug || !cid) continue;
      if (!perTag.has(slug)) perTag.set(slug, new Set());
      perTag.get(slug).add(cid);
    }

    const tags = (defs || []).map((d) => ({
      slug:          d.slug,
      label:         d.label,
      color:         d.color,
      display_order: d.display_order,
      count:         (perTag.get(d.slug) || new Set()).size,
    }));

    return res.status(200).json({ tags });
  } catch (err) {
    console.error('[customer-tags-list] handler error:', err);
    return res.status(500).json({ error: err.message || 'Interne serverfout' });
  }
}

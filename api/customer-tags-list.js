// /api/customer-tags-list — overzicht van alle beschikbare klant-tags + telling.
//
// GET → { tags: [{ slug, label, color, display_order, count }, ...] }
//
// `count` is het aantal LEADS dat je in Massabericht krijgt als je op deze
// tag filtert. Dat is géén simpele count van customer_tags: leads.customer_id
// is in praktijk leeg (bij alle 12.667 leads null), dus we matchen op
// lower(email) tussen de getagde klanten en de leads. Zo komt dit getal
// exact overeen met wat de preview in planCampagne/zoekSegment oplevert.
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

    // 2) Alle e-mailadressen die in leads voorkomen (lowercased set). Deze
    //    bepalen of een getagde klant in Massabericht kan worden geraakt —
    //    ongeacht of leads.customer_id gevuld is.
    const leadEmailSet = new Set();
    for (let van = 0; van < 100000; van += 1000) {
      const { data, error } = await supabaseAdmin
        .from('leads')
        .select('email')
        .not('email', 'is', null)
        .is('verwijderd_op', null)
        .range(van, van + 999);
      if (error) {
        console.error('[customer-tags-list] leads email fetch error:', error.message);
        return res.status(500).json({ error: error.message });
      }
      for (const r of data || []) {
        const e = String(r?.email || '').trim().toLowerCase();
        if (e) leadEmailSet.add(e);
      }
      if (!data || data.length < 1000) break;
    }

    // 3) Alle (tag_slug, customer.email) rijen — join customer.email om leeg
    //    uit te filteren, archived/anonymized overslaan.
    const { data: links, error: linkErr } = await supabaseAdmin
      .from('customer_tags')
      .select('tag_slug, customers!inner(email, archived_at, anonymized_at)')
      .not('customers.email', 'is', null)
      .is('customers.archived_at', null)
      .is('customers.anonymized_at', null);
    if (linkErr) {
      console.error('[customer-tags-list] links error:', linkErr.message);
      return res.status(500).json({ error: linkErr.message });
    }

    // 4) Tel per tag de unieke (lowercase) e-mailadressen die OOK in de
    //    leads-set zitten. Zo matcht het getal in de dropdown exact met de
    //    preview van het filter.
    const perTag = new Map();
    for (const row of links || []) {
      const email = String(row?.customers?.email || '').trim().toLowerCase();
      if (!email) continue;
      if (!leadEmailSet.has(email)) continue;
      const slug = row.tag_slug;
      if (!slug) continue;
      if (!perTag.has(slug)) perTag.set(slug, new Set());
      perTag.get(slug).add(email);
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

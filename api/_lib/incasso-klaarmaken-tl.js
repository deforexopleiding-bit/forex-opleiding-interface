// api/_lib/incasso-klaarmaken-tl.js — de echte Teamleader-kant van "Maak klaar
// voor incasso" (los, zodat de stappen zonder netwerk te toetsen zijn).
import { tlFetch } from './teamleader-token.js';
import { creditInvoiceCore } from './invoice-credit.js';
import { createTlInvoice } from './invoice-create-core.js';

export async function tlStop(tlSubscriptionId) {
  const r = await tlFetch('/subscriptions.deactivate', { method: 'POST', body: JSON.stringify({ id: tlSubscriptionId }) });
  if (!r.ok) throw new Error(`Teamleader HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
}

/** De PDF van een offerte of factuur uit Teamleader, als Buffer. Gooit bij een fout. */
export async function tlPdf(pad, id) {
  const r = await tlFetch(pad, { method: 'POST', body: JSON.stringify({ id, format: 'pdf' }) });
  if (!r.ok) throw new Error(`Teamleader HTTP ${r.status}`);
  const j = await r.json();
  const url = j?.data?.location || j?.location;
  if (!url) throw new Error('geen download-link');
  const f = await fetch(url);
  if (!f.ok) throw new Error(`download HTTP ${f.status}`);
  return Buffer.from(await f.arrayBuffer());
}

export const crediteer = creditInvoiceCore;
export const maakFactuur = createTlInvoice;

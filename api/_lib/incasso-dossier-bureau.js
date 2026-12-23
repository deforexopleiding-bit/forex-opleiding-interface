// api/_lib/incasso-dossier-bureau.js
//
// HET PDF-DOSSIER VOOR HET INCASSOBUREAU (Maxim, 22 dec 2026): één PDF met
//   1. een samenvatting: klantgegevens, vordering, betalingen, brieven,
//      het gebruik van het leerplatform en de bezwaren van de klant;
//   2. de getekende offerte (Teamleader);
//   3. de factuur (Teamleader);
//   4. de brieven die verstuurd zijn.
// Wat niet opgehaald kon worden staat in `ontbreekt` EN op de eerste pagina:
// een onvolledig dossier mag er nooit volledig uitzien.
//
// Bezwaren gaan altijd mee: het bureau moet weten dat er herroepen of betwist is.
// Interne notities van mentoren gaan nooit mee.

import PDFDocument from 'pdfkit';
import { PDFDocument as PdfLib } from 'pdf-lib';
import { sanitizeForPdf } from './incasso-pdf.js';
import { laadBerichten, laadKlantVoorPlan } from './incasso-klaarmaken-server.js';
import { bundelFactuur, isConceptFactuur, landVan, zoekBezwaren } from './incasso-klaarmaken.js';
import { openstaand } from './incasso-traject.js';
import { betaaldBedrag, openBedrag } from './factuur-betaald.js';

export const BUCKET = 'dunning-briefs';
const LINK_TTL = 600;
const eur = (n) => `EUR ${(Number(n) || 0).toFixed(2).replace('.', ',')}`;
const nl = (d) => { const s = d ? String(d).slice(0, 10) : ''; return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s.split('-').reverse().join('/') : '-'; };
const nlTijd = (d) => (d ? new Intl.DateTimeFormat('nl-BE', { timeZone: 'Europe/Brussels', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(d)) : '-');

/** Het gebruik van het LMS: logins, akkoord, lessen, sessies. Enkel feiten. */
export async function laadGebruik(lms, email) {
  if (!lms) return { gelezen: false };
  try {
    const { data: st, error } = await lms.from('hlms_student').select('id, auth_id, uitnodiging_verstuurd_op, start_datum').ilike('email', String(email || '').trim()).limit(2);
    if (error) throw error;
    if (!st || st.length !== 1) return { gelezen: true, account: false };
    const s = st[0];
    const lees = async (q) => { const { data, error: e } = await q; if (e) throw e; return data || []; };
    const [logins, akkoorden, sessies, lessen] = await Promise.all([
      lees(lms.from('hlms_login').select('begonnen_op, laatst_gezien_op, apparaat_omschrijving').eq('student_id', s.id).order('begonnen_op', { ascending: true }).limit(500)),
      lees(lms.from('hlms_akkoord').select('document, versie, akkoord_voorwaarden, afstand_bedenktijd, aangemaakt_op, ip').eq('student_id', s.id).order('aangemaakt_op', { ascending: true })),
      lees(lms.from('hlms_sessie').select('start_tijd, status, aanwezigheid').eq('student_id', s.id).order('start_tijd', { ascending: true })),
      s.auth_id ? lees(lms.from('hlms_les_voortgang').select('geopend_op, afgerond_op').eq('auth_id', s.auth_id)) : [],
    ]);
    return { gelezen: true, account: true, uitgenodigd: s.uitnodiging_verstuurd_op, logins, akkoorden, sessies, lessen_geopend: lessen.filter((l) => l.geopend_op || l.afgerond_op).length, lessen_afgerond: lessen.filter((l) => l.afgerond_op).length };
  } catch (e) {
    console.error('[incasso-dossier-bureau] LMS:', e?.message || e);
    return { gelezen: false };
  }
}

export function samenvattingPdf(c) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const stukken = [];
    doc.on('data', (x) => stukken.push(x)); doc.on('end', () => resolve(Buffer.concat(stukken))); doc.on('error', reject);
    const t = (s) => sanitizeForPdf(s) || '-';
    const kop = (s) => {
      if (doc.y > 700) doc.addPage();
      doc.moveDown(0.8).font('Helvetica-Bold').fontSize(12).fillColor('#0f2d3d').text(s, 50);
      doc.moveTo(50, doc.y + 2).lineTo(545, doc.y + 2).strokeColor('#cbd5e1').lineWidth(0.6).stroke(); doc.moveDown(0.5);
    };
    const rij = (l, v) => {
      if (doc.y > 750) doc.addPage();
      const y = doc.y;
      doc.font('Helvetica').fontSize(10).fillColor('#475569').text(l, 50, y, { width: 150 });
      const na = doc.y;
      doc.fillColor('#0f172a').text(t(v), 205, y, { width: 340 });
      doc.y = Math.max(na, doc.y) + 2; doc.x = 50;
    };
    const tekst = (s, kleur = '#0f172a') => { if (doc.y > 740) doc.addPage(); doc.font('Helvetica').fontSize(10).fillColor(kleur).text(t(s), 50, doc.y, { width: 495 }); doc.moveDown(0.2); };

    doc.font('Helvetica-Bold').fontSize(20).fillColor('#0f2d3d').text('Incassodossier', 50, 50);
    doc.font('Helvetica').fontSize(11).fillColor('#475569').text(`${t(c.naam)} - opgemaakt op ${nl(c.vandaag)}`);
    if (c.ontbreekt.length) { doc.moveDown(0.6); tekst(`Niet in dit dossier: ${c.ontbreekt.join('; ')}.`, '#b91c1c'); }

    kop('Opdrachtgever');
    rij('Naam', process.env.COMPANY_NAME || 'De Forex Opleiding NL B.V.');
    if (process.env.COMPANY_ADDRESS) rij('Adres', process.env.COMPANY_ADDRESS);
    if (process.env.COMPANY_KVK) rij('KvK', process.env.COMPANY_KVK);
    if (process.env.COMPANY_BTW) rij('Btw', process.env.COMPANY_BTW);
    rij('E-mail', 'administratie@deforexopleiding.nl');

    kop('Klant');
    const k = c.klant;
    rij('Naam', c.naam);
    if (k.is_company) { rij('Contactpersoon', [k.first_name, k.last_name].filter(Boolean).join(' ')); rij('Ondernemingsnummer', k.kvk_number || k.vat_number); }
    rij('Adres', [k.address_street, k.address_number].filter(Boolean).join(' '));
    rij('Postcode en plaats', [k.address_postal, k.address_city].filter(Boolean).join(' '));
    rij('Land', { NL: 'Nederland', BE: 'België' }[landVan(k)] || k.address_country);
    if (k.date_of_birth) rij('Geboortedatum', nl(k.date_of_birth));
    rij('Telefoon', k.phone); rij('E-mail', k.email);

    kop('Vordering');
    rij('Offerte', c.offerteNr || 'zie bijlage'); rij('Getekend op', nl(c.getekendOp));
    rij('Offertebedrag incl. btw', eur(c.geld.offerte)); rij('Reeds voldaan', eur(c.betaald));
    rij('Factuur', c.factuur ? `${isConceptFactuur(c.factuur) ? 'CONCEPT, nog niet geboekt' : c.factuur.invoice_number} van ${nl(c.factuur.issue_date)}` : 'nog niet gemaakt');
    rij('Te vorderen', eur(c.factuur ? openBedrag(c.factuur) : c.geld.openstaand));

    kop('Ontvangen betalingen');
    const bet = c.facturen.filter((f) => betaaldBedrag(f) > 0.005);
    if (!bet.length) tekst('Geen betaling op een factuur in ons systeem.');
    for (const f of bet) rij(`${f.invoice_number}`, `${eur(betaaldBedrag(f))}${f.paid_date ? ` op ${nl(f.paid_date)}` : ''}`);
    if (c.extraBetaald) rij('Andere betalingen', eur(c.extraBetaald));

    kop('Brieven');
    if (!c.brieven.length) tekst('Geen verstuurde brief geregistreerd.');
    for (const b of c.brieven) rij(nl(b.sent_at), /tussen/.test(b.template_code || '') ? 'Herinneringsbrief' : 'Pre-incassobrief');

    kop('Gebruik van het leerplatform');
    const g = c.gebruik;
    if (!g.gelezen) tekst('Kon niet gelezen worden.');
    else if (!g.account) tekst('Geen account gevonden op dit e-mailadres.');
    else {
      rij('Uitnodiging verstuurd', nl(g.uitgenodigd));
      rij('Aantal logins', g.logins.length ? `${g.logins.length}, van ${nlTijd(g.logins[0].begonnen_op)} tot ${nlTijd(g.logins[g.logins.length - 1].laatst_gezien_op || g.logins[g.logins.length - 1].begonnen_op)}` : 'Geen login geregistreerd');
      rij('Lessen geopend', `${g.lessen_geopend} (${g.lessen_afgerond} afgerond)`);
      const aanwezig = g.sessies.filter((s) => String(s.status || '').toLowerCase() === 'afgerond');
      rij('Begeleidingssessies', aanwezig.length ? aanwezig.map((s) => nl(s.start_tijd)).join(', ') : 'Geen gevolgde sessie geregistreerd');
      for (const a of g.akkoorden) {
        rij(`Akkoord ${a.document}`, `${nlTijd(a.aangemaakt_op)}, versie ${a.versie}${a.akkoord_voorwaarden ? ', voorwaarden aanvaard' : ''}${a.afstand_bedenktijd ? ', afstand van de bedenktijd aangevinkt' : ''}${a.ip ? `, IP ${a.ip}` : ''}`);
      }
      if (!g.akkoorden.length) tekst('Geen akkoord met de voorwaarden van het platform geregistreerd.');
      if (g.logins.length) { doc.moveDown(0.3); tekst(`Logins: ${g.logins.slice(0, 30).map((l) => nlTijd(l.begonnen_op)).join('; ')}${g.logins.length > 30 ? '; ...' : ''}`, '#475569'); }
    }

    kop('Bezwaren van de klant');
    if (!c.berichtenGelezen) tekst('De berichten konden niet gelezen worden.');
    if (c.herroeping) tekst(`Herroeping op ${nl(c.herroeping.op)} (${c.herroeping.kanaal}), ${c.herroeping.dagen} dagen na het tekenen: "${c.herroeping.fragment}"`);
    if (c.betwisting) tekst(`Betwisting op ${nl(c.betwisting.op)} (${c.betwisting.kanaal}): "${c.betwisting.fragment}"`);
    if (c.berichtenGelezen && !c.herroeping && !c.betwisting) tekst(`Geen bezwaar gevonden in de berichten in ons systeem (mailbox bijgewerkt tot ${nl(c.mailTot)}).`);
    doc.end();
  });
}

export async function maakBureauDossier(deps, { customerId, traject, statusReden, vandaag }) {
  const { crm, lms, tlPdf } = deps;
  const d = await laadKlantVoorPlan(crm, customerId);
  if (!d) return null;
  const k = d.klant;
  const naam = (k.is_company && k.company_name) || [k.first_name, k.last_name].filter(Boolean).join(' ') || k.email;
  const ghl = k.ghl_contact_id && deps.ghl ? await deps.ghl(k.ghl_contact_id).catch(() => null) : null;
  const geld = openstaand({ deals: d.deals, regelsPerDeal: d.regelsPerDeal, facturen: d.facturen, ghlBetaald: ghl?.ok ? ghl.bedrag : null });
  const extraBetaald = Number(traject?.checklist?.klaarmaken?.extra_betaald) || 0;
  const rest = geld.openstaand == null ? null : Math.max(0, Math.round((geld.openstaand - extraBetaald) * 100) / 100);
  const factuur = bundelFactuur({ checklist: traject?.checklist || {}, statusReden, facturen: d.facturen, rest });
  const deals = d.deals.filter((x) => !x.archived_at && x.tl_quotation_accepted_at || (!x.archived_at && String(x.tl_quotation_status).toLowerCase() === 'accepted'));
  const getekendOp = deals.map((x) => x.tl_quotation_signed_at || x.tl_quotation_accepted_at).filter(Boolean).sort().pop() || null;
  const [b, gebruik, br] = await Promise.all([
    laadBerichten(crm, k), laadGebruik(lms, k.email),
    crm.from('dunning_briefs').select('id, template_code, pdf_path, sent_at').eq('customer_id', customerId).not('sent_at', 'is', null).order('sent_at', { ascending: true }),
  ]);
  const brieven = br?.data || [];
  const ontbreekt = []; const bijlagen = [];
  const haal = async (wat, fn) => { try { bijlagen.push({ wat, pdf: await PdfLib.load(await fn(), { ignoreEncryption: true }) }); } catch (e) { console.error('[incasso-dossier-bureau]', wat, e?.message || e); ontbreekt.push(wat); } };
  if (!deals.length) ontbreekt.push('getekende offerte');
  for (const x of deals) {
    if (!x.tl_quotation_id) ontbreekt.push('getekende offerte'); else await haal('getekende offerte', () => tlPdf('/quotations.download', x.tl_quotation_id));
  }
  if (!factuur) ontbreekt.push('factuur'); else if (!factuur.tl_invoice_id) ontbreekt.push('factuur');
  else await haal(isConceptFactuur(factuur) ? 'factuur (nog concept)' : 'factuur', () => tlPdf('/invoices.download', factuur.tl_invoice_id));
  for (const x of brieven) {
    if (x.pdf_path) await haal(`brief van ${nl(x.sent_at)}`, async () => {
      const { data, error } = await crm.storage.from(BUCKET).download(x.pdf_path);
      if (error) throw error;
      return Buffer.from(await data.arrayBuffer());
    });
  }
  const { herroeping, betwisting } = zoekBezwaren(b.berichten, getekendOp);
  const offerteBetaald = Math.round(((geld.betaald_tl || 0) + (geld.betaald_ghl || 0) + extraBetaald) * 100) / 100;
  const kern = await samenvattingPdf({
    naam, klant: k, vandaag, ontbreekt: [...new Set(ontbreekt)], geld, betaald: offerteBetaald, extraBetaald, facturen: d.facturen.filter((f) => !f.is_test), factuur, brieven, gebruik,
    getekendOp, offerteNr: deals.map((x) => x.quote_reference).filter(Boolean).join(', ') || null, herroeping, betwisting, berichtenGelezen: b.gelezen, mailTot: b.mailTot,
  });
  const uit = await PdfLib.load(kern);
  for (const x of bijlagen) for (const p of await uit.copyPages(x.pdf, x.pdf.getPageIndices())) uit.addPage(p);
  const buffer = Buffer.from(await uit.save());
  const net = naam.normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || 'klant';
  const pad = `incasso-dossiers/${customerId}/${new Date().toISOString().replace(/[:.]/g, '-')}.pdf`;
  const opslag = crm.storage.from(BUCKET);
  const { error } = await opslag.upload(pad, buffer, { contentType: 'application/pdf', upsert: false });
  if (error) throw new Error('dossier bewaren: ' + error.message);
  const { data: link, error: e2 } = await opslag.createSignedUrl(pad, LINK_TTL, { download: `Incassodossier_${net}_${vandaag}.pdf` });
  if (e2 || !link?.signedUrl) throw new Error('link maken: ' + (e2?.message || 'leeg'));
  return { url: link.signedUrl, ontbreekt: [...new Set(ontbreekt)], concept: !!factuur && isConceptFactuur(factuur) };
}

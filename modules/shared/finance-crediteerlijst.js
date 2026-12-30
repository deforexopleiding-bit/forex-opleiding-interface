/* modules/shared/finance-crediteerlijst.js
 *
 * Wanbetalers › Crediteren › "Lijst crediteren" (30 dec 2026, kwartaaleinde Q4).
 *
 * Een vaste CSV met factuurnummers (factuurnummer, reden_code, reden,
 * open_incl_btw) crediteren: lijst laden → droogloop (kijkt live in Teamleader,
 * boekt niets) → batch voor batch, elke batch een eigen klik. Nooit vanzelf door
 * naar de volgende batch, en de eerste batch is altijd 1 factuur.
 *
 * De server beslist: /api/crediteer-ronde-preview (lijst → ids + wat afvalt) en
 * /api/crediteer-ronde-execute (alleen super_admin). Dit venster onthoudt niets
 * wat ertoe doet: laad je de lijst opnieuw, dan komt de stand weer van de server,
 * dus het verslag gaat niet verloren als het venster dichtgaat.
 *
 * Public API: window.FinanceCrediteerLijst.open().
 */
(function () {
  if (window.FinanceCrediteerLijst) return;

  const MAX_BATCH = 10;               // = MAX_FACTUREN_LIJST op de server
  const WOORD = 'CREDITEER';
  const WOORD_INCASSO = 'INCASSO';    // extra, alleen als er een incasso-uitzondering in de batch zit

  // ── Puur (ook gebruikt door de tests) ────────────────────────────────────
  function csvRijen(tekst) {
    const t = String(tekst || '').replace(/^\uFEFF/, '');
    const kop = t.split(/\r?\n/, 1)[0] || '';
    const sep = (kop.match(/;/g) || []).length > (kop.match(/,/g) || []).length ? ';' : ',';
    const rijen = [];
    let rij = [], veld = '', inQ = false;
    const veldKlaar = () => { rij.push(veld); veld = ''; };
    const rijKlaar = () => { veldKlaar(); if (rij.some((v) => v.trim())) rijen.push(rij); rij = []; };
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (inQ) { if (c === '"') { if (t[i + 1] === '"') { veld += '"'; i++; } else inQ = false; } else veld += c; }
      else if (c === '"') inQ = true;
      else if (c === sep) veldKlaar();
      else if (c === '\n') rijKlaar();
      else if (c !== '\r') veld += c;
    }
    if (veld || rij.length) rijKlaar();
    return rijen;
  }
  // '300.00', '7199,99' en '€ 7.199,99' → getal; leeg → null; onleesbaar → NaN.
  function bedragUit(s) {
    let t = String(s == null ? '' : s).replace(/[€\s]/g, '');
    if (!t) return null;
    if (/,\d{1,2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
    return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
  }
  /** @returns {{ regels: {factuurnummer,bedrag}[], reden_code, reden, totaal, fout: string|null }} */
  function leesLijst(tekst) {
    const fout = (m) => ({ regels: [], reden_code: null, reden: null, totaal: 0, fout: m });
    const rijen = csvRijen(tekst);
    if (rijen.length < 2) return fout('Het bestand is leeg');
    const kop = rijen[0].map((k) => k.trim().toLowerCase());
    const k = { nr: kop.indexOf('factuurnummer'), code: kop.indexOf('reden_code'), reden: kop.indexOf('reden'), open: kop.indexOf('open_incl_btw') };
    const mist = Object.entries({ factuurnummer: k.nr, reden_code: k.code, reden: k.reden, open_incl_btw: k.open }).filter(([, i]) => i < 0).map(([n]) => n);
    if (mist.length) return fout(`Kolom ontbreekt: ${mist.join(', ')}`);
    const regels = [];
    const gezien = new Set();
    const codes = new Set();
    const redenen = new Set();
    for (let i = 1; i < rijen.length; i++) {
      const v = (n) => String(rijen[i][n] ?? '').trim();
      const m = /^(\d{4})\s*\/\s*(\d+)$/.exec(v(k.nr));
      if (!m) return fout(`Regel ${i + 1}: '${v(k.nr)}' is geen factuurnummer`);
      const nr = `${m[1]} / ${m[2]}`;
      if (gezien.has(nr)) return fout(`Factuur ${nr} staat dubbel in de lijst`);
      gezien.add(nr);
      const bedrag = bedragUit(v(k.open));
      if (bedrag == null || !(bedrag > 0)) return fout(`Regel ${i + 1}: geen geldig bedrag bij ${nr}`);
      codes.add(v(k.code)); redenen.add(v(k.reden));
      regels.push({ factuurnummer: nr, bedrag });
    }
    if (codes.size !== 1 || redenen.size !== 1) return fout('De lijst bevat meer dan één reden. Maak per reden een eigen lijst.');
    const reden = [...redenen][0];
    if (reden.length < 5) return fout('De reden is leeg of te kort');
    return { regels, reden_code: [...codes][0], reden, totaal: Math.round(regels.reduce((s, r) => s + r.bedrag, 0) * 100) / 100, fout: null };
  }

  /** Volgende batch: de eerste `n` facturen die nog kunnen, gegroepeerd per klant. */
  function maakBatch(rijen, n) {
    const kies = rijen.slice(0, n);
    const per = new Map();
    for (const r of kies) (per.get(r.customer_id) || per.set(r.customer_id, []).get(r.customer_id)).push(r.invoice_id);
    return [...per].map(([customer_id, invoice_ids]) => ({ customer_id, invoice_ids }));
  }

  /** Gewone facturen eerst; een incasso-uitzondering zit nooit in dezelfde batch als een gewone. */
  function volgendeBatch(rijen, n) {
    const gewoon = rijen.filter((r) => !r.incasso);
    return (gewoon.length ? gewoon : rijen).slice(0, n);
  }

  const csvVeld = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t]/.test(s) && !/^-?\d/.test(s)) s = "'" + s;   // geen formule in Excel
    return /[";\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const eur = (n) => (n == null ? '' : Number(n).toFixed(2).replace('.', ','));
  // Puntkomma + komma-decimalen + BOM: opent in de Nederlandse Excel meteen goed.
  function maakVerslag(rijen) {
    const kop = ['factuurnummer', 'klant', 'gecrediteerd_incl_btw', 'gecrediteerd_excl_btw', 'creditnotanummer', 'datum', 'status', 'reden'];
    const regel = (r) => {
      const ja = r.uitkomst === 'gelukt';
      return [r.factuurnummer, r.klant, ja ? eur(r.bedrag_incl) : '', ja ? eur(r.bedrag_excl) : '', r.creditnotanummer, r.creditnota_datum, r.uitkomst, r.reden].map(csvVeld).join(';');
    };
    return '\uFEFF' + [kop.join(';'), ...rijen.map(regel)].join('\r\n') + '\r\n';
  }

  // Regel uit de preview → stand in dit venster.
  function naarRij(l, meeLetOp, meeIncasso) {
    const r = { ...l, uitkomst: null, droog: null };
    if (l.status === 'eerder_gecrediteerd') r.uitkomst = l.via_ronde ? 'gelukt' : 'overgeslagen';
    else if (l.status === 'valt_af') r.uitkomst = 'overgeslagen';
    else if (l.incasso && !meeIncasso) { r.uitkomst = 'overgeslagen'; r.reden = `niet meegenomen: ${l.incasso}`; r.wacht_op_keuze = true; }
    else if (l.let_op && !meeLetOp) { r.uitkomst = 'overgeslagen'; r.reden = `niet meegenomen: ${l.let_op}`; r.wacht_op_keuze = true; }
    return r;
  }
  // Uitkomst van de execute per factuur → stand in dit venster.
  const UITKOMST = { gecrediteerd: 'gelukt', overgeslagen: 'overgeslagen', geweigerd: 'overgeslagen', mislukt: 'mislukt', onzeker: 'ONZEKER' };
  function verwerkUitkomst(rij, inv) {
    if (inv.status === 'niet_uitgevoerd') return { ...rij, reden: null };       // blijft gewoon in de wachtrij
    if (!UITKOMST[inv.status]) return rij;
    return { ...rij, uitkomst: UITKOMST[inv.status], reden: inv.reden || null, creditnotanummer: inv.creditnotanummer || null,
      creditnota_datum: inv.creditnota_datum || null, bedrag_incl: inv.bedrag_incl ?? rij.bedrag_incl, bedrag_excl: inv.bedrag_excl ?? rij.bedrag_excl };
  }

  // Stand vernieuwen: wat de droogloop in Teamleader zag blijft staan. Was de
  // uitkomst mislukt of onzeker, dan moet de factuur eerst opnieuw gecontroleerd.
  function behoud(nieuw, oud) {
    if (nieuw.uitkomst || !oud) return nieuw;
    if (oud.tl_reden) return { ...nieuw, uitkomst: 'overgeslagen', reden: oud.tl_reden, tl_reden: oud.tl_reden };
    return { ...nieuw, droog: ['mislukt', 'ONZEKER'].includes(oud.uitkomst) ? null : oud.droog || null };
  }

  // ── Scherm ───────────────────────────────────────────────────────────────
  let S = null;
  const leeg = () => ({ bestand: null, lijst: null, fout: null, server: null, rijen: [], meeLetOp: false, meeIncasso: false, woordIncasso: '', bezig: null, melding: null, gedaan: 0, runId: null, stopDroog: false, woord: '', aantal: 1 });
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const euro = (n) => '€ ' + (Number(n) || 0).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const som = (rs) => rs.reduce((t, r) => t + (Number(r.bedrag_incl) || 0), 0);
  const wachtrij = () => S.rijen.filter((r) => !r.uitkomst);
  const klaarVoorLive = () => wachtrij().filter((r) => r.droog === 'ok');

  async function post(pad, body) {
    const opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const res = window.AgentShared && typeof window.AgentShared.apiFetch === 'function'
      ? await window.AgentShared.apiFetch(pad, opts) : await fetch(pad, { ...opts, credentials: 'same-origin' });
    const j = await res.json().catch(() => null);
    if (!res.ok || !j) { const e = new Error(j?.error || `HTTP ${res.status}`); e.geweigerd = !!j?.error; throw e; }
    return j;
  }

  async function haalStand() {
    const oud = new Map(S.rijen.map((r) => [r.factuurnummer, r]));
    const j = await post('/api/crediteer-ronde-preview', { mode: 'credit_only', only_overdue: true, lijst: S.lijst.regels });
    if (!Array.isArray(j.lijst) || j.lijst.length !== S.lijst.regels.length || !j.scope_check) throw new Error('De server verantwoordde niet elke factuur uit de lijst');
    S.server = j;
    S.rijen = j.lijst.map((l) => {
      const n = naarRij(l, S.meeLetOp, S.meeIncasso);
      const o = oud.get(l.factuurnummer);
      return behoud(n, o);
    });
  }
  async function vernieuw(melding) {
    S.bezig = 'Lijst controleren in het CRM…'; S.fout = null; teken();
    try { await haalStand(); S.melding = melding || null; } catch (e) { S.fout = e.message; }
    S.bezig = null; teken();
  }

  const basisBody = () => {
    const ids = S.rijen.filter((r) => r.invoice_id).map((r) => r.invoice_id);
    return { mode: 'credit_only', only_overdue: true, confirm: true, scope: { invoice_ids: ids, fingerprint: S.server.scope_check.fingerprint },
      reden_code: S.lijst.reden_code, reden: S.lijst.reden, verwachte_datum: S.server.vandaag,
      bedragen: Object.fromEntries(S.server.lijst.filter((l) => l.invoice_id).map((l) => [l.invoice_id, S.lijst.regels.find((r) => r.factuurnummer === l.factuurnummer).bedrag])),
      incasso_uitzondering: S.meeIncasso, run_id: S.runId };
  };
  const perFactuur = (j) => new Map((j.customers || []).flatMap((c) => {
    const uit = (c.invoices || []).map((i) => [i.invoice_id, i]);
    return uit;
  }));

  async function droogloop() {
    S.stopDroog = false; S.fout = null; S.melding = null;
    const te = wachtrij();
    let n = 0;
    try {
      for (let i = 0; i < te.length && !S.stopDroog; i += MAX_BATCH) {
        S.bezig = `Droogloop: ${n} van ${te.length} gecontroleerd in Teamleader. Er wordt niets geboekt.`; teken();
        const deel = te.slice(i, i + MAX_BATCH);
        const j = await post('/api/crediteer-ronde-execute', { ...basisBody(), droogloop: true, items: maakBatch(deel, MAX_BATCH) });
        if (j.dry_run !== true) throw new Error('De server bevestigde de droogloop niet');
        const uit = perFactuur(j);
        for (const r of deel) {
          const u = uit.get(r.invoice_id);
          if (u?.status === 'zou_crediteren') r.droog = 'ok';
          else if (u && ['overgeslagen', 'geweigerd'].includes(u.status)) { r.uitkomst = 'overgeslagen'; r.reden = r.tl_reden = u.reden; }
          else { r.droog = 'fout'; r.reden = u?.reden || 'geen antwoord'; }
          n++;
        }
      }
      const f = wachtrij().filter((r) => r.droog !== 'ok').length;
      S.melding = `Droogloop klaar: ${klaarVoorLive().length} facturen kunnen${f ? `, ${f} nog niet gecontroleerd (klik nog een keer op Droogloop)` : ''}. Er is niets geboekt.`;
    } catch (e) { S.fout = `Droogloop gestopt: ${e.message}. Er is niets geboekt.`; }
    S.bezig = null; teken();
  }

  async function crediteer() {
    if (S.bezig || !woordenGoed() || !magLive()) return;
    const deel = batchNu();
    const n = deel.length;
    if (!n) return;
    const incasso = deel.some((r) => r.incasso) ? { incasso_bevestiging: S.woordIncasso } : {};
    S.woord = ''; S.woordIncasso = ''; S.fout = null; S.melding = null;
    S.bezig = `Bezig met ${deel.length} ${deel.length === 1 ? 'factuur' : 'facturen'}. Laat dit venster open.`; teken();
    try {
      const j = await post('/api/crediteer-ronde-execute', { ...basisBody(), ...incasso, items: maakBatch(deel, n) });
      if (j.dry_run) throw Object.assign(new Error('Live staat uit, er is niets gecrediteerd'), { geweigerd: true });
      const uit = perFactuur(j);
      const klantFout = new Map((j.customers || []).filter((c) => !(c.invoices || []).length && c.errors?.length).map((c) => [c.customer_id, c.errors[0].message]));
      S.rijen = S.rijen.map((r) => {
        if (!deel.includes(r)) return r;
        const u = uit.get(r.invoice_id);
        if (u) return verwerkUitkomst(r, u);
        return { ...r, uitkomst: klantFout.has(r.customer_id) ? 'mislukt' : 'ONZEKER', reden: klantFout.get(r.customer_id) || 'geen uitkomst van de server; kijk in Teamleader' };
      });
      const res = S.rijen.filter((r) => deel.some((d) => d.invoice_id === r.invoice_id));
      const goed = res.filter((r) => r.uitkomst === 'gelukt').length;
      const slecht = res.filter((r) => ['mislukt', 'ONZEKER'].includes(r.uitkomst));
      const db = (j.customers || []).flatMap((c) => c.errors || []).filter((e) => e.scope === 'db');
      if (goed && !slecht.length) S.gedaan += goed;
      S.melding = `${goed} van ${res.length} gecrediteerd (${euro(som(res.filter((r) => r.uitkomst === 'gelukt')))}).`;
      if (slecht.length || db.length) S.fout = `Stop en kijk na: ${[...slecht.map((r) => `${r.factuurnummer}: ${r.reden}`), ...db.map((e) => e.message)].join(' · ')}`;
    } catch (e) {
      // Geen antwoord = we weten niet wat er gebeurd is. Nooit opnieuw proberen:
      // eerst de stand ophalen, en de batch kijkt daarna zelf weer in Teamleader.
      S.fout = e.geweigerd ? `${e.message}` : `Geen antwoord van de server (${e.message}). Wacht 6 minuten en klik op "Stand vernieuwen". Wat al gecrediteerd is wordt nooit een tweede keer gecrediteerd: elke batch kijkt eerst in Teamleader.`;
      if (!e.geweigerd) for (const r of deel) { r.droog = null; }
    }
    S.bezig = null; teken();
  }

  const batchNu = () => volgendeBatch(klaarVoorLive(), Math.min(S.gedaan ? S.aantal : 1, MAX_BATCH));
  const woordenGoed = () => S.woord === WOORD && (!batchNu().some((r) => r.incasso) || S.woordIncasso === WOORD_INCASSO);
  const magLive = () => !!S.server && S.server.dry_run === false && S.server.mag_uitvoeren === true && klaarVoorLive().length > 0
    && !S.rijen.some((r) => r.uitkomst === 'ONZEKER');

  function download() {
    const rijen = S.rijen.map((r) => ({ ...r, uitkomst: r.uitkomst || 'nog niet uitgevoerd', reden: r.uitkomst ? r.reden : null }));
    const url = URL.createObjectURL(new Blob([maakVerslag(rijen)], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = `crediteerverslag_${S.server?.vandaag || ''}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  const KLEUR = { gelukt: '#10b981', overgeslagen: '#f59e0b', mislukt: '#dc2626', ONZEKER: '#dc2626' };
  function teken() {
    let el = document.getElementById('credLijstOverlay');
    if (!S) { el?.remove(); return; }
    if (!el) { el = document.createElement('div'); el.id = 'credLijstOverlay'; el.className = 'cred-overlay'; document.body.appendChild(el); }
    const scroll = el.querySelector('.cred-modal-body')?.scrollTop || 0;
    const L = S.lijst;
    const w = wachtrij();
    const ok = klaarVoorLive();
    const letOp = S.server ? S.server.lijst.filter((l) => l.status === 'kan' && l.let_op) : [];
    const tel = (u) => S.rijen.filter((r) => r.uitkomst === u);
    const incasso = S.server ? S.server.lijst.filter((l) => l.status === 'kan' && l.incasso) : [];
    const nu = batchNu();
    const n = nu.length;
    const metIncasso = nu.some((r) => r.incasso);
    const slot = !S.server ? '' : S.server.mag_uitvoeren !== true ? 'Je account is geen super_admin. Droogloop en crediteren zijn alleen voor super_admin.'
      : S.server.dry_run ? 'Live staat UIT. De droogloop werkt; crediteren kan pas na de SQL die live aanzet (daarna "Stand vernieuwen").'
        : S.rijen.some((r) => r.uitkomst === 'ONZEKER') ? 'Er is een factuur waarvan de uitkomst onzeker is. Kijk eerst in Teamleader en klik dan op "Stand vernieuwen".' : '';
    el.innerHTML = `
      <div class="cred-modal cred-modal-wide">
        <div class="cred-modal-header"><h3>Lijst crediteren</h3><button class="cred-close" type="button" data-cl="dicht" ${S.bezig ? 'disabled' : ''} aria-label="Sluiten">×</button></div>
        <div class="cred-modal-body">
          ${S.fout ? `<div class="cred-dryrun-note" role="alert" style="border-color:#dc2626;color:#dc2626">${esc(S.fout)}</div>` : ''}
          ${S.bezig ? `<div class="cred-dryrun-note" role="status">${esc(S.bezig)}</div>` : S.melding ? `<div class="cred-dryrun-note" role="status" style="border-color:#10b981">${esc(S.melding)}</div>` : ''}
          <label style="font-size:13px;font-weight:600">1. CSV met factuurnummers <input type="file" data-cl="bestand" accept=".csv,text/csv" ${S.bezig ? 'disabled' : ''} style="margin-left:8px" /></label>
          ${L ? `<div style="font-size:13px;margin:8px 0 14px">${esc(S.bestand)}: <strong>${L.regels.length}</strong> facturen, totaal <strong>${euro(L.totaal)}</strong>. Reden: ${esc(L.reden)} (${esc(L.reden_code)}).</div>` : ''}
          ${S.server ? `
            ${slot ? `<div class="cred-dryrun-note">${esc(slot)}</div>` : ''}
            ${L.reden_code === 'vervangen' ? '<div class="cred-dryrun-note">Er is nog geen vervangende factuur of abonnement gekoppeld. Een lopend abonnement blijft gewoon facturen maken.</div>' : ''}
            <div class="cred-result-grid">
              <div><span>Nog te doen</span><strong>${w.length} · ${euro(som(w))}</strong></div>
              <div><span>Gelukt</span><strong style="color:#10b981">${tel('gelukt').length} · ${euro(som(tel('gelukt')))}</strong></div>
              <div><span>Overgeslagen</span><strong>${tel('overgeslagen').length} · ${euro(som(tel('overgeslagen')))}</strong></div>
              <div><span>Mislukt of onzeker</span><strong style="color:${tel('mislukt').length + tel('ONZEKER').length ? '#dc2626' : 'inherit'}">${tel('mislukt').length + tel('ONZEKER').length}</strong></div>
            </div>
            ${letOp.length ? `<label class="cred-scope-box" style="display:flex;gap:8px;margin-bottom:14px;cursor:pointer"><input type="checkbox" data-cl="letop" ${S.meeLetOp ? 'checked' : ''} ${S.bezig ? 'disabled' : ''} />
              <span><strong>${letOp.length} facturen (${euro(som(letOp))}) lijken een verzamelfactuur voor het incassobureau.</strong> Ze doen standaard niet mee. Vink dit alleen aan als je ze echt wilt crediteren.</span></label>` : ''}
            ${incasso.length ? `<label class="cred-scope-box" style="display:flex;gap:8px;margin-bottom:14px;cursor:pointer;border-color:#dc2626"><input type="checkbox" data-cl="incasso" ${S.meeIncasso ? 'checked' : ''} ${S.bezig ? 'disabled' : ''} />
              <span><strong>${incasso.length} facturen (${euro(som(incasso))}) horen bij incasso en staan op de vaste uitzonderingslijst.</strong> Vink aan om ze toch te crediteren. Ze gaan als laatste, en per batch typ je ook ${WOORD_INCASSO}.</span></label>` : ''}
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px">
              <strong style="font-size:13px">2.</strong>
              <button class="fin-btn" type="button" data-cl="droog" ${S.bezig || !w.length || S.server.mag_uitvoeren !== true ? 'disabled' : ''}>Droogloop (${w.length})</button>
              <button class="fin-btn" type="button" data-cl="vernieuw" ${S.bezig ? 'disabled' : ''}>Stand vernieuwen</button>
              <button class="fin-btn" type="button" data-cl="csv" ${S.bezig ? 'disabled' : ''}>Verslag downloaden (CSV)</button>
              ${S.bezig?.startsWith('Droogloop') ? '<button class="fin-btn" type="button" data-cl="stop">Stop</button>' : ''}
            </div>
            <div class="cred-scope-box" style="margin-bottom:14px;${magLive() ? 'border-color:#dc2626' : 'opacity:.65'}">
              <div style="font-weight:600;margin-bottom:6px">3. Echt crediteren (niet terug te draaien)</div>
              <div style="margin-bottom:8px">${ok.length ? `Volgende batch: <strong>${n} ${n === 1 ? 'factuur' : 'facturen'}</strong>, ${euro(som(nu))}: ${esc(nu.map((r) => r.factuurnummer).join(', '))}${metIncasso ? '. <strong style="color:#dc2626">Deze horen bij incasso.</strong>' : ''}` : 'Doe eerst de droogloop.'}</div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <label>Aantal <select data-cl="aantal" ${!S.gedaan || S.bezig ? 'disabled' : ''}>${[1, 5, 10].map((x) => `<option value="${x}" ${(S.gedaan ? S.aantal : 1) === x ? 'selected' : ''}>${x}</option>`).join('')}</select></label>
                <label>Typ ${WOORD} <input type="text" data-cl="woord" value="${esc(S.woord)}" autocomplete="off" spellcheck="false" style="width:120px" ${!magLive() || S.bezig ? 'disabled' : ''} /></label>
                ${metIncasso ? `<label>Typ ook ${WOORD_INCASSO} <input type="text" data-cl="woordincasso" value="${esc(S.woordIncasso)}" autocomplete="off" spellcheck="false" style="width:100px" ${!magLive() || S.bezig ? 'disabled' : ''} /></label>` : ''}
                <button class="fin-btn primary" type="button" data-cl="live" ${!magLive() || S.bezig || !woordenGoed() ? 'disabled' : ''}>Crediteer ${n} ${n === 1 ? 'factuur' : 'facturen'}</button>
              </div>
            </div>
            <table class="cred-scope-rej"><thead><tr><th>Factuur</th><th>Klant</th><th>Bedrag</th><th>Creditnota</th><th>Stand</th></tr></thead><tbody>
              ${S.rijen.map((r) => `<tr><td class="mono">${esc(r.factuurnummer)}</td><td>${esc(r.klant || '')}</td><td>${r.bedrag_incl == null ? '' : euro(r.bedrag_incl)}</td><td>${esc([r.creditnotanummer, r.creditnota_datum].filter(Boolean).join(' · '))}</td>
                <td style="color:${KLEUR[r.uitkomst] || (r.droog === 'fout' ? '#dc2626' : 'inherit')}">${esc(r.uitkomst || (r.droog === 'ok' ? 'klaar om te crediteren' : r.droog === 'fout' ? 'controle mislukt' : 'nog controleren'))}${r.reden && (r.uitkomst || r.droog === 'fout') ? `: ${esc(r.reden)}` : ''}</td></tr>`).join('')}
            </tbody></table>` : ''}
        </div>
      </div>`;
    el.querySelector('.cred-modal-body').scrollTop = scroll;
    const op = (naam, ev, fn) => el.querySelector(`[data-cl="${naam}"]`)?.addEventListener(ev, fn);
    op('dicht', 'click', () => { if (!S.bezig) { S = null; teken(); } });
    op('bestand', 'change', async (ev) => {
      const f = ev.target.files?.[0];
      if (!f) return;
      const nieuw = leesLijst(await f.text());
      S = { ...leeg(), bestand: f.name, runId: window.crypto.randomUUID() };
      if (nieuw.fout) { S.fout = nieuw.fout; teken(); return; }
      S.lijst = nieuw;
      await vernieuw();
    });
    op('letop', 'change', (ev) => { S.meeLetOp = ev.target.checked; vernieuw(); });
    op('incasso', 'change', (ev) => { S.meeIncasso = ev.target.checked; S.woordIncasso = ''; vernieuw(); });
    op('droog', 'click', droogloop);
    op('stop', 'click', () => { S.stopDroog = true; });
    op('vernieuw', 'click', () => vernieuw('Stand opgehaald.'));
    op('csv', 'click', download);
    op('aantal', 'change', (ev) => { S.aantal = Number(ev.target.value); teken(); });
    const knop = () => { el.querySelector('[data-cl="live"]').disabled = !woordenGoed() || !magLive() || !!S.bezig; };
    op('woord', 'input', (ev) => { S.woord = ev.target.value.trim(); knop(); });
    op('woordincasso', 'input', (ev) => { S.woordIncasso = ev.target.value.trim(); knop(); });
    op('live', 'click', crediteer);
  }

  window.addEventListener('beforeunload', (ev) => { if (S?.bezig) { ev.preventDefault(); ev.returnValue = ''; } });

  window.FinanceCrediteerLijst = {
    open() { S = leeg(); teken(); },
    _puur: { leesLijst, bedragUit, maakBatch, volgendeBatch, maakVerslag, naarRij, verwerkUitkomst, behoud },
  };
})();

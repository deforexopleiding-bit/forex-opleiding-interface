// modules/klanten-v2/views/leadpot-beheer-v2.js
//
// Leadpot-beheer (v2). Twee tabs:
//   Links        — per mentor: code, deel-link, QR, aan/uit, vernieuwen,
//                  code aanmaken. Beheerder (super_admin/manager) mag lezen;
//                  muteren is admin-only (endpoint dwingt dat af).
//   Uitsluitlijst — accounts die nergens meetellen voor commissie. Admin-only
//                  (GET geeft 403 voor een manager; dat vangen we netjes op).
//
// Endpoints:
//   GET  /api/leadpot-links               → { mentoren:[...], basis }
//   POST /api/leadpot-links               → aanmaken | vernieuwen | actief
//   GET  /api/leadpot-uitsluiting         → { lijst:[...] }   (admin)
//   POST /api/leadpot-uitsluiting         → toevoegen | verwijderen  (admin)
//   GET  /api/leadpot-qr?code=&bron=kaart → { url, code, actief, png, svg }
//
// Dashboard-veilig: 8s timeout, per-fetch loading-guard, geen render-loop,
// uncontrolled inputs (alleen uitgelezen bij klik).

(function () {
  if (!window.DFO) { console.error('[leadpot-v2] DFO shell niet geladen.'); return; }
  if (!window.KV_V2 || !window.KV_V2.helpers) { console.error('[leadpot-v2] KV_V2.helpers niet geladen.'); return; }

  const { I, svg, render } = window.DFO;
  const H = window.KV_V2.helpers;

  const asArr = (v) => (Array.isArray(v) ? v : []);
  const esc = (v) => (H.esc ? H.esc(v) : String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  function toast(msg) {
    try { if (window.KV?.toast) window.KV.toast(msg); else console.info('[leadpot-v2] toast:', msg); }
    catch (_) { /* stil */ }
  }

  /* ── Fetch-helpers (runtime KV-check, geen top-level bail) ───────────── */
  async function tryFetch(label, url, timeoutMs = 8000) {
    try {
      if (!window.KV || typeof window.KV.authedJson !== 'function') throw new Error('KV.authedJson nog niet geladen');
      return await Promise.race([
        window.KV.authedJson(url),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
      ]);
    } catch (e) {
      console.warn('[leadpot-v2] fetch fail:', label, '→', e?.message || e);
      return { __error: e?.message || 'onbekende fout', __status: e?.status || null };
    }
  }
  async function tryPost(label, url, body, timeoutMs = 15000) {
    try {
      if (!window.KV || typeof window.KV.authedJson !== 'function') throw new Error('KV.authedJson nog niet geladen');
      return await Promise.race([
        window.KV.authedJson(url, { method: 'POST', body: JSON.stringify(body || {}) }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
      ]);
    } catch (e) {
      console.warn('[leadpot-v2] post fail:', label, '→', e?.message || e);
      return { __error: e?.message || 'onbekende fout', __status: e?.status || null };
    }
  }

  /* ── State ───────────────────────────────────────────────────────────── */
  const _live = {
    links:      { loading: false, fetched: false, error: null, data: null, basis: '', _seq: 0 },
    uitsluiting:{ loading: false, fetched: false, error: null, status: null, data: null, _seq: 0 },
  };
  const _qr = { open: false, loading: false, error: null, code: null, naam: '', png: null, svg: null, url: null };
  let _busy = false; // één mutatie tegelijk

  /* ── Fetchers ────────────────────────────────────────────────────────── */
  async function fetchLinks(force) {
    const st = _live.links;
    if (st.loading || (st.fetched && !st.error && !force)) return;
    st.loading = true; st.error = null;
    const seq = ++st._seq;
    render();
    const j = await tryFetch('links', '/api/leadpot-links');
    if (seq !== st._seq) return;
    st.loading = false; st.fetched = true;
    if (j && j.__error) { st.error = j.__error; st.data = null; }
    else { st.data = asArr(j.mentoren); st.basis = j.basis || ''; }
    render();
  }
  async function fetchUitsluiting(force) {
    const st = _live.uitsluiting;
    if (st.loading || (st.fetched && !st.error && !force)) return;
    st.loading = true; st.error = null; st.status = null;
    const seq = ++st._seq;
    render();
    const j = await tryFetch('uitsluiting', '/api/leadpot-uitsluiting');
    if (seq !== st._seq) return;
    st.loading = false; st.fetched = true;
    if (j && j.__error) { st.error = j.__error; st.status = j.__status || null; st.data = null; }
    else { st.data = asArr(j.lijst); }
    render();
  }

  /* ── Mutaties ────────────────────────────────────────────────────────── */
  async function doPost(url, body, okMsg) {
    if (_busy) return;
    _busy = true; render();
    const r = await tryPost('mutatie', url, body);
    _busy = false;
    if (r && r.__error) { toast('Mislukt: ' + r.__error); render(); return null; }
    if (okMsg) toast(okMsg);
    return r || { ok: true };
  }

  window.__lpAanmaken = async (mentorId) => {
    const r = await doPost('/api/leadpot-links', { action: 'aanmaken', mentor_user_id: mentorId }, 'Code aangemaakt.');
    if (r) fetchLinks(true);
  };
  window.__lpVernieuw = async (mentorId, naam) => {
    if (!window.confirm('Nieuwe code voor ' + (naam || 'deze mentor') + '? De oude link werkt daarna niet meer.')) return;
    const r = await doPost('/api/leadpot-links', { action: 'vernieuwen', mentor_user_id: mentorId }, 'Nieuwe code gemaakt.');
    if (r) fetchLinks(true);
  };
  window.__lpActief = async (mentorId, naarActief) => {
    const r = await doPost('/api/leadpot-links', { action: 'actief', mentor_user_id: mentorId, actief: !!naarActief },
      naarActief ? 'Link staat aan.' : 'Link staat uit.');
    if (r) fetchLinks(true);
  };
  window.__lpCopy = async (url) => {
    try { await navigator.clipboard.writeText(url); toast('Link gekopieerd.'); }
    catch (_) { window.prompt('Kopieer de link:', url); }
  };

  window.__lpQr = async (code, naam) => {
    _qr.open = true; _qr.loading = true; _qr.error = null; _qr.code = code; _qr.naam = naam || '';
    _qr.png = null; _qr.svg = null; _qr.url = null;
    render();
    const j = await tryFetch('qr', '/api/leadpot-qr?code=' + encodeURIComponent(code) + '&bron=kaart');
    _qr.loading = false;
    if (j && j.__error) { _qr.error = j.__error; }
    else { _qr.png = j.png; _qr.svg = j.svg; _qr.url = j.url; }
    render();
  };
  window.__lpQrClose = () => { _qr.open = false; render(); };
  window.__lpQrDownloadPng = () => {
    if (!_qr.png) return;
    const a = document.createElement('a');
    a.href = _qr.png; a.download = veiligeBestandsnaam(_qr.naam) + '-leadpot.png';
    document.body.appendChild(a); a.click(); a.remove();
  };
  window.__lpQrDownloadSvg = () => {
    if (!_qr.svg) return;
    const blob = new Blob([_qr.svg], { type: 'image/svg+xml' });
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = u; a.download = veiligeBestandsnaam(_qr.naam) + '-leadpot.svg';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 2000);
  };

  window.__lpUitsluitToevoegen = async () => {
    const sel = document.getElementById('lp-uitsluit-mentor');
    const redenEl = document.getElementById('lp-uitsluit-reden');
    const userId = sel ? String(sel.value || '').trim() : '';
    const reden = redenEl ? String(redenEl.value || '').trim() : '';
    if (!userId) { toast('Kies eerst een mentor.'); return; }
    const r = await doPost('/api/leadpot-uitsluiting', { action: 'toevoegen', user_id: userId, reden }, 'Toegevoegd aan de uitsluitlijst.');
    if (r) fetchUitsluiting(true);
  };
  window.__lpUitsluitVerwijder = async (userId, naam) => {
    if (!window.confirm((naam || 'Dit account') + ' van de uitsluitlijst halen? Dan telt hij weer mee.')) return;
    const r = await doPost('/api/leadpot-uitsluiting', { action: 'verwijderen', user_id: userId }, 'Van de uitsluitlijst gehaald.');
    if (r) fetchUitsluiting(true);
  };

  function veiligeBestandsnaam(s) {
    return String(s || 'mentor').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'mentor';
  }

  /* ── Render-stukjes ──────────────────────────────────────────────────── */
  function skelet(tekst) {
    return `<div style="padding:40px;text-align:center;color:var(--text-3)">${esc(tekst || 'Laden…')}</div>`;
  }
  function foutBlok(tekst, retry) {
    return `<div style="padding:24px;border:1px solid var(--border);border-radius:12px;background:var(--surface);color:var(--text-2)">
      <div style="margin-bottom:10px">Kon niet laden: ${esc(tekst)}</div>
      ${retry ? `<button class="btn btn-ghost btn-sm" onclick="${retry}">Opnieuw</button>` : ''}
    </div>`;
  }
  function qrPaneel() {
    if (!_qr.open) return '';
    let inhoud;
    if (_qr.loading) inhoud = skelet('QR maken…');
    else if (_qr.error) inhoud = `<div style="color:var(--text-2)">Kon de QR niet maken: ${esc(_qr.error)}</div>`;
    else inhoud = `
      <img src="${esc(_qr.png)}" alt="QR" style="width:220px;height:220px;display:block;margin:0 auto 12px;border-radius:8px" />
      <div style="font-size:12px;color:var(--text-3);text-align:center;word-break:break-all;margin-bottom:12px">${esc(_qr.url)}</div>
      <div style="display:flex;gap:8px;justify-content:center">
        <button class="btn btn-primary btn-sm" onclick="window.__lpQrDownloadPng()">${svg(I.tick)}PNG downloaden</button>
        <button class="btn btn-ghost btn-sm" onclick="window.__lpQrDownloadSvg()">SVG downloaden</button>
      </div>`;
    return `<div style="position:fixed;inset:0;background:rgba(17,23,33,.48);z-index:2000;display:flex;align-items:center;justify-content:center;padding:20px" onclick="window.__lpQrClose()">
      <div style="background:var(--surface);border-radius:14px;box-shadow:0 20px 60px rgba(0,0,0,.32);max-width:360px;width:100%;padding:20px" onclick="event.stopPropagation()">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px">
          <strong>QR voor ${esc(_qr.naam || 'mentor')}</strong>
          <button class="icon-btn" onclick="window.__lpQrClose()" style="width:26px;height:26px">✕</button>
        </div>
        ${inhoud}
      </div>
    </div>`;
  }

  /* ── Tab: Links ──────────────────────────────────────────────────────── */
  function linksView() {
    const st = _live.links;
    if (!st.fetched && !st.loading) { fetchLinks(); }
    let body;
    if (st.loading && !st.data) body = skelet('Mentoren laden…');
    else if (st.error) body = foutBlok(st.error, 'window.DFO.render()');
    else {
      const rijen = asArr(st.data).map((m) => {
        const heeftCode = !!m.code;
        const codeCel = heeftCode
          ? `<code style="font-size:13px">${esc(m.code)}</code>`
          : `<span style="color:var(--text-3)">geen code</span>`;
        const actiefCel = !heeftCode ? '<span style="color:var(--text-3)">.</span>'
          : (m.actief ? '<span style="color:var(--success,#16a34a)">aan</span>' : '<span style="color:var(--text-3)">uit</span>');
        const knoppen = [];
        if (heeftCode) {
          knoppen.push(`<button class="btn btn-ghost btn-sm" onclick="window.__lpCopy('${esc(m.link_url)}')">${svg(I.copy)}Kopieer link</button>`);
          knoppen.push(`<button class="btn btn-ghost btn-sm" onclick="window.__lpQr('${esc(m.code)}','${esc(m.naam).replace(/'/g, "\\'")}')">${svg(I.grid)}QR</button>`);
          knoppen.push(`<button class="btn btn-ghost btn-sm" onclick="window.__lpActief('${esc(m.mentor_user_id)}',${m.actief ? 'false' : 'true'})">${m.actief ? 'Zet uit' : 'Zet aan'}</button>`);
          knoppen.push(`<button class="btn btn-ghost btn-sm" onclick="window.__lpVernieuw('${esc(m.mentor_user_id)}','${esc(m.naam).replace(/'/g, "\\'")}')">${svg(I.repeat)}Vernieuwen</button>`);
        } else {
          knoppen.push(`<button class="btn btn-primary btn-sm" onclick="window.__lpAanmaken('${esc(m.mentor_user_id)}')">${svg(I.plus)}Code aanmaken</button>`);
        }
        const uitsluitTag = m.uitgesloten ? ' <span style="font-size:11px;color:var(--text-3)">(uitgesloten)</span>' : '';
        return `<tr style="border-top:1px solid var(--border)">
          <td style="padding:10px 14px">${esc(m.naam)}${uitsluitTag}</td>
          <td style="padding:10px 14px;color:var(--text-2)">${esc(m.email || '')}</td>
          <td style="padding:10px 14px">${codeCel}</td>
          <td style="padding:10px 14px;text-align:center">${actiefCel}</td>
          <td style="padding:10px 14px"><div style="display:flex;gap:6px;flex-wrap:wrap">${knoppen.join('')}</div></td>
        </tr>`;
      }).join('');
      const leeg = `<tr><td colspan="5" style="padding:24px;text-align:center;color:var(--text-3)">Nog geen mentoren gevonden.</td></tr>`;
      body = `
        <div style="font-size:12px;color:var(--text-3);margin-bottom:12px">Deel-links wijzen naar: <code>${esc(st.basis || '(basis niet ingesteld)')}</code></div>
        <div style="border:1px solid var(--border);border-radius:12px;overflow:hidden;background:var(--surface)">
          <table style="width:100%;border-collapse:collapse;font-size:13px">
            <thead><tr style="background:var(--surface-2);text-align:left;color:var(--text-3);font-size:12px">
              <th style="padding:10px 14px">Mentor</th><th style="padding:10px 14px">E-mail</th>
              <th style="padding:10px 14px">Code</th><th style="padding:10px 14px;text-align:center">Link</th>
              <th style="padding:10px 14px">Acties</th>
            </tr></thead>
            <tbody>${rijen || leeg}</tbody>
          </table>
        </div>`;
    }
    return `<div style="max-width:1000px;margin:0 auto;padding:4px 0 40px">
      <h2 style="margin:0 0 4px">Leadpot: links</h2>
      <p style="margin:0 0 18px;color:var(--text-2);font-size:13px">Elke mentor heeft een eigen link. Een aanmelding via die link komt automatisch op het account van de mentor.</p>
      ${body}
      ${qrPaneel()}
    </div>`;
  }

  /* ── Tab: Uitsluitlijst ──────────────────────────────────────────────── */
  function uitsluitlijstView() {
    const st = _live.uitsluiting;
    if (!st.fetched && !st.loading) { fetchUitsluiting(); }
    // Mentoren-opties voor de toevoeg-select komen uit de links-fetch.
    if (!_live.links.fetched && !_live.links.loading) fetchLinks();

    let body;
    if (st.loading && !st.data) body = skelet('Uitsluitlijst laden…');
    else if (st.error && st.status === 403) {
      body = `<div style="padding:24px;border:1px solid var(--border);border-radius:12px;background:var(--surface);color:var(--text-2)">Alleen een admin kan de uitsluitlijst zien.</div>`;
    } else if (st.error) {
      body = foutBlok(st.error, 'window.DFO.render()');
    } else {
      const rijen = asArr(st.data).map((u) => `
        <tr style="border-top:1px solid var(--border)">
          <td style="padding:10px 14px">${esc(u.naam)}</td>
          <td style="padding:10px 14px;color:var(--text-2)">${esc(u.email || '')}</td>
          <td style="padding:10px 14px;color:var(--text-2)">${esc(u.reden || '')}</td>
          <td style="padding:10px 14px;text-align:right">
            <button class="btn btn-danger btn-sm" onclick="window.__lpUitsluitVerwijder('${esc(u.user_id)}','${esc(u.naam).replace(/'/g, "\\'")}')">Verwijderen</button>
          </td>
        </tr>`).join('');
      const leeg = `<tr><td colspan="4" style="padding:24px;text-align:center;color:var(--text-3)">De uitsluitlijst is leeg.</td></tr>`;

      const mentoren = asArr(_live.links.data);
      const opties = ['<option value="">Kies een mentor…</option>']
        .concat(mentoren.map((m) => `<option value="${esc(m.mentor_user_id)}">${esc(m.naam)}${m.email ? ' (' + esc(m.email) + ')' : ''}</option>`))
        .join('');

      body = `
        <div style="border:1px solid var(--border);border-radius:12px;overflow:hidden;background:var(--surface);margin-bottom:18px">
          <table style="width:100%;border-collapse:collapse;font-size:13px">
            <thead><tr style="background:var(--surface-2);text-align:left;color:var(--text-3);font-size:12px">
              <th style="padding:10px 14px">Account</th><th style="padding:10px 14px">E-mail</th>
              <th style="padding:10px 14px">Reden</th><th style="padding:10px 14px"></th>
            </tr></thead>
            <tbody>${rijen || leeg}</tbody>
          </table>
        </div>
        <div style="border:1px solid var(--border);border-radius:12px;background:var(--surface);padding:16px">
          <strong style="font-size:13px">Account toevoegen</strong>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">
            <select id="lp-uitsluit-mentor" class="input" style="min-width:240px">${opties}</select>
            <input id="lp-uitsluit-reden" class="input" placeholder="Reden (optioneel)" style="min-width:220px" />
            <button class="btn btn-primary btn-sm" onclick="window.__lpUitsluitToevoegen()">${svg(I.plus)}Toevoegen</button>
          </div>
          <div style="font-size:12px;color:var(--text-3);margin-top:8px">Een account op de uitsluitlijst telt nergens mee voor commissie of omzet (bijv. eigenaars en testaccounts).</div>
        </div>`;
    }
    return `<div style="max-width:1000px;margin:0 auto;padding:4px 0 40px">
      <h2 style="margin:0 0 4px">Leadpot: uitsluitlijst</h2>
      <p style="margin:0 0 18px;color:var(--text-2);font-size:13px">Accounts die nergens meetellen voor commissie of omzet.</p>
      ${body}
    </div>`;
  }

  /* ── Registratie ─────────────────────────────────────────────────────── */
  window.DFO.VIEWS['leadpot/Links']        = linksView;
  window.DFO.VIEWS['leadpot/Uitsluitlijst'] = uitsluitlijstView;
  if (typeof window.KV_V2_ADD === 'function') window.KV_V2_ADD('leadpot');
  else { (window.KV_V2_PENDING = window.KV_V2_PENDING || []).push('leadpot'); }
})();

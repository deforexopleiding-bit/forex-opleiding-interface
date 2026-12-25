// modules/klanten-v2/views/leadpot-mijn-v2.js
//
// "Mijn leadpot" (v2) — het eigen werkscherm van de mentor. Mentoren zijn uit de
// team-Opvolging geweerd (Fase A); dit is hun plek. Eén tab "Overzicht":
//   - de eigen deel-link + QR (hergebruikt /api/leadpot-qr);
//   - handmatig een lead toevoegen (POST /api/leadpot-lead-toevoegen), met een
//     verplicht toestemmingsvinkje en een optie "toegang tot de 7-daagse";
//   - de eigen leads, geteld per status.
//
// Endpoints:
//   GET  /api/leadpot-mijn            -> { link, leads, per_status, totaal }
//   POST /api/leadpot-lead-toevoegen  -> { ok, bestaat_al, lead_id, toegang }
//   GET  /api/leadpot-qr?code=&bron=  -> { url, png, svg }
//
// Dashboard-veilig: 8s timeout, per-fetch loading-guard, geen render-loop,
// uncontrolled inputs (alleen uitgelezen bij klik).

(function () {
  if (!window.DFO) { console.error('[leadpot-mijn-v2] DFO shell niet geladen.'); return; }
  if (!window.KV_V2 || !window.KV_V2.helpers) { console.error('[leadpot-mijn-v2] KV_V2.helpers niet geladen.'); return; }

  const { I, svg, render } = window.DFO;
  const H = window.KV_V2.helpers;

  const asArr = (v) => (Array.isArray(v) ? v : []);
  const esc = (v) => (H.esc ? H.esc(v) : String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  function toast(msg) {
    try { if (window.KV?.toast) window.KV.toast(msg); else console.info('[leadpot-mijn-v2] toast:', msg); }
    catch (_) { /* stil */ }
  }

  /* ── Fetch-helpers ──────────────────────────────────────────────────── */
  async function tryFetch(label, url, timeoutMs = 8000) {
    try {
      if (!window.KV || typeof window.KV.authedJson !== 'function') throw new Error('KV.authedJson nog niet geladen');
      return await Promise.race([
        window.KV.authedJson(url),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
      ]);
    } catch (e) {
      console.warn('[leadpot-mijn-v2] fetch fail:', label, '→', e?.message || e);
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
      console.warn('[leadpot-mijn-v2] post fail:', label, '→', e?.message || e);
      return { __error: e?.message || 'onbekende fout', __status: e?.status || null };
    }
  }

  /* ── State ──────────────────────────────────────────────────────────── */
  const _live = { loading: false, fetched: false, error: null, data: null, _seq: 0 };
  const _qr = { open: false, loading: false, error: null, code: null, png: null, svg: null, url: null };
  const _detail = {
    open: false, leadId: null, naam: '', loading: false, error: null, data: null, _seq: 0,
    vgLoading: false, vgError: null, vgData: null, _vgSeq: 0,
  };
  let _busy = false;
  let _detailBusy = false;
  let _vgBusy = false;

  async function fetchMijn(force) {
    const st = _live;
    if (st.loading || (st.fetched && !st.error && !force)) return;
    st.loading = true; st.error = null;
    const seq = ++st._seq;
    render();
    const j = await tryFetch('mijn', '/api/leadpot-mijn');
    if (seq !== st._seq) return;
    st.loading = false; st.fetched = true;
    if (j && j.__error) { st.error = j.__error; st.data = null; }
    else { st.data = j; }
    render();
  }

  /* ── Mutatie: lead toevoegen ────────────────────────────────────────── */
  window.__lpmToevoegen = async () => {
    if (_busy) return;
    const val = (id) => { const el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; };
    const vink = (id) => { const el = document.getElementById(id); return !!(el && el.checked); };
    const voornaam = val('lpm-voornaam');
    const achternaam = val('lpm-achternaam');
    const email = val('lpm-email');
    const telefoon = val('lpm-telefoon');
    const toestemming = vink('lpm-toestemming');
    const toegang = vink('lpm-toegang');
    if (!email) { toast('Vul een e-mailadres in.'); return; }
    if (!toestemming) { toast('Zet eerst het toestemmingsvinkje aan.'); return; }

    _busy = true; render();
    const r = await tryPost('toevoegen', '/api/leadpot-lead-toevoegen',
      { voornaam, achternaam, email, telefoon, toestemming, toegang_7daagse: toegang });
    _busy = false;
    if (r && r.__error) { toast('Mislukt: ' + r.__error); render(); return; }
    if (r && r.bestaat_al) { toast('Deze lead stond al in de pot.'); }
    else {
      toast(r && r.toegang && r.toegang.fout ? 'Lead toegevoegd (toegang mislukte).' : 'Lead toegevoegd.');
    }
    fetchMijn(true);
  };

  window.__lpmCopy = async (url) => {
    try { await navigator.clipboard.writeText(url); toast('Link gekopieerd.'); }
    catch (_) { window.prompt('Kopieer de link:', url); }
  };

  /* ── Lead-detail: tijdlijn + acties (c + f) ─────────────────────────── */
  async function fetchTijdlijn() {
    const st = _detail;
    if (!st.leadId) return;
    st.loading = true; st.error = null;
    const seq = ++st._seq;
    render();
    const j = await tryFetch('tijdlijn', '/api/leadpot-lead-tijdlijn?lead_id=' + encodeURIComponent(st.leadId));
    if (seq !== st._seq) return;
    st.loading = false;
    if (j && j.__error) { st.error = j.__error; st.data = null; }
    else { st.data = j; }
    render();
  }

  async function fetchVoortgang() {
    const st = _detail;
    if (!st.leadId) return;
    st.vgLoading = true; st.vgError = null;
    const seq = ++st._vgSeq;
    render();
    const j = await tryFetch('voortgang', '/api/leadpot-lead-voortgang?lead_id=' + encodeURIComponent(st.leadId));
    if (seq !== st._vgSeq) return;
    st.vgLoading = false;
    if (j && j.__error) { st.vgError = j.__error; st.vgData = null; }
    else { st.vgData = j; }
    render();
  }

  window.__lpmOpen = (leadId, naam) => {
    _detail.open = true; _detail.leadId = leadId; _detail.naam = naam || '';
    _detail.data = null; _detail.error = null;
    _detail.vgData = null; _detail.vgError = null;
    fetchTijdlijn();
    fetchVoortgang();
  };
  window.__lpmDetailClose = () => {
    _detail.open = false; _detail.leadId = null; _detail.data = null; _detail.vgData = null; render();
  };

  /* ── 7-daagse: verlengen + starten (d) ──────────────────────────────── */
  window.__lpmVerleng = async () => {
    if (_vgBusy || !_detail.leadId) return;
    _vgBusy = true; render();
    const r = await tryPost('verlengen', '/api/leadpot-lead-verlengen', { lead_id: _detail.leadId });
    _vgBusy = false;
    if (r && r.__error) { toast('Verlengen mislukt: ' + r.__error); render(); return; }
    if (r && r.ok === false) { toast('Maximaal ' + (r.aantal != null ? r.aantal : 2) + ' verlengingen bereikt.'); render(); return; }
    const tot = r && r.toegang_tot ? String(r.toegang_tot).slice(0, 10) : '';
    toast(tot ? ('Verlengd tot ' + tot + '.') : 'Verlengd.');
    fetchVoortgang();
    fetchTijdlijn();
  };

  window.__lpmStart7 = async () => {
    if (_vgBusy || !_detail.leadId) return;
    const el = document.getElementById('lpm-7d-toestemming');
    const toestemming = !!(el && el.checked);
    if (!toestemming) { toast('Zet eerst het toestemmingsvinkje aan.'); return; }
    _vgBusy = true; render();
    const r = await tryPost('start7', '/api/leadpot-lead-7daagse-starten', { lead_id: _detail.leadId, toestemming });
    _vgBusy = false;
    if (r && r.__error) { toast('Starten mislukt: ' + r.__error); render(); return; }
    toast(r && r.soort === 'nieuw' ? '7-daagse gestart.' : 'Deze persoon had al toegang in het LMS.');
    fetchVoortgang();
    fetchTijdlijn();
  };

  async function doActie(body, okMsg) {
    if (_detailBusy || !_detail.leadId) return;
    _detailBusy = true; render();
    const r = await tryPost('actie', '/api/leadpot-lead-actie', { lead_id: _detail.leadId, ...body });
    _detailBusy = false;
    if (r && r.__error) { toast('Mislukt: ' + r.__error); render(); return; }
    if (okMsg) toast(okMsg);
    fetchTijdlijn();   // tijdlijn herladen
    fetchMijn(true);   // tellers/status in de lijst bijwerken
  }

  window.__lpmNotitie = () => {
    const el = document.getElementById('lpm-notitie');
    const tekst = el ? String(el.value || '').trim() : '';
    if (!tekst) { toast('Typ eerst een notitie.'); return; }
    doActie({ actie: 'notitie', tekst }, 'Notitie toegevoegd.');
  };
  window.__lpmStatus = (status) => doActie({ actie: 'status', status }, 'Status bijgewerkt.');
  window.__lpmAfspraak = () => {
    const d = document.getElementById('lpm-afspr-datum');
    const t = document.getElementById('lpm-afspr-tijd');
    const o = document.getElementById('lpm-afspr-oms');
    const datum = d ? String(d.value || '').trim() : '';
    const tijd = t ? String(t.value || '').trim() : '';
    const omschrijving = o ? String(o.value || '').trim() : '';
    if (!datum || !tijd) { toast('Kies een datum en tijd.'); return; }
    doActie({ actie: 'afspraak', datum, tijd, omschrijving }, 'Vervolgafspraak gezet.');
  };

  window.__lpmQr = async (code) => {
    _qr.open = true; _qr.loading = true; _qr.error = null; _qr.code = code;
    _qr.png = null; _qr.svg = null; _qr.url = null;
    render();
    const j = await tryFetch('qr', '/api/leadpot-qr?code=' + encodeURIComponent(code) + '&bron=kaart');
    _qr.loading = false;
    if (j && j.__error) { _qr.error = j.__error; }
    else { _qr.png = j.png; _qr.svg = j.svg; _qr.url = j.url; }
    render();
  };
  window.__lpmQrClose = () => { _qr.open = false; render(); };

  /* ── Render ─────────────────────────────────────────────────────────── */
  const STATUS_LABEL = { nieuw: 'Nieuw', opgevolgd: 'Opgevolgd', gewonnen: 'Gewonnen', verloren: 'Verloren' };

  function linkKaart(link) {
    if (!link || !link.code) {
      return `<div class="card" style="padding:16px;margin-bottom:16px">
        <div style="font-weight:600;margin-bottom:4px">Je deel-link</div>
        <div style="color:var(--text-3);font-size:13px">Je hebt nog geen leadpot-link. Vraag een beheerder om er een aan te maken.</div>
      </div>`;
    }
    const uit = link.actief === false;
    return `<div class="card" style="padding:16px;margin-bottom:16px">
      <div style="font-weight:600;margin-bottom:8px">Je deel-link${uit ? ' (staat uit)' : ''}</div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <code style="background:var(--surface-2);padding:6px 10px;border-radius:8px;font-size:13px">${esc(link.url)}</code>
        <button class="btn btn-sm" onclick="window.__lpmCopy('${esc(link.url)}')">${svg(I.copy)}Kopieer</button>
        <button class="btn btn-sm" onclick="window.__lpmQr('${esc(link.code)}')">${svg(I.grid)}QR</button>
      </div>
    </div>`;
  }

  function toevoegForm() {
    return `<div class="card" style="padding:16px;margin-bottom:16px">
      <div style="font-weight:600;margin-bottom:10px">Lead handmatig toevoegen</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;max-width:620px">
        <input id="lpm-voornaam" class="input" placeholder="Voornaam" />
        <input id="lpm-achternaam" class="input" placeholder="Achternaam" />
        <input id="lpm-email" class="input" type="email" placeholder="E-mail (verplicht)" />
        <input id="lpm-telefoon" class="input" placeholder="Telefoon" />
      </div>
      <label style="display:flex;gap:8px;align-items:flex-start;margin-top:12px;font-size:13px;max-width:620px">
        <input id="lpm-toestemming" type="checkbox" style="margin-top:2px" />
        <span>De lead geeft toestemming om benaderd te worden en in de leadpot te worden opgenomen.</span>
      </label>
      <label style="display:flex;gap:8px;align-items:center;margin-top:8px;font-size:13px">
        <input id="lpm-toegang" type="checkbox" />
        <span>Geef meteen toegang tot de 7-daagse</span>
      </label>
      <div style="margin-top:12px">
        <button class="btn btn-primary btn-sm" onclick="window.__lpmToevoegen()" ${_busy ? 'disabled' : ''}>${svg(I.plus)}Toevoegen</button>
      </div>
    </div>`;
  }

  function statusBalk(per) {
    const p = per || {};
    const cel = (k) => `<div style="flex:1;min-width:110px;background:var(--surface-2);border-radius:10px;padding:10px 12px">
      <div style="font-size:22px;font-weight:700">${Number(p[k] || 0)}</div>
      <div style="font-size:12px;color:var(--text-3)">${STATUS_LABEL[k]}</div>
    </div>`;
    return `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px">
      ${cel('nieuw')}${cel('opgevolgd')}${cel('gewonnen')}${cel('verloren')}
    </div>`;
  }

  function leadsLijst(leads) {
    const rijen = asArr(leads);
    if (rijen.length === 0) {
      return `<div style="color:var(--text-3);font-size:13px;padding:8px 0">Nog geen leads in je pot.</div>`;
    }
    const body = rijen.map((l) => {
      const naam = esc(l.naam || l.email || 'onbekend');
      const status = esc(STATUS_LABEL[l.status] || l.status || '');
      const bron = esc(l.bron || '');
      const datum = l.aangemaakt ? esc(String(l.aangemaakt).slice(0, 10)) : '';
      const naamJs = String(l.naam || l.email || '').replace(/'/g, "\\'");
      return `<tr style="cursor:pointer" onclick="window.__lpmOpen('${esc(l.id)}','${esc(naamJs)}')">
        <td style="padding:6px 8px">${naam}</td>
        <td style="padding:6px 8px;color:var(--text-2)">${esc(l.email || '')}</td>
        <td style="padding:6px 8px">${status}</td>
        <td style="padding:6px 8px;color:var(--text-3)">${bron}</td>
        <td style="padding:6px 8px;color:var(--text-3)">${datum}</td>
      </tr>`;
    }).join('');
    return `<div class="card" style="padding:4px 8px">
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="text-align:left;color:var(--text-3)">
          <th style="padding:6px 8px">Naam</th><th style="padding:6px 8px">E-mail</th>
          <th style="padding:6px 8px">Status</th><th style="padding:6px 8px">Bron</th>
          <th style="padding:6px 8px">Aangemaakt</th>
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
  }

  function qrModal() {
    if (!_qr.open) return '';
    let inhoud;
    if (_qr.loading) inhoud = `<div style="padding:24px;text-align:center;color:var(--text-3)">QR laden…</div>`;
    else if (_qr.error) inhoud = `<div style="padding:24px;color:var(--danger)">QR mislukt: ${esc(_qr.error)}</div>`;
    else inhoud = `<div style="text-align:center">
      ${_qr.png ? `<img src="${esc(_qr.png)}" alt="QR" style="width:220px;height:220px" />` : ''}
      <div style="font-size:12px;color:var(--text-3);margin-top:8px">${esc(_qr.url || '')}</div>
    </div>`;
    return `<div style="position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:50" onclick="window.__lpmQrClose()">
      <div class="card" style="padding:20px;max-width:320px" onclick="event.stopPropagation()">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
          <div style="font-weight:600">QR-code</div>
          <button class="btn btn-sm" onclick="window.__lpmQrClose()">Sluiten</button>
        </div>
        ${inhoud}
      </div>
    </div>`;
  }

  function tijdlijnItems(items) {
    const rijen = asArr(items);
    if (rijen.length === 0) return `<div style="color:var(--text-3);font-size:13px">Nog niets vastgelegd.</div>`;
    const soortLabel = { notitie: 'Notitie', status: 'Status', afspraak: 'Afspraak', call: 'Belpoging', whatsapp: 'WhatsApp', spraakbericht: 'Spraakbericht', ingepland: 'Ingepland', agenda_doorgestuurd: 'Agenda', agenda_herinnering: 'Herinnering' };
    return rijen.map((it) => {
      const wanneer = it.tijdstip ? esc(String(it.tijdstip).slice(0, 16).replace('T', ' ')) : '';
      const wie = it.auteur ? ' · ' + esc(it.auteur) : '';
      return `<div style="padding:8px 0;border-top:1px solid var(--border)">
        <div style="font-size:12px;color:var(--text-3)">${esc(soortLabel[it.soort] || it.soort)} · ${wanneer}${wie}</div>
        <div style="font-size:13px;margin-top:2px">${esc(it.tekst || '')}</div>
      </div>`;
    }).join('');
  }

  function voortgangBlok() {
    const vg = _detail.vgData;
    let inhoud;
    if (_detail.vgLoading && !vg) {
      inhoud = `<div style="color:var(--text-3);font-size:13px">Voortgang laden…</div>`;
    } else if (_detail.vgError) {
      inhoud = `<div style="color:var(--text-3);font-size:13px">Voortgang niet beschikbaar.</div>`;
    } else if (vg) {
      const heeft = !!vg.heeft_lab_account;
      const statusLabel = esc((vg.status && vg.status.label) || (heeft ? 'Lab-account' : 'Geen Lab-account'));
      const tot = vg.toegang_tot ? esc(String(vg.toegang_tot).slice(0, 10)) : null;
      const s = vg.sessie;
      const sessieRegel = s
        ? `Stap ${Number(s.stap || 0)}${s.stappen ? ' van ' + Number(s.stappen) : ''} · ${Number(s.voortgang || 0)}%${s.minuten != null ? ' · ' + Number(s.minuten) + ' min' : ''}`
        : null;
      const aantal = Number(vg.verleng_aantal || 0);
      const max = Number(vg.verleng_max || 2);
      const verlengUit = !heeft || aantal >= max || _vgBusy;
      const verlengBtn = `<button class="btn btn-sm" onclick="window.__lpmVerleng()" ${verlengUit ? 'disabled' : ''}>Verleng 7 dagen (${aantal}/${max})</button>`;
      const geenAccount = !heeft
        ? `<div style="font-size:12px;color:var(--text-3);margin-top:4px">Deze lead heeft nog geen 7-daagse.</div>
           <label style="display:flex;gap:8px;align-items:flex-start;margin-top:8px;font-size:12px">
             <input id="lpm-7d-toestemming" type="checkbox" style="margin-top:2px" />
             <span>De lead geeft toestemming voor een 7-daagse account en om benaderd te worden.</span>
           </label>
           <div style="margin-top:6px"><button class="btn btn-primary btn-sm" onclick="window.__lpmStart7()" ${_vgBusy ? 'disabled' : ''}>7-daagse starten</button></div>`
        : '';
      inhoud = `
        <div style="font-size:13px">${statusLabel}${tot ? ` · toegang tot ${tot}` : ''}</div>
        ${sessieRegel ? `<div style="font-size:12px;color:var(--text-3);margin-top:2px">${esc(sessieRegel)}</div>` : ''}
        ${heeft ? `<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;align-items:center">${verlengBtn}</div>` : ''}
        ${geenAccount}`;
    } else {
      inhoud = `<div style="color:var(--text-3);font-size:13px">Voortgang laden…</div>`;
    }
    return `<div style="margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid var(--border)">
      <div style="font-size:12px;color:var(--text-3);margin-bottom:4px">7-daagse</div>
      ${inhoud}
    </div>`;
  }

  function detailModal() {
    if (!_detail.open) return '';
    let body;
    if (_detail.loading && !_detail.data) body = `<div style="padding:16px;color:var(--text-3)">Laden…</div>`;
    else if (_detail.error) body = `<div style="padding:16px;color:var(--danger)">Kon de tijdlijn niet laden: ${esc(_detail.error)}</div>`;
    else {
      const d = _detail.data || {};
      const vs = d.volgende_stap ? `<div style="background:var(--surface-2);border-radius:8px;padding:8px 10px;font-size:13px;margin-bottom:12px"><b>Volgende stap:</b> ${esc(d.volgende_stap)}</div>` : '';
      const statusKnop = (s, l) => `<button class="btn btn-sm" onclick="window.__lpmStatus('${s}')" ${_detailBusy ? 'disabled' : ''}>${l}</button>`;
      body = `
        ${vs}
        <div style="margin-bottom:10px">
          <div style="font-size:12px;color:var(--text-3);margin-bottom:4px">Status</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${statusKnop('nieuw', 'Nieuw')}${statusKnop('opgevolgd', 'Opgevolgd')}${statusKnop('gewonnen', 'Gewonnen')}${statusKnop('verloren', 'Verloren')}
          </div>
        </div>
        <div style="margin-bottom:10px">
          <div style="font-size:12px;color:var(--text-3);margin-bottom:4px">Notitie</div>
          <textarea id="lpm-notitie" class="input" rows="2" style="width:100%" placeholder="Wat is er gebeurd?"></textarea>
          <div style="margin-top:6px"><button class="btn btn-primary btn-sm" onclick="window.__lpmNotitie()" ${_detailBusy ? 'disabled' : ''}>Notitie toevoegen</button></div>
        </div>
        <div style="margin-bottom:14px">
          <div style="font-size:12px;color:var(--text-3);margin-bottom:4px">Vervolgafspraak</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <input id="lpm-afspr-datum" class="input" type="date" />
            <input id="lpm-afspr-tijd" class="input" type="time" />
            <input id="lpm-afspr-oms" class="input" placeholder="Omschrijving" style="min-width:160px" />
            <button class="btn btn-sm" onclick="window.__lpmAfspraak()" ${_detailBusy ? 'disabled' : ''}>Inplannen</button>
          </div>
        </div>
        <div style="font-size:12px;color:var(--text-3);margin-bottom:2px">Tijdlijn</div>
        ${tijdlijnItems(d.items)}`;
    }
    return `<div style="position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:50;padding:16px" onclick="window.__lpmDetailClose()">
      <div class="card" style="padding:18px;max-width:560px;width:100%;max-height:85vh;overflow:auto" onclick="event.stopPropagation()">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
          <div style="font-weight:600">${esc(_detail.naam || 'Lead')}</div>
          <button class="btn btn-sm" onclick="window.__lpmDetailClose()">Sluiten</button>
        </div>
        ${voortgangBlok()}
        ${body}
      </div>
    </div>`;
  }

  function overzichtView() {
    if (!_live.fetched && !_live.loading) fetchMijn(false);
    let body;
    if (_live.loading && !_live.data) body = `<div style="color:var(--text-3);padding:16px">Laden…</div>`;
    else if (_live.error) body = `<div class="card" style="padding:16px;color:var(--danger)">Kon de leadpot niet laden: ${esc(_live.error)}</div>`;
    else {
      const d = _live.data || {};
      body = `${linkKaart(d.link)}${toevoegForm()}${statusBalk(d.per_status)}${leadsLijst(d.leads)}`;
    }
    return `<div style="max-width:1000px;margin:0 auto;padding:4px 0 40px">
      <h2 style="margin:0 0 4px">Mijn leadpot</h2>
      <p style="margin:0 0 18px;color:var(--text-2);font-size:13px">Je eigen leads, je deel-link en handmatig toevoegen.</p>
      ${body}
      ${qrModal()}
      ${detailModal()}
    </div>`;
  }

  /* ── Registratie ────────────────────────────────────────────────────── */
  window.DFO.VIEWS['mijn-leadpot/Overzicht'] = overzichtView;
  if (typeof window.KV_V2_ADD === 'function') window.KV_V2_ADD('mijn-leadpot');
  else { (window.KV_V2_PENDING = window.KV_V2_PENDING || []).push('mijn-leadpot'); }
})();

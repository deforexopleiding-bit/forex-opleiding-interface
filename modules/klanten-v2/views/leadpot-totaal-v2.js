// modules/klanten-v2/views/leadpot-totaal-v2.js
//
// Leadpot: Totaaloverzicht (v2) — wens a. Voor Jeffrey en Maxim: alle leads van
// alle mentoren, met filters (mentor, bron, status, periode) en tellers per
// mentor. Registreert als tab onder de bestaande "leadpot"-groep (beheerder-only).
//
// Endpoint:
//   GET /api/leadpot-totaal?mentor=&bron=&status=&periode=
//     -> { filters, mentoren, bronnen, per_mentor, leads, totaal }
//
// Dashboard-veilig: 8s timeout, per-fetch loading-guard, geen render-loop,
// uncontrolled selects (de selectie staat in _filters, niet in de DOM).

(function () {
  if (!window.DFO) { console.error('[leadpot-totaal-v2] DFO shell niet geladen.'); return; }
  if (!window.KV_V2 || !window.KV_V2.helpers) { console.error('[leadpot-totaal-v2] KV_V2.helpers niet geladen.'); return; }

  const { render } = window.DFO;
  const H = window.KV_V2.helpers;

  const asArr = (v) => (Array.isArray(v) ? v : []);
  const esc = (v) => (H.esc ? H.esc(v) : String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

  async function tryFetch(label, url, timeoutMs = 8000) {
    try {
      if (!window.KV || typeof window.KV.authedJson !== 'function') throw new Error('KV.authedJson nog niet geladen');
      return await Promise.race([
        window.KV.authedJson(url),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
      ]);
    } catch (e) {
      console.warn('[leadpot-totaal-v2] fetch fail:', label, '→', e?.message || e);
      return { __error: e?.message || 'onbekende fout', __status: e?.status || null };
    }
  }

  const STATUS_LABEL = { nieuw: 'Nieuw', opgevolgd: 'Opgevolgd', gewonnen: 'Gewonnen', verloren: 'Verloren' };
  const PERIODE_LABEL = { '': 'Alles', dag: 'Vandaag', week: 'Deze week', maand: 'Deze maand', jaar: 'Dit jaar' };

  const _tot = { loading: false, fetched: false, error: null, status: null, data: null, _seq: 0 };
  const _filters = { mentor: '', bron: '', status: '', periode: '' };

  function queryString() {
    const q = new URLSearchParams();
    if (_filters.mentor) q.set('mentor', _filters.mentor);
    if (_filters.bron) q.set('bron', _filters.bron);
    if (_filters.status) q.set('status', _filters.status);
    if (_filters.periode) q.set('periode', _filters.periode);
    const s = q.toString();
    return s ? ('?' + s) : '';
  }

  async function fetchTotaal(force) {
    const st = _tot;
    if (st.loading && !force) return;
    st.loading = true; st.error = null; st.status = null;
    const seq = ++st._seq;
    render();
    const j = await tryFetch('totaal', '/api/leadpot-totaal' + queryString());
    if (seq !== st._seq) return;
    st.loading = false; st.fetched = true;
    if (j && j.__error) { st.error = j.__error; st.status = j.__status || null; st.data = null; }
    else { st.data = j; }
    render();
  }

  window.__lptFilter = (key, value) => {
    if (!(key in _filters)) return;
    _filters[key] = String(value || '');
    fetchTotaal(true);
  };
  window.__lptReset = () => {
    _filters.mentor = ''; _filters.bron = ''; _filters.status = ''; _filters.periode = '';
    fetchTotaal(true);
  };

  function selFilter(id, key, opties) {
    const huidig = _filters[key];
    const regels = opties.map((o) =>
      `<option value="${esc(o.value)}"${o.value === huidig ? ' selected' : ''}>${esc(o.label)}</option>`).join('');
    return `<select id="${id}" class="input" style="min-width:160px" onchange="window.__lptFilter('${key}', this.value)">${regels}</select>`;
  }

  function filterBalk(d) {
    const mentorOpties = [{ value: '', label: 'Alle mentoren' }]
      .concat(asArr(d.mentoren).map((m) => ({ value: m.id, label: m.naam })));
    const bronOpties = [{ value: '', label: 'Alle bronnen' }]
      .concat(asArr(d.bronnen).map((b) => ({ value: b, label: b })));
    const statusOpties = [{ value: '', label: 'Alle statussen' }]
      .concat(['nieuw', 'opgevolgd', 'gewonnen', 'verloren'].map((s) => ({ value: s, label: STATUS_LABEL[s] })));
    const periodeOpties = ['', 'dag', 'week', 'maand', 'jaar'].map((p) => ({ value: p, label: PERIODE_LABEL[p] }));
    const actief = _filters.mentor || _filters.bron || _filters.status || _filters.periode;
    return `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:16px">
      ${selFilter('lpt-mentor', 'mentor', mentorOpties)}
      ${selFilter('lpt-bron', 'bron', bronOpties)}
      ${selFilter('lpt-status', 'status', statusOpties)}
      ${selFilter('lpt-periode', 'periode', periodeOpties)}
      ${actief ? `<button class="btn btn-ghost btn-sm" onclick="window.__lptReset()">Wis filters</button>` : ''}
    </div>`;
  }

  function perMentorTabel(rijen) {
    const rows = asArr(rijen);
    if (rows.length === 0) return `<div style="color:var(--text-3);font-size:13px;padding:8px 0">Geen leads in deze selectie.</div>`;
    const body = rows.map((m) => `<tr style="border-top:1px solid var(--border)">
      <td style="padding:8px 12px">${esc(m.naam)}</td>
      <td style="padding:8px 12px;text-align:right;font-weight:600">${Number(m.totaal || 0)}</td>
      <td style="padding:8px 12px;text-align:right;color:var(--text-2)">${Number(m.nieuw || 0)}</td>
      <td style="padding:8px 12px;text-align:right;color:var(--text-2)">${Number(m.opgevolgd || 0)}</td>
      <td style="padding:8px 12px;text-align:right;color:var(--text-2)">${Number(m.gewonnen || 0)}</td>
      <td style="padding:8px 12px;text-align:right;color:var(--text-2)">${Number(m.verloren || 0)}</td>
    </tr>`).join('');
    return `<div style="border:1px solid var(--border);border-radius:12px;overflow:hidden;background:var(--surface);margin-bottom:18px">
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="background:var(--surface-2);text-align:left;color:var(--text-3);font-size:12px">
          <th style="padding:8px 12px">Mentor</th>
          <th style="padding:8px 12px;text-align:right">Totaal</th>
          <th style="padding:8px 12px;text-align:right">Nieuw</th>
          <th style="padding:8px 12px;text-align:right">Opgevolgd</th>
          <th style="padding:8px 12px;text-align:right">Gewonnen</th>
          <th style="padding:8px 12px;text-align:right">Verloren</th>
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
  }

  function leadsTabel(leads) {
    const rows = asArr(leads);
    if (rows.length === 0) return `<div style="color:var(--text-3);font-size:13px;padding:8px 0">Geen leads in deze selectie.</div>`;
    const body = rows.map((l) => {
      const naam = esc(l.naam || l.email || 'onbekend');
      const status = esc(STATUS_LABEL[l.status] || l.status || '');
      const sinds = l.bestond_al_sinds
        ? `<div style="font-size:11px;color:var(--text-3)">bestond al sinds ${esc(String(l.bestond_al_sinds).slice(0, 10))}</div>` : '';
      const verzet = l.verzet_naar_zichzelf
        ? ` <span style="font-size:11px;color:var(--warning,#b45309);background:var(--surface-2);border-radius:6px;padding:1px 6px">verzet naar zichzelf</span>` : '';
      const datum = l.aangemaakt ? esc(String(l.aangemaakt).slice(0, 10)) : '';
      return `<tr style="border-top:1px solid var(--border)">
        <td style="padding:8px 12px">${naam}<div style="font-size:12px;color:var(--text-2)">${esc(l.email || '')}</div></td>
        <td style="padding:8px 12px">${esc(l.eigenaar_naam || '')}${verzet}${sinds}</td>
        <td style="padding:8px 12px">${status}</td>
        <td style="padding:8px 12px;color:var(--text-3)">${esc(l.bron || '')}</td>
        <td style="padding:8px 12px;color:var(--text-3)">${datum}</td>
      </tr>`;
    }).join('');
    return `<div style="border:1px solid var(--border);border-radius:12px;overflow:hidden;background:var(--surface)">
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="background:var(--surface-2);text-align:left;color:var(--text-3);font-size:12px">
          <th style="padding:8px 12px">Lead</th><th style="padding:8px 12px">Mentor</th>
          <th style="padding:8px 12px">Status</th><th style="padding:8px 12px">Bron</th>
          <th style="padding:8px 12px">Aangemaakt</th>
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
  }

  function totaaloverzichtView() {
    if (!_tot.fetched && !_tot.loading) fetchTotaal();
    let body;
    if (_tot.loading && !_tot.data) body = `<div style="padding:40px;text-align:center;color:var(--text-3)">Laden…</div>`;
    else if (_tot.error && _tot.status === 403) body = `<div style="padding:24px;border:1px solid var(--border);border-radius:12px;background:var(--surface);color:var(--text-2)">Alleen Jeffrey en Maxim kunnen het totaaloverzicht zien.</div>`;
    else if (_tot.error) body = `<div class="card" style="padding:16px;color:var(--danger)"><div style="font-weight:600;margin-bottom:4px">Kon het overzicht niet laden</div><div style="font-size:13px;line-height:1.5;word-break:break-word;white-space:pre-wrap">${esc(_tot.error)}</div></div>`;
    else {
      const d = _tot.data || {};
      const getoond = asArr(d.leads).length;
      const afkapNoot = d.afgekapt
        ? `<div style="font-size:12px;color:var(--text-3);margin-bottom:6px">Tabel toont de nieuwste ${getoond} van ${Number(d.totaal || 0)} leads. De tellers hierboven zijn over de volledige selectie.</div>`
        : '';
      body = `${filterBalk(d)}
        <div style="font-size:12px;color:var(--text-3);margin-bottom:6px">Per mentor (${Number(d.totaal || 0)} leads in deze selectie)</div>
        ${perMentorTabel(d.per_mentor)}
        ${afkapNoot}
        ${leadsTabel(d.leads)}`;
    }
    return `<div style="max-width:1100px;margin:0 auto;padding:4px 0 40px">
      <h2 style="margin:0 0 4px">Leadpot: totaaloverzicht</h2>
      <p style="margin:0 0 18px;color:var(--text-2);font-size:13px">Alle leads van alle mentoren. Filter op mentor, bron, status en periode.</p>
      ${body}
    </div>`;
  }

  /* ── Registratie ─────────────────────────────────────────────────────── */
  window.DFO.VIEWS['leadpot/Totaaloverzicht'] = totaaloverzichtView;
  if (typeof window.KV_V2_ADD === 'function') window.KV_V2_ADD('leadpot');
  else { (window.KV_V2_PENDING = window.KV_V2_PENDING || []).push('leadpot'); }
})();

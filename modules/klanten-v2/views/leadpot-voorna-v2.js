// modules/klanten-v2/views/leadpot-voorna-v2.js
//
// TIJDELIJK (B7) — "Leadpot > Voor-na calls": het alleen-lezen voor/na-rapport
// van de koppel-bewuste call-telling, met één klik. Roept GET
// /api/leadpot-verleng-diff aan (admin, super_admin/manager) en toont per mentor
// hoeveel studenten een andere calls_done krijgen, met het min/max verschil, plus
// een totaalregel. Alleen voor de merge-beoordeling; mag daarna weg (samen met
// het endpoint en de nav-tab).

(function () {
  if (!window.DFO) { console.error('[leadpot-voorna-v2] DFO shell niet geladen.'); return; }
  if (!window.KV_V2 || !window.KV_V2.helpers) { console.error('[leadpot-voorna-v2] KV_V2.helpers niet geladen.'); return; }

  const { render } = window.DFO;
  const H = window.KV_V2.helpers;

  const asArr = (v) => (Array.isArray(v) ? v : []);
  const esc = (v) => (H.esc ? H.esc(v) : String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

  async function tryFetch(label, url, timeoutMs = 30000) {
    try {
      if (!window.KV || typeof window.KV.authedJson !== 'function') throw new Error('KV.authedJson nog niet geladen');
      return await Promise.race([
        window.KV.authedJson(url),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
      ]);
    } catch (e) {
      console.warn('[leadpot-voorna-v2] fetch fail:', label, '→', e?.message || e);
      return { __error: e?.message || 'onbekende fout', __status: e?.status || null };
    }
  }

  const _live = { loading: false, fetched: false, error: null, data: null, _seq: 0 };

  async function fetchRapport(force) {
    const st = _live;
    if (st.loading || (st.fetched && !st.error && !force)) return;
    st.loading = true; st.error = null;
    const seq = ++st._seq;
    render();
    const j = await tryFetch('diff', '/api/leadpot-verleng-diff');
    if (seq !== st._seq) return;
    st.loading = false; st.fetched = true;
    if (j && j.__error) { st.error = j.__error; st.data = null; }
    else { st.data = j; }
    render();
  }

  window.__lpvnHerlaad = () => fetchRapport(true);

  function tabel(mentoren) {
    const rijen = mentoren.map((m) => `<tr>
      <td style="padding:8px 10px;border-bottom:1px solid var(--border)">${esc(m.mentor_naam)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid var(--border);text-align:right">${esc(m.veranderd)} / ${esc(m.totaal)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid var(--border);text-align:right">${esc(m.min_verschil)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid var(--border);text-align:right">${esc(m.max_verschil)}</td>
    </tr>`).join('');
    return `<table style="width:100%;border-collapse:collapse;font-size:13px">
      <thead><tr style="text-align:left;color:var(--text-3);font-size:11px">
        <th style="padding:8px 10px">Mentor</th>
        <th style="padding:8px 10px;text-align:right">Veranderd / totaal</th>
        <th style="padding:8px 10px;text-align:right">Min verschil</th>
        <th style="padding:8px 10px;text-align:right">Max verschil</th>
      </tr></thead>
      <tbody>${rijen}</tbody>
    </table>`;
  }

  function voornaView() {
    if (!_live.fetched && !_live.loading) fetchRapport(false);
    let body;
    if (_live.loading && !_live.data) {
      body = `<div style="color:var(--text-3);padding:16px">Rapport berekenen… (leest alle studenten en sessies, kan even duren)</div>`;
    } else if (_live.error) {
      body = `<div class="card" style="padding:16px;color:var(--danger)">Kon het rapport niet laden: ${esc(_live.error)}</div>`;
    } else {
      const d = _live.data || {};
      const mentoren = asArr(d.mentoren);
      const kop = `<div class="card" style="padding:14px;margin-bottom:12px">
        <div style="font-size:13px;color:var(--text-2)">Verschil = na (koppel-bewust) minus voor (oude telling) in calls_done per student.</div>
        <div style="display:flex;gap:22px;margin-top:10px;flex-wrap:wrap">
          <div><div style="font-size:11px;color:var(--text-3)">Studenten totaal</div><div style="font-weight:600;font-size:18px">${esc(d.totaal_studenten ?? '-')}</div></div>
          <div><div style="font-size:11px;color:var(--text-3)">Met ander calls_done</div><div style="font-weight:600;font-size:18px">${esc(d.totaal_veranderd ?? '-')}</div></div>
          <div><div style="font-size:11px;color:var(--text-3)">In een koppel</div><div style="font-weight:600;font-size:18px">${esc(d.aantal_koppelleden ?? '-')}</div></div>
        </div>
      </div>`;
      body = kop + (mentoren.length
        ? `<div class="card" style="padding:0;overflow:hidden">${tabel(mentoren)}</div>`
        : `<div class="card" style="padding:16px;color:var(--text-2)">Geen enkele student krijgt een andere calls_done. De koppel-telling verandert niets aan de huidige cijfers.</div>`);
    }
    return `<div style="max-width:800px;margin:0 auto;padding:4px 0 40px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:4px">
        <h2 style="margin:0">Voor-na calls</h2>
        <button class="btn btn-sm" onclick="window.__lpvnHerlaad()" ${_live.loading ? 'disabled' : ''}>Opnieuw berekenen</button>
      </div>
      <p style="margin:0 0 18px;color:var(--text-2);font-size:13px">Tijdelijk rapport voor de B7-merge: wat de koppel-bewuste call-telling verandert, per mentor. Alleen lezen.</p>
      ${body}
    </div>`;
  }

  /* ── Registratie ────────────────────────────────────────────────────── */
  window.DFO.VIEWS['leadpot/Voor-na calls'] = voornaView;
  if (typeof window.KV_V2_ADD === 'function') window.KV_V2_ADD('leadpot');
})();

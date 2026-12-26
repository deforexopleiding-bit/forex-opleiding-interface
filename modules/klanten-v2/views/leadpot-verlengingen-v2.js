// modules/klanten-v2/views/leadpot-verlengingen-v2.js
//
// "Mijn leadpot > Verlengingen" (v2, B7) — de eigen studenten van de mentor die
// aandacht nodig hebben:
//   - mentorship met 6 calls of minder over (oplopend);
//   - membership dat binnen 90 dagen afloopt;
//   - mentorship zonder bekend totaal ("totaal onbekend").
// De calls zijn koppel-bewust geteld (sessies van alle koppelleden), net als
// de LMS-teller.
//
// Endpoint: GET /api/leadpot-verlengingen -> { ok, linked, reden?, vandaag, lijst }
// Dashboard-veilig: 8s timeout, loading-guard, geen render-loop.

(function () {
  if (!window.DFO) { console.error('[leadpot-verlengingen-v2] DFO shell niet geladen.'); return; }
  if (!window.KV_V2 || !window.KV_V2.helpers) { console.error('[leadpot-verlengingen-v2] KV_V2.helpers niet geladen.'); return; }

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
      console.warn('[leadpot-verlengingen-v2] fetch fail:', label, '→', e?.message || e);
      return { __error: e?.message || 'onbekende fout', __status: e?.status || null };
    }
  }

  const _live = { loading: false, fetched: false, error: null, data: null, _seq: 0 };

  async function fetchLijst(force) {
    const st = _live;
    if (st.loading || (st.fetched && !st.error && !force)) return;
    st.loading = true; st.error = null;
    const seq = ++st._seq;
    render();
    const j = await tryFetch('verlengingen', '/api/leadpot-verlengingen');
    if (seq !== st._seq) return;
    st.loading = false; st.fetched = true;
    if (j && j.__error) { st.error = j.__error; st.data = null; }
    else { st.data = j; }
    render();
  }

  window.__lpvHerlaad = () => fetchLijst(true);

  /* ── Render ─────────────────────────────────────────────────────────── */
  function badge(tekst, kleur) {
    const c = kleur || 'var(--text-3)';
    return `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:color-mix(in srgb, ${c} 14%, transparent);color:${c}">${esc(tekst)}</span>`;
  }

  function rij(s) {
    const naam = s.name || s.email || 'Student';
    const prog = s.program ? esc(s.program) : '';
    let rechts;
    if (s.categorie === 'mentorship') {
      const kleur = s.calls_over <= 2 ? 'var(--danger)' : (s.calls_over <= 4 ? 'var(--warning, #d97706)' : 'var(--text-2)');
      rechts = badge(s.calls_over + ' calls over', kleur)
        + `<span style="font-size:11px;color:var(--text-3);margin-left:8px">${esc(s.calls_1on1_done)} / ${esc(s.calls_1on1_total)}</span>`;
    } else if (s.categorie === 'membership') {
      rechts = badge(s.label, 'var(--text-2)');
    } else {
      rechts = badge('totaal onbekend', 'var(--text-3)');
    }
    const tel = s.telefoon ? `<span style="font-size:11px;color:var(--text-3)">${esc(s.telefoon)}</span>` : '';
    const mail = s.email ? `<span style="font-size:11px;color:var(--text-3)">${esc(s.email)}</span>` : '';
    return `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;border-bottom:1px solid var(--border)">
      <div style="min-width:0">
        <div style="font-weight:600;font-size:13px">${esc(naam)}${prog ? ` <span style="font-weight:400;color:var(--text-3);font-size:11px">(${prog})</span>` : ''}</div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:2px">${mail}${tel}</div>
      </div>
      <div style="white-space:nowrap;text-align:right">${rechts}</div>
    </div>`;
  }

  function sectie(titel, hint, items) {
    if (!items.length) return '';
    return `<div class="card" style="padding:0;margin-bottom:14px;overflow:hidden">
      <div style="padding:10px 12px;border-bottom:1px solid var(--border);background:var(--surface-2, transparent)">
        <div style="font-weight:600;font-size:13px">${esc(titel)} <span style="color:var(--text-3);font-weight:400">(${items.length})</span></div>
        ${hint ? `<div style="font-size:11px;color:var(--text-3);margin-top:1px">${esc(hint)}</div>` : ''}
      </div>
      ${items.map(rij).join('')}
    </div>`;
  }

  function verlengingenView() {
    if (!_live.fetched && !_live.loading) fetchLijst(false);
    let body;
    if (_live.loading && !_live.data) {
      body = `<div style="color:var(--text-3);padding:16px">Laden…</div>`;
    } else if (_live.error) {
      body = `<div class="card" style="padding:16px;color:var(--danger)">Kon de verlengingenlijst niet laden: ${esc(_live.error)}</div>`;
    } else {
      const d = _live.data || {};
      if (d.linked === false) {
        body = `<div class="card" style="padding:16px;color:var(--text-2)">Nog geen koppeling met het LMS gevonden${d.reden ? ` (${esc(d.reden)})` : ''}. Neem contact op met het kantoor.</div>`;
      } else {
        const lijst = asArr(d.lijst);
        const mentorship = lijst.filter((s) => s.categorie === 'mentorship');
        const membership = lijst.filter((s) => s.categorie === 'membership');
        const onbekend = lijst.filter((s) => s.categorie === 'mentorship_onbekend');
        if (!lijst.length) {
          body = `<div class="card" style="padding:16px;color:var(--text-2)">Geen studenten die nu aandacht nodig hebben.</div>`;
        } else {
          body = sectie('Bijna op', 'Mentorship met 6 calls of minder over.', mentorship)
            + sectie('Membership loopt af', 'Eindigt binnen 90 dagen.', membership)
            + sectie('Totaal onbekend', 'Mentorship zonder bekend aantal calls. Controleer het totaal in het LMS.', onbekend);
        }
      }
    }
    return `<div style="max-width:900px;margin:0 auto;padding:4px 0 40px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:4px">
        <h2 style="margin:0">Verlengingen</h2>
        <button class="btn btn-sm" onclick="window.__lpvHerlaad()" ${_live.loading ? 'disabled' : ''}>Verversen</button>
      </div>
      <p style="margin:0 0 18px;color:var(--text-2);font-size:13px">Studenten die bijna door hun calls heen zijn of van wie de toegang bijna afloopt. Calls zijn koppel-bewust geteld.</p>
      ${body}
    </div>`;
  }

  /* ── Registratie ────────────────────────────────────────────────────── */
  window.DFO.VIEWS['mijn-leadpot/Verlengingen'] = verlengingenView;
  if (typeof window.KV_V2_ADD === 'function') window.KV_V2_ADD('mijn-leadpot');
})();

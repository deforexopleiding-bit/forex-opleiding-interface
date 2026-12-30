/* modules/shared/finance-crediteer.js
 *
 * Crediteer-overzicht (PR-1: read-only startpunt voor de kwartaal-crediteerronde).
 *
 * Toont per klant het aantal openstaande facturen + totaalbedrag + pipeline-fase.
 * Standaard voorgevinkt: klanten met ≥2 open facturen. Handmatig aanpasbaar
 * via checkbox per rij + "Alles" / "≥2 alleen" bulk-knoppen.
 *
 * De actie-knop "Crediteer geselecteerde" staat expliciet disabled — het
 * daadwerkelijk crediteren komt in PR-2 (TL-call + schuld registreren + abo
 * verlengen). Deze PR is puur lezen + selecteren, zodat Jeffrey vooraf kan
 * beoordelen wat de crediteer-scope wordt.
 *
 * Public API: window.FinanceCrediteer.mount({ host: HTMLElement }).
 * Idempotent: tweede aanroep op zelfde host is no-op.
 *
 * RBAC: geen client-side gate; het onderliggende endpoint
 * /api/crediteer-overzicht handhaaft finance.dunning.view (403 als geen recht).
 */
(function () {
  if (window.FinanceCrediteer && window.FinanceCrediteer.__loaded) return;

  const state = {
    host           : null,
    wired          : false,
    loading        : false,
    items          : [],
    totals         : { customers: 0, invoices: 0, total_open_cents: 0, tweeplus_customers: 0 },
    filter         : 'all',              // 'all' | 'tweeplus'
    sortKey        : 'totaal_open',      // totaal_open | aantal | oudste | naam
    sortDir        : 'desc',
    selected       : new Set(),          // Set<customer_id>
    error          : null,
    // PR-2 preview/execute state:
    previewOpen    : false,
    previewLoading : false,
    previewError   : null,
    previewDryRun  : true,               // crediteer_ronde_dry_run zoals de server hem rapporteert
    previewItems   : [],                 // response.items van crediteer-ronde-preview
    previewChosen  : new Map(),          // customer_id -> uuid | CHOICE_ONLY_CREDIT | CHOICE_SKIP | undefined
                                         //   undefined          = nog niet gekozen (bij ≥2 abo's)
                                         //   CHOICE_SKIP        = klant niet meenemen in deze run
                                         //   CHOICE_ONLY_CREDIT = expliciet crediteren zonder verlengen
                                         //   uuid               = te verlengen abonnement
    previewMonths  : new Map(),          // customer_id -> months_override (alleen bij onbekende cyclus)
    executing      : false,
    executeProgress: null,               // { batch, total } tijdens een batch-run
    executeResult  : null,               // geaggregeerd resultaat over alle batches
    // Run-modus. creditOnly = de schakelaar in de footer; previewMode = wat de
    // server in de preview bevestigde ('credit_only' | 'extend_and_credit').
    // In credit_only verlengt de server NOOIT en weigert hij abonnementvelden.
    creditOnly     : false,
    previewMode    : 'extend_and_credit',
    // Vaste scope-lijst (credit_only): { ids, fingerprint } na "Scope-lijst
    // laden". De ronde pakt dan EXACT deze ids — niets uit de tabel, niets op
    // basis van "te laat op de rundag". previewScope = scope_check van de server.
    scope          : null,
    previewScope   : null,
    scopeAck       : false,              // afwijking (afvallers) expliciet gezien
    loader         : null,               // { text, fileName, expected, parsed } in het laad-venster
  };

  // Eindstatus per klant zoals de execute die teruggeeft (+ client-side skip).
  const STATUS_LABEL = {
    verlengd_en_gecrediteerd: { label: 'Verlengd + gecrediteerd', color: '#10b981' },
    gecrediteerd            : { label: 'Gecrediteerd',             color: '#10b981' },
    alleen_gecrediteerd     : { label: 'Alleen gecrediteerd',      color: '#f59e0b' },
    deels_gecrediteerd      : { label: 'Deels gecrediteerd',       color: '#f59e0b' },
    geblokkeerd             : { label: 'Geblokkeerd (niets veranderd)', color: '#f59e0b' },
    overgeslagen            : { label: 'Overgeslagen (geen facturen)',  color: 'var(--text-dim)' },
    overgeslagen_keuze      : { label: 'Overgeslagen (keuze)',          color: 'var(--text-dim)' },
    fout                    : { label: 'FOUT — handmatig nakijken',     color: '#dc2626' },
  };
  const STATUS_ORDER = ['verlengd_en_gecrediteerd', 'gecrediteerd', 'alleen_gecrediteerd', 'deels_gecrediteerd', 'geblokkeerd', 'overgeslagen', 'overgeslagen_keuze', 'fout'];

  const CHOICE_SKIP = '__skip__';
  const CHOICE_ONLY_CREDIT = '__only_credit__';
  const BATCH_SIZE = 5;                  // = MAX_ITEMS_PER_CALL server-side
  const MODE_CREDIT_ONLY = 'credit_only';
  const isCreditOnlyRun = () => state.previewMode === MODE_CREDIT_ONLY;

  // ── Scope-lijst: parsen + vingerafdruk ─────────────────────────────────
  // Recept (gelijk aan de server, api/_lib/crediteer-ronde-core.js):
  // ids oplopend sorteren, joinen met '\n', UTF-8, sha256 hex.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const UUID_ANY = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
  const SCOPE_KEYS = ['factuur_ids', 'invoice_ids', 'ids', 'facturen', 'invoices', 'items'];
  function scopeIdsFromJson(v) {
    if (Array.isArray(v)) {
      if (v.every((x) => typeof x === 'string')) return v;
      if (v.every((x) => x && typeof x === 'object')) return v.map((o) => o.factuur_id ?? o.invoice_id ?? o.id ?? '');
      return null;
    }
    if (v && typeof v === 'object') {
      for (const k of SCOPE_KEYS) if (k in v) { const r = scopeIdsFromJson(v[k]); if (r) return r; }
    }
    return null;
  }
  // JSON (array van ids, array van {factuur_id|invoice_id|id}, of object met
  // factuur_ids/invoice_ids/ids/facturen) — of platte tekst met ids.
  function parseScopeText(text) {
    const t = String(text || '').trim();
    if (!t) return { ids: [], invalid: 0, duplicates: 0, error: null };
    let raw = null;
    if (t[0] === '[' || t[0] === '{') {
      try { raw = scopeIdsFromJson(JSON.parse(t)); } catch (_) { return { ids: [], invalid: 0, duplicates: 0, error: 'Geen geldige JSON' }; }
      if (!raw) return { ids: [], invalid: 0, duplicates: 0, error: 'Onbekend JSON-formaat — verwacht een lijst factuur-ids (of factuur_ids / facturen[].factuur_id)' };
    } else {
      raw = t.match(UUID_ANY) || [];
    }
    const ids = raw.map((x) => String(x).trim().toLowerCase());
    const invalid = ids.filter((x) => !UUID_RE.test(x)).length;
    const duplicates = ids.length - new Set(ids).size;
    return { ids, invalid, duplicates, error: null };
  }
  async function scopeFingerprint(ids) {
    const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(sorted.join('\n')));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  const CAT_LABEL = {
    betaald: 'betaald', al_gecrediteerd: 'al gecrediteerd', geen_tl_id: 'geen Teamleader-id', niet_gevonden: 'niet gevonden',
    niet_vervallen: 'nog niet vervallen', test: 'test', klant_uitgesloten: 'klant uitgesloten', andere: 'andere reden',
  };

  // Eindstatus per factuur (customers[].invoices[].status van de execute).
  const INV_STATUS_LABEL = {
    zou_crediteren : { label: 'zou crediteren', color: 'var(--text-dim)' },
    gecrediteerd   : { label: 'gecrediteerd',   color: '#10b981' },
    mislukt        : { label: 'MISLUKT',        color: '#dc2626' },
    onzeker        : { label: 'ONZEKER',        color: '#dc2626' },
    overgeslagen   : { label: 'overgeslagen',   color: '#f59e0b' },
    niet_uitgevoerd: { label: 'niet uitgevoerd', color: '#f59e0b' },
    geweigerd      : { label: 'geweigerd',      color: 'var(--text-faint)' },
  };

  function usableSubs(it) {
    return (it.subscriptions || []).filter((s) => s.usable === true);
  }
  // Wat er voor deze klant verstuurd wordt, of de reden waarom (nog) niet.
  function planFor(it) {
    const chosen = state.previewChosen.get(it.customer_id);
    if (state.scope) return { ready: true, onlyCredit: true, months: 0 };
    if (isCreditOnlyRun()) {
      // credit_only: geen abonnementkeuze — meenemen (alleen crediteren) of overslaan.
      return chosen === CHOICE_SKIP ? { ready: true, skip: true } : { ready: true, onlyCredit: true, months: 0 };
    }
    if (chosen === undefined) return { ready: false, reason: 'kies een abonnement' };
    if (chosen === CHOICE_SKIP) return { ready: true, skip: true };
    if (chosen === CHOICE_ONLY_CREDIT) return { ready: true, onlyCredit: true, months: 0 };
    const sub = usableSubs(it).find((s) => s.id === chosen);
    if (!sub) return { ready: false, reason: 'gekozen abonnement niet bruikbaar' };
    const p = sub.extension_plan || {};
    if (p.error === 'CYCLE_UNSUPPORTED') {
      const m = Number(state.previewMonths.get(it.customer_id));
      if (Number.isInteger(m) && m >= 1 && m <= 36) return { ready: true, sub, months: m, override: m, basis: 'override' };
      return { ready: false, sub, reason: `cyclus '${p.cycle || 'onbekend'}' — vul het aantal maanden in`, needsMonths: true };
    }
    return { ready: true, sub, months: p.months, basis: p.basis };
  }

  // ── esc: HTML-escape (fallback als AgentShared niet geladen is). ────────
  function esc(s) {
    if (s == null) return '';
    try {
      if (window.AgentShared && typeof window.AgentShared.esc === 'function') {
        return window.AgentShared.esc(s);
      }
    } catch (_) {}
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtCents(cents) {
    const n = Number(cents);
    if (!isFinite(n)) return '—';
    const eur = n / 100;
    return '€ ' + eur.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtDagenTeLaat(dagen, iso) {
    const d = Number(dagen);
    if (!isFinite(d) || d <= 0) {
      return '<span style="color:var(--text-faint)">—</span>';
    }
    const isoStr = iso ? esc(iso) : '';
    return `<span title="Oudste vervaldatum: ${isoStr}">${d} dg</span>`;
  }

  const STAGE_LABELS = {
    nieuw           : 'Nieuw',
    aangemaand      : 'Aangemaand',
    in_gesprek      : 'In gesprek',
    regeling        : 'Regeling',
    brief_verstuurd : 'Brief verstuurd',
    incasso         : 'Incasso',
    afschrijven     : 'Afschrijven',
    opgelost        : 'Opgelost',
  };
  const STAGE_COLORS = {
    nieuw           : '#64748b',
    aangemaand      : '#f59e0b',
    in_gesprek      : '#0ea5e9',
    regeling        : '#8b5cf6',
    brief_verstuurd : '#ec4899',
    incasso         : '#dc2626',
    afschrijven     : '#94a3b8',
    opgelost        : '#10b981',
  };
  function fmtStage(slug) {
    const s = String(slug || 'nieuw').toLowerCase();
    const label = STAGE_LABELS[s] || (s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' '));
    const color = STAGE_COLORS[s] || '#64748b';
    return `<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:${color}22;color:${color};border:1px solid ${color}44">${esc(label)}</span>`;
  }

  // ── Fetch ─────────────────────────────────────────────────────────────
  async function load() {
    state.loading = true;
    state.error = null;
    renderBody();
    try {
      const url = `/api/crediteer-overzicht?sort=${encodeURIComponent(state.sortKey)}&dir=${encodeURIComponent(state.sortDir)}`;
      const res = window.AgentShared && typeof window.AgentShared.apiFetch === 'function'
        ? await window.AgentShared.apiFetch(url)
        : await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) {
        let msg = 'HTTP ' + res.status;
        try { const j = await res.json(); if (j?.error) msg = j.error; } catch (_) {}
        throw new Error(msg);
      }
      const j = await res.json();
      state.items  = Array.isArray(j?.items) ? j.items : [];
      state.totals = j?.totals || state.totals;
      // Default-selectie: alle klanten met heeft_2plus voorgevinkt (alleen bij
      // eerste load — daarna respecteren we bestaande selectie).
      if (!state.wired) {
        state.selected = new Set(state.items.filter((r) => r.heeft_2plus).map((r) => r.customer_id));
      } else {
        // Bij refresh: snoei uit selectie klanten die niet meer bestaan.
        const alive = new Set(state.items.map((r) => r.customer_id));
        for (const id of state.selected) if (!alive.has(id)) state.selected.delete(id);
      }
      state.wired = true;
    } catch (e) {
      state.error = e?.message || String(e);
    } finally {
      state.loading = false;
      renderBody();
    }
  }

  // ── Render ────────────────────────────────────────────────────────────
  function renderShell() {
    if (!state.host) return;
    state.host.innerHTML = `
      <div class="cred-wrap">
        <div class="cred-header">
          <div class="cred-title">
            <h2>Crediteren</h2>
            <p class="cred-subtitle">Startpunt voor de kwartaalronde — selecteer welke klanten je nu gaat crediteren. Klanten met ≥2 open facturen zijn standaard voorgevinkt.</p>
          </div>
          <div style="display:flex;gap:6px;align-items:center">
            <button class="fin-btn" id="credScopeBtn" type="button" title="Crediteer precies de facturen uit een CSV met factuurnummers"><i class="ti ti-list-check"></i> Lijst crediteren</button>
            <button class="sr-ibtn" id="credRefreshBtn" type="button" title="Vernieuwen"><i class="ti ti-refresh"></i></button>
          </div>
        </div>

        <div class="cred-kpis" id="credKpis"></div>

        <div class="cred-toolbar">
          <div class="sr-segments cred-filter">
            <button class="sr-seg active" data-cred-filter="all"      type="button">Alle klanten</button>
            <button class="sr-seg"        data-cred-filter="tweeplus" type="button">Alleen ≥2 facturen</button>
          </div>
          <div class="cred-bulk-actions">
            <button class="fin-btn" id="credSelectAll"      type="button">Alles selecteren</button>
            <button class="fin-btn" id="credSelectTweeplus" type="button">Alleen ≥2 selecteren</button>
            <button class="fin-btn" id="credSelectNone"     type="button">Alles deselecteren</button>
          </div>
        </div>

        <div class="cred-tablewrap sr-tablewrap">
          <table class="sr-table cred-table" id="credTable">
            <thead>
              <tr>
                <th class="cred-cbcol"><input type="checkbox" id="credChkAllHeader" title="Alles op deze pagina" /></th>
                <th data-sort-key="naam">Klant</th>
                <th class="num" data-sort-key="aantal" title="Openstaande facturen"># open</th>
                <th class="num" data-sort-key="totaal_open">Totaal open</th>
                <th class="num" data-sort-key="oudste" title="Dagen sinds oudste vervaldatum">Oudste te laat</th>
                <th>Fase</th>
              </tr>
            </thead>
            <tbody id="credTbody">
              <tr><td colspan="6" style="text-align:center;padding:24px;color:var(--text-faint)">Laden…</td></tr>
            </tbody>
          </table>
        </div>

        <div class="cred-footer">
          <div class="cred-selection-info" id="credSelectionInfo">Nog geen selectie</div>
          <label class="cred-mode-toggle" title="Crediteert alleen de te-late facturen. Abonnementen worden NIET verlengd of aangeraakt.">
            <input type="checkbox" id="credOnlyToggle" /> Alleen crediteren (geen abonnementen verlengen)
          </label>
          <button class="fin-btn primary" id="credRunBtn" type="button" disabled title="Selecteer eerst één of meer klanten">Crediteer geselecteerde</button>
        </div>
      </div>
    `;

    // Wire.
    state.host.querySelector('#credRefreshBtn')?.addEventListener('click', load);
    state.host.querySelector('#credScopeBtn')?.addEventListener('click', () => window.FinanceCrediteerLijst.open());
    state.host.querySelectorAll('[data-cred-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filter = btn.dataset.credFilter || 'all';
        state.host.querySelectorAll('[data-cred-filter]').forEach((b) => {
          b.classList.toggle('active', b.dataset.credFilter === state.filter);
        });
        renderBody();
      });
    });
    state.host.querySelector('#credSelectAll')?.addEventListener('click', () => {
      for (const r of filteredItems()) state.selected.add(r.customer_id);
      renderBody();
    });
    state.host.querySelector('#credSelectTweeplus')?.addEventListener('click', () => {
      state.selected.clear();
      for (const r of state.items) if (r.heeft_2plus) state.selected.add(r.customer_id);
      renderBody();
    });
    state.host.querySelector('#credSelectNone')?.addEventListener('click', () => {
      state.selected.clear();
      renderBody();
    });
    state.host.querySelector('#credChkAllHeader')?.addEventListener('click', (ev) => {
      const on = !!ev.target.checked;
      for (const r of filteredItems()) {
        if (on) state.selected.add(r.customer_id); else state.selected.delete(r.customer_id);
      }
      renderBody();
    });

    // Header-sort: click op th met data-sort-key.
    state.host.querySelectorAll('th[data-sort-key]').forEach((th) => {
      th.style.cursor = 'pointer';
      th.addEventListener('click', () => {
        const key = th.dataset.sortKey;
        if (state.sortKey === key) {
          state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          state.sortKey = key;
          state.sortDir = (key === 'naam') ? 'asc' : 'desc';
        }
        load();
      });
    });

    state.host.querySelector('#credOnlyToggle')?.addEventListener('change', (ev) => {
      const cb = ev.target;
      if (cb.checked && !confirm('Alleen crediteren: de te-late facturen worden gecrediteerd en het bedrag wordt NERGENS heraangeplakt — er wordt geen enkel abonnement verlengd. Deze modus geldt voor de hele run. Doorgaan?')) {
        cb.checked = false;
      }
      state.creditOnly = !!cb.checked;
    });

    // "Crediteer geselecteerde" → open preview-overlay.
    state.host.querySelector('#credRunBtn')?.addEventListener('click', () => {
      if (state.selected.size === 0) return;
      openPreview();
    });
  }

  function filteredItems() {
    if (state.filter === 'tweeplus') return state.items.filter((r) => r.heeft_2plus);
    return state.items;
  }

  function renderBody() {
    if (!state.host) return;
    const tbody = state.host.querySelector('#credTbody');
    const kpis  = state.host.querySelector('#credKpis');
    const info  = state.host.querySelector('#credSelectionInfo');
    if (!tbody) return;

    // KPI-strip.
    if (kpis) {
      kpis.innerHTML = `
        <div class="cred-kpi">
          <div class="cred-kpi-label">Klanten met open facturen</div>
          <div class="cred-kpi-val">${state.totals.customers || 0}</div>
        </div>
        <div class="cred-kpi">
          <div class="cred-kpi-label">≥ 2 open facturen</div>
          <div class="cred-kpi-val" style="color:#dc2626">${state.totals.tweeplus_customers || 0}</div>
        </div>
        <div class="cred-kpi">
          <div class="cred-kpi-label">Totaal open facturen</div>
          <div class="cred-kpi-val">${state.totals.invoices || 0}</div>
        </div>
        <div class="cred-kpi">
          <div class="cred-kpi-label">Totaal open bedrag</div>
          <div class="cred-kpi-val">${fmtCents(state.totals.total_open_cents || 0)}</div>
        </div>
      `;
    }

    // Body.
    if (state.loading) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:24px;color:var(--text-faint)">Laden…</td></tr>`;
      updateSelectionInfo(info);
      return;
    }
    if (state.error) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:24px;color:#dc2626">Fout: ${esc(state.error)}</td></tr>`;
      updateSelectionInfo(info);
      return;
    }
    const rows = filteredItems();
    if (rows.length === 0) {
      const msg = state.filter === 'tweeplus'
        ? 'Geen klanten met ≥2 open facturen.'
        : 'Geen klanten met openstaande facturen.';
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:24px;color:var(--text-faint)">${esc(msg)}</td></tr>`;
      updateSelectionInfo(info);
      return;
    }

    tbody.innerHTML = rows.map((r) => {
      const checked = state.selected.has(r.customer_id) ? 'checked' : '';
      const tweePlusBadge = r.heeft_2plus
        ? `<span class="cred-badge-2plus" title="Twee of meer open facturen">≥2</span>`
        : '';
      return `
        <tr data-cid="${esc(r.customer_id)}">
          <td class="cred-cbcol"><input type="checkbox" data-cred-row-check ${checked} /></td>
          <td>
            <div class="cred-name-cell">
              <a href="/modules/klanten.html?id=${esc(r.customer_id)}" target="_blank" rel="noopener" title="Open klantdossier">${esc(r.naam || '(zonder naam)')}</a>
              ${tweePlusBadge}
            </div>
            <div class="cred-email">${esc(r.email || '')}</div>
          </td>
          <td class="num">${r.aantal_open_facturen}</td>
          <td class="num" style="font-variant-numeric:tabular-nums">${fmtCents(r.totaal_open_cents)}</td>
          <td class="num">${fmtDagenTeLaat(r.oudste_factuur_dagen_te_laat, r.oudste_factuur_iso)}</td>
          <td>${fmtStage(r.pipeline_fase)}</td>
        </tr>
      `;
    }).join('');

    // Row-checkbox binding.
    tbody.querySelectorAll('tr[data-cid]').forEach((tr) => {
      const cid = tr.dataset.cid;
      const cb = tr.querySelector('[data-cred-row-check]');
      cb?.addEventListener('change', () => {
        if (cb.checked) state.selected.add(cid); else state.selected.delete(cid);
        updateSelectionInfo(info);
        updateHeaderCheckbox();
      });
    });

    updateHeaderCheckbox();
    updateSelectionInfo(info);
  }

  function updateHeaderCheckbox() {
    if (!state.host) return;
    const chk = state.host.querySelector('#credChkAllHeader');
    if (!chk) return;
    const rows = filteredItems();
    if (rows.length === 0) { chk.checked = false; chk.indeterminate = false; return; }
    const selectedInView = rows.filter((r) => state.selected.has(r.customer_id)).length;
    chk.checked = selectedInView === rows.length;
    chk.indeterminate = selectedInView > 0 && selectedInView < rows.length;
  }

  function updateSelectionInfo(info) {
    if (!info) return;
    const count = state.selected.size;
    const runBtn = state.host?.querySelector('#credRunBtn');
    if (count === 0) {
      info.textContent = 'Nog geen selectie';
      if (runBtn) {
        runBtn.disabled = true;
        runBtn.title = 'Selecteer eerst één of meer klanten';
      }
      return;
    }
    let totalCents = 0;
    const selectedSet = state.selected;
    for (const r of state.items) if (selectedSet.has(r.customer_id)) totalCents += (r.totaal_open_cents || 0);
    info.textContent = `${count} klant${count === 1 ? '' : 'en'} geselecteerd · totaal ${fmtCents(totalCents)}`;
    if (runBtn) {
      runBtn.disabled = false;
      runBtn.title = 'Open preview om de crediteerronde te bevestigen';
    }
  }

  // ── Toast (best-effort fallback als AgentShared.showToast er niet is) ──
  function toast(msg, kind) {
    try {
      if (window.AgentShared && typeof window.AgentShared.showToast === 'function') {
        window.AgentShared.showToast(msg, kind || 'info');
        return;
      }
    } catch (_) {}
    // Fallback: inline banner in footer.
    const info = state.host?.querySelector('#credSelectionInfo');
    if (info) info.textContent = msg;
  }

  // ── Preview-overlay ────────────────────────────────────────────────────
  function overlayEl() {
    let el = document.getElementById('credPreviewOverlay');
    if (!el) {
      el = document.createElement('div');
      el.id = 'credPreviewOverlay';
      el.className = 'cred-overlay';
      el.hidden = true;
      document.body.appendChild(el);
    }
    return el;
  }

  // ── Scope-lijst laden (venster) ─────────────────────────────────────
  function openScopeLoader() {
    state.loader = { text: '', fileName: null, expected: '', parsed: parseScopeText(''), actual: null };
    state.previewOpen = true;
    state.executeResult = null;
    renderOverlay();
  }
  async function refreshLoader() {
    const L = state.loader;
    L.parsed = parseScopeText(L.text);
    L.actual = L.parsed.ids.length ? await scopeFingerprint(L.parsed.ids) : null;
    renderOverlay();
  }
  function loaderVerdict(L) {
    const p = L.parsed;
    const exp = String(L.expected || '').trim().toLowerCase();
    if (p.error) return { ok: false, msg: p.error };
    if (!p.ids.length) return { ok: false, msg: 'Nog geen ids geladen' };
    if (p.invalid) return { ok: false, msg: `${p.invalid} ongeldige id(s) in de lijst` };
    if (p.duplicates) return { ok: false, msg: `${p.duplicates} dubbele id(s) in de lijst` };
    if (!/^[0-9a-f]{64}$/.test(exp)) return { ok: false, msg: 'Vul de verwachte vingerafdruk uit de review in (64 tekens)' };
    if (L.actual !== exp) return { ok: false, msg: 'Vingerafdruk klopt NIET met de verwachte waarde — lijst geblokkeerd' };
    return { ok: true, msg: 'Vingerafdruk klopt' };
  }
  function renderScopeLoader(el) {
    const L = state.loader;
    const v = loaderVerdict(L);
    el.innerHTML = `
      <div class="cred-modal">
        <div class="cred-modal-header"><h3>Scope-lijst laden <span class="cred-dryrun-badge" style="color:#dc2626;border-color:rgba(220,38,38,.36);background:rgba(220,38,38,.1)">ALLEEN CREDITEREN</span></h3><button class="cred-close" type="button" data-cred-close>×</button></div>
        <div class="cred-modal-body">
          <p style="margin:0 0 10px;font-size:13px;color:var(--text-dim)">De ronde crediteert EXACT de facturen uit deze lijst — niets uit de tabel en niets op basis van "te laat op de rundag". Facturen die intussen niet meer crediteerbaar zijn vallen af (de set wordt alleen kleiner). Abonnementen worden niet aangeraakt.</p>
          <label style="display:block;font-size:12.5px;font-weight:600;margin-bottom:4px">JSON-bestand</label>
          <input type="file" id="credScopeFile" accept=".json,.txt,.csv,application/json,text/plain" />
          ${L.fileName ? `<span style="font-size:12px;color:var(--text-faint);margin-left:6px">${esc(L.fileName)}</span>` : ''}
          <label style="display:block;font-size:12.5px;font-weight:600;margin:12px 0 4px">…of plak de factuur-ids</label>
          <textarea id="credScopeText" rows="5" style="width:100%;box-sizing:border-box;font-family:ui-monospace,monospace;font-size:12px" placeholder="Eén id per regel, of de JSON-inhoud">${esc(L.text)}</textarea>
          <label style="display:block;font-size:12.5px;font-weight:600;margin:12px 0 4px">Verwachte vingerafdruk (sha256 uit de review)</label>
          <input type="text" id="credScopeExpected" value="${esc(L.expected)}" style="width:100%;box-sizing:border-box;font-family:ui-monospace,monospace;font-size:12px" placeholder="64 hex-tekens" spellcheck="false" autocomplete="off" />
          <div class="cred-scope-box" style="margin-top:12px">
            <div>Lijst: <strong>${L.parsed.ids.length}</strong> ids${L.parsed.duplicates ? ` · <span style="color:#dc2626">${L.parsed.duplicates} dubbel</span>` : ''}${L.parsed.invalid ? ` · <span style="color:#dc2626">${L.parsed.invalid} ongeldig</span>` : ''}</div>
            <div style="font-family:ui-monospace,monospace;font-size:12px;word-break:break-all;margin-top:4px">Vingerafdruk: ${L.actual ? esc(L.actual) : '—'}</div>
            <div style="margin-top:6px;font-weight:600;color:${v.ok ? '#10b981' : '#dc2626'}">${v.ok ? '✓' : '✗'} ${esc(v.msg)}</div>
          </div>
        </div>
        <div class="cred-modal-footer">
          <button class="fin-btn" type="button" data-cred-close>Annuleren</button>
          <button class="fin-btn primary" type="button" id="credScopePreview" ${v.ok ? '' : 'disabled'}>Preview met deze lijst</button>
        </div>
      </div>`;
    el.querySelectorAll('[data-cred-close]').forEach((b) => b.addEventListener('click', closePreview));
    el.querySelector('#credScopeFile')?.addEventListener('change', async (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      L.text = await file.text();
      L.fileName = file.name;
      await refreshLoader();
    });
    el.querySelector('#credScopeText')?.addEventListener('change', async (ev) => { L.text = ev.target.value; L.fileName = null; await refreshLoader(); });
    el.querySelector('#credScopeExpected')?.addEventListener('change', (ev) => { L.expected = ev.target.value; renderOverlay(); });
    el.querySelector('#credScopePreview')?.addEventListener('click', () => {
      if (!loaderVerdict(L).ok) return;
      state.scope = { ids: L.parsed.ids.slice(), fingerprint: L.actual };
      state.loader = null;
      openPreview();
    });
  }

  async function openPreview() {
    state.previewOpen = true;
    state.previewLoading = true;
    state.previewError = null;
    state.previewItems = [];
    state.previewChosen = new Map();
    state.previewMode = 'extend_and_credit';
    state.previewScope = null;
    state.scopeAck = false;
    state.executeResult = null;
    renderOverlay();
    try {
      // Scope = alleen te-late facturen. De execute krijgt straks exact de
      // factuur-ids uit deze preview mee (preview == execute).
      const payload = JSON.stringify(state.scope
        // Vaste lijst: GEEN klantselectie uit de tabel — de server groepeert de ids.
        ? { mode: MODE_CREDIT_ONLY, only_overdue: true, scope: { invoice_ids: state.scope.ids, fingerprint: state.scope.fingerprint } }
        : { customer_ids: Array.from(state.selected), only_overdue: true, ...(state.creditOnly ? { mode: MODE_CREDIT_ONLY } : {}) });
      const res = window.AgentShared && typeof window.AgentShared.apiFetch === 'function'
        ? await window.AgentShared.apiFetch('/api/crediteer-ronde-preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
          })
        : await fetch('/api/crediteer-ronde-preview', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
          });
      if (!res.ok) {
        let msg = 'HTTP ' + res.status;
        try { const j = await res.json(); if (j?.error) msg = j.error; } catch (_) {}
        throw new Error(msg);
      }
      const j = await res.json();
      state.previewDryRun = !!j?.dry_run;
      state.previewItems  = Array.isArray(j?.items) ? j.items : [];
      state.previewMode   = j?.mode === MODE_CREDIT_ONLY ? MODE_CREDIT_ONLY : 'extend_and_credit';
      if ((state.creditOnly || state.scope) && !isCreditOnlyRun()) throw new Error('Server bevestigde de modus "alleen crediteren" niet — niets uitgevoerd.');
      if (state.scope) {
        state.previewScope = j?.scope_check || null;
        if (!state.previewScope || state.previewScope.fingerprint !== state.scope.fingerprint || state.previewScope.count !== state.scope.ids.length) {
          throw new Error('Server bevestigde de scope-lijst niet (vingerafdruk/aantal wijkt af) — niets uitgevoerd.');
        }
      }
      // Default keuze per klant (previewChosen):
      //   0 bruikbare abo's → SKIP (niet crediteren; eerst een abo regelen).
      //   1 bruikbaar abo   → dat abo.
      //   ≥2                → undefined (gebruiker MOET kiezen).
      // 'Alleen crediteren' (ONLY_CREDIT) kan alleen expliciet gekozen worden.
      state.previewMonths = new Map();
      for (const it of state.previewItems) {
        if (isCreditOnlyRun()) { state.previewChosen.set(it.customer_id, CHOICE_ONLY_CREDIT); continue; }
        const usable = usableSubs(it);
        if (usable.length === 0)      state.previewChosen.set(it.customer_id, CHOICE_SKIP);
        else if (usable.length === 1) state.previewChosen.set(it.customer_id, usable[0].id);
        else                          state.previewChosen.set(it.customer_id, undefined);
      }
    } catch (e) {
      state.previewError = e?.message || String(e);
    } finally {
      state.previewLoading = false;
      renderOverlay();
    }
  }

  function closePreview() {
    state.previewOpen = false;
    state.scope = null;
    state.previewScope = null;
    state.scopeAck = false;
    state.loader = null;
    state.previewLoading = false;
    state.previewItems = [];
    state.previewChosen = new Map();
    state.previewMonths = new Map();
    state.executeResult = null;
    renderOverlay();
  }

  function renderOverlay() {
    const el = overlayEl();
    if (!state.previewOpen) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;

    if (state.loader) { renderScopeLoader(el); return; }

    // After-execute summary?
    if (state.executeResult) {
      renderExecuteResult(el);
      return;
    }

    // Loading / error.
    if (state.previewLoading) {
      el.innerHTML = `
        <div class="cred-modal">
          <div class="cred-modal-header"><h3>Preview crediteerronde</h3><button class="cred-close" type="button" data-cred-close>×</button></div>
          <div class="cred-modal-body" style="text-align:center;padding:32px;color:var(--text-dim)">Preview wordt geladen…</div>
        </div>`;
      el.querySelector('[data-cred-close]')?.addEventListener('click', closePreview);
      return;
    }
    if (state.previewError) {
      el.innerHTML = `
        <div class="cred-modal">
          <div class="cred-modal-header"><h3>Preview crediteerronde</h3><button class="cred-close" type="button" data-cred-close>×</button></div>
          <div class="cred-modal-body" style="padding:24px;color:#dc2626">Fout: ${esc(state.previewError)}</div>
          <div class="cred-modal-footer">
            <button class="fin-btn" type="button" data-cred-close>Sluiten</button>
          </div>
        </div>`;
      el.querySelectorAll('[data-cred-close]').forEach((b) => b.addEventListener('click', closePreview));
      return;
    }

    // Geldige items filteren (met minstens 1 credit-baar factuur).
    const runnable = state.previewItems.filter((it) => (it.invoices || []).length > 0);
    const skipped  = state.previewItems.filter((it) => (it.invoices || []).length === 0);

    let grandIncl = 0, grandVat = 0, grandCount = 0, extendCount = 0, extendMonths = 0, onlyCredit = 0, skippedByChoice = 0;
    const notReady = [];
    for (const it of runnable) {
      const p = planFor(it);
      if (!p.ready) { notReady.push({ it, p }); continue; }
      if (p.skip) { skippedByChoice++; continue; }
      grandIncl  += Number(it.totals?.open_incl) || 0;
      grandVat   += Number(it.totals?.open_vat)  || 0;
      grandCount += Number(it.totals?.count)     || 0;
      if (p.onlyCredit) onlyCredit++;
      else { extendCount++; extendMonths += Number(p.months) || 0; }
    }
    const toRun = runnable.length - skippedByChoice - notReady.length;

    // Scope-lijst: preview moet de lijst volledig verantwoorden (elke id óf
    // crediteerbaar óf geweigerd), en afvallers moeten expliciet gezien zijn.
    const sc = state.scope ? state.previewScope : null;
    const scopeBlocked = !!state.scope && (!sc || !sc.complete || (sc.rejected_count > 0 && !state.scopeAck));

    // Bevestigen kan pas als elke klant een afgeronde keuze heeft.
    const canConfirm = toRun > 0 && notReady.length === 0 && !state.executing && !scopeBlocked;
    const batches = Math.ceil(toRun / BATCH_SIZE);

    const runLabelSuffix = state.previewDryRun ? ' (dry-run: niks boeken)' : '';

    el.innerHTML = `
      <div class="cred-modal cred-modal-wide">
        <div class="cred-modal-header">
          <h3>Preview crediteerronde ${state.previewDryRun ? '<span class="cred-dryrun-badge">DRY-RUN</span>' : ''}${isCreditOnlyRun() ? '<span class="cred-dryrun-badge" style="color:#dc2626;border-color:rgba(220,38,38,.36);background:rgba(220,38,38,.1)">ALLEEN CREDITEREN</span>' : ''}</h3>
          <button class="cred-close" type="button" data-cred-close>×</button>
        </div>
        <div class="cred-modal-body">
          ${state.previewDryRun ? `
            <div class="cred-dryrun-note">
              <i class="ti ti-flask" style="color:#f59e0b"></i>
              Crediteerronde-dry-run staat AAN (app_settings.crediteer_ronde_dry_run) — er wordt niets in Teamleader geboekt of verlengd. Het aanmaansysteem draait gewoon door.
            </div>
          ` : ''}

          ${sc ? renderScopeCheck(sc) : ''}
          <div class="cred-preview-summary">
            <div>${sc ? 'Uit de <strong>scope-lijst</strong>' : 'Alleen <strong>te-late</strong> facturen'} · <strong>${toRun}</strong> klant${toRun === 1 ? '' : 'en'} · <strong>${grandCount}</strong> facturen · totaal ${fmtEur(grandIncl)} (waarvan ${fmtEur(grandVat)} BTW)</div>
            ${isCreditOnlyRun() ? `<div style="font-size:12.5px;margin-top:4px;color:#dc2626">Alleen crediteren — er wordt GEEN abonnement verlengd of aangeraakt · overgeslagen: ${skippedByChoice} · in ${batches || 0} batch${batches === 1 ? '' : 'es'} van max ${BATCH_SIZE}</div>` : `<div style="font-size:12.5px;margin-top:4px">Verlengen: ${extendCount} abonnement${extendCount === 1 ? '' : 'en'} (+${extendMonths} mnd totaal) · alleen crediteren: ${onlyCredit} · overgeslagen: ${skippedByChoice} · in ${batches || 0} batch${batches === 1 ? '' : 'es'} van max ${BATCH_SIZE}</div>`}
            ${skipped.length > 0 ? `<div style="color:var(--text-faint);font-size:12px;margin-top:4px">${skipped.length} klant(en) hebben geen te-late, crediteerbare facturen — vallen buiten deze run.</div>` : ''}
            ${notReady.length > 0 ? `<div style="color:#f59e0b;font-size:12.5px;margin-top:4px">${notReady.length} klant(en) wachten op een keuze (abonnement of aantal maanden).</div>` : ''}
          </div>

          <div class="cred-preview-list">
            ${runnable.map(renderPreviewCard).join('')}
            ${skipped.length > 0 ? `<div class="cred-preview-card cred-card-muted">
              <div style="font-weight:600">Overgeslagen (${skipped.length}):</div>
              <ul style="margin:6px 0 0 18px;padding:0;font-size:12.5px;color:var(--text-faint)">
                ${skipped.map((it) => `<li>${esc(it.customer_name)} — geen open facturen om te crediteren</li>`).join('')}
              </ul>
            </div>` : ''}
          </div>
        </div>
        <div class="cred-modal-footer">
          <button class="fin-btn" type="button" data-cred-close>Annuleren</button>
          <button class="fin-btn primary" type="button" id="credConfirmBtn" ${canConfirm ? '' : 'disabled'}>
            ${state.executing
              ? `Bezig… batch ${state.executeProgress?.batch || 0}/${state.executeProgress?.total || batches}`
              : `Bevestig en crediteer${runLabelSuffix}`}
          </button>
        </div>
      </div>
    `;

    el.querySelectorAll('[data-cred-close]').forEach((b) => b.addEventListener('click', closePreview));
    el.querySelector('#credConfirmBtn')?.addEventListener('click', executeRun);
    el.querySelector('#credScopeAck')?.addEventListener('change', (ev) => { state.scopeAck = !!ev.target.checked; renderOverlay(); });
    // Sub-picker knoppen.
    el.querySelectorAll('[data-cred-choose-sub]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.dataset.credChooseSub;
        openSubPopup(cid);
      });
    });
    el.querySelectorAll('[data-cred-only-credit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.dataset.credOnlyCredit;
        if (!confirm('Alleen crediteren betekent: het bedrag wordt NERGENS heraangeplakt en is daarna niet meer via de wanbetalersmodule te innen. Doorgaan?')) return;
        state.previewChosen.set(cid, CHOICE_ONLY_CREDIT);
        renderOverlay();
      });
    });
    el.querySelectorAll('[data-cred-include]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.previewChosen.set(btn.dataset.credInclude, CHOICE_ONLY_CREDIT);
        renderOverlay();
      });
    });
    el.querySelectorAll('[data-cred-skip]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.previewChosen.set(btn.dataset.credSkip, CHOICE_SKIP);
        renderOverlay();
      });
    });
    el.querySelectorAll('[data-cred-months]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const v = inp.value === '' ? null : Number(inp.value);
        if (v == null) state.previewMonths.delete(inp.dataset.credMonths);
        else state.previewMonths.set(inp.dataset.credMonths, v);
        renderOverlay();
      });
    });
  }

  function renderScopeCheck(sc) {
    const ok = sc.complete && sc.rejected_count === 0;
    return `
      <div class="cred-scope-box" style="border-color:${ok ? '#10b981' : '#f59e0b'};margin-bottom:12px">
        <div style="font-size:14px">Lijst: <strong>${sc.count}</strong> ids · preview: <strong style="color:#10b981">${sc.creditable}</strong> crediteerbaar · <strong style="color:${sc.rejected_count ? '#dc2626' : 'inherit'}">${sc.rejected_count}</strong> geweigerd</div>
        <div style="font-family:ui-monospace,monospace;font-size:12px;word-break:break-all;margin-top:4px">Vingerafdruk: ${esc(sc.fingerprint)} <span style="color:#10b981">✓ door server nagerekend</span></div>
        ${!sc.complete ? '<div style="color:#dc2626;font-weight:600;margin-top:6px">✗ Preview verantwoordt niet elke id uit de lijst — bevestigen geblokkeerd.</div>' : ''}
        ${sc.rejected_count ? `
          <div style="margin-top:8px;font-weight:600;color:#dc2626">Valt af (wordt NIET gecrediteerd):</div>
          <table class="cred-scope-rej"><thead><tr><th>Factuur</th><th>Klant</th><th>Reden</th></tr></thead><tbody>
            ${sc.rejected.map((r) => `<tr><td class="mono">${esc(r.invoice_number || r.invoice_id)}</td><td>${esc(r.customer_name || '—')}</td><td>${esc(CAT_LABEL[r.categorie] || r.categorie)} <span style="color:var(--text-faint)">(${esc(r.reden)})</span></td></tr>`).join('')}
          </tbody></table>
          <label style="display:flex;gap:6px;align-items:flex-start;margin-top:8px;font-size:13px;cursor:pointer">
            <input type="checkbox" id="credScopeAck" ${state.scopeAck ? 'checked' : ''} />
            <span>Ik heb gezien dat <strong>${sc.rejected_count}</strong> factuur/facturen afvallen. Crediteer alleen de <strong>${sc.creditable}</strong> resterende.</span>
          </label>` : '<div style="margin-top:6px;color:#10b981;font-weight:600">✓ Preview is gelijk aan de lijst.</div>'}
      </div>`;
  }

  function renderPreviewCard(it) {
    const cid     = esc(it.customer_id);
    const chosen  = state.previewChosen.get(it.customer_id);
    const usable  = usableSubs(it);
    const nSubs   = usable.length;
    const p       = planFor(it);
    const skipBtn = `<button class="fin-btn" type="button" data-cred-skip="${cid}">Overslaan</button>`;
    const onlyBtn = `<button class="fin-btn" type="button" data-cred-only-credit="${cid}">Alleen crediteren</button>`;
    const pickBtn = (label, primary) => nSubs ? `<button class="fin-btn${primary ? ' primary' : ''}" type="button" data-cred-choose-sub="${cid}">${label}</button>` : '';

    let subBlock = '';
    if (state.scope) {
      subBlock = `<div class="cred-sub-line"><span>Uit de scope-lijst — alleen crediteren, abonnementen worden niet aangeraakt</span></div>`;
    } else if (isCreditOnlyRun()) {
      subBlock = chosen === CHOICE_SKIP
        ? `<div class="cred-sub-line" style="color:var(--text-faint)"><span>Wordt in deze run <strong>overgeslagen</strong>.</span><button class="fin-btn" type="button" data-cred-include="${cid}">Toch meenemen</button></div>`
        : `<div class="cred-sub-line"><span>Alleen crediteren — abonnementen worden niet aangeraakt</span>${skipBtn}</div>`;
    } else if (chosen === CHOICE_SKIP) {
      subBlock = `
        <div class="cred-sub-line" style="color:var(--text-faint)">
          <span>${nSubs === 0 ? 'Geen bruikbaar abonnement (actief + Teamleader-id) — ' : ''}wordt in deze run <strong>overgeslagen</strong>.</span>
          ${pickBtn('Abonnement kiezen', true)} ${onlyBtn}
        </div>`;
    } else if (chosen === CHOICE_ONLY_CREDIT) {
      subBlock = `
        <div class="cred-sub-line">
          <span style="color:#dc2626"><i class="ti ti-alert-triangle"></i> Alleen crediteren — bedrag wordt nergens heraangeplakt</span>
          ${pickBtn('Toch abonnement kiezen', false)} ${skipBtn}
        </div>`;
    } else if (chosen === undefined) {
      subBlock = `
        <div class="cred-sub-line cred-sub-choose">
          <span style="color:#f59e0b"><i class="ti ti-alert-triangle"></i> ${nSubs} bruikbare abonnementen — kies er één</span>
          ${pickBtn('Kies abonnement om te verlengen', true)} ${skipBtn}
        </div>`;
    } else if (p.sub) {
      const cyc = p.sub.billing_cycle || 'onbekend';
      const monthsHtml = p.needsMonths || p.basis === 'override'
        ? `<label style="display:inline-flex;align-items:center;gap:6px">+<input type="number" min="1" max="36" step="1" style="width:64px" data-cred-months="${cid}" value="${esc(state.previewMonths.get(it.customer_id) ?? '')}" placeholder="?"> mnd <span style="color:#f59e0b;font-size:12px">(cyclus ${esc(cyc)} — handmatig)</span></label>`
        : `+${p.months} maand${p.months === 1 ? '' : 'en'} <span style="color:var(--text-faint);font-size:12px">(per_month: 1 per factuur)</span>`;
      subBlock = `
        <div class="cred-sub-line">
          <span><i class="ti ti-calendar-plus" style="color:#10b981"></i> Verlengen: <strong>${esc(p.sub.description)}</strong> ${monthsHtml}</span>
          ${nSubs > 1 ? pickBtn('Ander abonnement', false) : ''} ${skipBtn}
        </div>`;
    } else {
      subBlock = `<div class="cred-sub-line" style="color:#dc2626">${esc(p.reason || 'Onbekende keuze')} ${pickBtn('Kies abonnement', true)} ${skipBtn}</div>`;
    }
    const rejected = (it.rejected || []).length
      ? `<div style="font-size:12px;color:var(--text-faint);margin-top:4px">Niet meegenomen: ${it.rejected.map((r) => `${esc(r.invoice_number || r.invoice_id.slice(0, 8))} (${esc(r.reden)})`).join(', ')}</div>`
      : '';
    const nCredit = it.totals?.count || 0;

    return `
      <div class="cred-preview-card${chosen === CHOICE_SKIP ? ' cred-card-muted' : ''}">
        <div class="cred-preview-card-head">
          <div>
            <div class="cred-preview-name">${esc(it.customer_name)}</div>
            <div class="cred-preview-email">${esc(it.email || '')}</div>
          </div>
          <div style="text-align:right">
            <div class="cred-preview-total">${fmtEur(it.totals?.open_incl || 0)}</div>
            <div class="cred-preview-vat">Waarvan BTW ${fmtEur(it.totals?.open_vat || 0)}</div>
            <div class="cred-preview-count">${nCredit} factuur${nCredit === 1 ? '' : 'en'}</div>
          </div>
        </div>
        <div class="cred-preview-invs">
          ${(it.invoices || []).map((iv) => `
            <div class="cred-preview-inv">
              <span class="cred-preview-inv-nr">${esc(iv.invoice_number || iv.id.slice(0, 8))}</span>
              <span class="cred-preview-inv-due">verval ${esc(iv.due_date || '—')}${iv.days_overdue ? ` · ${iv.days_overdue} dg` : ''}</span>
              <span class="cred-preview-inv-amt">${fmtEur(iv.open_amount)}</span>
            </div>
          `).join('')}
        </div>
        ${rejected}
        ${subBlock}
      </div>
    `;
  }

  function openSubPopup(customerId) {
    const it = state.previewItems.find((x) => x.customer_id === customerId);
    if (!it) return;
    const withTl = usableSubs(it);
    if (withTl.length === 0) return;
    const currentChoice = state.previewChosen.get(customerId);
    const nCredit = it.totals?.count || 0;

    const el = overlayEl();
    // Popup wordt op de overlay bovenop de modal getekend.
    const popupHtml = `
      <div class="cred-popup">
        <div class="cred-popup-header">
          <div>
            <div style="font-size:15px;font-weight:700">Abonnement kiezen om te verlengen</div>
            <div style="font-size:12.5px;color:var(--text-dim)">${esc(it.customer_name)} — ${nCredit} te-late factuur${nCredit === 1 ? '' : 'en'}. Alleen actieve abonnementen met Teamleader-id.</div>
          </div>
          <button class="cred-close" type="button" data-cred-popup-close>×</button>
        </div>
        <div class="cred-popup-body">
          ${withTl.map((s) => {
            const isSel = currentChoice === s.id ? 'cred-popup-sel' : '';
            return `
              <label class="cred-popup-opt ${isSel}">
                <input type="radio" name="credSubPick" value="${esc(s.id)}" ${isSel ? 'checked' : ''} />
                <div style="flex:1">
                  <div style="font-weight:600">${esc(s.description)}</div>
                  <div style="font-size:12px;color:var(--text-dim)">
                    ${fmtEur(s.amount)}/termijn · ${s.term_count || 0} termijnen · ${esc(s.start_date || '—')} → ${esc(s.end_date || '—')}
                    · cyclus ${esc(s.billing_cycle || 'onbekend')}
                    ${s.extension_plan?.error === 'CYCLE_UNSUPPORTED' ? ' · <span style="color:#f59e0b">maanden handmatig invullen</span>' : ` · +${s.extension_plan?.months ?? nCredit} mnd`}
                    ${s.postponed_months ? ` · al ${s.postponed_months} mnd verlengd` : ''}
                  </div>
                </div>
              </label>
            `;
          }).join('')}
        </div>
        <div class="cred-popup-footer">
          <button class="fin-btn" type="button" data-cred-popup-close>Annuleren</button>
          <button class="fin-btn primary" type="button" id="credSubPickApply">Kiezen</button>
        </div>
      </div>
    `;
    const holder = document.createElement('div');
    holder.className = 'cred-popup-holder';
    holder.innerHTML = popupHtml;
    el.appendChild(holder);
    const closePopup = () => holder.remove();
    holder.querySelectorAll('[data-cred-popup-close]').forEach((b) => b.addEventListener('click', closePopup));
    holder.querySelector('#credSubPickApply')?.addEventListener('click', () => {
      const picked = holder.querySelector('input[name="credSubPick"]:checked');
      if (!picked) { toast('Kies eerst een abonnement', 'warning'); return; }
      state.previewChosen.set(customerId, picked.value);
      closePopup();
      renderOverlay();
    });
  }

  // Voert de run uit in batches van BATCH_SIZE klanten (server-limiet), één
  // voor één, met hetzelfde run_id. Elke klant krijgt exact de factuur-ids uit
  // de preview mee. Stopt bij een HTTP-fout; wat al gedaan is blijft zichtbaar.
  async function postExecute(payload) {
    const opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) };
    const res = window.AgentShared && typeof window.AgentShared.apiFetch === 'function'
      ? await window.AgentShared.apiFetch('/api/crediteer-ronde-execute', opts)
      : await fetch('/api/crediteer-ronde-execute', { ...opts, credentials: 'same-origin' });
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try { const j = await res.json(); if (j?.error) msg = j.error; } catch (_) {}
      throw new Error(msg);
    }
    return res.json();
  }

  async function executeRun() {
    if (state.executing) return;
    const runnable = state.previewItems.filter((it) => (it.invoices || []).length > 0);
    const items = [];
    const skippedByChoice = [];
    for (const it of runnable) {
      const p = planFor(it);
      if (!p.ready) { toast(`${it.customer_name}: ${p.reason}`, 'warning'); return; }
      if (p.skip) { skippedByChoice.push({ customer_id: it.customer_id, customer_name: it.customer_name, status: 'overgeslagen_keuze', errors: [], credited: [] }); continue; }
      items.push({
        customer_id             : it.customer_id,
        subscription_id         : p.onlyCredit ? null : p.sub.id,
        invoice_ids             : (it.invoices || []).map((iv) => iv.id),
        months_override         : p.override ?? null,
        credit_without_extension: !!p.onlyCredit,
      });
    }
    if (!items.length) { toast('Niets om uit te voeren', 'warning'); return; }
    const creditOnlyRun = isCreditOnlyRun();
    if (creditOnlyRun) {
      // Server weigert abonnementvelden in credit_only — alleen klant + factuur-ids.
      for (const i of items) { delete i.subscription_id; delete i.months_override; delete i.credit_without_extension; }
      if (state.scope) {
        const sc = state.previewScope;
        if (!sc || !sc.complete || (sc.rejected_count > 0 && !state.scopeAck)) { toast('Scope-controle niet rond — niets uitgevoerd', 'warning'); return; }
        if (sc.rejected_count > 0) {
          const lines = sc.rejected.slice(0, 25).map((r) => `- ${r.invoice_number || r.invoice_id}: ${CAT_LABEL[r.categorie] || r.categorie}`);
          if (sc.rejected.length > 25) lines.push(`- … en nog ${sc.rejected.length - 25} (zie de lijst in het venster)`);
          if (!confirm(`AFWIJKING: ${sc.rejected_count} van de ${sc.count} facturen uit de lijst vallen af en worden NIET gecrediteerd:\n${lines.join('\n')}\n\nDoorgaan met alleen de ${sc.creditable} resterende?`)) return;
        }
      }
      if (!state.previewDryRun) {
        const n = items.reduce((a, i) => a + i.invoice_ids.length, 0);
        if (!confirm(`DEFINITIEF: ${n} facturen van ${items.length} klanten worden in Teamleader gecrediteerd. Een creditnota is niet terug te draaien. Er wordt GEEN abonnement verlengd. Doorgaan?`)) return;
      }
    }

    const runId = (window.crypto && typeof window.crypto.randomUUID === 'function') ? window.crypto.randomUUID() : null;
    const total = Math.ceil(items.length / BATCH_SIZE);
    const nameOf = new Map(runnable.map((it) => [it.customer_id, it.customer_name]));
    const agg = {
      dry_run: null, run_id: runId, batches_done: 0, batches_total: total, aborted: null,
      summary: { total_customers: 0, credited_invoices: 0, credited_incl: 0, extended_subscriptions: 0, extended_months: 0,
        status_counts: { verlengd_en_gecrediteerd: 0, gecrediteerd: 0, alleen_gecrediteerd: 0, deels_gecrediteerd: 0, geblokkeerd: 0, overgeslagen: 0, fout: 0 } },
      customers: [],
      not_processed: [],   // latere batches die nooit zijn verstuurd
      unknown: [],         // de batch die afbrak: status onbekend → audit_log
    };
    state.executing = true;
    state.executeProgress = { batch: 0, total };
    renderOverlay();
    try {
      for (let b = 0; b < total; b++) {
        state.executeProgress = { batch: b + 1, total };
        renderOverlay();
        const j = await postExecute({
          items: items.slice(b * BATCH_SIZE, (b + 1) * BATCH_SIZE),
          only_overdue: true, run_id: agg.run_id || undefined, batch_index: b + 1, batch_total: total, confirm: true,
          ...(creditOnlyRun ? { mode: MODE_CREDIT_ONLY } : {}),
          ...(state.scope ? { scope: { invoice_ids: state.scope.ids, fingerprint: state.scope.fingerprint } } : {}),
        });
        agg.run_id = agg.run_id || j.run_id;
        agg.dry_run = j.dry_run;
        agg.batches_done++;
        for (const k of ['total_customers', 'credited_invoices', 'credited_incl', 'extended_subscriptions', 'extended_months']) {
          agg.summary[k] = Math.round(((agg.summary[k] || 0) + (Number(j.summary?.[k]) || 0)) * 100) / 100;
        }
        for (const [k, v] of Object.entries(j.summary?.status_counts || {})) agg.summary.status_counts[k] = (agg.summary.status_counts[k] || 0) + (Number(v) || 0);
        agg.customers.push(...(j.customers || []));
      }
    } catch (e) {
      const failed = agg.batches_done;                                   // 0-based index van de afgebroken batch
      const label = (it) => ({ customer_id: it.customer_id, customer_name: nameOf.get(it.customer_id) || it.customer_id.slice(0, 8) });
      agg.unknown = items.slice(failed * BATCH_SIZE, (failed + 1) * BATCH_SIZE).map(label);
      agg.not_processed = items.slice((failed + 1) * BATCH_SIZE).map(label);
      agg.aborted = `Gestopt bij batch ${failed + 1}/${total}: ${e?.message || String(e)}. Batches 1-${failed} zijn volledig verwerkt. ${agg.unknown.length} klant(en) uit batch ${failed + 1} hebben een ONBEKENDE status (controleer audit_log op run_id); ${agg.not_processed.length} klant(en) zijn niet verwerkt.`;
      toast(agg.aborted, 'error');
    } finally {
      agg.customers.push(...skippedByChoice);
      state.executing = false;
      state.executeProgress = null;
      state.executeResult = agg;
      const s = agg.summary;
      if (!agg.aborted) {
        const label = agg.dry_run ? 'Dry-run voltooid' : 'Crediteerronde voltooid';
        const sc = s.status_counts;
        const issues = sc.fout + sc.geblokkeerd + sc.deels_gecrediteerd;
        toast(`${label} · ${s.credited_invoices} facturen · ${s.extended_subscriptions} abonnementen verlengd${issues ? ` · ${issues} klant(en) vragen aandacht` : ''}`, issues ? 'warning' : 'success');
      }
      if (agg.dry_run === false) load();
      renderOverlay();
    }
  }

  function renderExecuteResult(el) {
    const r = state.executeResult;
    const s = r?.summary || {};
    const dry = !!r?.dry_run;
    el.innerHTML = `
      <div class="cred-modal cred-modal-wide">
        <div class="cred-modal-header">
          <h3>${dry ? 'Dry-run resultaat' : 'Crediteerronde afgerond'}</h3>
          <button class="cred-close" type="button" data-cred-close>×</button>
        </div>
        <div class="cred-modal-body">
          ${r.aborted ? `<div class="cred-dryrun-note" style="border-color:#dc2626;color:#dc2626"><i class="ti ti-alert-triangle"></i> ${esc(r.aborted)}</div>` : ''}
          <div style="font-size:12px;color:var(--text-faint);margin-bottom:8px">Run-id ${esc(r.run_id || '—')} · ${r.batches_done || 0}/${r.batches_total || 0} batches · terug te vinden in audit_log (crediteer_ronde.batch_*)</div>
          <div class="cred-result-grid">
            <div><span>Facturen ${dry ? '(zou crediteren)' : 'gecrediteerd'}</span><strong>${s.credited_invoices || 0}</strong></div>
            <div><span>Bedrag incl. ${dry ? '(zou)' : ''}</span><strong>${fmtEur(s.credited_incl || 0)}</strong></div>
            <div><span>Abonnementen ${dry ? '(zou verlengen)' : 'verlengd (TL-bevestigd)'}</span><strong>${s.extended_subscriptions || 0} · +${s.extended_months || 0} mnd</strong></div>
            ${STATUS_ORDER.map((k) => {
              const n = k === 'overgeslagen_keuze' ? (r.customers || []).filter((c) => c.status === k).length : (s.status_counts?.[k] || 0);
              return `<div><span>${esc(STATUS_LABEL[k].label)}</span><strong style="color:${STATUS_LABEL[k].color}">${n}</strong></div>`;
            }).join('')}
            ${r.unknown?.length ? `<div><span>Onbekend (afgebroken batch)</span><strong style="color:#dc2626">${r.unknown.length}</strong></div>` : ''}
            ${r.not_processed?.length ? `<div><span>Niet verwerkt</span><strong style="color:#f59e0b">${r.not_processed.length}</strong></div>` : ''}
          </div>
          ${r.unknown?.length || r.not_processed?.length ? `
            <div class="cred-preview-card" style="border-color:#dc2626">
              ${r.unknown?.length ? `<div style="font-weight:600;color:#dc2626">Status onbekend — batch brak af (controleer audit_log op run_id ${esc(r.run_id || '—')}):</div>
                <div style="font-size:12.5px;margin:4px 0 8px">${r.unknown.map((c) => esc(c.customer_name)).join(', ')}</div>` : ''}
              ${r.not_processed?.length ? `<div style="font-weight:600;color:#f59e0b">Niet verwerkt (nog niets gebeurd):</div>
                <div style="font-size:12.5px;margin-top:4px">${r.not_processed.map((c) => esc(c.customer_name)).join(', ')}</div>` : ''}
            </div>` : ''}
          <div class="cred-result-list">
            ${(r.customers || []).map((c) => {
              const st = STATUS_LABEL[c.status] || { label: c.status || '—', color: 'var(--text-dim)' };
              return `
              <div class="cred-result-row">
                <div style="display:flex;justify-content:space-between;gap:8px">
                  <span style="font-weight:600">${esc(c.customer_name || c.customer_id.slice(0, 8))}</span>
                  <span style="font-size:12px;font-weight:700;color:${st.color}">${esc(dry && c.status !== 'overgeslagen_keuze' ? st.label + ' (zou)' : st.label)}</span>
                </div>
                <div style="font-size:12.5px;color:var(--text-dim);margin-top:2px">
                  ${c.credited?.length ? `${c.credited.length} ${dry ? 'zou gecrediteerd worden' : 'gecrediteerd'}` : 'niets gecrediteerd'}
                  ${c.extended ? ` · abo +${c.extended.months} mnd ${c.extended.dry_run ? '(zou)' : (c.extended.extended ? '<span style="color:#10b981">✓ TL bevestigd</span>' : '<span style="color:#dc2626">✗ niet verlengd</span>')}` : ''}
                  ${c.reverted ? (c.reverted.ok ? ` · verlenging teruggezet naar ${esc(c.reverted.restored_to)}` : ' · <span style="color:#dc2626">terugzetten MISLUKT</span>') : ''}
                </div>
                ${c.invoices?.length ? `<div style="font-size:12px;margin-top:4px;display:flex;flex-wrap:wrap;gap:4px 10px">${c.invoices.map((iv) => {
                  const is = INV_STATUS_LABEL[iv.status] || { label: iv.status || '—', color: 'var(--text-dim)' };
                  return `<span title="${esc(iv.reden || '')}"><span style="font-family:ui-monospace,monospace">${esc(iv.invoice_number || String(iv.invoice_id).slice(0, 8))}</span> <span style="color:${is.color}">${esc(is.label)}${iv.reden ? ' (' + esc(iv.reden) + ')' : ''}</span></span>`;
                }).join('')}</div>` : ''}
                ${c.errors?.length ? `<ul style="margin:4px 0 0 18px;padding:0;font-size:12px;color:#dc2626">${c.errors.map((e) => `<li>${esc(e.scope)}: ${esc(e.message)}</li>`).join('')}</ul>` : ''}
              </div>`;
            }).join('')}
          </div>
        </div>
        <div class="cred-modal-footer">
          <button class="fin-btn primary" type="button" data-cred-close>Sluiten</button>
        </div>
      </div>
    `;
    el.querySelectorAll('[data-cred-close]').forEach((b) => b.addEventListener('click', closePreview));
  }

  function fmtEur(v) {
    const n = Number(v);
    if (!isFinite(n)) return '—';
    return '€ ' + n.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // ── Style-injectie ────────────────────────────────────────────────────
  function injectStyles() {
    if (document.getElementById('finance-crediteer-styles')) return;
    const st = document.createElement('style');
    st.id = 'finance-crediteer-styles';
    st.textContent = `
      .cred-wrap { display:flex; flex-direction:column; gap:16px; }
      .cred-header { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; }
      .cred-title h2 { margin:0 0 4px 0; font-size:18px; font-weight:700; color:var(--text); }
      .cred-subtitle { margin:0; font-size:12.5px; color:var(--text-dim); max-width:640px; line-height:1.5; }
      .cred-kpis { display:grid; grid-template-columns:repeat(4, 1fr); gap:12px; }
      .cred-kpi { padding:14px 16px; background:var(--bg-elev); border:1px solid var(--border); border-radius:10px; }
      .cred-kpi-label { font-size:11.5px; color:var(--text-dim); text-transform:uppercase; letter-spacing:.5px; }
      .cred-kpi-val { font-size:22px; font-weight:700; margin-top:4px; color:var(--text); }
      .cred-toolbar { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; }
      .cred-bulk-actions { display:flex; gap:6px; flex-wrap:wrap; }
      .cred-tablewrap { overflow-x:auto; }
      .cred-table { width:100%; border-collapse:collapse; font-size:13px; }
      .cred-table th, .cred-table td { padding:10px 12px; border-bottom:1px solid var(--border-subtle, var(--border)); }
      .cred-table th { text-align:left; background:var(--bg-elev); font-weight:600; color:var(--text-dim); font-size:12px; text-transform:uppercase; letter-spacing:.4px; user-select:none; }
      .cred-table td.num, .cred-table th.num { text-align:right; }
      .cred-cbcol { width:36px; text-align:center; }
      .cred-name-cell { display:flex; align-items:center; gap:6px; }
      .cred-name-cell a { color:var(--text); text-decoration:none; font-weight:600; }
      .cred-name-cell a:hover { color:#0ea5e9; text-decoration:underline; }
      .cred-email { font-size:11.5px; color:var(--text-faint); margin-top:2px; }
      .cred-badge-2plus { display:inline-block; padding:1px 6px; border-radius:999px; background:rgba(220,38,38,.14); color:#dc2626; font-size:10px; font-weight:700; border:1px solid rgba(220,38,38,.28); }
      .cred-footer { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:14px 16px; background:var(--bg-elev); border:1px solid var(--border); border-radius:10px; }
      .cred-selection-info { font-size:13px; color:var(--text); font-weight:500; }
      .cred-footer button[disabled] { opacity:.55; cursor:not-allowed; }
      .cred-scope-box { padding:10px 12px; border:1px solid var(--border); border-radius:8px; background:var(--bg-elev-2, rgba(255,255,255,.02)); font-size:13px; }
      .cred-scope-rej { width:100%; border-collapse:collapse; font-size:12px; margin-top:4px; }
      .cred-scope-rej th, .cred-scope-rej td { text-align:left; padding:3px 6px; border-bottom:1px solid var(--border-subtle, var(--border)); }
      .cred-scope-rej td.mono { font-family:ui-monospace, SFMono-Regular, monospace; }
      .cred-mode-toggle { display:inline-flex; align-items:center; gap:6px; font-size:12.5px; color:var(--text-dim); margin-left:auto; cursor:pointer; }

      /* PR-2 overlay + modal + popup */
      .cred-overlay { position:fixed; inset:0; z-index:1200; background:rgba(0,0,0,.55); display:flex; align-items:flex-start; justify-content:center; padding:40px 16px; overflow-y:auto; }
      .cred-overlay[hidden] { display:none; }
      .cred-modal { background:var(--bg-elev); border:1px solid var(--border); border-radius:12px; box-shadow:0 20px 60px rgba(0,0,0,.5); width:100%; max-width:720px; display:flex; flex-direction:column; }
      .cred-modal-wide { max-width:900px; }
      .cred-modal-header { display:flex; justify-content:space-between; align-items:center; padding:16px 20px; border-bottom:1px solid var(--border-subtle, var(--border)); }
      .cred-modal-header h3 { margin:0; font-size:16px; font-weight:700; color:var(--text); }
      .cred-modal-body { padding:16px 20px; overflow-y:auto; max-height:70vh; }
      .cred-modal-footer { display:flex; justify-content:flex-end; gap:8px; padding:14px 20px; border-top:1px solid var(--border-subtle, var(--border)); }
      .cred-close { background:transparent; border:none; font-size:22px; line-height:1; color:var(--text-dim); cursor:pointer; padding:2px 8px; border-radius:6px; }
      .cred-close:hover { background:var(--bg-elev-2); color:var(--text); }
      .cred-dryrun-badge { display:inline-block; margin-left:8px; padding:2px 8px; background:rgba(245,158,11,.14); color:#f59e0b; border:1px solid rgba(245,158,11,.36); border-radius:999px; font-size:11px; font-weight:700; letter-spacing:.4px; }
      .cred-dryrun-note { padding:10px 12px; background:rgba(245,158,11,.06); border:1px solid rgba(245,158,11,.32); border-radius:8px; font-size:12.5px; color:var(--text-dim); margin-bottom:12px; display:flex; gap:8px; align-items:flex-start; line-height:1.5; }
      .cred-preview-summary { margin-bottom:14px; font-size:13.5px; color:var(--text); }
      .cred-preview-list { display:flex; flex-direction:column; gap:12px; }
      .cred-preview-card { background:var(--bg-elev-2, rgba(255,255,255,.02)); border:1px solid var(--border-subtle, var(--border)); border-radius:10px; padding:12px 14px; }
      .cred-preview-card.cred-card-muted { background:transparent; }
      .cred-preview-card-head { display:flex; justify-content:space-between; gap:12px; align-items:flex-start; margin-bottom:8px; }
      .cred-preview-name { font-weight:700; color:var(--text); font-size:14px; }
      .cred-preview-email { font-size:11.5px; color:var(--text-faint); }
      .cred-preview-total { font-size:16px; font-weight:700; color:var(--text); font-variant-numeric:tabular-nums; }
      .cred-preview-vat { font-size:11px; color:var(--text-faint); }
      .cred-preview-count { font-size:11px; color:var(--text-dim); }
      .cred-preview-invs { display:flex; flex-direction:column; gap:2px; padding:6px 0 8px 0; font-size:12.5px; }
      .cred-preview-inv { display:grid; grid-template-columns:1fr auto auto; gap:12px; padding:2px 0; color:var(--text-dim); }
      .cred-preview-inv-nr { font-family:ui-monospace, SFMono-Regular, monospace; color:var(--text); }
      .cred-preview-inv-amt { font-variant-numeric:tabular-nums; color:var(--text); }
      .cred-sub-line { display:flex; gap:8px; align-items:center; flex-wrap:wrap; padding:8px 0 0 0; border-top:1px dashed var(--border-subtle, var(--border)); font-size:13px; }
      .cred-sub-line span { flex:1; }
      .cred-sub-line.cred-sub-choose { color:#f59e0b; }
      .cred-popup-holder { position:absolute; inset:0; z-index:1300; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,.35); padding:16px; }
      .cred-popup { background:var(--bg-elev); border:1px solid var(--border); border-radius:12px; box-shadow:0 20px 60px rgba(0,0,0,.55); width:100%; max-width:520px; display:flex; flex-direction:column; max-height:80vh; }
      .cred-popup-header { display:flex; justify-content:space-between; align-items:flex-start; padding:14px 18px; border-bottom:1px solid var(--border-subtle, var(--border)); gap:12px; }
      .cred-popup-body { padding:12px 18px; overflow-y:auto; display:flex; flex-direction:column; gap:6px; }
      .cred-popup-footer { display:flex; gap:8px; justify-content:flex-end; padding:12px 18px; border-top:1px solid var(--border-subtle, var(--border)); }
      .cred-popup-opt { display:flex; gap:10px; align-items:flex-start; padding:8px 10px; border:1px solid var(--border-subtle, var(--border)); border-radius:8px; cursor:pointer; }
      .cred-popup-opt.cred-popup-sel { border-color:#0ea5e9; background:rgba(14,165,233,.06); }
      .cred-popup-opt input[type="radio"] { margin-top:3px; }
      .cred-result-grid { display:grid; grid-template-columns:repeat(2, 1fr); gap:10px 20px; margin-bottom:14px; }
      .cred-result-grid > div { display:flex; justify-content:space-between; padding:6px 10px; background:var(--bg-elev-2, rgba(255,255,255,.02)); border:1px solid var(--border-subtle, var(--border)); border-radius:6px; }
      .cred-result-grid span { color:var(--text-dim); font-size:12.5px; }
      .cred-result-grid strong { color:var(--text); font-size:14px; }
      .cred-result-list { display:flex; flex-direction:column; gap:8px; }
      .cred-result-row { padding:8px 10px; background:var(--bg-elev-2, rgba(255,255,255,.02)); border:1px solid var(--border-subtle, var(--border)); border-radius:6px; }
    `;
    document.head.appendChild(st);
  }

  // ── Mount ─────────────────────────────────────────────────────────────
  function mount(opts) {
    const o = opts || {};
    if (!o.host) { console.warn('[FinanceCrediteer] mount() requires {host}'); return; }
    // Idempotent: zelfde host & al gemount → alleen refresh.
    if (state.host === o.host && state.wired) {
      load();
      return;
    }
    state.host = o.host;
    state.wired = false;
    injectStyles();
    renderShell();
    load();
  }

  window.FinanceCrediteer = {
    __loaded: true,
    mount,
    // Voor tests: dezelfde parse- en hash-functies als het laad-venster.
    _scope: { parseScopeText, scopeFingerprint },
  };
})();

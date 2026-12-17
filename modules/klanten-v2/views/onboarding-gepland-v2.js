// modules/klanten-v2/views/onboarding-gepland-v2.js
//
// GEPLANDE AANMELDINGEN (Maxim, 17 dec 2026) — bovenaan Onboarding › Actief.
// Een onboarding die pas op een latere dag aangemaakt wordt (de welkomstmail,
// WhatsApp en LMS-uitnodiging gaan dan pas weg). De cron doet het op de dag
// zelf rond 08:05 (en elk uur opnieuw bij een storing); hier staan:
//   · "Nu aanmaken" — de gewone aanmelding NU (stuurt meteen alles weg);
//   · "Annuleren"   — de planning vervalt, er gebeurt niets.
// Het blok verschijnt alleen als er iets gepland is of de laatste 14 dagen
// uitgevoerd/geannuleerd werd. Data: /api/onboarding-gepland (onboarding.create).

(function () {
  'use strict';
  if (!window.DFO) return;

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const API = '/api/onboarding-gepland';
  const ZONE = 'Europe/Brussels';
  const dag = (d) => {
    if (!d) return '—';
    try { return new Date(String(d).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('nl-BE', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }); } catch (_) { return d; }
  };
  const moment = (iso) => {
    if (!iso) return '—';
    try { return new Date(iso).toLocaleString('nl-BE', { timeZone: ZONE, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch (_) { return '—'; }
  };

  const st = window.__onbGeplandState = window.__onbGeplandState || { geladen: false, laden: false, rijen: [], fout: null, bezig: null };
  const rerender = () => { if (typeof window.DFO.render === 'function') window.DFO.render(); };
  const toast = (m) => { if (window.KV && typeof window.KV.toast === 'function') window.KV.toast(m); else alert(m); };

  async function laad() {
    if (st.laden || !window.KV || !window.KV.authedJson) return;
    st.laden = true;
    try {
      const j = await window.KV.authedJson(API);
      st.rijen = (j && Array.isArray(j.rijen)) ? j.rijen : [];
      st.fout = null;
    } catch (e) {
      // 403 = geen recht om aan te melden → blok gewoon niet tonen.
      st.rijen = [];
      st.fout = (e && e.status === 403) ? null : ((e && e.message) || 'Laden mislukt');
    } finally {
      st.laden = false; st.geladen = true;
      rerender();
    }
  }

  async function actie(id, soort) {
    const rij = st.rijen.find((r) => r.id === id);
    if (!rij || st.bezig) return;
    const naam = rij.klant || 'deze klant';
    const vraag = soort === 'nu_uitvoeren'
      ? 'Onboarding voor ' + naam + ' NU aanmaken?\n\nDit stuurt meteen de welkomstmail, de WhatsApp en de LMS-uitnodiging naar de klant (gepland was ' + dag(rij.uitvoeren_op) + ').'
      : 'Planning voor ' + naam + ' annuleren?\n\nEr wordt dan niets aangemaakt en niets verstuurd.';
    if (!window.confirm(vraag)) return;
    st.bezig = id; rerender();
    try {
      await window.KV.authedJson(API, { method: 'POST', body: JSON.stringify({ actie: soort, id }) });
      toast(soort === 'nu_uitvoeren' ? 'Onboarding aangemaakt — de welkomstmail gaat binnen een minuut weg' : 'Planning geannuleerd');
      // De lijst eronder ververst zodat de nieuwe onboarding er meteen staat.
      if (soort === 'nu_uitvoeren' && typeof window.__onbRefetch === 'function') window.__onbRefetch();
    } catch (e) {
      toast((soort === 'nu_uitvoeren' ? 'Aanmaken mislukt: ' : 'Annuleren mislukt: ') + ((e && e.message) || e));
    } finally {
      st.bezig = null;
      await laad();
    }
  }
  window.__onbGeplandActie = actie;

  const PIL = {
    gepland: ['accent', 'Gepland'],
    bezig: ['warn', 'Bezig…'],
    mislukt: ['danger', 'Mislukt'],
    uitgevoerd: ['ok', 'Aangemaakt'],
    geannuleerd: ['neutral', 'Geannuleerd'],
  };
  const pil = (status) => {
    const [k, t] = PIL[status] || ['neutral', status];
    const H = window.KV_V2 && window.KV_V2.helpers;
    return H && H.pill ? H.pill(k, t) : `<span>${esc(t)}</span>`;
  };

  function uitleg(r) {
    if (r.status === 'gepland') return `Wordt aangemaakt op <strong>${esc(dag(r.uitvoeren_op))}</strong> rond 08:05 — pas dan gaan de welkomstmail, WhatsApp en LMS-uitnodiging weg.`;
    if (r.status === 'bezig') return `Wordt nu aangemaakt (gestart ${esc(moment(r.gestart_op))}).`;
    if (r.status === 'mislukt') return `<span style="color:var(--rose)">Niet gelukt na ${esc(r.pogingen)} poging${r.pogingen === 1 ? '' : 'en'}: ${esc(r.fout || 'onbekende fout')}</span>`;
    if (r.status === 'uitgevoerd') return `Aangemaakt op ${esc(moment(r.uitgevoerd_op))}${r.uitgevoerd_door === 'cron' ? ' (automatisch)' : ' (met de hand)'}.`;
    if (r.status === 'geannuleerd') return `Geannuleerd op ${esc(moment(r.geannuleerd_op))} — er is niets verstuurd.`;
    return '';
  }

  function blok() {
    if (!st.geladen && !st.laden) queueMicrotask(laad);
    if (st.fout) return `<div class="kv-onb-gepland" style="margin:0 0 12px;padding:10px 12px;border:1px solid var(--border);border-radius:var(--r,10px);background:var(--surface);font-size:12.5px;color:var(--rose)">Geplande aanmeldingen: ${esc(st.fout)}</div>`;
    if (!st.rijen.length) return '';
    const rijen = st.rijen.map((r) => {
      const open = r.status === 'gepland' || r.status === 'mislukt';
      const bezig = st.bezig === r.id;
      const knoppen = open ? `
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="btn btn-primary btn-sm" ${bezig ? 'disabled' : ''} onclick="__onbGeplandActie('${esc(r.id)}','nu_uitvoeren')">${bezig ? 'Bezig…' : 'Nu aanmaken'}</button>
          <button type="button" class="btn btn-ghost btn-sm" ${bezig ? 'disabled' : ''} onclick="__onbGeplandActie('${esc(r.id)}','annuleren')">Annuleren</button>
        </div>` : '';
      return `<div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:10px 0;border-top:1px solid var(--border)">
        <div style="flex:1 1 260px;min-width:0">
          <div style="font-weight:600;color:var(--text)">${esc(r.klant || 'Onbekende klant')} ${pil(r.status)}</div>
          <div style="font-size:12px;color:var(--text-2);margin-top:2px">${esc(r.traject || 'Traject onbekend')} · start ${esc(dag(r.start_date))} · zonder vaste mentor</div>
          <div style="font-size:12px;color:var(--text-2);margin-top:4px;line-height:1.45">${uitleg(r)}</div>
        </div>
        ${knoppen}
      </div>`;
    }).join('');
    return `<div class="kv-onb-gepland" style="margin:0 0 14px;padding:12px 14px 4px;border:1px solid var(--border);border-radius:var(--r,10px);background:var(--surface)">
      <div style="font-size:13px;font-weight:600;color:var(--text)">Geplande aanmeldingen</div>
      <div style="font-size:12px;color:var(--text-3);margin:2px 0 8px">Nog niet aangemaakt: de klant krijgt pas iets op de geplande dag.</div>
      ${rijen}
    </div>`;
  }

  window.__onbGepland = { blok, laad };
})();

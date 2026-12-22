/* ============================================================================
   modules/shared/klx-softphone.js — Gedeelde softphone (Bijlage 4 SYSTEEMKAART)
   ----------------------------------------------------------------------------
   PR 0-E van de redesign — één shared implementatie voor Klanten / Follow-up /
   Events / Mentoren. Gedrag identiek aan de eerdere klx-softphone IIFE in
   klanten.html (r4608-5148, sinds PR #827 rich-sheet-versie), 1-op-1 verplaatst
   en van een publieke API voorzien. De wbx-softphone in finance.html blijft
   ongemoeid (beschermde wanbetalers-zone; aparte namespace, aparte
   SIP-registratie).

   Vereist:
     - window.SIP  — SIP.js library (laad via <script src="/modules/shared/sip.min.js">)
     - window.AgentShared.apiFetch  — voor de auth-Bearer bij /api/voys-sip-config
     - window.AgentShared.showToast — voor gebruikersfeedback (optioneel)
     - CSS         — <link rel="stylesheet" href="/modules/shared/klx-softphone.css">
     - Server-side — /api/voys-sip-config (per-user SIP-account, RBAC-geleerd)

   Publieke API (window.KlxSoftphone):
     open({ phone, name?, customerId?, source?, opvolgingTaakId? })
                                                   — opent het rich belvenster
     call(phone, { displayName?, line?, opvolgingTaakId? })
                                                   — direct bellen (Promise)
     hangup()                                       — beëindig lopend gesprek
     ensureReady()                                  — fire-and-forget SIP-init
     isConfigured()                                 — sync: ≥1 lijn geregistreerd
     getStatus()                                    — snapshot state-object

   Consumers wiring (voorbeeld — klant-detail):
     document.getElementById('bel-btn').addEventListener('click', (e) => {
       const btn = e.currentTarget;
       KlxSoftphone.open({
         phone: btn.dataset.phone,
         name:  btn.dataset.name,
         customerId: btn.dataset.customerId,
         source: 'klanten.detail',
       });
     });

   Bewuste scope (t.o.v. wbx-softphone in finance.html):
     - Geen call-log tracker, outcome-modal of belronde-focus.
     - Alleen: init → invite → callbar (timer/mute/hangup) → hangup.
   ========================================================================== */
(function initKlxSoftphone(global) {
  'use strict';
  if (global.KlxSoftphone) return; // singleton — dubbele laad = no-op

  const state = {
    initPromise    : null,
    config         : null,
    uaByLine       : {},
    regByLine      : {},
    accByLine      : {},
    // configuredLines: welke lijnen server-side ingesteld zijn. Gebruikt
    // door de UI om de BE-optie in de lijn-select te tonen zodra BE
    // CONFIGURED is (i.p.v. wachten tot registered).
    configuredLines: { nl: false, be: false },
    session        : null,
    audioEl        : null,
    activeLine     : null,
    lastState      : 'idle',
    lastError      : null,
    muted          : false,
    timerStart     : 0,
    timerHandle    : null,
    // Overrides — user kan lijn en/of nummer wijzigen via de sheet.
    // lineOverride: 'auto' | 'nl' | 'be' (default auto = detectLine).
    // numberOverride: string of null (default = klantnummer uit open-call).
    // selectedCallerId: uitgaand telefoonnummer dat als CLI wordt getoond
    //                   ('' = Voys · standaard → account-default). Komt uit
    //                   /api/voys-sip-config caller_ids (per lijn of top-
    //                   level). Send-flow: als gezet, wordt toegevoegd als
    //                   P-Asserted-Identity + Remote-Party-ID header in de
    //                   SIP INVITE (mirror follow-up.html:7359-7374).
    // ── DE LIJNKEUZE GELDT VOOR ÉÉN GESPREK ────────────────────────────
    //
    // Hij stond in localStorage, en dan wint één handmatige keuze VOOR ALTIJD
    // van het landnummer. Wie ooit een keer handmatig BE koos, belde daarna
    // elke Nederlandse lead over de Belgische lijn — en mensen nemen veel
    // minder vaak op bij een buitenlands nummer. Precies de conversie die de
    // automatische keuze moest opleveren, andersom.
    //
    // Het venster staat nu bij elk gesprek weer op automatisch. Overschrijven
    // kan nog steeds, en de keuze blijft staan zolang dat gesprek loopt; bij
    // het volgende bepaalt het landnummer weer.
    //
    // Het UITGAANDE NUMMER blijft wél onthouden (per lijn). Dat is een andere
    // vraag: welke lijn hoort bij deze lead is per lead anders, met welk nummer
    // Dave belt is een vaste voorkeur.
    lineOverride   : 'auto',
    numberOverride : null,
    // HET UITGAANDE NUMMER, PER LIJN ONTHOUDEN.
    //
    // Eén globale sleutel kan niet kloppen: een NL-nummer hoort nooit over de
    // BE-lijn te gaan, en andersom. resolveEffectiveCallerId() filtert dat al
    // weg, maar dan zag Dave zijn keuze op de andere lijn stilletjes terugvallen
    // op 'Voys · standaard' zonder te begrijpen waarom. Nu heeft elke lijn zijn
    // eigen geheugen en klopt wat er staat met wat er gebeurt.
    //
    // De oude globale sleutel wordt nog één keer gelezen zodat een bestaande
    // keuze niet verdwijnt; hoort hij niet bij die lijn, dan filtert
    // resolveEffectiveCallerId() hem alsnog weg. Dat is precies de vangnet-rol
    // die daar al zat.
    callerIdByLine: (function () {
      const lees = (sleutel) => {
        try { return localStorage.getItem(sleutel) || ''; } catch (_) { return ''; }
      };
      const oud = lees('klx-softphone-caller-id');
      return {
        nl: lees('klx-softphone-caller-id-nl') || oud,
        be: lees('klx-softphone-caller-id-be') || oud,
      };
    })(),
    // Actieve klant-context (naam + telefoon + optionele meta) voor de sheet-
    // header. Wordt gezet bij open() en gewist bij closeSheet().
    activeCustomer : null,
    // #call-log-B: draft wordt bij placeCall gezet, gepost bij Terminated
    // of beforeunload. Reset tussen calls via _resetCallLogDraft().
    callLogDraft       : null,   // { to_number, from_number, line, started_at, customer_id, lead_id, opvolging_taak_id, meta }
    callLogEstablished : false,  // 'answered'-marker; true zodra Established
    callLogPosted      : false,  // idempotency-guard: één POST per call
  };

  // ── De pure beslissingen ─────────────────────────────────────────────────
  // Welke lijn, mag de invite weg, en wat is er gebeurd: dat staat in
  // modules/shared/belvenster-kern.js, zodat het te testen is zonder browser,
  // zonder SIP en zonder microfoon — en zodat het belvenster in de views
  // dezelfde antwoorden geeft als de softphone zelf.
  const KERN = global.BelvensterKern;
  if (!KERN) {
    // Luid, niet stil: zonder de kern zou de armeerperiode wegvallen en zouden
    // afgebroken calls weer als 'niet opgenomen' geboekt worden.
    console.error('[klx-softphone] belvenster-kern.js is niet geladen — laad hem VÓÓR dit bestand.');
  }
  const ARMEER_MS = KERN ? KERN.ARMEER_MS : 700;
  const bepaalUitkomst = KERN ? KERN.bepaalUitkomst
    : ({ inviteVerstuurd, opgenomen }) => ({
        outcome: opgenomen ? 'answered' : 'no_answer', logboek: !!inviteVerstuurd, telt_als_poging: true });

  // ── Lokale ringback-toon (v=1dc) ─────────────────────────────────────────
  // WebAudio-gegenereerde European ringback (ETSI EN 300 001): 425 Hz sine,
  // cadence 1s aan / 4s uit. Speelt tijdens 'Establishing' zodat de user
  // altijd hoort dat het toestel overgaat, óók wanneer Voys geen SIP early
  // media (183 Session Progress met SDP) stuurt. Als Voys wél early media
  // stuurt, geeft _bindRemoteAudio() daaraan voorrang en wordt de lokale
  // toon direct gestopt om dubbele audio te voorkomen. Cleanup gebeurt bij
  // Established / Terminated / error zodat er nooit een oscillator blijft
  // hangen.
  const ringback = (function () {
    let ctx = null, osc = null, gain = null, cadenceTimer = null, playing = false;
    function ensureCtx() {
      if (!ctx) {
        const AC = global.AudioContext || global.webkitAudioContext;
        if (!AC) return null;
        try { ctx = new AC(); } catch (_) { return null; }
      }
      if (ctx.state === 'suspended') {
        try { ctx.resume(); } catch (_) { /* autoplay policy */ }
      }
      return ctx;
    }
    function schedulePhase(on) {
      if (!playing || !ctx || !gain) return;
      try {
        const now = ctx.currentTime;
        gain.gain.cancelScheduledValues(now);
        // Kleine ramp (10ms) om klik-artefacten te voorkomen bij aan/uit.
        gain.gain.setValueAtTime(gain.gain.value, now);
        gain.gain.linearRampToValueAtTime(on ? 0.12 : 0.0, now + 0.01);
      } catch (_) { /* AudioContext kan closed zijn */ }
      cadenceTimer = setTimeout(() => schedulePhase(!on), on ? 1000 : 4000);
    }
    /**
     * De AudioContext KLAARZETTEN OP DE KLIK, niet pas bij Establishing.
     *
     * Hier zat de stilte die Maxim hoorde, en NIET in ensureMicPermission()
     * zoals ik eerst dacht — die staat er wel vóór, maar getUserMedia is bij
     * een al verleende toestemming een kwestie van tienden.
     *
     * Het echte mechanisme: ringback.start() liep in de stateChange-callback,
     * dus als async vervolg van inviter.invite() en niet in de taak van de
     * klik. Een AudioContext die buiten een gebruikersgebaar wordt aangemaakt
     * start 'suspended', en resume() daarbuiten mag door de browser worden
     * uitgesteld. Gevolg: geen toon, tot er iets anders geluid maakte — de
     * voicemail of iemand die opnam. Precies wat hij beschreef.
     *
     * ensureCtx() awaitte bovendien de resume-promise niet; osc.start() liep
     * dan tegen een context waarvan currentTime nog stilstond.
     */
    function primen() {
      const c = ensureCtx();
      if (c && c.state === 'suspended') {
        // Wél afwachten. Dit draait in de klik, dus hier mág het.
        try { return c.resume(); } catch (_) { /* autoplay policy */ }
      }
      return Promise.resolve();
    }
    function start() {
      if (playing) return;
      const c = ensureCtx();
      if (!c) return;
      try {
        osc  = c.createOscillator();
        gain = c.createGain();
        osc.type = 'sine';
        osc.frequency.value = 425;
        gain.gain.value = 0;
        osc.connect(gain).connect(c.destination);
        osc.start();
        playing = true;
        schedulePhase(true);
      } catch (_) {
        playing = false;
      }
    }
    function stop() {
      playing = false;
      if (cadenceTimer) { clearTimeout(cadenceTimer); cadenceTimer = null; }
      if (gain && ctx) {
        try {
          const now = ctx.currentTime;
          gain.gain.cancelScheduledValues(now);
          gain.gain.setValueAtTime(gain.gain.value, now);
          gain.gain.linearRampToValueAtTime(0, now + 0.02);
        } catch (_) {}
      }
      if (osc) {
        try { osc.stop(ctx ? ctx.currentTime + 0.03 : 0); } catch (_) {}
        try { osc.disconnect(); } catch (_) {}
        osc = null;
      }
      if (gain) {
        try { gain.disconnect(); } catch (_) {}
        gain = null;
      }
    }
    return { primen, start, stop };
  })();

  // NL/BE line-detectie op basis van nummer (E.164). +32 = BE, alles anders = NL.
  // Was dezelfde regel als _wbxDetectLine in finance.html; die kent de lokale-nummer-regel hieronder (nog) niet.
  // Lokale nummers (0…) volgen de regel uit BelvensterKern: 045-049 met 10
  // cijfers is een Belgisch gsm en gaat via de BE-lijn. Via de NL-lijn werd
  // zo'n nummer als NL-vastnummer gekozen en na 1-2 sec geweigerd.
  function detectLine(phone) {
    const p = String(phone || '').trim();
    if (/^\+?32/.test(p) || /^0032/.test(p)) return 'be';
    const kern = typeof KERN !== 'undefined' ? KERN : null;
    if (kern && kern.lijnVoorLokaalNummer && /^0[1-9]/.test(p.replace(/[^\d+]/g, ''))) {
      return kern.lijnVoorLokaalNummer(p) || 'nl';
    }
    return 'nl';
  }

  function digitsFor(phone) {
    return String(phone || '').replace(/[^\d+]/g, '');
  }

  function resolveEffectivePhone(customerPhone) {
    const p = String(state.numberOverride != null ? state.numberOverride : (customerPhone || '')).trim();
    return p;
  }
  function resolveEffectiveLine(customerPhone) {
    const ov = String(state.lineOverride || 'auto').toLowerCase();
    if (ov === 'nl' || ov === 'be') return ov;
    return detectLine(customerPhone);
  }
  function isBeAvailable() {
    return state.config ? !!state.configuredLines?.be : false;
  }
  // v=1da: caller-ID resolvers.
  // Bron-volgorde:
  //   1. state.accByLine[line].caller_ids  (per-account, na SIP-init).
  //   2. state.config.accounts[line]?.caller_ids (van cfg-payload).
  //   3. state.config.caller_ids            (top-level backward-compat).
  function callerIdsForLine(line) {
    if (!state.config) return [];
    const perAccount = state.accByLine?.[line]?.caller_ids
      || state.config?.accounts?.[line]?.caller_ids
      || [];
    if (Array.isArray(perAccount) && perAccount.length) return perAccount;
    return Array.isArray(state.config.caller_ids) ? state.config.caller_ids : [];
  }
  // Effectieve CID: alleen doorsturen als 'ie in de lijst van de huidige
  // lijn zit (voorkomt dat een NL-nummer per ongeluk over de BE-lijn gaat).
  // Lege waarde = "Voys · standaard" = geen extraHeaders in INVITE.
  /** De keuze zoals hij voor DEZE lijn is opgeslagen. */
  function selectedCallerIdForLine(line) {
    return String(state.callerIdByLine?.[line] || '').trim();
  }
  /**
   * Welke env-var de nummers voor deze lijn levert.
   *
   * Staat er niets, dan hoort er te staan WAT er ontbreekt. 'Voys · standaard'
   * zonder verdere uitleg leest als 'het is geregeld', terwijl er in
   * werkelijkheid niets is ingesteld en niemand weet waar hij moet kijken.
   */
  function callerIdEnvVoor(line) {
    return line === 'be' ? 'VOYS_BE_CALLER_IDS' : 'VOYS_CALLER_IDS';
  }
  function resolveEffectiveCallerId(line) {
    const cid = selectedCallerIdForLine(line);
    if (!cid) return '';
    const list = callerIdsForLine(line);
    return list.includes(cid) ? cid : '';
  }
  function registrationStatusForLine(line) {
    if (state.uaByLine?.[line]) return 'connected';
    if (state.initPromise && state.config) return 'disabled';
    if (state.lastError) return 'failed';
    if (state.initPromise) return 'connecting';
    return 'idle';
  }

  // ── Callbar (fixed bottom-right, blijft zichtbaar wanneer sheet dicht is) ──
  function ensureCallbar() {
    let bar = document.getElementById('klxSoftphoneCallbar');
    if (bar) return bar;
    bar = document.createElement('div');
    bar.id = 'klxSoftphoneCallbar';
    bar.className = 'klx klx-call-callbar';
    bar.hidden = true;
    bar.innerHTML = `
      <div class="klx-call-callbar-status">
        <div class="klx-call-callbar-title" id="klxSoftphoneCallbarTitle">Kiezen…</div>
        <div class="klx-call-callbar-sub" id="klxSoftphoneCallbarSub"></div>
      </div>
      <div class="klx-call-callbar-timer" id="klxSoftphoneCallbarTimer">00:00</div>
      <div class="klx-call-callbar-actions">
        <button type="button" class="klx-call-callbar-btn mute" id="klxSoftphoneMuteBtn" title="Mute microfoon"><i class="ti ti-microphone"></i></button>
        <button type="button" class="klx-call-callbar-btn hangup" id="klxSoftphoneHangupBtn" title="Ophangen"><i class="ti ti-phone-off"></i></button>
      </div>
    `;
    document.body.appendChild(bar);
    bar.querySelector('#klxSoftphoneMuteBtn')?.addEventListener('click', toggleMute);
    bar.querySelector('#klxSoftphoneHangupBtn')?.addEventListener('click', hangup);
    return bar;
  }
  function showCallbar(visible, title, sub) {
    const bar = ensureCallbar();
    bar.hidden = !visible;
    if (visible) {
      const t = bar.querySelector('#klxSoftphoneCallbarTitle');
      if (t && title != null) t.textContent = title;
      const s = bar.querySelector('#klxSoftphoneCallbarSub');
      if (s && sub != null) s.textContent = sub;
    }
  }
  /**
   * De ondertitel van de callbar: wie je belt, en WAARMEE.
   *
   * Dat tweede stond er niet, en juist dat nummer ziet de lead op zijn scherm.
   * Wie tijdens het gesprek wil weten of hij met het goede nummer belt, moest
   * het belvenster weer opendoen — en dat is precies het moment waarop je daar
   * niet mee bezig wilt zijn.
   *
   * Staat er geen keuze, dan staat er niets: 'via Voys · standaard' erbij
   * zetten suggereert een keuze die niemand gemaakt heeft.
   */
  function callbarOndertitel(displayName, effPhone, line) {
    const wie = displayName ? `${displayName} — ${effPhone}` : String(effPhone || '');
    const via = resolveEffectiveCallerId(line);
    return via ? `${wie} · via ${via}` : wie;
  }

  function updateCallbarStatus(title, sub) {
    const bar = document.getElementById('klxSoftphoneCallbar');
    if (!bar || bar.hidden) return;
    if (title != null) { const t = bar.querySelector('#klxSoftphoneCallbarTitle'); if (t) t.textContent = title; }
    if (sub   != null) { const s = bar.querySelector('#klxSoftphoneCallbarSub');   if (s) s.textContent = sub; }
  }
  function startCallTimer() {
    stopCallTimer();
    state.timerStart = Date.now();
    const el = document.getElementById('klxSoftphoneCallbarTimer');
    if (el) el.textContent = '00:00';
    state.timerHandle = setInterval(() => {
      const secs = Math.max(0, Math.floor((Date.now() - state.timerStart) / 1000));
      const mm = String(Math.floor(secs / 60)).padStart(2, '0');
      const ss = String(secs % 60).padStart(2, '0');
      const t = document.getElementById('klxSoftphoneCallbarTimer');
      if (t) t.textContent = mm + ':' + ss;
    }, 1000);
  }
  function stopCallTimer() {
    if (state.timerHandle) { clearInterval(state.timerHandle); state.timerHandle = null; }
  }
  function toggleMute() {
    const session = state.session;
    if (!session || !session.sessionDescriptionHandler) return;
    const pc = session.sessionDescriptionHandler.peerConnection;
    if (!pc) return;
    state.muted = !state.muted;
    pc.getSenders().forEach((s) => {
      if (s.track && s.track.kind === 'audio') s.track.enabled = !state.muted;
    });
    const btn = document.getElementById('klxSoftphoneMuteBtn');
    if (btn) {
      btn.classList.toggle('on', state.muted);
      btn.innerHTML = state.muted
        ? '<i class="ti ti-microphone-off"></i>'
        : '<i class="ti ti-microphone"></i>';
      btn.title = state.muted ? 'Microfoon aan' : 'Mute microfoon';
    }
  }

  // ── Lazy SIP.js UA-init (singleton via initPromise) ──────────────────────
  async function initSoftphone() {
    if (state.initPromise) return state.initPromise;
    state.initPromise = (async () => {
      let SIPLib = global.SIP;
      for (let i = 0; !SIPLib?.UserAgent && i < 30; i++) {
        await new Promise((r) => setTimeout(r, 100));
        SIPLib = global.SIP;
      }
      if (!SIPLib?.UserAgent) throw new Error('SIP.js niet geladen');

      const r = await global.AgentShared.apiFetch('/api/voys-sip-config');
      if (!r.ok) throw new Error('voys-sip-config HTTP ' + r.status);
      const cfg = await r.json();
      state.config = cfg;

      if (!state.audioEl) {
        const a = document.createElement('audio');
        a.id = 'klxSoftphoneAudio';
        a.autoplay = true;
        a.style.display = 'none';
        document.body.appendChild(a);
        state.audioEl = a;
      }

      let accounts = [];
      if (cfg.accounts && typeof cfg.accounts === 'object' && !Array.isArray(cfg.accounts)) {
        for (const key of ['nl', 'be']) {
          const acc = cfg.accounts[key];
          if (acc && acc.configured) accounts.push({ key, ...acc });
        }
      } else if (Array.isArray(cfg.accounts) && cfg.accounts.length) {
        accounts = cfg.accounts;
      } else if (cfg.user) {
        accounts = [{ key: 'nl', ...cfg }];
      }
      // configuredLines vullen VOORDAT de register-loop draait, zodat de
      // UI-gate ('BE-optie tonen') per lijn onafhankelijk is van of de
      // register-poging al klaar is (matcht finance-parity).
      state.configuredLines = {
        nl: accounts.some((a) => (a.key || 'nl') === 'nl'),
        be: accounts.some((a) => a.key === 'be'),
      };
      for (const acc of accounts) {
        if (!acc?.user || !acc?.password || !acc?.domain) continue;
        try {
          const uri = SIPLib.UserAgent.makeURI('sip:' + acc.user + '@' + acc.domain);
          const ua  = new SIPLib.UserAgent({
            uri,
            transportOptions    : { server: acc.wss || 'wss://websocket.voipgrid.nl' },
            authorizationUsername: acc.user,
            authorizationPassword: acc.password,
            displayName          : acc.display_name || 'Klanten',
          });
          await ua.start();
          const reg = new SIPLib.Registerer(ua);
          await reg.register();
          state.uaByLine[acc.key || 'nl']  = ua;
          state.regByLine[acc.key || 'nl'] = reg;
          state.accByLine[acc.key || 'nl'] = acc;
        } catch (e) {
          console.warn('[klx-softphone] account ' + (acc.key || 'nl') + ' init failed:', e?.message || e);
        }
      }
      if (!Object.keys(state.uaByLine).length) {
        throw new Error('Geen SIP-account geregistreerd. Check VOYS_SIP_* env vars.');
      }
      return true;
    })().catch((e) => {
      state.lastError = e?.message || String(e);
      state.initPromise = null; // retry mogelijk
      throw e;
    });
    return state.initPromise;
  }

  // ── Place call ───────────────────────────────────────────────────────────
  // v=1dd (2026-08-26): microfoon-preflight + onderscheidende error-mapping.
  // Zonder deze twee helpers gaf klx-softphone bij zowel mic-denial (browser)
  // als Voys-SIP-fout dezelfde vage "Fout: Permission denied" — onmogelijk
  // voor de gebruiker (en support) om te weten of de browser-mic geblokkeerd
  // stond of dat Voys het gesprek weigerde.
  //
  // ensureMicPermission(): probeert getUserMedia({audio:true}) direct vóór
  // de INVITE. Lukt = tracks meteen stoppen (we hoeven de stream niet zelf
  // vast te houden — sip.js pakt 'm zo dadelijk in inviter.invite()) en
  // resolvet. Faalt = gooit een fout met .code='mic' en de originele
  // DOMException als .cause zodat de catch weet welke tak dit was.
  async function ensureMicPermission() {
    if (!navigator?.mediaDevices?.getUserMedia) {
      const err = new Error('Microfoon-API niet beschikbaar in deze browser.');
      err.code = 'mic';
      throw err;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    } catch (e) {
      const err = new Error(e?.message || 'mic-denied');
      err.code   = 'mic';
      err.cause  = e;
      err.micName = e?.name || null; // NotAllowedError / NotFoundError / NotReadableError / SecurityError
      throw err;
    }
    // Direct opruimen — sip.js opent zelf zijn eigen stream in invite().
    try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
  }

  // ── #call-log-B: helper voor POST naar /api/softphone-call-log ──────────
  // Fire-and-forget met keepalive:true zodat tab-sluit tijdens gesprek
  // de request nog laat afmaken. Idempotent via state.callLogPosted.
  // Fail-soft: netfout gooit niet, alleen console.warn.
  async function _postCallLog(endedAt, outcomeHint) {
    const draft = state.callLogDraft;
    if (!draft || state.callLogPosted) return;
    state.callLogPosted = true;   // marker ZOALS de request start (niet wachten op response)
    const body = {
      to_number:    draft.to_number,
      from_number:  draft.from_number,
      line:         draft.line,
      started_at:   draft.started_at,
      ended_at:     endedAt,
      outcome_hint: outcomeHint,
      customer_id:  draft.customer_id,
      lead_id:      draft.lead_id,
      meta:         draft.meta,
    };
    // Fase 2 — de opvolgmodule laat een gesprek automatisch als belpoging
    // meetellen. De sleutel gaat alleen mee als er echt een taak is; zonder
    // taak is deze body letterlijk gelijk aan die van voorheen.
    if (draft.opvolging_taak_id) body.opvolging_taak_id = draft.opvolging_taak_id;
    try {
      const token = await (global.AuthShared?.getAccessToken?.() ?? Promise.resolve(null));
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = 'Bearer ' + token;
      const r = await fetch('/api/softphone-call-log', {
        method:    'POST',
        headers,
        body:      JSON.stringify(body),
        keepalive: true,        // req afmaken tot 64KB na tab-close
      });
      // Bellen vanuit het LMS-bord (22 dec 2026): het belvenster wil weten dat
      // het gesprek gelogd is (en of het LMS-dossier het kreeg). Alleen een
      // event; wie niet luistert merkt er niets van.
      let antwoord = null;
      try { antwoord = await r.json(); } catch (_) { /* geen json */ }
      _meld('klx-softphone:gesprek-gelogd', { gelogd: !!r.ok, outcome: outcomeHint, started_at: body.started_at, ended_at: endedAt, meta: body.meta || null, antwoord });
    } catch (e) {
      console.warn('[klx-softphone] call-log POST fail (soft):', e?.message || e);
      _meld('klx-softphone:gesprek-gelogd', { gelogd: false, outcome: outcomeHint, started_at: body.started_at, ended_at: endedAt, meta: body.meta || null, antwoord: null });
    }
  }

  // Een event op window voor pagina's die meekijken (het belvenster /bel).
  // Nooit gooien: dit mag het bellen nooit raken.
  function _meld(naam, detail) {
    try { global.dispatchEvent(new CustomEvent(naam, { detail })); } catch (_) { /* geen CustomEvent */ }
  }

  function _resetCallLogDraft() {
    state.callLogDraft       = null;
    state.callLogEstablished = false;
    state.callLogPosted      = false;
  }

  // #call-log-B: onafgeronde call log'gen bij tab-sluit tijdens gesprek.
  // fetch keepalive:true (in _postCallLog) laat de request nog uitgaan.
  // Ended_at=null zodat server weet dat het geen normale hangup was.
  global.addEventListener('beforeunload', () => {
    if (state.callLogDraft && !state.callLogPosted) {
      _postCallLog(null, null);
    }
  });

  // describeCallError(e): mapt een placeCall-catch-error naar {kind, title,
  // hint} zodat de toast een specifieke, actionable melding kan tonen.
  // - 'mic'   : browser blokkeerde de microfoon (getUserMedia faalde).
  // - 'sip'   : SIP.js gooide een fout (INVITE geweigerd door Voys, transport-
  //             probleem, of onverwachte 4xx/5xx).
  // - 'other' : alles anders (netwerk, config, etc.).
  function describeCallError(e) {
    if (e && e.code === 'mic') {
      const name = e.micName || '';
      // NotAllowedError = user (of policy) blokkeerde permission.
      // NotFoundError   = geen mic-device gevonden.
      // NotReadableError = mic in gebruik door andere app / OS-lock.
      // SecurityError   = insecure context (geen HTTPS).
      let hint;
      if (name === 'NotFoundError') {
        hint = 'Geen microfoon gevonden. Sluit een microfoon aan of kies er een in de systeem-instellingen en probeer opnieuw.';
      } else if (name === 'NotReadableError') {
        hint = 'Microfoon is in gebruik door een ander programma (bv. Teams, Zoom). Sluit dat programma en probeer opnieuw.';
      } else if (name === 'SecurityError') {
        hint = 'Bellen vereist een beveiligde verbinding (HTTPS). Herlaad via https://…';
      } else {
        hint = 'Geen toegang tot de microfoon. Klik op het slotje/instellingen-icoon links in de adresbalk → Microfoon → Toestaan, en probeer opnieuw.';
      }
      return { kind: 'mic', title: 'Microfoon geblokkeerd', hint };
    }
    // SIP.js-fouten hebben soms een status/reason/message met SIP-hints.
    const msg     = String(e?.message || '');
    const status  = e?.status || e?.statusCode || e?.response?.statusCode || null;
    const reason  = e?.reason || e?.response?.reasonPhrase || null;
    const looksSip = !!(status || reason || /SIP|INVITE|407|403|486|480|488|503/i.test(msg));
    if (looksSip) {
      const label = status
        ? `Voys weigerde het gesprek (SIP ${status}${reason ? ' ' + reason : ''}). Controleer de belrechten of het uitbelnummer.`
        : `Voys-fout: ${reason || msg || 'onbekend'}. Controleer de belrechten of het uitbelnummer.`;
      return { kind: 'sip', title: 'Voys weigerde het gesprek', hint: label };
    }
    return { kind: 'other', title: 'Bellen mislukt', hint: msg || 'Onbekende fout.' };
  }

  async function placeCall(customerPhone, opts = {}) {
    const effPhone = resolveEffectivePhone(customerPhone);
    // Line-override optie meegegeven in opts wint van state.lineOverride,
    // zonder de state permanent te muteren (voor eenmalige bulk-calls).
    const line = opts.line
      ? String(opts.line).toLowerCase()
      : resolveEffectiveLine(effPhone);
    const digits = digitsFor(effPhone);
    if (!digits) {
      global.AgentShared?.showToast?.('Geen telefoonnummer om te bellen.', 'error');
      return { ok: false, line };
    }

    try {
      await initSoftphone();
    } catch (e) {
      state.lastError = e?.message || String(e);
      global.AgentShared?.showToast?.('SIP niet beschikbaar: ' + (e?.message || 'onbekend'), 'error');
      renderSheet();
      return { ok: false, line, error: e?.message || 'init' };
    }

    const ua = state.uaByLine[line];
    if (!ua) {
      const msg = `${line.toUpperCase()}-lijn niet geregistreerd. Check VOYS_SIP_*_${line.toUpperCase()} env vars.`;
      state.lastError = msg;
      global.AgentShared?.showToast?.(msg, 'error');
      renderSheet();
      return { ok: false, line };
    }

    state.activeLine = line;
    state.lastState  = 'dialing';
    state.lastError  = null;
    state.muted      = false;
    renderSheet();

    const displayName = opts?.displayName || '';
    showCallbar(true, 'Kiezen…', displayName ? `${displayName} — ${effPhone}` : effPhone);
    const muteBtn = document.getElementById('klxSoftphoneMuteBtn');
    if (muteBtn) { muteBtn.classList.remove('on'); muteBtn.innerHTML = '<i class="ti ti-microphone"></i>'; muteBtn.title = 'Mute microfoon'; }

    try {
      const acc    = state.accByLine?.[line];
      const domain = acc?.domain || state.config?.domain || 'voipgrid.nl';
      const target = global.SIP.UserAgent.makeURI('sip:' + digits + '@' + domain);
      // v=1da: als user een specifiek Voys-nummer heeft gekozen, stuur het
      // mee als P-Asserted-Identity + Remote-Party-ID (RFC 3325 / historisch).
      // Mirror van follow-up.html:7359-7374. Leeg = "Voys · standaard" →
      // account-default CLI (geen extraHeaders).
      const chosenCid = resolveEffectiveCallerId(line);
      const extraHeaders = [];
      if (chosenCid) {
        const cidDigits = String(chosenCid).replace(/\D/g, '');
        const cidUri = 'sip:' + cidDigits + '@' + domain;
        extraHeaders.push('P-Asserted-Identity: <' + cidUri + '>');
        extraHeaders.push('Remote-Party-ID: <' + cidUri + '>;privacy=off;screen=yes');
      }
      const inviter = new global.SIP.Inviter(ua, target, {
        sessionDescriptionHandlerOptions: {
          constraints: { audio: true, video: false },
        },
        extraHeaders: extraHeaders.length ? extraHeaders : undefined,
      });
      state.session = inviter;
      // v=1da: bind audio al bij Establishing zodat SIP early media (183
      // Session Progress met SDP → ringback-tone van de provider) hoorbaar
      // wordt terwijl het gesprek nog niet is opgenomen. Voorheen werd
      // pas bij Established gebonden → gebruiker hoorde niets tijdens
      // "gaat over". Bindings zijn idempotent — we vervangen de srcObject
      // niet als 'ie al gezet is bij Established.
      // v=1dc: returnt boolean zodat de caller kan zien of early media al
      // beschikbaar is → local ringback kan dan direct stoppen.
      const _bindRemoteAudio = () => {
        const pc = inviter.sessionDescriptionHandler?.peerConnection;
        if (!pc || !state.audioEl) return false;
        const stream = new MediaStream();
        pc.getReceivers().forEach((rr) => { if (rr.track && rr.track.kind === 'audio') stream.addTrack(rr.track); });
        if (stream.getAudioTracks().length === 0) return false; // nog geen audio in SDP
        // Alleen (re)binden als srcObject leeg is — voorkomt "click" bij
        // Establishing→Established overgang wanneer stream al loopt.
        if (!state.audioEl.srcObject) {
          state.audioEl.srcObject = stream;
          try {
            const p = state.audioEl.play();
            // Autoplay geblokkeerd (bv. een venster dat zonder klik opende):
            // de pagina kan een knop "Geluid aanzetten" tonen.
            if (p && typeof p.catch === 'function') p.catch(() => _meld('klx-softphone:audio-geblokkeerd', {}));
          } catch (_) { /* autoplay policy */ }
        }
        return true;
      };
      // v=1dc: als bij Establishing nog geen early media binnenkomt → start
      // lokale ringback en poll elke 500ms of provider alsnog een stream
      // aanlevert; zodra dat gebeurt stopt de lokale toon zodat er geen
      // dubbele audio speelt. Poll wordt onvoorwaardelijk opgeruimd bij
      // Established/Terminated en in de catch-branch hieronder.
      let _earlyMediaPollTimer = null;
      const _stopEarlyMediaPoll = () => {
        if (_earlyMediaPollTimer) { clearInterval(_earlyMediaPollTimer); _earlyMediaPollTimer = null; }
      };
      inviter.stateChange.addListener((s) => {
        if (s === 'Establishing') {
          state.lastState = 'ringing';
          const hasEarlyMedia = _bindRemoteAudio(); // early media / ringback
          if (hasEarlyMedia) {
            // De provider stuurt zelf een belsignaal mee. Onze lokale toon
            // eroverheen zou dubbele audio geven.
            ringback.stop();
          } else {
            // Hij loopt al sinds het versturen van de INVITE; hier alleen nog
            // blijven kijken of er alsnog early media komt.
            ringback.start();     // no-op als hij al speelt
            _stopEarlyMediaPoll();
            _earlyMediaPollTimer = setInterval(() => {
              if (_bindRemoteAudio()) {
                ringback.stop();
                _stopEarlyMediaPoll();
              }
            }, 500);
          }
          updateCallbarStatus('Gaat over…', callbarOndertitel(displayName, effPhone, line));
          renderSheet();
        } else if (s === 'Established') {
          ringback.stop();
          _stopEarlyMediaPoll();
          state.lastState = 'connected';
          _bindRemoteAudio(); // zet audio als 'ie nog niet was gebonden
          updateCallbarStatus('In gesprek', callbarOndertitel(displayName, effPhone, line));
          startCallTimer();
          renderSheet();
          state.callLogEstablished = true;   // #call-log-B: 'answered'-marker
          // Het moment van opnemen, voor de gespreksduur in het LMS-dossier.
          if (state.callLogDraft?.meta) state.callLogDraft.meta.opgenomen_op = new Date().toISOString();
        } else if (s === 'Terminated') {
          ringback.stop();
          _stopEarlyMediaPoll();
          state.lastState = 'ended';
          stopCallTimer();
          showCallbar(false);
          const audioEl = state.audioEl;
          if (audioEl) audioEl.srcObject = null;
          state.session = null;
          renderSheet();
          // WAT ER FEITELIJK GEBEURDE, uit de staat van het moment.
          //
          // 'no_answer' is een uitspraak over de LEAD — hij nam niet op. Braken
          // wíj af voordat er werd opgenomen, dan is dat een uitspraak over
          // ons, en die hoort niet als 'niet opgenomen' in de cijfers te
          // belanden: zulke rijen telden mee in de pogingenteller, in het
          // dagdoel en in de archiveerregel.
          //
          // GEEN DREMPEL OP DUUR. Bij drie van de negen korte calls in de
          // historie volgt binnen minuten een echt gesprek; een grens op
          // seconden zou dat herbelgedrag afpakken. Het onderscheid komt uit
          // de SIP-staat, niet uit een getal achteraf.
          const uitkomst = bepaalUitkomst({
            inviteVerstuurd: state.inviteVerstuurd === true,
            opgenomen      : state.callLogEstablished === true,
            doorOns        : state.opgehangenDoorOns === true,
          });
          if (!uitkomst.logboek) {   // niets gebeurd, niets te loggen
            _meld('klx-softphone:gesprek-gelogd', { gelogd: false, outcome: null, niets_gebeurd: true });
            return;
          }
          _postCallLog(new Date().toISOString(), uitkomst.outcome);
        }
      });

      // #call-log-B: draft voor call-log posts. Wordt aangevuld met ended_at
      // en outcome_hint zodra Terminated triggert (of beforeunload).
      // Source-whitelist: alleen bevestigde flows krijgen structured FK's
      // (call_log.customer_id / .lead_id hebben FK-constraints; onbekende
      // uuid's zouden 23503 FK-violation → silent no-log). Ongebonden ids
      // bewaard in meta.raw_context_id voor latere backfill.
      _resetCallLogDraft();
      const _CALL_LOG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const _srcHint = state.activeCustomer?.source || '';
      const _rawCtx  = state.activeCustomer?.customerId || null;
      const _ctxUuid = (_rawCtx && _CALL_LOG_UUID_RE.test(_rawCtx)) ? _rawCtx : null;
      let _clCustomerId = null;
      let _clLeadId     = null;
      if (_ctxUuid && _srcHint.startsWith('followup.')) {
        // __fuDial in followup-v2.js zet leadId in customerId-slot.
        _clLeadId = _ctxUuid;
      }
      // Bellen vanuit het LMS-bord (22 dec 2026): /api/lms-bel-context zocht de
      // CRM-klant op, dus dit is een echte customers.id → het gesprek staat bij
      // die klant, zoals een gesprek vanuit het klantdossier.
      if (_ctxUuid && _srcHint.startsWith('lms.')) {
        _clCustomerId = _ctxUuid;
      }
      const _lmsDossierRaw = state.activeCustomer?.lmsDossierId || null;
      const _lmsDossier = (_lmsDossierRaw && _CALL_LOG_UUID_RE.test(_lmsDossierRaw)) ? _lmsDossierRaw : null;
      // Fase 2 — optionele koppeling met een taak in de opvolgmodule. Twee
      // bronnen zodat beide belwegen werken: KlxSoftphone.call(nr, { opvolgingTaakId })
      // voor de rij-actie, en open({ ..., opvolgingTaakId }) voor het belvenster.
      // Geen van beide gezet → null → het gedrag van voor fase 2.
      const _opvTaakRaw = opts?.opvolgingTaakId || state.activeCustomer?.opvolgingTaakId || null;
      const _opvTaakId  = (_opvTaakRaw && _CALL_LOG_UUID_RE.test(_opvTaakRaw)) ? _opvTaakRaw : null;
      state.callLogDraft = {
        to_number:   effPhone,
        from_number: chosenCid || null,
        line,
        started_at:  new Date().toISOString(),
        customer_id: _clCustomerId,
        lead_id:     _clLeadId,
        opvolging_taak_id: _opvTaakId,
        meta: {
          source:             _srcHint || null,
          raw_context_id:     _ctxUuid,
          activeCustomerName: state.activeCustomer?.name || null,
          // Alleen gezet vanuit /bel: het gesprek komt ook op de LMS-tijdlijn.
          ...(_lmsDossier ? { lms_dossier_id: _lmsDossier } : {}),
          ...(state.activeCustomer?.test === true ? { test: true } : {}),
        },
      };

      // v=1dd: microfoon preflight — throws met .code='mic' bij denial. Als
      // dit slaagt (of user grant al gaf), gaat de INVITE direct daarna de
      // deur uit. Faalt dit → catch onderscheidt mic vs Voys via
      // describeCallError().
      // ── DE ARMEERPERIODE ─────────────────────────────────────────────
      // Maxim: 'als ik op bel druk en meteen neerleg, krijgt de persoon toch
      // de telefoon te horen'. Binnen dit venster gaat er GEEN invite de deur
      // uit, dus rinkelt er niets aan de andere kant.
      //
      // WEES EERLIJK OVER DE GRENS: zodra de INVITE weg is helpt een CANCEL
      // daar niet meer tegen — het toestel rinkelt en de tegenpartij ziet een
      // gemiste oproep. Dat is SIP, geen keuze van ons. Daarom is dit venster
      // de echte oplossing en niet een hulpmiddel.
      //
      // De beltoon wordt hier al geprimed: een AudioContext die in de klik
      // wordt aangemaakt mag geluid maken, eentje die later in een callback
      // ontstaat niet. Zie de kop van ringback.
      try { await ringback.primen(); } catch (_) { /* geluid is nooit blokkerend */ }
      // DRIE FASEN, EN ZE STAAN ER ALLE DRIE: Verbinden… → Gaat over… → In
      // gesprek. `dialing` werd nergens gezet, dus tijdens het verbinden toonde
      // het venster nog de vórige toestand — 'Beëindigd' van het gesprek
      // daarvoor, of 'Klaar'. Dan lijkt er niets te gebeuren precies op het
      // moment dat er het meest gebeurt.
      state.lastState = 'dialing';
      state.armeren = { bezig: true, afgebroken: false, sinds: Date.now() };
      updateCallbarStatus('Verbinden…', callbarOndertitel(displayName, effPhone, line));
      renderSheet();
      await new Promise((r) => setTimeout(r, ARMEER_MS));
      if (state.armeren?.afgebroken) {
        // Nooit verstuurd. Geen call_log-rij, geen belpoging, en zeker geen
        // uitspraak over de lead.
        state.armeren = null;
        state.callLogDraft = null;
        state.session = null;
        updateCallbarStatus('Afgebroken', 'er is niet gebeld');
        renderSheet();
        _meld('klx-softphone:gesprek-gelogd', { gelogd: false, outcome: null, niets_gebeurd: true });
        return { ok: false, afgebroken_voor_invite: true };
      }
      state.armeren = null;

      await ensureMicPermission();
      state.inviteVerstuurd = true;

      // ── DE BELTOON BEGINT BIJ HET VERSTUREN ──────────────────────────
      //
      // Hij startte pas bij Establishing, en daar zitten seconden tussen: de
      // INVITE moet de deur uit, Voys moet hem doorzetten, en pas als er een
      // 180 Ringing terugkomt wisselt SIP.js van staat. In die stilte denkt
      // Dave dat er niets gebeurt, en dat was precies Maxims klacht — hij
      // hoorde pas iets als er werd opgenomen of de voicemail begon.
      //
      // Nu klinkt hij zodra de INVITE weg is. Dat is geen gok: vanaf dat moment
      // is er echt een oproep onderweg. De toon stopt zodra er early media
      // binnenkomt (Establishing bindt die en zet 'm uit), zodra er wordt
      // opgenomen, of zodra de call eindigt — in alle drie de gevallen staat
      // ringback.stop() er al.
      //
      // De AudioContext is hierboven in de klik geprimed, dus deze start mág
      // geluid maken. Zonder dat primen zou hij stil blijven en was dit een
      // lege belofte.
      ringback.start();
      try {
        await inviter.invite();
      } catch (e) {
        ringback.stop();   // nooit een oscillator achterlaten
        throw e;
      }
      return { ok: true, line };
    } catch (e) {
      ringback.stop(); // v=1dc: nooit een oscillator achterlaten bij invite-fout
      const info = describeCallError(e);
      // Log altijd de ruwe error voor diagnose (developer console).
      console.error('[klx-softphone] placeCall failed —', info.kind, ':', e);
      state.lastState = 'error';
      state.lastError = `${info.title} — ${info.hint}`;
      stopCallTimer();
      showCallbar(false);
      state.session = null;
      global.AgentShared?.showToast?.(`${info.title}: ${info.hint}`, 'error');
      renderSheet();
      _meld('klx-softphone:gesprek-mislukt', { kind: info.kind, title: info.title, hint: info.hint });
      return { ok: false, line, error: info.kind };
    }
  }

  async function hangup() {
    const s = state.session;
    if (!s) { showCallbar(false); stopCallTimer(); renderSheet(); return; }
    try {
      const st = s.state;
      if (st === 'Established')       await s.bye();
      else if (st === 'Establishing') await s.cancel();
      else if (typeof s.dispose === 'function') await s.dispose();
    } catch (e) {
      console.warn('[klx-softphone] hangup:', e?.message || e);
    }
    state.session = null;
    state.lastState = 'ended';
    stopCallTimer();
    showCallbar(false);
    renderSheet();
  }

  // ── Rich sheet (floating belvenster) ─────────────────────────────────────
  function ensureSheet() {
    let sheet = document.getElementById('klxSoftphoneSheet');
    if (sheet) return sheet;
    sheet = document.createElement('div');
    sheet.id = 'klxSoftphoneSheet';
    sheet.className = 'klx klx-call-sheet';
    sheet.hidden = true;
    sheet.innerHTML = `
      <div class="klx-call-sheet-header">
        <div class="klx-call-sheet-title" id="klxCallSheetTitle">Bellen</div>
        <button type="button" class="klx-call-sheet-close" id="klxCallSheetClose" aria-label="Sluiten">&#x2715;</button>
      </div>
      <div class="klx-call-sheet-body" id="klxCallSheetBody"></div>
    `;
    document.body.appendChild(sheet);
    sheet.querySelector('#klxCallSheetClose')?.addEventListener('click', closeSheet);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !sheet.hidden) closeSheet();
    });
    return sheet;
  }

  function openSheet(customer) {
    const sheet = ensureSheet();
    state.activeCustomer = customer || null;
    // Alles wat bij het VORIGE gesprek hoorde gaat weg. Ook de lijnkeuze: die
    // geldt voor één gesprek, zodat het landnummer van de volgende lead weer
    // beslist. Zie de kop bij lineOverride.
    state.numberOverride = null;
    state.lineOverride   = 'auto';
    state.lastError      = null;
    const nm = String(customer?.name || '').trim();
    const t = document.getElementById('klxCallSheetTitle');
    if (t) t.textContent = nm ? `Bellen · ${nm}` : 'Bellen';
    sheet.hidden = false;
    renderSheet();
    // Eager init on sheet-open (fire-and-forget).
    if (!state.initPromise
        && !Object.keys(state.uaByLine).length
        && !state.lastError) {
      initSoftphone().catch(() => {}).finally(() => renderSheet());
    }
  }

  function closeSheet() {
    const sheet = document.getElementById('klxSoftphoneSheet');
    if (sheet) sheet.hidden = true;
    state.activeCustomer = null;
    // Number/line-overrides niet resetten — user kan sheet dichtklappen
    // tijdens gesprek en de callbar-fallback blijft de call door-tonen.
  }

  function renderSheet() {
    const sheet = document.getElementById('klxSoftphoneSheet');
    if (!sheet || sheet.hidden) return;
    const body = sheet.querySelector('#klxCallSheetBody');
    if (!body) return;
    const cust    = state.activeCustomer || {};
    const phone   = cust.phone || '';
    const effPhone = resolveEffectivePhone(phone);
    const line    = resolveEffectiveLine(effPhone);
    const detected = detectLine(effPhone);
    const detectedLbl = detected === 'be' ? 'BE-lijn' : 'NL-lijn';
    const autoOptLabel = effPhone ? `Lijn · automatisch (→ ${detectedLbl})` : 'Lijn · automatisch';
    const beAvailable = isBeAvailable();
    const ov = state.lineOverride || 'auto';
    const connState = registrationStatusForLine(line);
    const connLabelMap = {
      idle       : '○ Nog niet verbonden',
      connecting : '○ Verbinden…',
      connected  : '● Verbonden',
      failed     : '● Verbinding mislukt',
      disabled   : `● ${line.toUpperCase()}-lijn niet beschikbaar`,
    };
    const connLabel = connLabelMap[connState] || connLabelMap.idle;
    const showConnRetry = (connState === 'failed' || connState === 'disabled');
    const st = state.lastState;
    // Dezelfde drie woorden als in de callbar. Stonden ze uiteen, dan leest
    // het venster 'Verbonden' terwijl de balk 'In gesprek' zegt, en dan gaat
    // iemand zich afvragen of dat twee verschillende dingen zijn.
    const stateLabel =
      st === 'dialing'   ? 'Verbinden…' :
      st === 'ringing'   ? 'Gaat over…' :
      st === 'connected' ? 'In gesprek' :
      st === 'ended'     ? 'Beëindigd' :
      st === 'error'     ? 'Fout: ' + (state.lastError || 'onbekend') :
      'Klaar';
    const inCall = st === 'dialing' || st === 'ringing' || st === 'connected';
    const canCall = !!effPhone;
    const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
    // HET UITGAANDE NUMMER STAAT ER ALTIJD.
    //
    // Hiervoor verscheen dit blok alleen als er nummers waren. Bij een lege
    // lijst zag Dave dus niets — geen keuze, geen uitleg — en belde hij op
    // 'Voys · standaard' zonder te weten dat er niets was ingesteld. Dat leest
    // als 'het is geregeld'.
    //
    // Nu staat het blok er altijd: met één nummer erin staat er wat er uitgaat,
    // en bij nul staat er dát het niet geregeld is, met de naam van de
    // ontbrekende env-var erbij zodat het na te kijken is in plaats van te
    // raden.
    const availableCids = callerIdsForLine(line);
    const selectedCid = selectedCallerIdForLine(line);
    const cidEnv = callerIdEnvVoor(line);
    body.innerHTML = `
      <div class="klx-call-sheet-top">
        <div class="klx-call-sheet-label"><i class="ti ti-phone"></i> Uitbellen via</div>
        <select class="klx-call-sheet-lineselect" id="klxCallLineSel" ${inCall ? 'disabled' : ''} title="Kies handmatig NL/BE of laat automatisch bepalen op basis van het klantnummer">
          <option value="auto" ${ov === 'auto' ? 'selected' : ''}>${esc(autoOptLabel)}</option>
          <option value="nl"   ${ov === 'nl'   ? 'selected' : ''}>NL-lijn (+31)</option>
          ${beAvailable ? `<option value="be" ${ov === 'be' ? 'selected' : ''}>BE-lijn (+32)</option>` : ''}
        </select>
      </div>
      <div class="klx-call-sheet-top" style="margin-top:6px">
        <div class="klx-call-sheet-label"><i class="ti ti-user"></i> Uitgaand nummer</div>
        ${availableCids.length ? `
          <select class="klx-call-sheet-lineselect" id="klxCallCidSel" ${inCall ? 'disabled' : ''} title="Dit nummer ziet de lead op zijn scherm. 'Voys · standaard' laat Voys de account-default kiezen.">
            <option value=""${selectedCid ? '' : ' selected'}>Voys · standaard</option>
            ${availableCids.map((n) => `<option value="${esc(n)}"${selectedCid === n ? ' selected' : ''}>${esc(n)}</option>`).join('')}
          </select>
        ` : `
          <span class="klx-call-sheet-cid-leeg" id="klxCallCidLeeg">Geen uitbelnummers ingesteld voor deze lijn (${esc(cidEnv)})</span>
        `}
      </div>
      <div class="klx-call-sheet-conn ${connState}" aria-live="polite">
        <span class="klx-call-sheet-conn-label">${esc(connLabel)}</span>
        <button type="button" class="klx-call-sheet-conn-retry" id="klxCallConnRetry" ${showConnRetry ? '' : 'hidden'} title="Opnieuw verbinden"><i class="ti ti-refresh"></i></button>
      </div>
      ${inCall
        ? `<div class="klx-call-sheet-number klx-mono">${esc(effPhone || 'geen nummer')}</div>`
        : `<input type="tel" class="klx-call-sheet-numinput klx-mono" id="klxCallNumberInput" value="${esc(effPhone)}" placeholder="+31 6..." />`
      }
      <div class="klx-call-sheet-state ${st}">${esc(stateLabel)}</div>
      <div class="klx-call-sheet-actions">
        ${inCall
          ? `<button class="klx-call-sheet-btn hangup" type="button" id="klxCallHangup"><i class="ti ti-phone-off"></i> Ophangen</button>
             <button class="klx-call-sheet-btn mute${state.muted ? ' on' : ''}" type="button" id="klxCallMute" title="${state.muted ? 'Microfoon aan' : 'Mute microfoon'}"><i class="ti ${state.muted ? 'ti-microphone-off' : 'ti-microphone'}"></i></button>`
          : `<button class="klx-call-sheet-btn dial" type="button" id="klxCallDial" ${!canCall ? 'disabled' : ''}>${canCall ? '📞 Bel nu' : 'Vul nummer in'}</button>`
        }
      </div>
    `;
    bindSheet();
  }

  function bindSheet() {
    const body = document.querySelector('#klxCallSheetBody');
    if (!body) return;
    const numIn = body.querySelector('#klxCallNumberInput');
    if (numIn) {
      numIn.addEventListener('input', (e) => {
        state.numberOverride = String(e.target.value || '').trim() || null;
        const dialBtn = body.querySelector('#klxCallDial');
        if (dialBtn) dialBtn.disabled = !state.numberOverride;
      });
      numIn.addEventListener('blur', () => renderSheet());
    }
    const lineSel = body.querySelector('#klxCallLineSel');
    if (lineSel) {
      lineSel.addEventListener('change', (e) => {
        const v = String(e.target.value || 'auto');
        state.lineOverride = v;
        // NIET opslaan. Zie de kop bij lineOverride: een bewaarde keuze wint
        // voor altijd van het landnummer, en dat kost opnames.
        renderSheet();
      });
    }
    // v=1da: caller-ID keuze — persistente state.
    const cidSel = body.querySelector('#klxCallCidSel');
    if (cidSel) {
      cidSel.addEventListener('change', (e) => {
        const v = String(e.target.value || '');
        // Per lijn, niet globaal: een NL-nummer hoort nooit op de BE-lijn
        // terecht te komen. Welke lijn het nu is komt uit dezelfde bron als
        // waarmee de lijst getekend is, zodat keuze en lijst niet uiteenlopen.
        const huidige = resolveEffectiveLine(
          resolveEffectivePhone((state.activeCustomer || {}).phone || ''));
        state.callerIdByLine = { ...(state.callerIdByLine || {}), [huidige]: v };
        try { localStorage.setItem('klx-softphone-caller-id-' + huidige, v); } catch (_) { /* private mode */ }
        renderSheet();
      });
    }
    const retryBtn = body.querySelector('#klxCallConnRetry');
    if (retryBtn) {
      retryBtn.addEventListener('click', () => {
        state.initPromise = null;
        state.lastError   = null;
        renderSheet();
        initSoftphone().catch(() => {}).finally(() => renderSheet());
      });
    }
    const dialBtn = body.querySelector('#klxCallDial');
    if (dialBtn) {
      dialBtn.addEventListener('click', () => {
        const cust = state.activeCustomer || {};
        placeCall(cust.phone || '', { displayName: cust.name || '' });
      });
    }
    body.querySelector('#klxCallHangup')?.addEventListener('click', () => hangup());
    body.querySelector('#klxCallMute')?.addEventListener('click', () => {
      toggleMute();
      renderSheet();
    });
  }

  // ── Publieke API ─────────────────────────────────────────────────────────
  global.KlxSoftphone = {
    /**
     * open({ phone, name?, customerId?, source?, opvolgingTaakId? }) — opent het rich belvenster
     * met lijn-select + bewerkbaar nummer + connect-status. customerId/source
     * zijn optionele meta-velden (voor toekomstige call-log-koppeling).
     */
    open(customer) {
      openSheet(customer || {});
    },
    /**
     * call(phone, { displayName?, line?, opvolgingTaakId? }) — direct bellen zonder sheet
     * (voor bulk-flows / rij-actie in lijsten). Retourneert Promise met
     * { ok, line, error? }. NIET aanroepen als een gesprek al actief is —
     * bel eerst hangup().
     */
    call(phone, opts = {}) {
      return placeCall(phone, opts || {});
    },
    /**
     * hangup() — beëindig het lopende gesprek (indien any).
     */
    hangup() {
      return hangup();
    },
    /**
     * ensureReady() — fire-and-forget SIP-init. Handig voor pagina's die
     * verwachten dat de gebruiker gaat bellen: warm de registratie op zodat
     * de eerste call geen extra latency heeft. Retourneert Promise die
     * resolvet zodra ≥1 lijn geregistreerd is (of rejecteert bij init-fout).
     */
    ensureReady() {
      return initSoftphone();
    },
    /**
     * isConfigured() — synchrone check: heeft de user server-side ≥1
     * SIP-account (na tenminste 1 init-attempt)? Returns false vóór init.
     */
    isConfigured() {
      return Object.keys(state.uaByLine).length > 0;
    },
    /**
     * getStatus() — snapshot van state (state/activeLine/muted/
     * activeCustomer/configuredLines/lastError). Wordt bewust een KOPIE
     * gereturnt zodat callers niet in de state kunnen schrijven.
     */
    getStatus() {
      return {
        state           : state.lastState,
        activeLine      : state.activeLine,
        muted           : state.muted,
        activeCustomer  : state.activeCustomer,
        configuredLines : { ...state.configuredLines },
        lastError       : state.lastError,
      };
    },
  };
})(typeof window !== 'undefined' ? window : globalThis);

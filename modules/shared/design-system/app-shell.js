// modules/shared/design-system/app-shell.js
//
// App-shell helpers voor het redesign — Fase 0-B2.
// 1-op-1 pariteit met systeemprototype-v45.html JS-blok (r.1054-1200 +
// helper-functies r.6714-6881).
//
// Wat deze file levert (via `window.DFO`):
//   - ROLES / A / SA / SAM / SAMS / SAMSM / SAMMK  — rol-sets
//   - MODS                                          — 25 modules
//   - TAB_RESTRICT / MOD_LOCK / GLOW                — gate-tabellen
//   - State-object S + helpers                     — key/F/setF/visMods/
//                                                    curMod/roleTabs/
//                                                    modLocked/modCanOpen/
//                                                    modUsable/me()
//   - setRole / goMod / goTab / render             — nav-drivers
//   - renderNav / applyColor / toggleNav           — shell-render
//   - openPanel / closePanel / stepRow / showHint  — zijpaneel
//   - openModal / closeModal                       — modal-injectie
//   - toggleTheme / applyStoredTheme               — dark-mode toggle
//                                                    (localStorage,
//                                                    GEEN prefers-color)
//   - avc / ini / eur / eur0                       — kleine bouwstenen
//
// Consumenten (module-scripts) implementeren:
//   window.DFO.VIEWS[`${mod}/${tab}`] = () => 'html-string'
//   window.DFO.VIEWS[`${mod}/`]       = () => 'html-string'  // fallback
// De shell roept die view aan bij elke render(). Als er geen view is
// wordt genericView() gebruikt (leeg-state met module-naam).
//
// Vereist: icons.js (voor I + svg) én tokens.css + app-shell.css.

(function () {
  const NS = (window.DFO = window.DFO || {});
  // icons.js moet eerder geladen zijn — anders vroeg falen zodat de fout
  // bij page-init duidelijk zichtbaar wordt.
  if (!NS.I || !NS.svg) {
    console.error('[DFO app-shell] icons.js is niet geladen. Laad modules/shared/design-system/icons.js VOOR app-shell.js.');
    return;
  }
  const { I, svg } = NS;

  /* ── Rol-sets ────────────────────────────────────────────────────── */
  // BP2 (2026-09-01): 'appointmentsetter' toegevoegd zodat setRoles-filter
  // 'em niet meer weggooit en fail-open op super_admin valt.
  // Persoon-veld is een mock-placeholder; echte naam-lookup uit profiles
  // is een aparte verbetering. Voor nu: neutraal label.
  const ROLES = {
    super_admin:       { naam: 'Super admin',    persoon: 'Amigo Biemold' },
    manager:           { naam: 'Manager',        persoon: 'Jeffrey Biemold' },
    sales:             { naam: 'Sales',          persoon: 'Joost Berg' },
    mentor:            { naam: 'Mentor',         persoon: 'Dave Klaassen' },
    marketing:         { naam: 'Marketing',      persoon: 'Nog niet toegewezen' },
    appointmentsetter: { naam: 'Setter',         persoon: 'Setter' },
  };
  const A     = ['super_admin', 'manager', 'sales', 'mentor', 'marketing'];
  const SA    = ['super_admin'];
  const SAM   = ['super_admin', 'manager'];
  const SAMS  = ['super_admin', 'manager', 'sales'];
  const SAMSM = ['super_admin', 'manager', 'sales', 'mentor'];
  const SAMMK = ['super_admin', 'manager', 'marketing'];

  /* ── Modules ─────────────────────────────────────────────────────── */
  const MODS = [
    { g: 'Overzicht',              id: 'dashboard',        naam: 'Dashboard',         icon: I.grid,     color: 'blue',    roles: A.concat(['appointmentsetter']), permKey: 'dashboard.module.access', tabs: ['Vandaag'] },
    { g: 'Overzicht',              id: 'inbox',            naam: 'Inbox',             icon: I.inbox,    color: 'teal',    roles: SAMS,tabs: [] },
    { g: 'Overzicht',              id: 'taken',            naam: 'Takenbeheer',       icon: I.check2,   color: 'emerald', roles: A,tabs: ['Mijn taken', 'Toegewezen door mij', 'Afgerond'] },

    { g: 'Klanten & communicatie', id: 'klanten',          naam: 'Klanten',           icon: I.users,    color: 'emerald', roles: SAMS, permKey: 'customer.module.access', tabs: ['Overzicht'] },
    { g: 'Klanten & communicatie', id: 'studenten',        naam: 'Studenten',         icon: I.grad,     color: 'teal',    roles: ['mentor', 'super_admin', 'admin', 'manager'], tabs: [] },
    { g: 'Klanten & communicatie', id: 'wanbetalers',      naam: 'Wanbetalers',       icon: I.alert,    color: 'amber',   roles: SAM,tabs: ['Vandaag', 'Gesprekken', 'Acties', 'Overzicht', 'Pipeline', 'Incasso-abonnementen', 'Brieven', 'Motor'] },
    // Iris — VRIJGEGEVEN op 16 oktober 2026 (was slapend sinds 21 september).
    // `roles: SAMS` zet 'em in de zijbalk voor super_admin, manager en sales;
    // die laatste is waarom het nu gebeurt: Dave moet haar zien. Daarmee is
    // `?v2preview=iris` niet meer nodig om bij de module te komen.
    //
    // GEEN permKey, en dat is een keuze en geen vergetelheid. visMods() is
    // ADDITIEF (`roles.some(...) || _permGrantsVis(m)`), dus een permKey kan
    // alleen zichtbaarheid TOEVOEGEN. `iris.view` staat in
    // 2026-09-21-iris-fase1-rechten.sql ook op true voor `administratie`, dus
    // `permKey: 'iris.view'` erbij zou Iris ook in de zijbalk van die rol
    // zetten — breder dan afgesproken. Moet administratie er later bij, dan is
    // de rol toevoegen aan `roles` het eerlijke gebaar; een permKey als
    // vangnet verbergt wie er precies bij kan.
    //
    // De `preview: true`-vlag is wég. Die maakte de module zichtbaar voor
    // ELKE rol die `?v2preview=iris` in de URL zette, ook mentor en marketing
    // — bedoeld om te kunnen kijken vóór de vrijgave. Nu de rollen kloppen is
    // dat alleen nog een omweg om het item in een zijbalk te krijgen waar het
    // niet hoort. Het is géén rechten-omweg (de endpoints eisen `iris.view`
    // server-side), maar een leeg scherm met 403's is een slechtere uitleg dan
    // geen menu-item.
    //
    // LET OP — `?v2preview=iris` staat nog WEL in de links die we zelf maken
    // (api/_lib/iris/opvolging.js, api/_lib/iris/belrij-bronnen.js, en in
    // `bron_link`-waarden die al in de databank staan). Die parameter is daar
    // niet overbodig maar dragend: de boot-logica in klanten-v2.js leest de
    // module uit `?v2preview=`, en pas als die er niet staat uit de hash. Een
    // link als `#iris/dossier/<id>` komt dus NIET op Iris uit zonder de
    // parameter, want die hele string is geen module-id. Niet weghalen zonder
    // de hash-afhandeling eerst te verbouwen.
    //
    // DEZE ENTRY IS NIET OPTIONEEL. Een view registreren in DFO.VIEWS is
    // maar de helft: zonder regel in MODS geeft goMod() een stille `return`
    // (`const m = MODS.find(...); if (!m) return;`) en valt curMod() terug
    // op visMods()[0] — het scherm toont dan Dashboard zonder enige fout in
    // de console. Precies dat gebeurde bij de eerste Iris-deploy.
    { g: 'Klanten & communicatie', id: 'iris',             naam: 'Iris',              icon: I.sparkle,  color: 'violet',  roles: SAMS, tabs: [] },
    { g: 'Klanten & communicatie', id: 'email',            naam: 'E-mail',            icon: I.mail,     color: 'teal',    roles: SAMS,tabs: [] },
    { g: 'Klanten & communicatie', id: 'tickets',          naam: 'Tickets',           icon: I.ticket,   color: 'rose',    roles: SAMSM,                tabs: ['Open', 'Wacht op klant', 'Afgehandeld'] },
    // Support (2026-09-22) — de CRM-kant van de widget op de website. Zie
    // docs/support-module-plan.md. Let op: dit is KLANT-support en dus iets
    // anders dan de Tickets-module hierboven, die een interne bug/feature-
    // tracker is. Twee modules, twee tabellen, met opzet.
    //
    // permKey staat er als vangnet naast `roles`: wie de rechten heeft maar
    // niet in de rollijst valt (administratie), ziet het item dan toch.
    { g: 'Klanten & communicatie', id: 'support',          naam: 'Support',           icon: I.chat,     color: 'teal',    roles: SAMS.concat(['administratie']), permKey: 'support.module.access', tabs: ['Wachtrij', 'Mijn gesprekken', 'Alles', 'Afgehandeld', 'Instellingen'] },
    // Follow-up (2026-10-02) — UIT HET MENU, voor iedereen. `nav: false` haalt
    // alleen het sidebar-item weg (renderNav); de module zelf blijft bestaan en
    // bereikbaar via #followup, deep links en goMod('followup'). Terugzetten =
    // `nav: false` weghalen. Opvolging (hieronder) is de opvolger en blijft staan.
    { g: 'Klanten & communicatie', id: 'followup',         naam: 'Follow-up',         icon: I.phone,    color: 'violet',  roles: SAMS, permKey: 'followup.module.access', nav: false, tabs: ['Werklijst', 'Event-bellijst', 'Opvolglijst', 'Retenties', 'Afspraken', 'Kalender', 'Agenda', 'Statistieken', 'Zoeken', 'Overige'] },
    { g: 'Klanten & communicatie', id: 'opvolging',        naam: 'Opvolging',         icon: I.repeat,   color: 'teal',    roles: SAMS, permKey: 'opvolging.module.access', tabs: ['Vandaag', 'Leads bellen', 'Dashboard', 'Afgerond', 'Rapport', 'Call-rapport'] },
    // Automation (2026-10-27, Maxim): de automation-interesse uit de onboarding
    // ("Ja, bel mij") — eigen lijst in opvolging_taken, NIET in Daves daglijst.
    // Rollen super_admin/admin/manager/sales + permKey automation.view
    // (role_permissions, migratie 2026-10-27-automation-lijst.sql).
    { g: 'Klanten & communicatie', id: 'automation',       naam: 'Automation',        icon: I.rocket,   color: 'violet',  roles: ['super_admin', 'admin', 'manager', 'sales'], permKey: 'automation.view', tabs: ['Te bellen', 'Ingepland', 'Afgerond', 'Alle'] },

    { g: 'Verkoop & Financiën',    id: 'sales',            naam: 'Sales',             icon: I.sales,    color: 'violet',  roles: SAMSM,                tabs: ['Dashboard', 'Offertes', 'Bonussen', 'Retentie', 'Verkoopprestaties'] },
    { g: 'Verkoop & Financiën',    id: 'finance',          naam: 'Finance',           icon: I.finance,  color: 'blue',    roles: SAMS,                 tabs: ['Dashboard', 'Facturen', 'Abonnementen', "Creditnota's", 'Bank', 'Omzet & MRR', 'Commissie & incasso'] },
    { g: 'Verkoop & Financiën',    id: 'verdiensten',      naam: 'Mijn verdiensten',  icon: I.euro,     color: 'blue',    roles: ['mentor'],           tabs: ['Overzicht', 'Coaching', 'Sales', 'Uitbetalingen', 'Reiskosten', 'Certificaten'] },
    // BP2 (2026-09-01) setter-commissie module. Roles: super_admin/manager
    // (admin voor overzicht), appointmentsetter (Romy — eigen data via RLS
    // + setter.ledger.view grant). permKey extra vangnet zodat een user met
    // alleen de grant maar geen role-match het item toch ziet.
    { g: 'Verkoop & Financiën',    id: 'setter-payout',    naam: 'Commissie',         icon: I.euro,     color: 'emerald', roles: ['super_admin', 'manager', 'appointmentsetter'], permKey: 'setter.ledger.view', tabs: ['Overzicht', 'Mijn calls', 'Rapporten'] },

    { g: 'Leren & Events',         id: 'lms',              naam: 'LMS',               icon: I.book,     color: 'teal',    roles: ['super_admin', 'manager', 'mentor'], ext: 'https://dfo-lms-prototype.vercel.app/mentor', tabs: [] },
    { g: 'Leren & Events',         id: 'events',           naam: 'Events',            icon: I.cal,      color: 'pink',    roles: SAMSM,tabs: ['Overzicht', 'Inbox', 'Inschrijvingen', 'Statistieken'] },
    // 2026-10-09: Webinar als eigen module (was tab in Events). Zelfde rollen als Events.
    { g: 'Leren & Events',         id: 'webinar',          naam: 'Webinar',           icon: I.video,    color: 'pink',    roles: SAMSM,tabs: [] },
    // Strategie-scans (2026-10-15) — Dave's werkplek: overzicht van alle scans/
    // rapporten + klant-status. Gevoelige/financiële info, dus GEEN rollen:
    // alleen wie het recht scan.use heeft (Dave persoonlijk + admin/manager,
    // super_admin via '*') ziet het item. De scan zelf draait op /scan.
    // Groep "Leren & Events" (naast Webinar: de scan volgt op het webinar).
    { g: 'Leren & Events',         id: 'scans',            naam: 'Strategie-scans',   icon: I.target,   color: 'amber',   roles: [], permKey: 'scan.use', tabs: ['Overzicht', 'Dashboard'] },
    // Studentencheck-in (2026-10-27) — "Jouw DFO-check-in" voor BESTAANDE
    // studenten (LMS-pop-up + balk → deforexopleiding.nl/checkin). GEEN rollen:
    // alleen wie checkin.view heeft (admin/manager + de hoofdmentor-profielen,
    // super_admin via '*'). Run en de andere knoppen vragen checkin.run.
    // Trustpilot-reviews (2026-11-16) — campagne "Kerst 2026" in het LMS: wie
    // bevestigde een review + export voor de loting. Zelfde rechten als
    // Studentencheck-in (GEEN rollen, permKey checkin.view).
    { g: 'Leren & Events',         id: 'trustpilot',       naam: 'Trustpilot-reviews', icon: I.chat,    color: 'emerald', roles: [], permKey: 'checkin.view', tabs: [] },
    { g: 'Leren & Events',         id: 'checkin',          naam: 'Studentencheck-in', icon: I.chat,     color: 'emerald', roles: [], permKey: 'checkin.view', tabs: ['Overzicht', 'Inzichten', 'Payouts', 'Per mentor', 'Mails'] },
    { g: 'Leren & Events',         id: 'onboarding',       naam: 'Onboarding',        icon: I.route,    color: 'emerald', roles: SAMSM, permKey: 'onboarding.admin', tabs: ['Actief', 'Inbox', 'Archief', 'Herinneringen'] },
    { g: 'Leren & Events',         id: 'mentoren',         naam: 'Mentoren',          icon: I.grad,     color: 'violet',  roles: SAM,                  tabs: ['Commissies', 'Overzicht', 'Rapporten', 'Certificaten', 'Beoordelingen', 'Trajecten', 'Sync'] },
    { g: 'Leren & Events',         id: 'leadpot',          naam: 'Leadpot',           icon: I.target,   color: 'violet',  roles: ['super_admin', 'manager'], permKey: 'leadpot.beheer', tabs: ['Totaaloverzicht', 'Links', 'Uitsluitlijst', 'Voor-na calls'] },
    { g: 'Leren & Events',         id: 'mijn-leadpot',     naam: 'Mijn leadpot',      icon: I.target,   color: 'violet',  roles: ['mentor'],           tabs: ['Overzicht', 'Verlengingen'] },

    { g: 'Groei',                  id: 'leads',            naam: 'Leads',             icon: I.target,   color: 'amber',   roles: SAMMK.concat('sales'),tabs: ['Actief', 'Gearchiveerd'] },
    // Trainingdrops (2026-10-23): de wekelijkse training-funnel van dfo-website
    // (bron 'training-<dd-mm-jj>'). Zelfde rollen als Leads (SAMMK + sales) —
    // dat dekt ook wie de funnel-statistieken ziet (leadsonderhoud/Funnels = SAMS).
    // Geen permKey: een permKey is additief en zou de module ook tonen aan rollen
    // met leads.view zonder Leads-module (setter), terwijl de doorklik naar het
    // leaddossier juist via die module loopt.
    // Contentmachine (2026-10-23): elke week met één knop een drop (pagina,
    // nieuwsbrief, stories, post, LinkedIn). Rollen SAMMK + permKey
    // content.machine (admin/manager/marketing via role_permissions). Bewust
    // NIET leads.view: dat hebben ook mentoren en de appointmentsetter.
    { g: 'Groei',                  id: 'contentmachine',   naam: 'Contentmachine',    icon: I.sparkle,  color: 'amber',   roles: SAMMK, permKey: 'content.machine', tabs: ['Overzicht', 'Nieuwe drop', 'Bibliotheek'] },
    { g: 'Groei',                  id: 'trainingdrops',    naam: 'Trainingdrops',     icon: I.video,    color: 'amber',   roles: SAMMK.concat('sales'),tabs: [] },
    { g: 'Groei',                  id: 'nieuwsbrief',      naam: 'Nieuwsbrief',       icon: I.mail,     color: 'teal',    roles: ['marketing'],        tabs: [] },
    { g: 'Groei',                  id: 'leadsonderhoud',   naam: 'Leadsonderhoud',    icon: I.repeat,   color: 'teal',    roles: SAMS.concat(['appointmentsetter']), permKey: 'leads.view', tabs: ['Overzicht', { groep: 'Opvolging', items: ['Wachtrij', 'Contacten', 'Gesprekken', 'Opstartsessies'] }, { groep: 'Berichten', items: ['Templates', 'E-mails', 'Vragenlijst'] }, { groep: 'Acquisitie', items: ['Funnels', 'The Lab', 'Bronnen', 'Meta-koppeling', 'Agenda'] }, 'Toegang-aanvragen', 'Statistieken'] },
    // BP2 v3 (2026-09-01) Directe shortcut "Gesprekken" voor Romy — deep-linkt
    // naar leadsonderhoud/Gesprekken. Alleen zichtbaar voor appointmentsetter
    // (SAMS heeft leadsonderhoud > Gesprekken al één klik verderop). `deeplink`
    // wordt opgevangen in goMod() → S.mod=leadsonderhoud + S.tab=Gesprekken.
    // BP3 v4 (2026-09-02) — STRICT appointmentsetter-only. Geen permKey en
    // geen roles-uitbreiding: SAMS/super_admin zien deze shortcut NIET. Zij
    // hebben Leadsonderhoud met Gesprekken-tab al één klik verderop.
    { g: 'Groei',                  id: 'gesprekken',       naam: 'Gesprekken',        icon: I.chat,     color: 'teal',    roles: ['appointmentsetter'], tabs: [], deeplink: { mod: 'leadsonderhoud', tab: 'Gesprekken' } },
    // BP3 v4 (2026-09-01) — lisa-MOD blijft SAM-only in de sidebar; Romy
    // krijgt de module NIET als los sidebar-item. Ze bereikt de Gesprekken-
    // view uitsluitend via de instagram-deeplink-MOD hieronder (curMod
    // whitelist deeplink-targets zodat de render toch werkt).
    { g: 'Groei',                  id: 'lisa',             naam: 'Instagram setter',  icon: I.bot,      color: 'violet',  roles: SAM,                  tabs: ['Dashboard', 'Gesprekken', 'Statistieken'] },
    // BP3 v4 · Romy-only sidebar-shortcut "Instagram" → deep-link naar
    // lisa/Gesprekken. Zelfde patroon als de leadsonderhoud/Gesprekken-shortcut.
    // BP3 v4 (2026-09-02) — STRICT appointmentsetter-only. Geen permKey.
    // super_admin/admin/manager houden de volledige 'Instagram setter'-MOD.
    { g: 'Groei',                  id: 'instagram',        naam: 'Instagram',         icon: I.chat,     color: 'violet',  roles: ['appointmentsetter'], tabs: [], deeplink: { mod: 'lisa', tab: 'Gesprekken' } },

    { g: 'Operatie',               id: 'automatiseringen', naam: 'Automatiseringen',  icon: I.repeat,   color: 'blue',    roles: SAM,                  tabs: ['Overzicht', 'Events', 'Onboarding', 'Leadsonderhoud', 'Opvolging', 'Toegang', 'Lisa', 'Bulk'] },
    { g: 'Operatie',               id: 'agents',           naam: 'AI Agents',         icon: I.bot,      color: 'violet',  roles: SAM,                  tabs: ['Overzicht', 'Configuratie', 'Kennisbank', 'Prestaties'] },
    // E-handtekening (2026-11-09): documenten laten ondertekenen door teamleden.
    // GEEN rollen: alleen wie esign.view heeft (standaard enkel super_admin via '*').
    { g: 'Operatie',               id: 'esign',            naam: 'E-handtekening',    icon: I.edit,     color: 'blue',    roles: [], permKey: 'esign.view', tabs: ['Overzicht'] },
    { g: 'Operatie',               id: 'logboek',          naam: 'Toegangslog',       icon: I.shield,   color: 'slate',   roles: SAM,                  tabs: ['Tijdlijn', 'Activiteit', 'Per gebruiker'] },

    { g: 'Systeem',                id: 'instellingen',     naam: 'Instellingen',      icon: I.settings, color: 'slate',   roles: SAM,                  tabs: [] },
    { g: 'Systeem',                id: 'binnenkort',       naam: 'Binnenkort',        icon: I.rocket,   color: 'slate',   roles: SAM,                  tabs: [] },
  ];

  /* Zichtbare tab-LABELS los van de route-KEY. De tab-string in `tabs` blijft
     de sleutel voor VIEWS[mod+'/'+tab], goTab() en TAB_RESTRICT; alleen de
     getoonde tekst loopt via tabLabel(). Zo kunnen we een tab hernoemen in de
     UI zonder de view-registratie (bv. VIEWS['leadsonderhoud/Opstartsessies'])
     te breken. */
  const TAB_LABELS = { Opstartsessies: 'Kennismakingsgesprekken' };
  const tabLabel = t => TAB_LABELS[t] || t;

  /* Rol-gates. TAB_RESTRICT verbergt specifieke tabs voor rollen die
     de module wél mogen openen; MOD_LOCK toont de module in het menu
     met een slot-icoon en render't `comingSoonView` i.p.v. de content. */
  /* TAB_PERM verbergt een tab op basis van een RBAC-sleutel in plaats van een
     rol. TAB_RESTRICT hierboven kijkt naar rollen; dat kan niet uit de voeten
     met een schakelaar die een beheerder per rol aanzet.

     Puur additief: een tab zonder regel hier gedraagt zich precies zoals
     voorheen. En bewust fail-open — staat RBAC nog niet geladen of gaat de
     lookup mis, dan blijft de tab staan. Een tab verbergen omdat de rechten
     nog niet binnen waren zou erger zijn dan hem tonen, want de endpoints
     erachter doen hun eigen controle.

     LET OP WAT DIT WEL EN NIET IS. Dit is navigatie, geen datapoort. De drie
     opvolging-tabs hangen aan endpoints die ook door de Kanban in
     Automatiseringen gebruikt worden; server-side dichtzetten zou die module
     breken. Wie de module mag openen kan de gegevens dus nog steeds langs een
     andere weg zien. Deze drie sleutels bepalen wat er in beeld komt, niet wat
     er op te halen valt — en zo staan ze ook in het register. */
  const TAB_PERM = {
    'opvolging/Vandaag' : 'opvolging.dag.view',
    // Leads bellen: proefleads van minicursus en 7-daagse bellen in trage
    // momenten. Eigen sleutel; /api/opvolging-leads controleert strikt dezelfde.
    'opvolging/Leads bellen': 'opvolging.leads.view',
    'opvolging/Dashboard': 'opvolging.dashboard.view',
    'opvolging/Afgerond': 'opvolging.archief.view',
    // Eigen sleutel, niet meeliftend op opvolging.dashboard.view: Maxim wil
    // later kunnen omzetten of Dave zijn eigen rapport ziet zonder dat daar
    // een coderegel voor nodig is. Vandaag staat hij voor dezelfde rollen op
    // true. LET OP: dit is de navigatie-gate en die is fail-open (zie de kop
    // hierboven); /api/opvolging-rapport doet zijn eigen strikte check en valt
    // daar NIET terug op een andere sleutel.
    'opvolging/Rapport' : 'opvolging.rapport.view',
    // Het call-rapport zet ALLE closers en de setters naast elkaar. Daarom een
    // eigen sleutel en niet opvolging.rapport.view, dat ook voor sales op true
    // staat. Ook hier: navigatie, fail-open; /api/call-rapport controleert
    // strikt op dezelfde sleutel.
    'opvolging/Call-rapport': 'calls.rapport.view',
  };

  const TAB_RESTRICT = {
    'logboek/Tijdlijn':        ['super_admin'],    // #logboek-v1: unified stream + snapshots = super_admin-only
    'events/Statistieken': ['super_admin', 'manager'],
    'finance/Bank':            ['super_admin', 'manager'],
    'finance/Omzet & MRR':     ['super_admin', 'manager'],
    'sales/Retentie':          SAMS,
    'sales/Verkoopprestaties': SAMS,
    'events/Inbox':            SAMS,
    'events/Inschrijvingen':   SAMS,
    'onboarding/Inbox':        SAMS,
    // BP2 (2026-09-01): scope leadsonderhoud voor appointmentsetter — geen
    // beheer-tabs (Bronnen/Vragenlijst) of aggregate stats voor Romy.
    'leadsonderhoud/Overzicht':        SAMS,
    'leadsonderhoud/Bronnen':          SAMS,
    'leadsonderhoud/Funnels':          SAMS,
    'leadsonderhoud/E-mails':          SAMS,
    'leadsonderhoud/Vragenlijst':      SAMS,
    'leadsonderhoud/Statistieken':     SAMS,
    // BP2 v3 (2026-09-01): Wachtrij + Toegang-aanvragen ook alleen voor
    // SAMS. Setter heeft geen operationele reden om deze te zien.
    'leadsonderhoud/Wachtrij':         SAMS,
    'leadsonderhoud/Toegang-aanvragen': SAMS,
    // BP3 v7 (2026-09-02): Templates-tab ook zichtbaar voor appointmentsetter.
    // Romy mag templates aanmaken/bewerken (heeft snippets.manage uit BP1-seed).
    'leadsonderhoud/Templates':        SAMS.concat(['appointmentsetter']),
    'onboarding/Archief':      SAMS,
    // BP3 v4 (2026-09-01): Romy krijgt in Lisa alleen Gesprekken; dashboard
    // en statistieken blijven manager+ voorbehouden.
    'lisa/Dashboard':          SAM,
    'lisa/Statistieken':       SAM,
  };
  // Coming-soon-lock voor specifieke (module, rol)-combos. Toont slot-icoon
  // + comingSoonView i.p.v. de content. `email` verwijderd voor sales (v=1c3):
  // sales-rol ziet nu de echte E-mail-module (alle 7 mailboxen, geen scoping —
  // consistent met andere rollen). Als per-mailbox-scoping later gewenst is:
  // aparte brok (client-side MAILBOXES-filter of server-side permission-gate).
  const MOD_LOCK = { inbox: ['sales'] };

  /* Glow-kleur per accent (rgba met alpha .4). Buiten CSS omdat de
     alpha met de accent-hex gecombineerd moet worden voor box-shadows. */
  const GLOW = {
    blue:    'rgba(27,95,191,.4)',
    violet:  'rgba(109,63,212,.4)',
    amber:   'rgba(194,112,10,.4)',
    emerald: 'rgba(7,131,90,.4)',
    rose:    'rgba(194,43,62,.4)',
    teal:    'rgba(10,116,144,.4)',
    pink:    'rgba(179,43,114,.4)',
    slate:   'rgba(69,83,103,.4)',
  };

  /* ── State ───────────────────────────────────────────────────────── */
  // S.roles is de canonical rol-set (additief; iemand kan mentor+marketing
  // tegelijk zijn). S.role blijft als getter voor legacy consumers: het
  // returnt de eerste rol uit S.roles (dat is de "primary" — persona voor
  // avatar/username in de sidebar). Zie modules/shared/design-system/roles.js
  // + api/_lib/roles.js voor de mapping Supabase-rol → shell-rol.
  const S = {
    roles:   ['super_admin'],
    get role() { return this.roles[0] || 'super_admin'; },
    set role(v) { /* legacy shim: leeg — gebruik setRoles() of setRole() */ },
    mod:  'dashboard',
    tab:  'Vandaag',
    filters: {},
    scroll:  {},
    sel:     {},
    rows:    [],
    selIdx:  -1,
    dossier: null,
  };
  const key    = () => S.mod + '::' + S.tab;
  const F      = (k, d) => { const kk = key() + '::' + k; return S.filters[kk] !== undefined ? S.filters[kk] : d; };
  const setF   = (k, v) => { S.filters[key() + '::' + k] = v; NS.render(); };
  // Additief: een module is zichtbaar als ANY van de user-rollen 'em ziet,
  // OF (2026-08-26, v=1c9→v=1ca) als 'em een `permKey` heeft en window.RBAC
  // die permission granted. Zo ziet iemand met een user_permissions-grant
  // (bv. Chesney × followup.module.access) het menu-item, zonder dat we
  // een hele rol moeten verruimen. RBAC.canSync fail-open bij ontbreken:
  // returnt false → geen extra zichtbaarheid, dus geen regressie voor
  // rollen die het item al via `roles:` zien.
  const _permGrantsVis = (m) => {
    if (!m.permKey) return false;
    try { return !!(window.RBAC && typeof window.RBAC.canSync === 'function' && window.RBAC.canSync(m.permKey)); }
    catch (_) { return false; }
  };
  // Slapende modules (`preview: true`) zijn onzichtbaar tot je ze uitdrukkelijk
  // opvraagt met `?v2preview=<id>` — hetzelfde vlaggetje waar klanten-v2.js de
  // in-shell-override mee doet. Zonder dat vlaggetje verandert er niets: een
  // MOD zonder `preview` loopt exact het pad van hiervoor.
  const _previewIds = (() => {
    const set = new Set();
    try {
      const raw = new URLSearchParams(window.location.search).get('v2preview');
      if (raw) raw.split(',').map(s2 => s2.trim()).filter(Boolean).forEach(id => set.add(id));
    } catch (_) { /* geen window/URL: laat de set leeg */ }
    return set;
  })();
  const _previewGrantsVis = (m) => m.preview === true && _previewIds.has(m.id);
  const visMods    = () => MODS.filter(m => m.roles.some(r => S.roles.includes(r)) || _permGrantsVis(m) || _previewGrantsVis(m));
  // BP3 v4 (2026-09-01) — deeplink-targets zijn bereikbaar zonder in visMods
  // te staan: als een zichtbare MOD een `deeplink.mod` heeft die naar target
  // T wijst, is T bereikbaar (maar wordt niet in de sidebar getoond). Zo kan
  // Romy via de "Instagram"-shortcut de lisa-mod openen zonder dat lisa zelf
  // als apart sidebar-item verschijnt.
  const _reachableViaDeepLink = (id) => visMods().some(m => m.deeplink && m.deeplink.mod === id);
  const curMod     = () => visMods().find(m => m.id === S.mod)
                        || (MODS.find(m => m.id === S.mod && _reachableViaDeepLink(m.id)))
                        || visMods()[0];
  /* Fail-open: alleen een bewezen 'nee' verbergt de tab. */
  const tabPermOk = (sleutel) => {
    if (!sleutel) return true;
    try {
      const R = window.RBAC;
      if (!R || typeof R.canSync !== 'function') return true;
      // canSync() zegt bij een mislukte load overal false — hetzelfde antwoord
      // als 'niet toegestaan'. Alleen als de rechten aantoonbaar geladen zijn,
      // telt een 'nee' als een echt nee.
      if (typeof R.permissiesGeladen === 'function' && !R.permissiesGeladen()) return true;
      return R.canSync(sleutel) === true;
    } catch (_) { return true; }
  };
  // Een tabs-entry is een STRING of een GROEP { groep, items:[...] }. leafItems
  // slaat groepen plat tot hun losse tab-strings - die blijven de route-/VIEWS-/
  // permissie-sleutels. Zo blijft roleTabs() een platte leaf-lijst (identiek voor
  // modules zonder groepen) en veranderen goTab/deep-links/TAB_RESTRICT niets.
  const leafItems = entries => (entries || []).flatMap(e => (typeof e === 'string' ? [e] : (e && Array.isArray(e.items) ? e.items : [])));
  const roleTabs   = m => leafItems(m.tabs).filter(t => {
    const r = TAB_RESTRICT[m.id + '/' + t];
    if (r && !r.some(x => S.roles.includes(x))) return false;
    return tabPermOk(TAB_PERM[m.id + '/' + t]);
  });
  const modCanOpen = id => visMods().some(m => m.id === id);
  // Additief lock-semantiek: alleen lock als ELKE rol-toegang die de user
  // heeft in MOD_LOCK[id] zit. Voorbeeld: sales heeft inbox in MOD_LOCK
  // (sales ziet slot); mentor+sales → mentor ziet inbox niet (geen roles-
  // match) dus het gaat om de sales-rol die WEL matcht en wél locked is
  // → locked. Manager+sales → manager matcht ook (via SAMS) en zit NIET
  // in MOD_LOCK[inbox] → unlocked (manager overrides sales-lock).
  const modLocked  = id => {
    const lockRoles = MOD_LOCK[id];
    if (!lockRoles || !lockRoles.length) return false;
    const mod = MODS.find(m => m.id === id);
    if (!mod) return false;
    const grantingRoles = mod.roles.filter(r => S.roles.includes(r));
    if (!grantingRoles.length) return false; // geen toegang = niet 'locked', gewoon onzichtbaar
    return grantingRoles.every(r => lockRoles.includes(r));
  };
  const modUsable  = id => modCanOpen(id) && !modLocked(id);
  const me         = () => (ROLES[S.role]?.persoon || '').split(' ')[0] || '';

  /* ── Kleine bouwstenen (uit prototype r.1045-1049) ───────────────── */
  const AV  = ['#2D74D6', '#6D3FD4', '#07835A', '#C2700A', '#C22B3E', '#0E7490', '#9333EA', '#B45309', '#B32B72'];
  const avc = n => AV[[...String(n)].reduce((a, c) => a + c.charCodeAt(0), 0) % AV.length];
  const ini = n => {
    const s = String(n);
    const parts = s.split(' ').filter(w => w[0] && w[0] === w[0].toUpperCase()).map(w => w[0]);
    return (parts.slice(0, 2).join('')) || s.slice(0, 2).toUpperCase();
  };
  const eur  = n => '€ ' + Number(n).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const eur0 = n => '€ ' + Number(n).toLocaleString('nl-NL', { maximumFractionDigits: 0 });

  /* ── VIEWS-registry (modules registreren hier hun renderers) ─────── */
  const VIEWS = {};
  const genericView = () => {
    const m = curMod();
    if (!m) return '';
    return `<div class="empty" style="padding:82px 20px">
      <div class="empty-ico" style="width:54px;height:54px;border-radius:16px;background:var(--${m.color}-soft);color:var(--${m.color})">${svg(I.rocket, 'width:25px;height:25px')}</div>
      <div class="empty-t" style="font-size:16px">${m.naam}${S.tab ? ' · ' + tabLabel(S.tab) : ''}</div>
      <div class="empty-s">Deze view is nog niet gebouwd. In productie wordt hier de module-content gerenderd.</div>
    </div>`;
  };

  /* ── Render-pijplijn ─────────────────────────────────────────────── */
  function applyColor() {
    const m = curMod();
    if (!m) return;
    const c = m.color;
    const r = document.documentElement.style;
    r.setProperty('--m',      `var(--${c})`);
    r.setProperty('--m-soft', `var(--${c}-soft)`);
    r.setProperty('--m-line', `var(--${c}-line)`);
    r.setProperty('--m-glow', GLOW[c] || 'transparent');
  }

  function renderNav() {
    // `nav: false` = wel een module (bereikbaar), geen sidebar-item. Bewust
    // alleen hier gefilterd en niet in visMods(): die bepaalt ook of een
    // module te openen is, en dat moet blijven werken.
    const mods = visMods().filter(m => m.nav !== false);
    const groups = [...new Set(mods.map(m => m.g))];
    const el = document.getElementById('nav');
    if (!el) return;
    const badges = NS.badges || {};
    // BP3 v4 (2026-09-01) — active-highlight ondersteunt deeplink-MODs.
    // Als een zichtbaar deeplink-item wijst op de huidige (S.mod, S.tab), wint
    // dat item van zijn parent-MOD. Zo highlight "Gesprekken" (deeplink) i.p.v.
    // "Leadsonderhoud" (parent) wanneer je op leadsonderhoud/Gesprekken staat,
    // en idem voor "Instagram" (deeplink) i.p.v. "Instagram setter" (parent).
    const _deeplinkHit = mods.find(m => m.deeplink && m.deeplink.mod === S.mod && m.deeplink.tab === S.tab);
    const activeId = _deeplinkHit ? _deeplinkHit.id : S.mod;
    el.innerHTML = groups.map(g => `
      <div class="nav-label">${g}</div>
      ${mods.filter(m => m.g === g).map(m => {
        // Pre-flip fix 3: ext-modules (bv. LMS) renderen als <a target=_blank>
        // i.p.v. <button onclick=window.open>. Popup-blockers zijn strenger
        // geworden op window.open in wrapped onclick-chains — <a>-links met
        // target=_blank openen altijd. Werkt met + zonder cmd/ctrl-click.
        const activeStyle = activeId === m.id ? `--m:var(--${m.color});--m-soft:var(--${m.color}-soft);--m-glow:${GLOW[m.color]}` : '';
        const activeCls = activeId === m.id ? 'active' : '';
        const inner = `
          <span class="nav-ico">${svg(m.icon)}</span><span>${m.naam}</span>
          ${m.ext ? `<span style="margin-left:auto;color:var(--text-3);display:inline-flex">${svg(I.ext, 'width:13px;height:13px')}</span>` : ''}
          ${modLocked(m.id) ? `<span style="margin-left:auto;color:var(--text-3);display:inline-flex" title="Binnenkort beschikbaar">${svg(I.lock, 'width:13px;height:13px')}</span>`
            : (badges[m.id] ? `<span class="nav-badge">${badges[m.id] > 99 ? '9+' : badges[m.id]}</span>` : '')}`;
        if (m.ext) {
          return `<a href="${m.ext}" target="_blank" rel="noopener noreferrer" class="nav-item ${activeCls}" style="${activeStyle};text-decoration:none">${inner}</a>`;
        }
        return `<button class="nav-item ${activeCls}" onclick="DFO.goMod('${m.id}')" style="${activeStyle}">${inner}</button>`;
      }).join('')}`).join('');
  }

  function toggleNav(force) {
    const sb = document.querySelector('.sidebar');
    const sc = document.getElementById('scrim');
    if (!sb || !sc) return;
    const open = force === undefined ? !sb.classList.contains('open') : force;
    sb.classList.toggle('open', open);
    sc.classList.toggle('on', open);
  }

  /**
   * setRoles(roles) — canonical rol-setter. Accepteert een array shell-rollen
   * (bv. ['mentor','marketing']). Filtert ongeldige rollen weg; fallback op
   * ['super_admin'] als het resultaat leeg is (voorkomt lege-nav-render).
   * Rendert nav + content opnieuw. De persona (avatar+username+role-label)
   * volgt de primary rol (roles[0]) — dat is de hoogste rol uit ROLE_PRIORITY
   * op de server, dus in de UI komt "de belangrijkste hoedanigheid" bovenaan.
   */
  function setRoles(roles) {
    const clean = (Array.isArray(roles) ? roles : [roles])
      .filter(r => r && ROLES[r]);
    // BP2 (2026-09-01) FAIL-CLOSED: was `clean.length ? clean : ['super_admin']`
    // — dat gaf onbekende rollen automatisch super_admin-toegang. Nu: bij
    // lege set → leeg blijven. visMods filtert dan alle MODS weg (of alleen
    // die met permKey-match) → sidebar toont minimum. Endpoints blijven
    // autoritatief via RBAC feature-keys.
    S.roles = clean;
    S.dossier = null;
    closePanel(true);
    const first = visMods()[0];
    if (first && !visMods().find(m => m.id === S.mod)) {
      S.mod = first.id;
      S.tab = roleTabs(first)[0] || '';
    }
    const primary = S.roles[0];
    const un = document.getElementById('userName');   if (un && ROLES[primary]) un.textContent = ROLES[primary].persoon;
    const ur = document.getElementById('userRole');   if (ur && ROLES[primary]) ur.textContent = ROLES[primary].naam;
    const av = document.getElementById('userAv');
    if (av && ROLES[primary]) { av.textContent = ini(ROLES[primary].persoon); av.style.background = avc(ROLES[primary].persoon); }
    const rs = document.getElementById('roleSel');    if (rs) rs.value = primary;
    NS.render();
  }

  /**
   * setRole(r) — backward-compat shim. Zelfde effect als setRoles([r]).
   * Alle bestaande consumers (shell-demo.html rolebox, klanten-v2 pre-0D)
   * blijven werken. Nieuwe code die additieve rollen wil moet setRoles()
   * gebruiken.
   */
  function setRole(r) {
    setRoles([r]);
  }

  function goMod(id) {
    const m = MODS.find(x => x.id === id);
    if (!m) return;
    if (window.innerWidth <= 900) toggleNav(false);
    if (m.ext) { window.open(m.ext, '_blank', 'noopener'); return; }
    // BP2 v3 (2026-09-01) — deep-link naar (mod,tab)-combo. Gebruikt voor
    // de "Gesprekken"-shortcut in de sidebar voor appointmentsetter.
    if (m.deeplink && m.deeplink.mod) {
      const targ = MODS.find(x => x.id === m.deeplink.mod);
      if (targ) {
        S.mod = targ.id;
        S.dossier = null;
        closePanel(true);
        closeModal();
        const wantTab = m.deeplink.tab || '';
        const tabs = roleTabs(targ);
        S.tab = tabs.includes(wantTab) ? wantTab : (tabs[0] || '');
        NS.render();
        return;
      }
    }
    S.mod = id;
    S.dossier = null;
    closePanel(true);
    closeModal();
    S.tab = roleTabs(m)[0] || '';
    NS.render();
  }

  function goTab(t) {
    S.tab = t;
    S.dossier = null;
    closePanel(true);
    closeModal();
    NS.render();
  }

  /* ── Tab-groep-dropdowns ─────────────────────────────────────────────
     Puur een render-/UI-laag bovenop de platte tabs; goTab() navigeert nog
     steeds naar de leaf-tab-string. Dropdown is position:fixed (de .tabs-balk
     heeft overflow-x:auto en zou een absolute menu knippen). */
  function sluitTabGroepen() {
    document.querySelectorAll('.tab-group.open').forEach(g => {
      g.classList.remove('open');
      const b = g.querySelector('.tab-group-btn'); if (b) b.setAttribute('aria-expanded', 'false');
      const d = g.querySelector('.tab-drop'); if (d) { d.style.top = ''; d.style.left = ''; d.style.minWidth = ''; }
    });
  }
  function toggleTabGroup(btn) {
    const g = btn && btn.closest('.tab-group'); if (!g) return;
    const wasOpen = g.classList.contains('open');
    sluitTabGroepen();
    if (wasOpen) return;
    g.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    const d = g.querySelector('.tab-drop');
    if (!d) return;
    const r = btn.getBoundingClientRect();
    const w = Math.max(160, r.width);
    let left = r.left;
    if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - 8 - w);
    d.style.top = (r.bottom + 2) + 'px';
    d.style.left = left + 'px';
    d.style.minWidth = r.width + 'px';
  }

  function comingSoonView(m) {
    return `<div class="empty" style="padding:82px 20px">
      <div class="empty-ico" style="width:54px;height:54px;border-radius:16px;background:var(--${m.color}-soft);color:var(--${m.color})">${svg(I.clock, 'width:25px;height:25px')}</div>
      <div class="empty-t" style="font-size:16px">${m.naam} — binnenkort beschikbaar</div>
      <div class="empty-s">Dit onderdeel wordt voor jouw rol nog vrijgegeven. Zodra het klaarstaat, verschijnt het hier automatisch.</div>
      <div style="margin-top:15px"><span class="pill pill-warn">Binnenkort beschikbaar</span></div></div>`;
  }

  function render() {
    applyColor();
    renderNav();
    const m = curMod();
    if (!m) return;
    const tabs = roleTabs(m);
    if (!S.dossier && m.tabs.length && !tabs.includes(S.tab)) S.tab = tabs[0] || '';

    const crumb = document.getElementById('crumb');
    if (crumb) {
      crumb.innerHTML = S.dossier
        ? `<span class="title-dot"></span><span style="cursor:pointer;color:var(--text-3);font-weight:500" onclick="DFO.S.dossier=null;DFO.render()">${m.naam}</span><span class="crumb-sep">/</span><span>${S.dossier}</span>`
        : `<span class="title-dot"></span>${m.naam}${tabs.length > 1 ? `<span class="crumb-sep">/</span><span class="crumb-cur">${tabLabel(S.tab)}</span>` : ''}`;
    }
    const locked = modLocked(m.id);
    const tb = document.getElementById('tabs');
    if (tb) {
      tb.style.display = (tabs.length > 1 && !S.dossier && !locked) ? 'flex' : 'none';
      // String-entries renderen EXACT als voorheen; een groep-object wordt een
      // dropdown-knop met de (zichtbare) item-knoppen eronder. `tabs` = roleTabs(m)
      // is de reeds gefilterde platte leaf-lijst → `zichtbaar` sluit items uit die
      // de rol/permissie niet mag zien (lege groep valt weg).
      const zichtbaar = new Set(tabs);
      const tabKnop = t => `<button class="tab ${S.tab === t ? 'active' : ''}" onclick="DFO.goTab('${t.replace(/'/g, "\\'")}')">${tabLabel(t)}</button>`;
      tb.innerHTML = (m.tabs || []).map(e => {
        if (typeof e === 'string') return zichtbaar.has(e) ? tabKnop(e) : '';
        const items = (Array.isArray(e.items) ? e.items : []).filter(it => zichtbaar.has(it));
        if (!items.length) return '';
        const actief = items.includes(S.tab);
        const menu = items.map(it => `<button class="tab-drop-item ${S.tab === it ? 'active' : ''}" onclick="DFO.goTab('${it.replace(/'/g, "\\'")}')">${tabLabel(it)}</button>`).join('');
        const label = String(e.groep || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
        return `<div class="tab-group"><button class="tab tab-group-btn ${actief ? 'active' : ''}" aria-haspopup="true" aria-expanded="false" onclick="DFO.toggleTabGroup(this)">${label}<span class="tab-caret" aria-hidden="true">&#9662;</span></button><div class="tab-drop" role="menu">${menu}</div></div>`;
      }).join('');
    }
    const c = document.getElementById('content');
    if (c) {
      const view = locked ? comingSoonView(m) : ((VIEWS[m.id + '/' + S.tab] || VIEWS[m.id + '/'] || genericView)());
      c.innerHTML = view;
      const sk = key();
      requestAnimationFrame(() => { c.scrollTop = S.scroll[sk] || 0; });
      c.onscroll = () => { S.scroll[sk] = c.scrollTop; };
    }
  }

  /* ── Zijpaneel + hint ────────────────────────────────────────────── */
  let hintT;
  function showHint() {
    const h = document.getElementById('hint');
    if (!h) return;
    h.innerHTML = `Blader met <span class="kbd">↑</span><span class="kbd">↓</span> · sluit met <span class="kbd">Esc</span>`;
    h.classList.add('show');
    clearTimeout(hintT);
    hintT = setTimeout(() => h.classList.remove('show'), 3400);
  }
  function openPanel(t, s, b, f) {
    const set = (id, val, prop = 'innerHTML') => { const el = document.getElementById(id); if (el) el[prop] = val; };
    set('panelTitle', t, 'textContent');
    set('panelSub',   s || '');
    set('panelBody',  b || '');
    set('panelFoot',  f || '');
    document.getElementById('panel')?.classList.add('open');
    document.getElementById('main')?.classList.add('panel-open');
    document.body.classList.add('panel-open');
    showHint();
  }
  function closePanel(silent) {
    document.getElementById('panel')?.classList.remove('open');
    document.getElementById('main')?.classList.remove('panel-open');
    document.body.classList.remove('panel-open');
    S.selIdx = -1;
    if (!silent && document.getElementById('content')) NS.render();
  }
  function stepRow(d) {
    const n = S.selIdx + d;
    if (n < 0 || n >= (S.rows || []).length) return;
    const opener = NS.rowOpener;
    if (typeof opener === 'function') opener(n);
  }

  /* ── Modal (één shared #dfoModal-node) ───────────────────────────── */
  function ensureModal() {
    let m = document.getElementById('dfoModal');
    if (m) return m;
    m = document.createElement('div');
    m.id = 'dfoModal';
    m.className = 'mdl';
    m.innerHTML = `<div class="mdl-box"><div class="mdl-head" id="dfoModalHead"></div><div class="mdl-body" id="dfoModalBody"></div><div class="mdl-foot" id="dfoModalFoot"></div></div>`;
    m.addEventListener('click', e => { if (e.target === m) closeModal(); });
    document.body.appendChild(m);
    return m;
  }
  function openModal({ head = '', body = '', foot = '' } = {}) {
    const m = ensureModal();
    m.querySelector('#dfoModalHead').innerHTML = head;
    m.querySelector('#dfoModalBody').innerHTML = body;
    m.querySelector('#dfoModalFoot').innerHTML = foot;
    m.classList.add('open');
  }
  function closeModal() {
    document.getElementById('dfoModal')?.classList.remove('open');
  }

  /* ── Dark-mode toggle ────────────────────────────────────────────── */
  const THEME_KEY = 'dfo-crm-theme';
  function applyStoredTheme() {
    try {
      const v = localStorage.getItem(THEME_KEY);
      document.documentElement.setAttribute('data-theme', v === 'dark' ? 'dark' : 'light');
    } catch (_) {
      document.documentElement.setAttribute('data-theme', 'light');
    }
  }
  function toggleTheme() {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    const next = dark ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem(THEME_KEY, next); } catch (_) {}
    const ti = document.getElementById('themeIcon');
    if (ti) ti.innerHTML = next === 'dark'
      ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'
      : '<path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/>';
  }

  /* ── Keyboard: Esc = close panel; ↑↓ = stepRow als paneel open ───── */
  document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.key === 'Escape') { closePanel(); closeModal(); sluitTabGroepen(); }
    if (document.getElementById('panel')?.classList.contains('open')) {
      if (e.key === 'ArrowDown') { e.preventDefault(); stepRow(1); }
      if (e.key === 'ArrowUp')   { e.preventDefault(); stepRow(-1); }
    }
  });
  // Klik buiten een open tab-groep → sluiten (de knop/items zelf vallen binnen
  // .tab-group, dus die sluiten niet per ongeluk; render rebuildt de balk toch).
  document.addEventListener('click', e => { if (!(e.target.closest && e.target.closest('.tab-group'))) sluitTabGroepen(); });

  /* ── Dynamic sidebar-badges (v=1c5) ────────────────────────────────
     `NS.badges` is een { moduleId: number } map. Consumers zetten via
     `DFO.setBadge('inbox', 3)`; renderNav leest uit deze map.
     0/null/undefined = geen badge (weggelaten in DOM). >99 = '9+'.
     Vervangt de hardcoded `m.badge`-waardes; alleen wire is er nu, echte
     tellingen komen van klanten-v2.js badge-poller. */
  NS.badges = {};
  NS.setBadge = function setBadge(id, n) {
    const num = Number(n) || 0;
    if (num > 0) NS.badges[id] = num;
    else delete NS.badges[id];
    // In-place re-render van alleen de nav (goedkoper dan volle render).
    try { renderNav(); } catch (_) {}
  };

  /* ── Public API ──────────────────────────────────────────────────── */
  /* ── Herbruikbare prompt/confirm-modals (CRM-breed) ──────────────────
     dfoPrompt({title, message?, value?, placeholder?, okLabel?, cancelLabel?})
       → Promise<string|null>   (null = geannuleerd)
     dfoConfirm({title, message?, okLabel?, cancelLabel?, danger?})
       → Promise<boolean>
     Zelfstandige, gestylede dialoog (navy #10284A / geel #FFC21A-focus,
     afgeronde hoeken, overlay). Onafhankelijk van de grote detail-modal
     (openModal) zodat 'ie overal — ook buiten de shell — bruikbaar is. */
  function ensureDlgCss() {
    if (document.getElementById('dfo-dlg-css')) return;
    const s = document.createElement('style');
    s.id = 'dfo-dlg-css';
    s.textContent = `
.dfo-dlg{position:fixed;inset:0;background:rgba(16,40,74,.45);backdrop-filter:blur(3px);z-index:200;display:flex;align-items:center;justify-content:center;padding:20px;animation:dfoDlgFade .12s ease}
.dfo-dlg-box{width:420px;max-width:100%;background:var(--surface,#fff);border-radius:16px;box-shadow:0 18px 50px rgba(16,40,74,.28);padding:22px 22px 16px;border:1px solid var(--border,#e6e8ee);animation:dfoDlgPop .14s cubic-bezier(.2,.9,.3,1.2)}
.dfo-dlg-title{font-size:16px;font-weight:700;color:var(--text-1,#10284A);margin:0 0 8px}
.dfo-dlg-msg{font-size:13.5px;color:var(--text-2,#4a5568);line-height:1.55;margin:0 0 14px}
.dfo-dlg-input{width:100%;padding:10px 12px;border:1.5px solid var(--border,#d6dae4);border-radius:10px;font-size:14px;background:var(--surface,#fff);color:var(--text-1,#10284A);outline:none;margin:0 0 16px;box-sizing:border-box}
.dfo-dlg-input:focus{border-color:#10284A;box-shadow:0 0 0 3px rgba(255,194,26,.4)}
.dfo-dlg-foot{display:flex;justify-content:flex-end;gap:10px}
.dfo-dlg-btn{padding:9px 16px;border-radius:10px;font-size:13.5px;font-weight:600;cursor:pointer;border:1px solid transparent;transition:filter .12s,background .12s}
.dfo-dlg-cancel{background:transparent;border-color:var(--border,#d6dae4);color:var(--text-2,#4a5568)}
.dfo-dlg-cancel:hover{background:var(--surface-2,#f3f5f9)}
.dfo-dlg-ok{background:#10284A;color:#fff}
.dfo-dlg-ok:hover{filter:brightness(1.14)}
.dfo-dlg-ok.danger{background:#c0392b}
@keyframes dfoDlgFade{from{opacity:0}to{opacity:1}}
@keyframes dfoDlgPop{from{opacity:0;transform:translateY(8px) scale(.98)}to{opacity:1;transform:none}}`;
    document.head.appendChild(s);
  }
  function dfoDialog(opts) {
    const o = opts || {};
    const kind = o.kind === 'prompt' ? 'prompt' : 'confirm';
    const escq = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    return new Promise((resolve) => {
      ensureDlgCss();
      const ov = document.createElement('div');
      ov.className = 'dfo-dlg';
      const okText = o.okLabel || (kind === 'prompt' ? 'Opslaan' : 'OK');
      ov.innerHTML = `<div class="dfo-dlg-box" role="dialog" aria-modal="true">
        <div class="dfo-dlg-title">${escq(o.title || '')}</div>
        ${o.message ? `<div class="dfo-dlg-msg">${escq(o.message)}</div>` : ''}
        ${kind === 'prompt' ? `<input class="dfo-dlg-input" type="text" value="${escq(o.value)}" placeholder="${escq(o.placeholder || '')}">` : ''}
        <div class="dfo-dlg-foot">
          <button type="button" class="dfo-dlg-btn dfo-dlg-cancel">${escq(o.cancelLabel || 'Annuleren')}</button>
          <button type="button" class="dfo-dlg-btn dfo-dlg-ok${o.danger ? ' danger' : ''}">${escq(okText)}</button>
        </div></div>`;
      document.body.appendChild(ov);
      const input = ov.querySelector('.dfo-dlg-input');
      const done = (result) => { document.removeEventListener('keydown', onKey, true); ov.remove(); resolve(result); };
      const cancel = () => done(kind === 'prompt' ? null : false);
      const ok = () => done(kind === 'prompt' ? (input ? input.value : '') : true);
      ov.querySelector('.dfo-dlg-cancel').onclick = cancel;
      ov.querySelector('.dfo-dlg-ok').onclick = ok;
      ov.addEventListener('mousedown', (e) => { if (e.target === ov) cancel(); });
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
        else if (e.key === 'Enter' && (kind === 'confirm' || (input && document.activeElement === input))) { e.preventDefault(); ok(); }
      }
      document.addEventListener('keydown', onKey, true);
      requestAnimationFrame(() => { if (input) { input.focus(); input.select(); } else ov.querySelector('.dfo-dlg-ok').focus(); });
    });
  }
  function dfoPrompt(o) { return dfoDialog(Object.assign({}, o, { kind: 'prompt' })); }
  function dfoConfirm(o) { return dfoDialog(Object.assign({}, o, { kind: 'confirm' })); }
  // Ook als losse globals zodat modules zonder DFO-referentie ze kunnen gebruiken.
  window.dfoPrompt = dfoPrompt;
  window.dfoConfirm = dfoConfirm;

  Object.assign(NS, {
    ROLES, A, SA, SAM, SAMS, SAMSM, SAMMK,
    MODS, TAB_RESTRICT, MOD_LOCK, GLOW,
    S, key, F, setF,
    visMods, curMod, roleTabs, modCanOpen, modLocked, modUsable, me,
    VIEWS,
    setRole, setRoles, goMod, goTab, toggleTabGroup, render, renderNav, applyColor, toggleNav,
    openPanel, closePanel, stepRow, showHint,
    openModal, closeModal,
    dfoPrompt, dfoConfirm,
    toggleTheme, applyStoredTheme,
    avc, ini, eur, eur0,
  });
})();

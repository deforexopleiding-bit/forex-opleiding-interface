# Agency Command Center — De Forex Opleiding

Permanent geheugen voor Claude Code. Lees dit aan begin van elke sessie.

## Project
Agency Command Center voor De Forex Opleiding NL B.V. — eigen 
operationeel AI agent platform met 3 agents (Simon voor mail, Leon 
voor administratie, Aron voor financieel). Multi-agent vergaderruimte, 
approval-flow, audit logging, mail-sync infrastructuur.

Live op: https://forex-opleiding-interface.vercel.app
Repo: https://github.com/deforexopleiding-bit/forex-opleiding-interface
Lokaal: C:/Users/jeffr/forex-opleiding-interface

## Stack
- Frontend: Vercel + HTML/CSS/JS (vanilla, geen framework)
- Backend: Vercel serverless functions (Node.js, ES modules)
- Database: Supabase Pro (8GB plan, eu-central-1)
- AI: Anthropic Claude (Sonnet 4.6 voor agents, Haiku 4.5 voor 
  classificatie)
- Mail: IMAP Strato — 4 mailboxen: leads, info, partners, 
  administratie
- Auth: Supabase Auth (email/wachtwoord + magic link, 7 rollen: super_admin/admin/manager/sales/mentor/administratie/viewer)

## Auth & secrets
- CRON_SECRET in environment variables (Vercel + 1Password)
- SUPABASE_URL + SUPABASE_ANON_KEY in env vars (publiek — ook browser-side via /api/config)
- SUPABASE_SERVICE_ROLE_KEY in env vars (sensitive — alleen server-side)
- ANTHROPIC_API_KEY in env vars (sensitive — server-side only). VEREIST voor
  alle Anthropic-callers: agent-chat, agent-meeting, generate-reply,
  email-agent, en sinds E1.0 ook joost-suggest. Ontbrekende key → endpoint
  returnt 503 "ANTHROPIC_API_KEY niet geconfigureerd" zodat config-issues
  onderscheidbaar zijn van runtime-bugs. Backup in 1Password.
- INTERNAL_API_TOKEN in env vars (sensitive — server-side only). VEREIST
  sinds E1.1 Joost auto-suggest: shared-secret voor server-to-server calls
  binnen het platform (inbox-webhook -> joost-suggest fire-and-forget).
  Endpoint herkent header `X-Internal-Token` en skipt user-JWT + RBAC bij
  exacte match; suggestion-row wordt opgeslagen met
  `requested_by_user_id=NULL` + `auto_triggered=true`. Ontbreken → webhook
  logt warning + skipt auto-trigger (geen runtime-crash). Setup: random
  32+ byte hex/base64 in alle Vercel-environments. Backup in 1Password.
- Strato IMAP credentials per mailbox in env vars
- WhatsApp via 360dialog (sinds 2026-10-05, oude Meta-WABA geblokkeerd): per nummer
  uit `api/_lib/wa-nummers.js` drie env vars — `D360_API_KEY_<NUMMER>` (sensitive),
  `D360_PHONE_NUMBER_ID_<NUMMER>` (Meta's phone_number_id, optioneel: anders opgevraagd
  via /health_status) en `D360_WEBHOOK_TOKEN_<NUMMER>` (sensitive, gedeeld geheim voor
  `/api/whatsapp-360-webhook?nummer=<sleutel>`). Nu: `HOOFDNUMMER` (+31 6 44562426, phone_number_id 1273723375834177; tot 2026-10-06 +31 6 57210825,
  lead-modules) en `KLANTNUMMER` (phone_number_id 1399327383258229, eigen WABA:
  onboarding + finance + dunning; vervangt de oude finance- en onboarding-lijn).
  Een nummer ZONDER API-key doet niets (oude pad blijft). Op het klantnummer kiest
  de KLANT de module (`api/_lib/klant-module.js`): actieve onboarding zonder open
  aanmaning → onboarding, anders finance/Joost — via `getModuleContextByPhoneNumberId(sb,
  pnId, { customerId })`. Transport kiest per bericht 360dialog/Meta in `metaPostMessage`.
  Onboarding NOOIT via het hoofdnummer (`module:'onboarding'` → WaGeenNummerError);
  e-mail-fallback achter `ONBOARDING_MAIL_FALLBACK=true` (default uit).
- DFO_LMS_AGENDA_SECRET in env vars (sensitive — server-side only): gedeeld geheim (header `x-dfo-secret`) voor de agendabrug `/api/lms-agenda-events` met het LMS; ontbreekt → route dicht (503). Zie docs/lms-agenda-brug.md.

## Productie-users
- Jeffrey Biemold — biemoldjeffrey@gmail.com — rol: manager
- Amigo — super_admin (systeem-account, ziet alles platform-breed)
- Maxim, Dave: nog aan te maken via /modules/admin.html

## RLS-status (2026-05-15)
- 17 tabellen met actieve RLS-policies (volledig live na C6.1/6.2/6.3)
- Auth-gate actief op alle 7 module-pagina's (requireAuth vóór data-fetches)
- Pattern: alle module init() doen await window._authSharedReady + requireAuth()
- dashboard-stats.js gebruikt createUserClient(req) — RLS-aware

## Bekende Beperkingen
- Klanten-module RLS: authenticated-read-all op customers (PII) — pattern consistent met
  migratie 003. Fijnmazige toegangscontrole (eigen vs alle klanten, AVG-acties) wordt
  afgedwongen op API-laag via requirePermissionFailOpen in Fase 2.

## Architectuur — Role-Based Access Control
- ADMIN_ROLES = ['super_admin', 'admin', 'manager'] — in api/supabase.js
- createUserClient(req): per-request JWT-aware Supabase client (api/supabase.js)
- apiFetch: frontend wrapper die Bearer-token injecteert (modules/shared/agent-shared.js)
- window._authSharedReady: Promise van async IIFE in supabase-client.js; ALTIJD awaiten vóór AuthShared
- requireAuth(roles?): checkt sessie + profiel.is_active + rol; redirect naar /login.html?returnTo=...
- Sidebar admin-link: zichtbaar als ADMIN_ROLES.includes(profile.role), standaard display:none

### Speciale rol-sets (per feature — NIET onder ADMIN_ROLES)
- **Sales hard-delete offerte** (2026-09-18): `['super_admin', 'sales']` — admin/manager
  expliciet NIET toegestaan. Sales-rol = eigenaar van sales-domein (Dave), super_admin
  = catch-all. Endpoints: `api/sales-hard-delete-preflight.js` (GET, blast-radius) +
  `api/sales-hard-delete-quotation.js` (POST, definitief). UI-gate:
  `_odvCanHardDelete()` in `modules/klanten-v2/views/offerte-detail-v2.js`. Dubbele
  bevestiging (samenvatting-modal → typ "VERWIJDER" exact hoofdlettergevoelig) +
  server-side `confirm: 'VERWIJDER'`-body-guard. Blocker-tabellen: `invoices`,
  `payment_arrangements` (live statussen), `bonuses`, `setter_ledger_entries` (elke
  status = geld). Bij TL-succes + lokale delete-fout → audit `status='partial'` +
  alarm-mail via `PROVISIONING_ALARM_EMAIL` (of default `biemoldjeffrey@gmail.com`).

## Open polish-items (2026-05-15)
- polish-11: dashboard open_taken semantiek (deadline-filter vs status='open')
- polish-12: admin UI knoppen misleidend voor manager (server-side 403 werkt, UI niet)
- Zie TODO-VOLLEDIG.md ## 🔧 Polish-items voor volledige lijst

## Volgende prioriteiten
1. **Mentordashboard** ([NB0] in TODO-VOLLEDIG.md) — self-service mentor-module: eigen events, eigen bonus-status, persoonlijke kalender + admin-view. Datalaag bestaat (event_mentors, event_bonuses, profiles.team_member_id); F5.1-grootboek is live. Bouw: read-endpoints mentor-my-events/-bonuses/-calendar, UI mentor-dashboard.html + mentor-detail.html, RBAC mentor.module.access + mentor.bonus.view_own. Kickoff-document ligt klaar voor nieuwe chat.
2. **Simone autonomie aanzetten** — code staat live + gated UIT. Stappen: settings-SQL draaien → reactieve concepten beoordelen → per intent op `autonomous`@0.85 → master-gate `feature_flags.events_reactive_autonomy` aanzetten.
3. **Automations Fase 4B** — `create_task` (vereist agent_tasks tabel), `date_chosen`-conditie (design nodig), `on_attended`/`on_no_show` triggers.

## Module-architectuur

**Wanbetalers-module** (`/modules/finance.html` sub-view `#view-wanbetalers`) —
sinds nav-herontwerp #680 georganiseerd rond **3 hoofdtabs + 2 dropdowns**:
Vandaag (default, KPI-strip + Actie-vandaag-widget + "Start aanmaanronde"-knop)
· Pipeline · Inbox · `Meer ▾` (Probleemklanten / Arrangements / Open Acties)
· `Instellingen ⚙` (Templates / Workflows / Geschiedenis). De **pipeline** heeft
zowel een **lijst-weergave (default)** — gegroepeerd per fase, inklapbaar,
sorteer + fase-filter + ⋮ row-menu — als een **kanban-bord** met drag-and-drop;
schakelaar deelt dezelfde in-memory data (geen refetch bij wisselen).
**Detailkaart** (op klik) toont dossier links (fase-dropdown / afspraken /
logboek / open facturen) + WhatsApp-chat rechts (hergebruikt `inbox-send`).
**Auto-fase-triggers** achter `app_settings.dunning_pipeline_auto`-toggles
(fail-soft, non-blocking). **Bulk-aanmaning** via `cron-dunning-bulk-send`
(batches van 10 per 3 min, idempotent atomic claim). **Brief-PDF** via `pdfkit`
(enkel + bulk, bewerkbare template in `dunning_templates.kind='brief'`).
**Inbox** heeft archief-tab (`whatsapp_conversations.status='archived'`
heropent NIET auto bij inbound; `closed`/afgehandeld doet dat wel).

- /index.html — Dashboard
- /modules/klanten.html — Klantenbeheer (🚧 Fase 1 fundament: DB + RBAC + placeholder)
- /modules/email.html — E-mail beheer
- /modules/taken.html — Takenbeheer
- /modules/kennisbank.html — Kennisbank
- /modules/agents.html — 1-op-1 chat met agents
- /modules/meetings.html — Vergaderruimte
- /modules/control-center.html — Approvals + Audit log
- /modules/admin.html — Gebruikersbeheer (ADMIN_ROLES: super_admin/admin/manager) +
  Approval-queue tab (#approval-queue) voor D-module payment-arrangements
- /scan (rewrite → /modules/scan/index.html) — Strategie-scan (fase 1, 2026-10-15):
  losse pagina ZONDER CRM-navigatie (Dave deelt 'm via screenshare), recht
  `scan.use` (Dave persoonlijk + admin/manager; sales-rol bewust niet). Tabel
  `scans` (RLS + REVOKE, alleen service-role). Scoremodel in
  `modules/scan/scan-model.js`, gedeeld door browser en `api/scan.js` — de
  server rekent ALTIJD zelf; antwoorden = likert 1..5 of optie-index.
  "Nu nog niet" alleen bij Schulden. Override + notitie apart bewaard.
  Ingang: `/scan?afspraak=<id>` (link in het call-rapport bij webinar-calls).
  Fase 2: `api/scan-rapport.js` — rapport- + certificaat-PDF (`api/_lib/scan-pdf.js`,
  pdfkit, Fraunces/Inter-WOFF in `api/_lib/fonts/scan/`, includeFiles in vercel.json),
  mail vanaf info@ (`api/mailer.js`), privé bucket `scan-rapporten`. Volgorde:
  upload → mail → status 'verstuurd'; mail mislukt = uploads weer weg.
  Fase 3: CRM-module "Strategie-scans" (`views/scans-v2.js`, MODS-item in de groep
  "Leren & Events" zonder rollen, alleen `permKey: 'scan.use'`) + `api/scans-overzicht.js`.
  Fase 4: tab Dashboard (`GET /api/scans-overzicht?dashboard=1&van&tot&groep`, pure
  rekenkern `api/_lib/scan-dashboard.js`): scans per week/maand (NL-tijd) met klant-deel,
  verdeling categorie/traject/aanpak, conversie + dealwaarde (elke deal één keer).
  Concepten tellen niet mee.
  /scan toont het logo per thema (`/img/scan/logo-navy.png` / `logo-wit.png`) en max.
  2 beelden in de flow (`/img/scan/scan-intro-les-*` = lesfoto, `scan-trading-*`, srcset). Klant-status
  (`api/_lib/scan-klant.js`): automatisch = gewonnen deal (accepted, niet
  archived/declined) via lead / klant van de lead / e-mail; handmatig
  (`scans.klant_status_handmatig`) heeft voorrang, bron wordt getoond.
- Trainingdrops (2026-10-23) — menu Groei → Trainingdrops (`views/trainingdrops-v2.js`,
  zelfde rollen als Leads: super_admin/manager/sales/marketing). De wekelijkse
  training-funnel van dfo-website (training.deforexopleiding.nl/<dd-mm-jj>): bron/variant
  `training-<dd-mm-jj>` is een PATROON (`api/_lib/training-bron.js`), nooit per week een regel;
  ook leads-v2 `bronLabel` en funnel-stats (`isBekendeVariant`/`variantInfo`, ?variant=) herkennen
  het als "Live training dd/mm/jj". `GET /api/trainingdrops` (leads.view, alleen lezen uit leads +
  funnel_events; rekenkern `api/_lib/trainingdrops-compute.js`). Leads per drop = bron = variant
  plus wie via `funnel_events.lead_id` (upsert_lead overschrijft bron). Kanaal van de sessie =
  `meta.src` (?src= op de link), anders `meta.utm_source`, anders 'direct'; onbekende waarden zoals ze zijn.
  CADEAU (dfo-website #132): gratis strategiesessie met Dave via public-opstartsessie-book met
  booking_source `training-<dd-mm-jj>`; Dave = owner_id net als bij strategiescan (`leesScanAssessor`),
  maar GEEN scan-rij en geen scan-titel. Trainingdrops telt per drop/kanaal cadeau-klikken (funnel_events
  cadeau_getoond/cadeau_klik) en calls uit follow_up_appointments (lead via opstartsessie_submissions
  .appointment_id → lead_id, verzet-keten, anders lead_email; één call per lead, verplaatst = zelfde call;
  verwijderd en test tellen niet). Bronlabel `training-*` = "Live training dd/mm/jj" in opstartsessies-
  lijst/-detail, interne afspraakmail, TV-feed; chips in Kennismakingsgesprekken + opvolging-agenda.
- Contentmachine (2026-10-23) — menu Groei → Contentmachine (`views/contentmachine-v2.js`,
  rollen SAMMK + permKey `content.machine` = admin/manager/marketing via role_permissions; NIET
  leads.view, dat hebben ook mentoren). Elke week één "drop" (webpagina, nieuwsbrief, stories, post,
  LinkedIn). Bouwopdracht + fasering: docs/contentmachine/BOUWOPDRACHT-contentmachine.md.
  Tabellen `content_drops` (slug dd-mm-jj[-n], status concept→gegenereerd→goedgekeurd→gepubliceerd),
  `content_drop_versies`, `content_assets` (drop_id NULL = bibliotheek), `nieuwsbrief_verzendingen`
  (provider 'ghl'; GEEN eigen abonnees-tabel: GHL is de bron van lijst + uitschrijvingen). RLS aan +
  REVOKE, geen policies: alleen service role (API na `content.machine`; dfo-website leest gepubliceerde
  drops server-side). Bucket `content` PUBLIEK lezen; schrijven alleen via de API — beelden gaan via
  een signed upload-URL rechtstreeks van de browser naar Storage, `registreer` controleert het type
  aan de bytes. Endpoints `api/contentmachine/drops.js` + `assets.js` (+ AI-beschrijving via vision,
  modelketen in `api/_lib/contentmachine-ai.js`, env `CONTENTMACHINE_MODEL` optioneel). Seed: 19
  masterclass-beelden in `img/contentmachine/bibliotheek-seed/` (includeFiles) → knop in Bibliotheek.
  Migratie `2026-10-23-contentmachine-fase1.sql` (gedraaid 23 okt).
  GENERATOR (fase 2): `POST /api/contentmachine/genereer` (maxDuration 300) → `api/_lib/contentmachine-generator.js`:
  8 formats, rotatie (nooit het format van één van de vorige 3 drops), één tool-use-aanroep met
  OUTPUT_SCHEMA + vision op de beelden, strategiekennis uit `api/_lib/dfo-strategie-kennis.js`
  (KOPIE van docs/dfo-strategie-kennis.md — docs/ en *.md gaan niet mee in de deploy; test houdt ze
  gelijk). Valideren + grenzen (verboden woorden, namen zonder toestemming, Dave enkel bij het cadeau)
  → één herstelronde; daarna uniciteit (trigram-gelijkenis met de vorige 6) → te gelijkend onderdeel
  één keer opnieuw. Grens-overtredingen blokkeren Goedkeuren (server). Elke bewaring = nieuwe versie
  (`content_drop_versies`, optimistisch op `versie`). Nieuwsbrief-HTML: `api/_lib/nieuwsbrief-render.js`
  (puur, één functie per bloktype, utm_source=nieuwsbrief). Werkblad: `views/contentmachine-werkblad-v2.js`.
  SOCIAL (fase 3): `views/contentmachine-social-v2.js` tekent op canvas (fonts zelf-gehost in
  img/contentmachine/fonts), zip zonder externe lib, opslag drops/<slug>/social/<naam>.png → output.social.
  WEBSITE (fase 4): dfo-website leest gepubliceerde drops (service-key, ISR 60 s) en valt terug op
  lib/trainingen.ts. Bron/variant-familie is nu `(training|drop)-dd-mm-jj(-n)` (`api/_lib/training-bron.js`
  + browser-kopieën in leads-v2/opvolging-v2/leadsonderhoud-v2): `drop-*` = update-drop zonder video
  ("Drop dd/mm/jj"), `-2` = tweede drop die dag. Trainingdrops leest beide prefixen. funnel_events-CHECK
  uitgebreid (dfo-website docs/sql-migrations/2026-10-26-funnel-events-varianten-drops.sql, gedraaid).
  NIEUWSBRIEF (fase 5, GHL — GEEN Brevo): `api/_lib/ghl-nieuwsbrief.js` (enkel wat de officiële API kan:
  html-template aanmaken/vullen, testmail via conversations/messages naar de INGELOGDE gebruiker,
  campagnes+stats lezen). Bulkverzending aanmaken kan niet via de API → Maxim maakt de campagne in GHL
  ("Open in GHL") en verstuurt zelf; het CRM verstuurt NOOIT naar de lijst. Acties in
  `api/contentmachine/nieuwsbrief.js` (naar-ghl enkel na goedkeuren, test, stats) → rij in
  `nieuwsbrief_verzendingen`. Env optioneel: GHL_NIEUWSBRIEF_USER_ID, GHL_UITSCHRIJF_TAG.
  dfo-website tagt aanmeldingen met GHL_NIEUWSBRIEF_TAG (standaard 'nieuwsbrief') + bron.
  CORRECTIES 26 okt: formuliertitel/-ondertitel/knop/na-ontgrendelen zijn VASTE teksten per soort
  (`vasteFormulierTeksten`/`metVasteTeksten`, ook bij bewaren en goedkeuren); `input.training_datum`
  ("Datum training", anders uit de Vimeo-titel) → weekdag berekend; een geraden/andere weekdag = grens.
  CONTENTMACHINE 2.0 (26 okt, bouwopdracht docs/contentmachine/v2/BOUWOPDRACHT-contentmachine-v2.md):
  de pagina wordt de WEEKEDITIE = `output.pagina.blokken[]` ({type, variant, props}) + `pagina.thema`
  (nacht/goud/licht/data), gerenderd door dfo-website `components/weekeditie/`. Blokschema's =
  `api/_lib/weekeditie-blokken.json` (export van dfo-website zod; zelfde bestand in docs/contentmachine/,
  NOOIT met de hand wijzigen: in dfo-website exporteren en kopiëren). Regels in `api/_lib/weekeditie.js`
  (1 hero eerst, ≥2 interactief, ≥1 nugget, 1 cadeau, video-poort XOR inschrijven, 6-14 blokken, combinatie
  thema+hero+interactief ≠ vorige 3). Generator 2.0 `api/_lib/contentmachine-regie.js`: REGISSEUR
  (format/thema/hero/blokken/beelden/rode draad + motivatie → `output.regie`) → SCHRIJVER (props per
  blokschema + nieuwsbrief/stories/post/LinkedIn), elk met één herstelronde (na 130 s niet meer).
  Cijfers ENKEL uit `docs/contentmachine/feitenbank.md` (kopie `api/_lib/feitenbank.js`), de invoer of een
  beeld: `controleerCijfers` blokkeert goedkeuren. genereer kent ook `{ blok:{index,type?,instructie?} }`.
  Werkblad: `views/contentmachine-weekeditie-v2.js` (editor uit het schema + de echte pagina in een iframe:
  www.deforexopleiding.nl/training/voorbeeld/<content_drops.voorbeeld_token>, noindex, geen tracking).
  SOCIAL 2.0 (fase 4): elk beeld heeft een VARIANT zoals de IG-reeks (docs/contentmachine/v2/stijl-instagram):
  foto (masterclass/team, full-bleed) · donker · licht (gouden marker) · data (één cijfer uit de feitenbank) · kaart
  (frame van een blok via het blokframe). Schema's + controle + captions per kanaal: `api/_lib/contentmachine-social.js`
  (stories 3-5 hook→cta met linksticker, carrousel 5-8, vierkant, LinkedIn 1080×1350 zonder link/hashtags in de
  tekst, max 3 apart). Variatieregel: combinatie slide1|vierkant|story1|LinkedIn ≠ vorige 3. Renderer
  `views/contentmachine-social2-v2.js` (logo, teller, eyebrow+lijn, @deforexopleiding.nl, SWIPE →); de oude
  renderer geeft v2-drops door. Links zet de CODE (?src=ig-story / ig-bio / linkedin), nooit het model; de
  browser-kopie van `captions()` wordt door tests/contentmachine-social2.test.js gelijk gehouden.
  LANCEREN (fase 5): één flow "Keur goed en lanceer" (super_admin; anderen enkel Goedkeuren) in
  `views/contentmachine-lanceer-v2.js` → `api/contentmachine/lanceer.js`: grenzen/editie/cijfers → beelden in Storage
  (anders eerst renderen) → pagina gepubliceerd + server-side controle (200 + <title> = seo_titel, max 2 min ISR; DNS
  van het subdomein faalt → www/training/<slug>) → nieuwsbrief via GHL: VASTE template "DFO Weekeditie (actueel)" +
  custom value "Weekeditie onderwerp" bijwerken, dan de tag `weekeditie-verzenden` op de contacten met de
  doelgroep-tag (standaard `nieuwsbrief`), en de GHL-workflow "DFO Weekeditie versturen" mailt en haalt de tag weg.
  Instellingen in app_settings `contentmachine_weekeditie_ghl` (template_id, custom_value_id, tags, workflow_naam).
  VERPLICHT: testmail van DEZE versie (`weekeditie_testmails`), workflow bestaat (GET /workflows). Nu = eerste batch
  inline, rest `api/cron-weekeditie-lancering.js` (*/2, één lancering tegelijk, template pas op het tijdstip bij
  inplannen; drop gewijzigd → geannuleerd). Elk contact eerst geclaimd in `weekeditie_lancering_contacten`
  (PK lancering+contact) en dan getagd: NOOIT dubbel (opnieuw taggen = opnieuw mailen). DND/uitgeschreven/geen
  e-mail/had de tag al → overgeslagen. Het CRM verstuurt zelf niets naar de lijst.
  DOELGROEP per lancering: tag (`doelgroep_tag`, bv. `weekeditie-test` om te testen) of ALLE CONTACTEN van de
  location (zoals de nieuwsbrief in GHL tot nu: geen tag/smart list) → `doelgroep_tag = '*alle-contacten*'`
  (`ALLE_CONTACTEN`, search zonder filter); enkel met bevestiging `VERSTUUR` (server). Verwacht aantal via
  `actie:'ontvangers'` (filter dnd=false als GHL dat aanvaardt). Taggen in groepjes van 4 met ≥500 ms (≤8/s),
  cron elke minuut. Migratie
  docs/sql-migrations/2026-10-26-weekeditie-lancering.sql (gedraaid 26 okt). Data: `api/contentmachine/data.js`
  (zelfde bron als Trainingdrops via `api/_lib/trainingdrops-laden.js` + top-3 blokken uit de blok-events).
  v1-drops (zonder blokken) blijven werken. 12 masterclassfoto's in de seed (toestemming publiek, geen namen).
  DEMO (fase 6): `22-10-26-demo` (gegenereerd, niet gepubliceerd; bron docs/contentmachine/demo-drop-22-10-26.json,
  test tests/contentmachine-demo.test.js). `-demo` is geen website-slug.
  DEMO 2.0 (fase 6, 26 okt): `22-10-26-demo2` (training 22/10 met video; goud · video-poort · quiz+replay+calculator)
  en `26-10-26-demo` (update zonder video, payouts met toestemming; data · groot-getal · sliders+trechter). Beide
  'gegenereerd', NIET gepubliceerd; bron docs/contentmachine/v2/demo/*.json (bouw-demo.mjs), test
  tests/contentmachine-demo2.test.js. Bekijken = werkblad (voorbeeld via voorbeeld_token); beelden via "Opslaan in Storage".
- Aparte lijsten in Leads bellen (2026-10-27) — Opvolging › Leads bellen › "Lijst opladen" kiest
  "Toevoegen aan algemene pot" (zoals altijd, gedoseerd) OF "Nieuwe aparte lijst" (naam verplicht, GEEN
  dosering). Tabel `opvolging_leads_lijsten` (status actief/gearchiveerd, migratie
  docs/sql-migrations/2026-10-27-opvolging-aparte-lijsten.sql); kaarten blijven gewone leadkaarten
  (lijst 'leads', bron 'import') met `bron_ref.aparte_lijst_id`. Logica `api/_lib/opvolging-leads-lijsten.js`:
  `laadLeadsOverzicht` splitst de kaarten, de algemene potten/belrij/badge zien de lijstkaarten NIET, per
  lijst draait `stelPottenSamen` apart (terugbellen + belrondes binnen de lijst). Eigen chip ('lijst:<id>')
  achter de potten; `GET /api/opvolging-leads?pot=lijst&lijst=<id>`; archiveren/terugzetten via
  `POST /api/opvolging-leads-lijst` (kaarten blijven onaangeroerd, lijst terug te vinden onder Gearchiveerd).
  Dag-/weekstatistiek en het logboek tellen ALLE leadkaarten (wat er gebeld werd). Zonder migratie: 503
  APARTE_LIJSTEN_NIET_ACTIEF bij de aparte keuze, de rest ongewijzigd.
  VERHUIZEN (27 okt): bij een aparte lijst wordt een nummer dat als OPEN kaart in de algemene pot staat
  niet geweigerd maar VERHUISD (zelfde kaart, enkel `bron_ref` + aparte_lijst_id/-naam/-verhuisd_op, voorwaardelijk
  op open + nog in geen lijst); `maakAparteVoorvertoning` geeft nieuw / verhuis / overgeslagen (+ reden:
  andere lijst, wacht, gearchiveerde lijst, ingepland, afgerond, daglijst, ongeldig, dubbel in CSV). Een lead uit
  de berekende pot Nieuw krijgt een kaart MET lead_id. In een lijst geen dosering (`zonderDosering`: latere due
  telt als nu, behalve terugbellen); Nieuw sluit leads met een lijstkaart uit (`aparteLeadIds`).
- Eén login voor alle funnels (2026-10-26) — ELKE trial-lead (minicursus, 7-daagse, webinar,
  site-formulier, The Lab, en elke toekomstige belofte) krijgt een lab-lead (7 dagen) in het echte LMS
  (dfo-lms `hlms_lab_lead` + rol trial) i.p.v. een account in het oude trial-LMS (`lms_gebruikers`,
  www.deforexopleiding.nl/lms). De registratie in `leads` blijft exact zoals ze was; alleen toegang wisselt.
  Schakelaar per product: `app_settings.trial_bestemming` (`{"minicursus":"lab",…}`; `oud` = terug naar
  dfo-website /api/interne-welkom, zonder deploy; ontbreekt → `lab`). Productregels + herkomst in
  `api/_lib/trial-product.js` (product uit bron; nieuwe beloftes mogen: elke korte slug). Eén instap
  `geefLabTrial()` (`api/_lib/lab-trial.js`): rij in `lab_aanmeldingen` (product/bron/variant/
  toegang_aanvraag_id; zonder migratie als `trial:<product>:<bron>` in landingspagina) → `verwerkLmsEnBerichten`
  (welkomstmail per belofte, `WELKOM_BELOFTE` in lab-berichten.js). Ingangen: WhatsApp-gate (`belProvisioning`
  in toegang-provisioning-caller.js, geen tweede WA) en `public-webinar-aanmelding` (waitUntil). Altijd de CRM
  lead_id. De oude trials lopen uit; NOOIT lms_gebruikers.lead_id backfillen (zou de oude motor laten sturen,
  zie docs/sql-migrations/2026-10-26-NIET-DRAAIEN-…). Opvolgmotor = `cron-lab-opvolging` (stappen in
  `api/_lib/lab-opvolging.js`, schakelaar `lab_opvolging_live`, bewerkbaar in Leadsonderhoud › Templates ›
  Trial-opvolging; WhatsApp enkel met goedgekeurd template, docs/trial-opvolging-whatsapp.md). Overzicht:
  Leadsonderhoud › The Lab (`api/trial-overzicht.js`, rekenkern `api/_lib/trial-overzicht.js`; bellijst +
  `trial_belpogingen` via `api/trial-belpoging.js`). Opvolging › Leads bellen leest het LMS-gedrag van nieuwe
  trials via `api/_lib/lab-trial-stand.js` (video-voortgang = `hlms_lab_lead_gebeurtenis` video_voltooid;
  hlms_les_voortgang is enkel voor studenten). Afspraak: "Strategiesessie · via <belofte>" (lab-sessie.js
  `sessieTitel`); de strategie-scan blijft een aparte funnel.
- Onboarding-portal (2026-10-27) — de klant opent zijn onboarding op www.deforexopleiding.nl/onboarding
  (dfo-website) met een STARTCODE (`onboardings.startcode`, 8 tekens uit ABCDEFGHJKLMNPQRSTUVWXYZ23456789,
  opgeslagen zonder streepje, getoond XXXX-XXXX; `api/_lib/onboarding-startcode.js`, toegekend in
  onboarding-create + het testpad). Publieke API `api/onboarding-portal.js` (POST, action open/save/complete,
  CORS via env ONBOARDING_PORTAL_ORIGINS, rate limit open 10/min + 40/uur). Sessie = het bestaande
  onboardings.token. Whitelist van answers-sleutels (dezelfde als de klassieke wizard) in
  `api/_lib/onboarding-portal.js`. Afronden = `rondWizardAf()` in `api/_lib/onboarding-afronden.js`, GEDEELD
  met api/onboarding-complete.js (nooit kopiëren). Klassieke wizard modules/onboarding.html blijft = rollback.
  BEDENKTIJD: "afstand gedaan" komt uit de wizard-waiver ÓF uit het LMS-vinkje in de voorwaardenpoort
  (dfo-lms `hlms_akkoord.afstand_bedenktijd`, `combineerWaiver`/`leesLmsAfstand` in onboarding-bedenktijd.js).
  Migratie docs/sql-migrations/2026-10-27-onboarding-portal.sql (+ automation_interesse-kolommen + vlag
  app_settings `onboarding_portal_live`, default false).
  AUTOMATION-INTERESSE → DAVE: `robot_interesse='ja_interesse'` in de portal-save maakt meteen één
  Opvolging-kaart (reden `automation_interesse`, `bron_ref.onboarding_id`, unieke index; `api/_lib/automation-interesse.js`).
  Nee vóór contact (isContact) → dicht met `klant_trok_interesse_in`, weer ja → zelfde kaart open; na contact niets
  automatisch. Inplannen boekt met booking_source `automation` (GHL-tag bron-automation). Violette badge/filter
  "Automation" in Opvolging; "Wat nu?": Call inplannen / Gesprek gehad / Geen interesse meer / Later terugbellen.
  MOEITE_NVT kent de drie afsluitcodes (geen vals "te weinig pogingen"); wacht-check houdt de reden.
  Migratie docs/sql-migrations/2026-10-27-opvolging-automation-interesse.sql. Geen WA/mail naar de klant.
  ANDER NUMMER/E-MAIL (Autopilot v3, 28 okt): optionele portalsleutels `robot_contact_tel` (≤30, cijfers + +()./- en
  spatie) en `robot_contact_email` (≤200, geldig) in BEIDE portals (`valideerContact` in onboarding-portal.js, gedeeld met
  checkin-portal.js; leeg = wissen). Alleen bij ja: de kaart belt dan dat nummer (`telefoon`), `bron_ref.contact_tel/
  contact_email/telefoon_bekend`, notitie "BEL OP HET OPGEGEVEN NUMMER"; leeg gemaakt → terug naar het bekende nummer.
  SECTIE AUTOMATION (27 okt, Maxim): de kaarten staan NIET meer in Daves daglijst maar in lijst
  `automation` (opvolging_taken.lijst; `alleenAutomationlijst`/`isAutomationkaart` in opvolging-lijst.js,
  leest ook 'dag' voor vóór de migratie; insert valt bij CHECK-23514 terug op 'dag'). Eigen MODS-item
  "Automation" (rollen super_admin/admin/manager/sales + permKey `automation.view`), view
  `views/automation-v2.js` (Te bellen · Ingepland · Afgerond · Alle + KPI), data `GET /api/automation-overzicht`
  (rekenkern `api/_lib/automation-overzicht.js`). Acties = de vensters van opvolging-v2.js via
  `__opvGedeeld` + haken `__opvAutomationZoek`/`__opvAutomationVerander` (zoals Leads bellen), dus dezelfde
  endpoints met hun eigen Opvolging-rechten (geen kopie, geen verruiming). Testonboardings krijgen geen kaart.
  Migratie docs/sql-migrations/2026-10-27-automation-lijst.sql (CHECK + verhuizen + recht).
  LINKS + VLAG: elke persoonlijke onboarding-link gaat via `api/_lib/onboarding-link.js` (`linkVoorOnboarding`,
  `persoonlijkeLink`, `portalLive` leest app_settings `onboarding_portal_live`, 30 s cache, onleesbaar = UIT). AAN →
  `${ONBOARDING_PORTAL_URL}?code=XXXX-XXXX` (env, standaard www.deforexopleiding.nl/onboarding); UIT → klassieke wizard.
  Templatevariabele `{{onboarding.startcode}}` (+ browserkopie in finance-instellingen.js). modules/onboarding.html stuurt
  achter de vlag door naar de portal (`portal_url` uit onboarding-wizard-get); `?klassiek=1` = oude wizard. Automation-
  mailstap: een regel `{{onboarding.startcode}}` = code groot, een regel `[knop: Label]` = knop (onboarding-mail-opmaak.js);
  zonder die regels exact de oude platte mail. WhatsApp `welkom_onboarding` heeft de link als variabele {{2}} → geen Meta-wijziging.
  ANTWOORDEN IN HET LMS (28 okt): de spiegel (`onboarding-spiegel.js`, nog altijd de ENIGE schrijver) neemt via
  `api/_lib/onboarding-antwoorden.js` (puur) de portalstand (niet_gestart/bezig/afgerond + portal_afgerond_op),
  flow_type, coachingvoorkeur, ervaring, motivatie, uren/week en beschikbaarheid mee naar `hlms_crm_onboarding`.
  wizard_stap/-totaal = ingevulde VRAAGSCHERMEN van de nieuwe flow (1op1 4: locatie/jij/beschikbaar/extra, membership 2:
  jij/extra), uit de antwoorden en niet uit current_step (klassieke wizard droeg 6/9). Autopilot-interesse +
  belmoment in een EIGEN LMS-tabel `hlms_crm_onboarding_automation` (RLS: enkel hoofdmentor/admin). Zonder de
  LMS-migratie (dfo-lms-prototype supabase/hlms_crm_onboarding_antwoorden.sql) schrijft de spiegel zonder die velden.
  Het hoofdmentorbord krijgt `onboarding_antwoorden` per rij via onboarding-overzicht-rijen.js.
  OUDE WIZARD vs NIEUWE ONBOARDING (28 okt): current_step van de klassieke wizard (tot 10 pagina's) ≠ scherm van de
  portal. Kenmerk = `onboardings.portal_gestart_op` (eerste portal-save of afronden; `portal_geopend_op` = eerste open),
  NOOIT de sleutels in answers. Eén afleiding `portalVoortgang()` in onboarding-antwoorden.js (stand niet_gestart /
  oude_wizard / bezig x/y / afgerond + label) voor lijst (kolom Voortgang + tab/tegel "Moet onboarding nog afronden"),
  detail, profiel, v1-overzicht, LMS-bord en spiegel. Kolommen faalzacht via onboarding-portal-kolommen.js (zonder
  migratie: afleiding van vóór 28 okt). Portal 'open' geeft `hervatStap()`: oude wizard → eerste onbeantwoorde vraag
  van de nieuwe flow, anders afgeklemd. Migratie docs/sql-migrations/2026-10-28-onboarding-portal-gestart.sql.
  "ONBOARDING IS KLAAR" (28 okt): `onboardingKlaar()` in onboarding-einde.js = status 'afgerond' OF handmatig_afgerond_op
  OF auto_afgerond_op — gebruikt door voortgang, tegel "Moet onboarding nog afronden", check-in-doelgroep (klaar + niet
  recent → wél check-in) en de portal. Met de hand afronden zet sinds 28 okt ook status 'afgerond' + completed_at
  (zelfde moment → `wizardDoorKlantVoltooid` = false: portal blijft invulbaar, afronden draait GEEN rondWizardAf). De
  automation-catch-up on_wizard_completed slaat handmatig/auto afgesloten over. Backfill
  docs/sql-migrations/2026-10-28-onboarding-handmatig-status-backfill.sql (pas NA de merge draaien).
- Opvolgflow onboarding (2026-10-28) — AUTOMATISCH AFRONDEN: membership dicht op de startdatum
  (Brussel) mits zelf ingevuld (`api/cron/onboarding-auto-afronden.js`, 07:10; regel
  `besluitMembershipAfronden` in `api/_lib/onboarding-auto-afronden.js`); 1-op-1 blijft de eerste sessie.
  `onboardings.auto_afgerond_reden` (membership_start / oud_dossier) → `afgeslotenDoor()` zegt nooit
  'sessie' zonder sessie. WELKOMSTMAIL: `invite_sent_at` is leeg; `uitnodiging_op` = eerste gelukte
  send_email van de automation on_onboarding_created (`welkomstmailMomenten`). HERINNERINGEN
  (`api/_lib/onboarding-herinneringen.js`, puur; IO in `-server.js`; cron `onboarding-herinneringen` 08:05;
  CRM-tab Onboarding › Herinneringen = `api/onboarding-herinneringen.js`): NOOIT tijdens de bedenktijd;
  dag 15 = bedenktijd.vervalt_op + 1 (anders aanmelding + 15), dag 22, start − 2 (na de bedenktijd en niet
  binnen 3 dagen van een vorige), start + 7 → signaal melding_geen_reactie (bak admin) i.p.v. mail.
  Hoofdschakelaar app_settings `onboarding_herinneringen.aan` (standaard UIT) + per tekst goedgekeurd
  (exact die tekst; recht `onboarding.herinneringen.goedkeuren` = super_admin). Logboek
  `onboarding_herinneringen` (uniek onboarding+soort, eerst claimen dan mailen). Per student "Geen
  herinneringen" (`geen_herinneringen_op/_door`; LMS-actie `geen_herinneringen`). Oude automation
  "Reminder na bedenktijd" (time_after_signup) aan → wij sturen herinnering 1 niet; haar mail telt als 1.
  OUDE DOSSIERS (start > 30 d, niet ingevuld): niet in de cadans; één laatste mail via de knop (typ
  VERSTUUR), 7 dagen later automatisch afgerond (oud_dossier) → check-in. Migratie
  docs/sql-migrations/2026-10-28-onboarding-opvolgflow.sql.
- Geplande aanmelding (2026-12-17, Maxim) — een onboarding pas op een LATERE DAG aanmaken, omdat aanmaken meteen
  de welkomstmail (automation on_onboarding_created), de WhatsApp en de LMS-uitnodiging stuurt. Tabel
  `onboarding_geplande_aanmeldingen` (gepland → bezig → uitgevoerd | mislukt | geannuleerd; één open per klant; start ≥
  uitvoeren_op; migratie docs/sql-migrations/2026-12-17-onboarding-gepland.sql). Cron `api/cron/onboarding-gepland.js`
  (5 7-17 * * * UTC = rond 08:05 Brussel, elk uur opnieuw; ?dry=1) voert hem uit via DEZELFDE flow als de knop Aanmelden:
  `maakOnboarding` geëxporteerd uit api/onboarding-create.js (met `startGrensOverslaan` — de +3-dagengrens gold bij het
  plannen — en `wachtOpAutomations`). Claim/herkansing in `api/_lib/onboarding-gepland.js` (5xx van de cron max 3 pogingen,
  409 = er loopt al een onboarding → mislukt; vastgelopen 'bezig' > 15 min wordt opnieuw opgepakt, veilig door de 409).
  Blok bovenaan Onboarding › Actief (`views/onboarding-gepland-v2.js`) met "Nu aanmaken" / "Annuleren"
  (`api/onboarding-gepland.js`, recht onboarding.create). Plannen zelf heeft (nog) geen scherm: één rij invoegen.
- Studentencheck-in (2026-10-27) — "Jouw DFO-check-in" voor BESTAANDE studenten op
  www.deforexopleiding.nl/checkin (dfo-website): LMS-pop-up (één keer) + balk met een persoonlijke
  code tot verstuurd. DATA IN HET LMS (dfo-lms): `hlms_checkin_campagne` (concept → test → live ⇄
  gepauzeerd → gesloten) + `hlms_checkin_toewijzing` (uniek per campagne+student, code 8 tekens zelfde
  alfabet als de startcode, server-side `sessie`); migratie dfo-lms-prototype `supabase/hlms_checkin.sql`.
  ABSOLUTE REGEL: niemand ziet iets vóór Run — alleen `live`, of `test` + `is_test` (Maxims eigen
  studentlogin), is zichtbaar (`hlms_checkin_zichtbaar()`, `isZichtbaar` in `api/_lib/checkin-portal.js`).
  Publieke API `api/checkin-portal.js` (open/save/submit, zelfde CORS + rate limits als de
  onboarding-portal; bewaren/versturen via de LMS-functies `hlms_checkin_bewaren`/`_versturen`: atomair,
  idempotent). Regels + labels: `api/_lib/checkin-portal.js`. Bij versturen een begeleidingssignaal
  (`hlms_signaal` bron `checkin`, soort `checkin_feedback`, bak hoofdmentor; contact ja = oranje, nps ≤6
  geel/≤3 rood, mentorscore ≤2 oranje, knelpunt volgende_stap geel) — een mentor leest die NIET (RLS).
  DOELGROEP-UITSLUITING (28 okt): onboarding loopt (aangemeld/bezig, niet klaar) · created_at/started_at ≤30 d ·
  `portal_gestart_op` ≤30 d (nieuwe onboarding ingevuld, eigen reden `onboarding_portal_recent`). BEWUST NIET
  completed_at: oude dossiers die met de hand afgerond worden krijgen de check-in wél.
  Automation "Ja, bel mij" → kaart voor Dave via `syncCheckinAutomationKaart` (sleutel
  `bron_ref.checkin_toewijzing_id`, unieke index in docs/sql-migrations/2026-10-27-studentencheck-in.sql),
  nooit voor is_test. Geen mail/WhatsApp naar studenten.
  CHECK-IN PER MAIL (28 okt): `api/cron/checkin-mails.js` (*/10, max 40 per loop, vanaf info@) — uitnodiging met
  code + knop naar /checkin, herinnering 5 en 10 dagen na de uitnodiging zolang niet verstuurd. Sloten: campagne LIVE
  (de Run van Maxim) · app_settings `checkin_mails.aan` (standaard UIT) · tekst goedgekeurd (recht
  `checkin.mails.goedkeuren` = super_admin) · logboek `checkin_mails` (uniek toewijzing+soort). Tab Studentencheck-in
  › Mails (`api/checkin-mails.js`; teksten via de gedeelde `views/mail-teksten-v2.js`, ook gebruikt door Onboarding ›
  Herinneringen). "Genegeerd" = niet verstuurd 14 dagen na `campagne.live_op` (los van de mails; het LMS-overzicht
  Betrokkenheid rekent hetzelfde). LIJN onboarding ↔ check-in: `lijn()` in checkin-beheer.js, `GET ?lijn=1`.
  Migratie docs/sql-migrations/2026-10-28-checkin-mails.sql.
  OPMAAK (29 okt, ontwerp Maxim): `api/_lib/checkin-mail-opmaak.js` (puur, e-mailveilig) bouwt de mail uit
  `[sleutel] tekst`-regels ([kop] [ondertitel] [tegel] titel | uitleg … [voet]; {{voornaam}} {{CODE}}). De hele tekst
  wordt goedgekeurd; een bewaarde tekst in de OUDE platte vorm telt niet meer (→ concept). Voorvertoning = POST
  {actie:'voorbeeld'} (dezelfde code als versturen), getoond als iframe in Studentencheck-in › Mails.
  UITBREIDING (29 okt, Maxim): nieuwe sleutels trade_stand · trades_vorige_maand · journal_gebruik · zekerheid
  (object, 5 trechterstappen 1–5) · grootste_knelpunt · gebruik (object vaak/soms/nooit; een_op_een enkel 1-op-1) ·
  gebruik_waarom_niet (enkel voor 'nooit', dan verplicht) · live_moment · sessie_ritme/feedback_concreet (1-op-1) ·
  vooruithelpen (max 2) · een_ding_veranderen (≤500) · feedbackpanel. Whitelist + verplicht in checkin-portal.js
  (objecten pas VOLLEDIG bij versturen); extra signaalredenen op dezelfde kaart. CSV: elke sleutel een kolom
  (`CSV_VRAGEN`, objecten per deel). De website (dfo-website lib/checkin-portal.ts) kent dezelfde waarden.
  INZICHTEN (29 okt): tab Studentencheck-in › Inzichten (`views/checkin-inzichten-v2.js`, `GET /api/checkin-beheer?inzichten=1`
  [&csv=1]) + machine-route voor het LMS `api/lms-checkin-inzichten.js` (x-dfo-secret; het LMS toont het ENKEL aan
  hoofdmentor/admin, open antwoorden staan er met naam). Eén rekenkern `api/_lib/checkin-inzichten.js`: enkel verstuurd,
  test enkel met test=1, filters traject/mentor('geen')/fase/trade_stand, <5 = "te weinig", zwakste trechterstap.
  CRM-SECTIE "Studentencheck-in" (MODS-item `checkin` in Leren & Events, GEEN rollen, permKey `checkin.view`;
  knoppen vragen `checkin.run`): `views/studentencheckin-v2.js` + `api/checkin-beheer.js` (rekenkern
  `api/_lib/checkin-beheer.js`). Campagnekaart (Voorbeeld als teststudent · Testtoewijzingen · Run · Pauzeren/
  Hervatten · opties payout/trustpilot/autopilot; na Run = nieuwe inhoudsversie), KPI-strip die filtert, tabel +
  detail + CSV, tabs Payouts en Per mentor. RUN: grijs zonder testinzending, bevestigen met "ACTIVEER", de server
  rekent de doelgroep ZELF (auth + einddatum ≥ vandaag + mentorship/membership; uit: CRM-onboarding aangemeld/bezig
  of ≤30 d gestart via crm_onboarding_id én klant-e-mail; testaccounts uit `testaccounts()` / env
  CHECKIN_TESTACCOUNTS) en roept `hlms_checkin_run` (lock, idempotent). Rechten: role_permissions admin/manager
  (view) + admin (run); hoofdmentoren = wie `signals.hoofdmentor.receive` heeft (user_permissions, view).
- Annuleren + account verwijderen = ÉÉN flow (2026-11-02) — drie knoppen (CRM-detailscherm, LMS Hoofdmentor ›
  Onboarding, LMS-dossier) → één kern `api/_lib/onboarding-annuleren.js`. Eén annulering per STUDENT:
  `eerdereAnnuleringenVanStudent` zoekt op steps.lms_student_id, steps.lms_toegang.student_id én de onboarding
  (dfo_lms_student_id/bubble) — dossier na onboarding (of omgekeerd) = al geannuleerd, niets opnieuw (omgekeerd gaat
  alleen de open onboarding mee dicht). Ook onboarding-records dragen nu steps.lms_student_id + niveau.
  `lms_markering`: ontbrekende migratie / onbekende student = ok:false met reden, NOOIT ok/overgeslagen (bug 26 okt–2 nov).
  "Account ook verwijderen" standaard aan, pas NA een geslaagde annulering, nooit bij incasso; al geannuleerd →
  meteen verwijderen (`onboarding-cancel` `actie:'account_verwijderen'`). Het verwijderen doet ALTIJD het LMS
  (`verwijderStudent`, machine-ingang /api/admin/studenten/<id>/verwijderen/, `api/_lib/lms-account-verwijderen.js`).
  Daarna `api/_lib/lms-student-ontkoppelen.js`: onboardings die naar een BEWUST verwijderde student wijzen
  (geen hlms_student-rij + auditrij hlms_student_verwijderd) → dfo_lms_student_id NULL + provision_error; ook in de
  nachtelijke spiegel-sync en bij "Koppeling opnieuw controleren"; nooit op een mislukte lezing.
  Machine-route `api/lms-geannuleerde-studenten.js` (GET lijst voor "Alle geannuleerden verwijderen" + backfill;
  POST {actie:'verwijderd'} na een verwijdering in het LMS).
- Bellen vanuit het LMS-bord (2026-12-22, Maxim) — knop "Bellen" naast het nummer in het dossierpaneel van
  LMS › Administratie (en een belicoon op de kaart) opent het CRM-venster `/bel` (rewrite → `modules/bel/index.html`,
  COOP `unsafe-none` op die route zodat het LMS-venster de band houdt; een regel NA de algemene headerregel).
  Het LMS geeft ALLEEN `?dossier=<uuid>&t=<sleutel>`; het nummer staat nooit in de URL. `/api/lms-bel-context`
  (CRM-login + softphonerecht zoals voys-sip-config) vraagt het LMS (`hlms_admin_bel_context_crm`, service role) of
  de ingelogde e-mail administratie/hoofdmentor/admin is en geeft naam + nummer (LMS-student, anders onboarding,
  anders customers.phone) + CRM-klant (`zoekKlant`). Bellen = de gewone softphone (klx-softphone.js: zelfde
  Voys-lijnen en lijnkeuze per land) met source `lms.administratie` → call_log.customer_id = die klant (dus ook de
  belpoging-koppeling zoals altijd) + `meta.lms_dossier_id`. `/api/softphone-call-log` zet daarna via
  `api/_lib/lms-gesprek.js` → `hlms_admin_gesprek_crm` één notitie op de dossiertijdlijn ("Gebeld door Seppe, duur
  02:14"; idempotent op call_log-id; geen fase/check). Niet opgenomen → het LMS STELT "Gebeld, geen gehoor" voor,
  nooit automatisch. Automatisch bellen enkel bij een verse sleutel (<15 min, niet gebruikt): herlaad belt niet.
  Het venster blijft open en wordt hergebruikt (postMessage `dfo-lms-bel` ↔ `dfo-crm-bel-ontvangen` /
  `dfo-crm-gesprek`, origins in `modules/bel/bel-kern.js`); loopt er een gesprek, dan belt een volgende klik niet.
  `/bel?test=1` = proefgesprek (eigen nummer typen, `meta.test`, NOOIT naar het LMS). Geen mail/WhatsApp.
  LMS-migratie dfo-lms-prototype supabase/hlms_admin_bellen.sql (4 functies, geen tabel).
- E-handtekening (2026-11-09, fase 1) — eigen DocuSign-vervanger: teamleden tekenen PDF's. MODS-item "E-handtekening"
  (Operatie, GEEN rollen, permKey `esign.view`; knoppen `esign.send`) = `views/esign-v2.js` (overzicht, opnieuw versturen,
  intrekken, downloads, audit-tijdlijn). Rechten ALLEEN super_admin (geen role_permissions; anderen per persoon via
  user_permissions). Losse pagina's: `/modules/esign/editor.html` (envelope + velden plaatsen, pdf.js 4.10.38 van jsdelivr)
  en `/teken` (rewrite → `/modules/esign/teken.html`, publiek, token in de #-hash, Referrer-Policy no-referrer).
  Tabellen `esign_envelopes/_documenten/_ontvangers/_velden/_events` (RLS + REVOKE, service role only); `esign_events`
  is ALLEEN TOEVOEGEN (trigger weigert UPDATE/DELETE/TRUNCATE). Ontvanger `soort` intern|extern (extern = naam+e-mail
  zonder profiel: DB staat het toe, API weigert het in fase 1). Velden = FRACTIES van de getoonde pagina (linksboven 0,0);
  `modules/esign/esign-coords.js` (gedeeld browser + server, incl. /Rotate) rekent om naar PDF-punten. Token 32 bytes,
  in de DB alleen SHA-256, 14 dagen geldig; opnieuw versturen = nieuw token (oude vervalt). Afronden (`rondAf` in
  `api/_lib/esign-server.js`): atomaire claim `afronden_gestart_op` → pdf-lib inbranden + certificaatpagina
  (`api/_lib/esign-pdf.js`) → SHA-256 → bucket `e-handtekening` (privé) → mail met bijlage aan alle partijen (sendMail,
  info@). Endpoints `api/esign.js` (CRM) + `api/esign-teken.js` (publiek, rate limit open 30/min, teken 10/10 min).
  Env optioneel `ESIGN_BASIS_URL` (links in de mail; anders preview-URL of crm.deforexopleiding.nl). Migraties
  docs/sql-migrations/2026-11-09-e-handtekening-fase1-tabellen.sql + -bucket.sql.
- Trustpilot-reviews "Kerst 2026" (2026-11-16) — het LMS (dfo-lms) toont studenten een wegklikbare pop-up + banner
  (pas na de voorwaarden én de verplichte check-in); data in het LMS: `hlms_trustpilot_campagne` (slug
  `trustpilot-kerst-2026`, concept = enkel `test_emails`, live = doelgroep, venster start_op..einde_op) +
  `hlms_trustpilot_status` (nog_niet_gezien/later/niet_meer_tonen/geplaatst + trustpilot_naam; geplaatst en
  niet_meer_tonen = eindtoestand; schrijven enkel via `hlms_trustpilot_actie`). Migratie dfo-lms-prototype
  supabase/hlms_trustpilot.sql. CRM: MODS-item "Trustpilot-reviews" (Leren & Events, permKey `checkin.view`, geen
  tabs) = `views/trustpilot-v2.js` + `GET /api/trustpilot-reviews` [?csv=1] (rekenkern `api/_lib/trustpilot-overzicht.js`):
  tegels, te verloten = floor(geplaatst / per_aantal), "Kopieer namen voor de loting" (enkel geplaatst, geen test),
  CSV. Enige schrijfactie: testrij wissen (`checkin.run`, is_test in de WHERE). GEEN loting, mails of Trustpilot-API.
- /modules/open-acties.html — Centraal Open Acties-dashboard (F1) voor alle
  handmatige verificaties. Gescheiden van Takenbeheer (taken.html / kanban).
  Toont 2 task-categorieën uit `pending_actions`:
  * `arrangement` — alle TL_* action_types uit D1 (TL_INVOICE_UPDATE_DUE,
    TL_INVOICE_SPLIT, TL_SUBSCRIPTION_PAUSE, TL_SUBSCRIPTION_STOP,
    TL_INVOICE_WRITEOFF)
  * `verify_payment` — MANUAL_VERIFY_PAYMENT (klant claimt al betaald,
    aangemaakt vanuit WhatsApp-inbox via tasks-create-verify-payment).
    arrangement_id=NULL, dus mark-executed skipt de arrangement-cascade.
  Endpoints: tasks-list / tasks-create-verify-payment. RBAC: finance.tasks.view
  / finance.tasks.create met fallback naar finance.arrangements.view/propose.
  Zie docs/tasks-f1-foundation.md voor roadmap F2-F4.
- D-module (payment-arrangements) — DB-fundament + approval-queue + propose-wizard
  in /modules/finance.html (Wanbetalers-tab). Hoofdnav-badge op Admin-link toont
  PENDING-count; klik → /modules/admin.html#approval-queue. Zie
  docs/payment-arrangements-d1-foundation.md voor architectuur + roadmap (D2-D6).
- Joost (E1.0) — AI conversational agent voor Finance Inbox in **draft-mode**.
  Genereert suggesties voor antwoorden op klant-WhatsApp's; medewerker bepaalt
  of die 1-op-1 / aangepast / niet verstuurd worden. Tabellen `joost_config`
  (per-module persona + prompt + KB + model) en `joost_suggestions` (log +
  outcome). Endpoints: `joost-config-get` / `joost-config-upsert` /
  `joost-suggest` / `joost-mark-outcome`. RBAC: `finance.joost.use` (use) +
  `admin.joost_config` (config-write). Rate-limit 30s per conversation tegen
  burst-clicks. Inbox compose-panel met 3 acties (Plak / Plak en bewerk /
  Negeer); admin-UI in `/modules/admin.html` voor config. Vereist env-var
  `ANTHROPIC_API_KEY` (503 als ontbrekend). Zie docs/joost-e10-foundation.md
  voor architectuur + roadmap (E1.1 auto-suggest, E1.2 auto-task, E2 autonomous).
- Joost (E1.2) — Intent-to-task. Sluit loop tussen Joost-suggestie en
  operationele actie. Suggestion-card toont contextuele actie-knop bij 3
  intents (`verify_payment` -> verify-task in F1, `arrangement_request` ->
  arrangement-wizard pre-fill, `escalation_needed` -> escalation-flow); de
  andere 3 intents (`payment_promise`, `general_question`, `other`) blijven
  pure tekst-suggestie. Confidence-bands sturen visuele styling
  (high>=0.80 primary / medium 0.50-0.79 secondary / low<0.50 contextuele
  knop verborgen). Schema-uitbreiding op `joost_suggestions`:
  `linked_task_id` (FK pending_actions) + `linked_arrangement_id` (FK
  payment_arrangements) + 2 nieuwe statussen (USED_TASK_CREATED /
  USED_ARRANGEMENT_OPENED). Endpoint
  `/api/joost-create-task-from-suggestion` combineert task-aanmaak +
  mark-outcome atomair (best-effort rollback). Open Acties detail-modal
  toont dossier-link terug naar bron-conversatie via
  `payload.source='joost'` + `payload.joost_suggestion_id`. Zie
  docs/joost-e12-intent-to-task.md voor architectuur + roadmap E2
  (auto-execute).
- Joost (E1.1) — Auto-suggest bij inbound webhook. `inbox-webhook.js`
  triggert fire-and-forget `/api/joost-suggest` na elke nieuwe inbound
  text-message van een gekoppelde finance-klant. Filter-rules (7 checks):
  nieuwe insert, type=text, body>=5 chars + niet in TRIVIAL_REPLIES set,
  conversation gekoppeld, module=finance + `joost_config.is_enabled`,
  geen outbound binnen 60s (anti-loop). Auth via header
  `X-Internal-Token: <INTERNAL_API_TOKEN>`; `joost-suggest` skipt
  user-JWT + RBAC bij internal-call en zet `requested_by_user_id=NULL` +
  `auto_triggered=true`. Schema-uitbreiding: `joost_suggestions.auto_triggered`
  boolean default false. Frontend toont "auto-gesuggereerd" badge op
  recente PROPOSED-cards via `/api/joost-suggestions-recent`. Vereist
  env-vars `ANTHROPIC_API_KEY` + `INTERNAL_API_TOKEN`. Zie
  docs/joost-e11-and-f3-escalation.md voor flow + roadmap E2 (autonomy).
- Joost (E2) — Autonomy-foundation in 5 fases (E2.0 decision-engine logs /
  E2.1 reactive autonomy / E2.2 outbound scheduler / E2.3 negotiation +
  pauzeer-per-conv / E2.4 prompt-context). Schema-uitbreidingen: jsonb
  `autonomy_config` + `feature_flags` op `joost_config`, 3 nieuwe kolommen
  + 6 nieuwe statussen op `joost_suggestions` (incl. `SENT_AUTONOMOUSLY` +
  BLOCKED_*), nieuwe tabel `joost_conversation_state` (1 rij/conv met
  counters + topics + pauze-state). Decision engine `evaluateAutonomy()`
  is pure function in `api/joost-autonomy-evaluate.js` (8 checks in vaste
  volgorde: validatie / confidence / intent-mode / office-hours /
  rate-limit / paused / mandate / mode). Default feature-flag-state:
  alleen `e2_decision_engine_logs=true` (shadow-mode); rest UIT zodat
  Jeffrey per fase kan opbouwen. Endpoints: `joost-autonomy-evaluate` +
  `joost-autonomy-decisions-list` + `joost-send-autonomous` (E2.1) +
  `joost-outbound-send` + `joost-outbound-scheduler` (E2.2 cron, schedule
  `30 8,11,14,17 * * 1-5`) + `joost-conversation-state` (E2.3
  pauze/hervat). Admin-UI: Autonomy tab + Decision Log tab in Joost AI
  sectie. Inbox-UI: pauze-knop + "Joost actief" + "Autonoom gepauzeerd"
  badges. Open Acties krijgt renderers voor `MANUAL_PROPOSE_ARRANGEMENT`
  en `MANUAL_FOLLOWUP` + Joost-autonoom badges. Mandate-config: 5
  arrangement-types met `enabled` + caps; `abonnement_pauze` /
  `abonnement_stop` / `kwijtschelding` blijven default `enabled=false`
  (hard achter human-approval). Zie docs/joost-e2-autonomy-foundation.md
  voor architectuur + smoke-test scenarios + rollout-checklist.
  Extra feature-flag `e2_autonomous_intake` (default UIT) op finance-row:
  bij inbound op conversation zonder gekoppelde klant vraagt Joost
  zelfstandig om een e-mailadres en koppelt op unieke `customers.email`
  match. State-machine op nieuwe kolommen `joost_conversation_state.
  intake_status` (NULL / asked / matched / failed_no_match / failed_no_response)
  + `intake_asked_at`. Vaste teksten (geen LLM-call) voor ask/retry/
  matched/failed. Bij 0 of >1 match → MANUAL_FOLLOWUP-taak via
  `pending_actions`. Helpers in `api/_lib/email-extractor.js`; gate-check
  + flow-handler in `api/inbox-webhook.js`. Zie
  docs/joost-intake-and-wanbetalers-bulk-and-datum-headers.md.
- Incasso-opvolging (onboarding) — ÉÉN WAARHEID IN HET LMS (21 okt 2026):
  `zetNaarIncasso` / `activeerUitIncasso` (`api/_lib/onboarding-incasso.js`) leggen
  het EERST vast in het LMS via de RPC `hlms_incasso_vanuit_crm` (service_role):
  incasso-kaart + merkteken `incasso` in `hlms_student_start` + andere open kaarten
  dicht; terug = kaarten dicht + latere start + merkteken `herstart`. Mislukt het
  LMS, dan 502 en verandert er in het CRM niets (terug: startdatum wel, incasso
  blijft). Vóór de LMS-migratie (PGRST202) de oude directe kaart-insert. Zonder
  het merkteken zette een pauze/herstart de student stil terug in "Klaar voor
  onboarding" van zijn mentor. Zie docs/incasso-een-waarheid.md in dfo-lms-prototype.
- F3 escalation — `MANUAL_ESCALATION` action_type op `pending_actions`
  voor escalaties die geen TL-actie en geen verify-payment zijn (boos /
  juridisch / handover naar incasso). Endpoint
  `/api/tasks-create-escalation` (RBAC: `finance.tasks.create` met fallback
  `finance.joost.use`). Payload-shape: severity (low/medium/high, default
  medium) + reason (min 10 chars) + context_summary + source (joost/manual)
  + optionele `joost_suggestion_id` cross-link. Status start op PENDING
  (escalation IS de taak; geen approval). Outcome via
  `pending-actions-mark-executed`: `resolved` / `handed_over` / `ongoing`
  (laatste blijft PENDING + appendt progress_log). `arrangement_id=NULL`
  + `invoice_id=NULL` (klant-brede escalatie). Open Acties krijgt
  filter-pill **Escalaties**. Inbox heeft escalation quick-modal vanuit
  Joost-card (intent=escalation_needed) of conversation-header. Zie
  docs/joost-e11-and-f3-escalation.md voor payload + UX + roadmap F4
  (MANUAL_FOLLOWUP).
- Support (2026-09-22) — klant-support vanaf de website. Widget
  `/widget/support.js` (shadow DOM, één script-regel in Webflow) praat met
  publieke CORS-endpoints `support-widget-config` / `-start` / `-bericht` /
  `-poll` / `-verificatie-start` / `-verificatie-check`. Sessie = een token
  van 32 bytes in de header `X-Support-Token`; in de DB staat alleen de
  SHA-256. Persoonlijke gegevens pas na een mailcode (6 cijfers, 10 min, max
  5 pogingen). Bot "Sam" draait op een `joost_config`-rij met
  `module='support'`; het mandaat zit in `beslisAntwoord()` in
  `api/_lib/support-bot-core.js` (pure functie, spiegel van
  evaluateAutonomy). Live chat hangt aan `support_aanwezigheid` (hartslag,
  vervalt na 5 min) plus `app_settings.support_kantooruren` —
  `api/_lib/support-beschikbaarheid.js`, fail-CLOSED. CRM-kant is de v2-view
  `modules/klanten-v2/views/support-v2.js` (tabs Wachtrij / Mijn gesprekken /
  Alles / Afgehandeld). Tabellen `support_gesprekken` / `_berichten` /
  `_verificaties` / `_aanwezigheid` / `_acties`. LET OP: dit staat los van de
  bestaande `tickets`-tabel, die een INTERNE bug/feature-tracker is.
  Kennis uit `kennisbank_artikelen` met `agents @> ['support']`; onbeantwoorde
  vragen naar `kennisbank_unmatched` (`agent_key='support'`). Kantooruren,
  widgetteksten en de bot zijn in de module zelf in te stellen
  (tab Instellingen, recht `support.config`, endpoint
  `api/support-instellingen.js`) — `autonomy_config`, `feature_flags` en
  `model` bewust NIET, die blijven SQL. S2: achter
  `feature_flags.s2_acties_uitvoeren` (default UIT) voert
  `api/_lib/support-actie-uitvoeren.js` een goedgekeurde actie direct uit —
  maar alleen als het onderliggende systeem bevestigt; bij twijfel `mislukt`
  met uitleg. LET OP de grendel in `stuurLmsUitnodiging()`: die slaat stap 2
  over zodra `uitnodiging_verstuurd_op` gevuld is, dus juist het geval
  UITNODIGING_WACHTWOORD_NIET_GEZET kan het CRM NIET zelf herstellen; dat
  vraagt een force-optie aan LMS-kant.
  MAILKANT: `api/cron-support-mail.js` (*/5) koppelt de mailbox aan de module.
  Binnenkomend herkent 'ie `SUP-XXXXXX` in het onderwerp, knipt de citaatstaart
  eraf en zet de tekst als klantbericht terug in het gesprek — maar ALLEEN als
  het afzenderadres exact `support_gesprekken.email` is; dat is de enige
  toegangscontrole op die route en `geverifieerd` gaat er nooit van omhoog
  (een From is te vervalsen). Idempotent via `meta->bron_email_id` én
  `meta->bron_message_id` (zelfde mail in info@ + events@), met een partiële
  unieke index op allebei (migratie 2026-09-23-support-mail-ontdubbelen.sql,
  handmatig); een 23505 daarop = "al verwerkt", geen fout. Uitgaand
  bundelt 'ie antwoorden die binnen drie minuten op elkaar volgen tot één mail
  via `meta->mail_status` (niet_nodig / direct / wacht / versturen / gemaild /
  geen_adres / mislukt); de cron claimt met een voorwaardelijke update.
  WEG TERUG: `support-hervat-start` / `-check` (publiek, geen sessietoken)
  openen een gesprek op een ander apparaat. In de link uit onze mails staat
  ALLEEN het kenmerk (`?dfo-support=SUP-XXXXXX`) — nooit een token, want dat
  lekt via Referer, logs en geschiedenis. De sleutel is de mailcode. `-start`
  geeft ALTIJD hetzelfde antwoord (orakel-probleem op het kenmerk), `-check`
  zegt bij onbekend kenmerk hetzelfde als bij foute code. Bij succes ROTEERT
  `sessie_token_hash`: één sleutel per gesprek, dus de oude browser krijgt 401
  op de poll en ruimt zichzelf op. Hier gaat `geverifieerd` WEL omhoog (code
  uit de mailbox = bewijs), anders dan bij een binnenkomende mail.
  GEEN LOCKOUT in `-check`: nooit `verificatie_geblokkeerd`, nooit 423; elke
  poging verbruikt de code (eerst claimen, dan vergelijken). De blokkade in
  `support-verificatie-check` blijft WEL, want daar is het sessietoken nodig;
  hier alleen het kenmerk, dat geen geheim is. Niet gelijktrekken.
  `gesprekUitToken` geeft `{ gesprek, leesfout }`; `weigerSessie()` maakt van
  een leesfout een 503 en van een onbekend token een 401 met
  `code: 'SESSIE_ONGELDIG'`. De widget ruimt ALLEEN op bij 401 + die code
  (`tokenOngeldig()`), nooit bij 503/netwerkfout/kale 401.
  De codelimiet in `support-verificatie-start` is nu 3 per UUR (was levenslang
  3 per gesprek — dat zette terugkerende studenten permanent op slot).
  Widget bewaart een sessie 30 dagen (was 1). Env: `SUPPORT_SITE_URL`
  (optioneel, default https://www.deforexopleiding.nl).
  WIDGET V2 (2026-09-24): het skelet staat er één keer; renders werken
  alleen bij wat veranderde (NOOIT meer het hele venster via innerHTML —
  dat vervangt het tekstveld tijdens typen en speelt animaties opnieuw af).
  Invoervelden ≥16px (iOS-zoom). Publieke hooks: `window.DFOSupport.open()`,
  `<a href="#support">`, `[data-dfo-support-open]`, `[data-dfo-support-kaart]`.
  Aanwezigheid: `support_gesprekken.klant_gezien_op` (migratie
  2026-09-24-support-klant-gezien.sql, niet blokkerend) — gezet door
  `support-poll` zolang het venster open is (`dicht=1` telt niet);
  `bezoekerKijktMee()` in support-antwoord.js (40 s) bepaalt of er ook
  gemaild wordt. Widgettests draaien in jsdom (devDependency) via
  tests/support-widget-harness.js.
  Zie docs/support-module-plan.md §7c, §7d en §7e.
- Commissie-cockpit (2026-10-22) — Mentoren → tab **Commissies** (eerste tab,
  `views/commissies-v2.js`) + "Mijn verdiensten" → tab **Sales**. Eén call
  `GET /api/commissie-overzicht` (per mentor `computeBonusOverview`, dezelfde
  bron als mentorzicht en payout-rapport). HANDMATIGE TOEWIJZING: tabel
  `mentor_sale_attributions` (1 actieve per deal) + per mentor een parent in
  `mentor_ledger_entries` met `event_id` NULL, `attribution_id`, key
  `attr:<id>:<uid>`. Endpoints `commissie-offertes-zoek` / `-toewijzing-preview`
  / `-opslaan` / `-annuleren` (recht `mentor.ledger.write`), logica in
  `api/_lib/commissie-core.js`. REGEL in de vrijgave-engine: een toegewezen sale
  telt ALLEEN facturen van zijn eigen deal (`invoices.deal_id` of
  `tl_subscription_id` van de subs van die deal); een event-bonus telt facturen
  van actief toegewezen deals NIET mee in de klantbrede som
  (`api/_lib/commissie-toewijzing.js`). Fail-soft zonder migratie
  `2026-10-22-mentor-sale-attributions.sql`. Forward-only: annuleren laat
  vrijgegeven/uitbetaald staan; al uitbetaald → melding
  `finance.mentor_commissie_clawback`.
  REGELS MAXIM (3 nov 2026): enkel een BETAALDE factuur geeft commissie vrij, zonder uitzondering; te veel
  vrijgegeven wordt verrekend (niets meer vrij tot de betalingen het inhalen, niemand betaalt terug).
  TRAJECTEN (`mentor_cash_trajects`): GEEN datumvrijval meer. `releaseCashTrajectTerms` schrijft zelf niets en
  draait enkel de factuurmotor voor omgezette trajecten (status 'omgezet', `api/_lib/cash-traject-omzetten.js`:
  parent `cashtraject:<id>:sale:<uid>` per aanwezige mentor, oude termijnregels = children). Overzicht/rapport:
  oude termijnregels IN een rapport tellen als al vergoed (verrekening via `maakVerrekenaar`), regels in GEEN
  rapport gaan niet alsnog naar een rapport en worden niet aan een payout gekoppeld. Rapportstand vs
  werkelijkheid: `api/_lib/commissie-uitbetaald.js` (goedgekeurd t/m app_settings
  `mentor_rapporten_werkelijk_uitbetaald_tot`, standaard 2026-09-01 = werkelijk uitbetaald).
  `mark_payout_paid` faalt met bonus_drift op elk rapport (telt de rapportmaand, rapport koppelt M-1).
  SOORT ABONNEMENT (PR 2): `subscriptions.soort` (origineel/aanpassing[+aanpassing_type uitstel|lager_bedrag|regeling]/
  incasso_regeling/nieuwe_offerte) + `sale_deal_id`, `api/_lib/subscription-soort.js`. Verplicht in
  sales-subscription-create (400 SOORT_VERPLICHT), wijzigen via `api/subscription-soort.js` (ook met facturen).
  Sale-regel (`maakSaleScope`/`factuurVanSale`) telt NOOIT meer klantbreed: alleen facturen van de eigen sale;
  losse facturen (geen deal/abonnement) enkel bij de ENIGE commissie-sale (`commissieSalesVan`) zonder nieuwe
  offerte. Zonder soort: oude regel, anders enige commissie-sale (overgang). Migratie 2026-11-03-subscriptions-soort.sql.
  INCASSOSTATUS (PR 3): één status per klant — actief / bij_incasso / incasso_regeling / afgesloten (betaald|oninbaar)
  in `mentor_commissie_incasso` (actieve rij deal_id NULL = huidig, gesloten rijen = historiek), `api/_lib/klant-incassostatus.js`
  + `api/klant-incassostatus.js` (lezen finance.dunning.view, wijzigen finance.incasso.manage). bij_incasso: commissie
  STAAT STIL vanaf sinds; regeling/betaald: echte betalingen tellen weer (ook tijdens de stilstand); oninbaar: niets vanaf
  incasso_sinds. `incassoVoor` geeft enkel stoppende rijen. Signalen (dossier/pipeline/onboarding) = voorstellen. Klanten-v2:
  tab Incassostatus + filter/badge in de lijst (`/api/customers?incasso=`); mentor ziet `status_label` (geen vrije tekst).
  INCASSO-TERMIJNFACTUREN (PR 4): klant bij_incasso/incasso_regeling of factuur van een `soort='incasso_regeling'`-abonnement
  → `api/_lib/incasso-termijnfacturen.js` sluit ze uit van dunning-engine (auto-instroom `kiesAutoInstroom` + aanmaanruns
  `fetchOpenInvoices`), cron-dunning-bulk-send (skip_reason incasso_termijnfactuur), incasso-auto (geen bureaudossier) en
  TL-autosend (sales-subscription-create: `invoice_generation: book`). Maandlijst: Wanbetalers › Incasso-abonnementen
  (`views/incasso-maandlijst-v2.js`, `GET /api/incasso-maandlijst`, rekenkern `api/_lib/incasso-maandlijst.js`); "Betaling
  ontvangen" = /api/finance-invoice-register-payment. Betaalhook in register-payment-internal = de factuurmotor
  (releaseProportionalForPaidAmount), niet meer releaseProportionalForPayment.
  CONTROLESCHERM (PR 5): Mentoren › Commissies › weergave "Controle" (`GET /api/commissie-controle`, mentor.admin.view,
  rekenkern `api/_lib/commissie-controle.js`, ALLEEN LEZEN). Per sale: betaald, zou moeten zijn (= factuurmotor),
  rapportkant (computeBonusOverview: rapport / in definitief rapport / werkelijk uitbetaald), grootboek, verschil +
  afwijkingen (te veel, achter, geen commissie, soort ontbreekt, niet gekoppeld, factuur te veel betaald, traject niet
  omgezet, status loopt achter, vrijgegeven in geen rapport). Lijst 3 nov: docs/commissie/2026-11-03-afwijkingen.md.
- Incasso-overzicht (2026-11-03) — getoond in het LMS (Administratie › Incasso + cijfers op Weekmeeting), het CRM is
  de enige bron: machine-route `api/lms-incasso.js` (x-dfo-secret; GET overzicht, POST actie met `actor` {email, naam,
  rollen} uit hlms_rol). ÉÉN STATUS: de #1957-status (mentor_commissie_incasso); tabel `incasso_trajecten` bewaart enkel
  voorstel/selectie/afvinklijst/bureau/overgedragen bedrag/volgende check/logboek. FASE = afleiding (`faseVan` in
  `api/_lib/incasso-traject.js`): geen traject + spoor = Nog te bepalen · traject + actief = Mag naar incasso
  (aanmaningen LOPEN DOOR) · bij_incasso zonder dossier_verstuurd = Doorgezet (aanmaningen STIL via #1958 + ook de
  no-reply-herinneringen) · bij_incasso + dossier_verstuurd = Bij incasso (check om de 14 d) · incasso_regeling = Regeling
  (maandlijst #1958) · traject dicht/afgesloten = Afgesloten (betaald · oninbaar · teruggekomen · niet naar incasso).
  Vervangt de regel van 9 okt "incasso legt de aanmaanmotor niet stil". Rechten (`RECHTEN`): voorstel = admin/
  administratie/hoofdmentor; doorzetten/kies_fase/niet_naar_incasso = admin/hoofdmentor; afvinken/gecheckt/regeling/
  afsluiten = admin/administratie. Minderjarig (customers.date_of_birth of LMS-vlag) → 422. Openstaand = getekende offertes
  incl. BTW (computeDealTotals) − betaaldBedrag TL (geen creditnota/concept) − GHL (`api/_lib/ghl-betalingen.js`, scope
  payments/transactions.readonly; null = niet gelezen). Bestaande klanten: NIETS automatisch; ze staan in Nog te bepalen
  tot Maxim kiest. Onboarding op incasso (zetNaarIncasso) = voorstel (`stelVoorVanuitOnboarding`); terug actief vóór
  doorzetten sluit het voorstel. Teamleader nooit, geen mail/brief. Migratie docs/sql-migrations/2026-11-03-incasso-trajecten.sql.
  STATUS CORRIGEREN (13 nov 2026): actie `corrigeer` (recht `corrigeren` = admin/administratie/hoofdmentor) zet een
  verkeerde klik terug: doelfase + reden (≥5) verplicht. Niets gewist: zetStatus houdt de historiek, logboekregel
  "Status gecorrigeerd: X → Y. reden", afvinklijst volgt (Bij incasso = dossier_verstuurd gezet; terug naar Doorgezet/Mag
  naar incasso = dat vinkje weg). Terug naar bij_incasso = sinds incasso_sinds (de tussenstap was een vergissing). Een
  (te vroeg) gesloten traject wordt heropend, nooit een tweede gemaakt. Pipeline volgt zoals kies_fase.
  MAAK KLAAR VOOR INCASSO (22 dec 2026, Maxim): knop in het LMS (ENKEL admin, recht `klaarmaken`), regels puur in
  `api/_lib/incasso-klaarmaken.js`, IO in `-server.js`, Teamleader in `-tl.js`. Acties op `api/lms-incasso.js`: `klaar_plan`
  (alleen lezen: bedragen, blokkades, waarschuwingen, herroeping ≤14 d na tekenen) → `klaar_stap` abonnementen → crediteren →
  factuur (vaste volgorde, fase doorgezet verplicht, herhalen tot `nog` 0, hervatbaar; claim `checklist.restfactuur_claim` =
  nooit twee facturen). De factuur is ALTIJD een concept: boeken doet een mens. `klaar_dossier` = één PDF (overzicht +
  LMS-gebruik, factuur, offerte, brieven; `incasso-dossier-bureau.js`), signed URL 10 min, nooit verstuurd. De vinkjes bureau/
  abonnement/facturen/restfactuur worden AFGELEID (`stappenStand` → `stappen` per rij); enkel dossier_verstuurd klikt een mens.
  Een abonnement `soort='incasso_regeling'` wordt NOOIT gestopt en is geen fout; rijen in fase regeling dragen `regeling`
  (termijnen, ontvangen, achterstand, verschil met de vordering) → LMS-tab Regelingen incasso.
- Brieven van het bord ↔ Wanbetalers › Brieven (16 nov 2026, Maxim) — het CRM maakt de brieven (dunning_briefs,
  `generatePreBriefForCustomer`) en is de ENIGE bron voor "verstuurd". Brief 1 = tussenbrief (incasso_tussen_*), brief 2 =
  pre-incassobrief (incasso_pre_*). Koppeling = `dunning_briefs.lms_dossier_id` + `lms_brief_nr` (migratie
  docs/sql-migrations/2026-11-17-dunning-briefs-lms-koppeling.sql, gedraaid 17 nov). Enige schrijver naar het LMS =
  `api/_lib/brieven-lms.js` via de LMS-functie `hlms_admin_brief_crm` (service role, idempotent): bij aanmaken (hook in de
  generator: klant met precies één open betalingsdossier → automatisch, enkel brieven vanaf AUTOKOPPEL_VANAF 2026-11-16),
  bij mark-post / bulk-mark-sent / mail en bij verwijderen; elk uur verzoening `api/cron/brieven-lms-spiegel.js` (:20,
  ?dry=1). Seppe klikt "Brief N mag weg" op het bord → machine-route `api/lms-brieven.js` (x-dfo-secret; actie 'maak' met
  actor, rollen admin/administratie/hoofdmentor; validate-first via `magBriefMaken`; GET ?pdf= = signed URL 5 min). Het
  LMS-vinkje Verstuurd weigert een CRM-brief. "Open in CRM Brieven" = ?v2preview=wanbetalers&v2tab=Brieven&brzoek=<naam>.
  Oudere pre-brieven (aug/sep) worden NOOIT omgezet. Geen mail/WA/post naar de student vanuit deze stappen.
  TERUG OP NIET VERSTUURD (16 dec 2026): knop "↩ Terug" bij een verstuurde brief in Wanbetalers › Brieven →
  `api/dunning-brief-terug.js` (finance.incasso.manage, bevestiging): sent_at/sent_via/sent_by_user_id leeg,
  voorwaardelijk op de gelezen sent_at (409 GEWIJZIGD), vorige stand in dunning_log `brief_terug_niet_verstuurd`;
  de spiegel zet het LMS terug op Te versturen. Een gemailde brief blijft gemaild (enkel de stand). Geen TL/mail/post.
  LIJST SNEL (16 dec 2026): dunning-briefs-list-all maakt de PDF-links in één batch (`api/_lib/brief-pdf-links.js`).
- Regeling van het bord (24 nov 2026, Maxim) — "Regeling afgesproken" op het LMS-administratiebord = afgewerkt.
  Het LMS-venster vraagt per open factuur (uit `api/lms-regeling.js`, machine-route x-dfo-secret, alleen lezen)
  betalen-tegen-datum / gekrediteerd / verschoven + optioneel een herstart + notitie; de LMS-functie
  `hlms_admin_regeling_afspreken` sluit het betaaldossier (uitkomst regeling) en met een herstart ook de open
  opstartkaart (via Klaar voor opstart). Het CRM is de bron voor "betaald": `api/cron/regeling-lms-controle.js`
  (06:25 UTC, ?dry=1; regels `api/_lib/regeling-controle.js` puur, IO `api/_lib/regeling-lms.js`) zet een
  gebroken regeling (beloofde dag voorbij en open, of een nieuwe factuur vervallen) terug op het bord via
  `hlms_admin_regeling_controle` (service role). Klant van een student = `api/_lib/lms-klant-zoek.js` (gedeeld
  met de brieven). Geen mail/WA/TL. Migratie dfo-lms-prototype supabase/hlms_admin_regeling.sql (gedraaid 16 dec).
- REKENREGEL MENTORCOMMISSIE (9 nov 2026, Maxim) — één berekening voor rapport, grootboek, mentorzicht en
  controlescherm: `api/_lib/commissie-rekenregel.js` (puur). Elke betaalde factuur van de sale (per betaling met datum:
  payments, anders paid_date) = commissie × betaald / basis, nooit meer dan commissie − max(bevroren rapporten, oud
  grootboek in afgesloten maanden). Aanbetaling, losse factuur, verschillende abonnementsbedragen, de 13e factuur:
  elk voor haar eigen bedrag. Gecrediteerd telt nooit. Verwacht = open facturen + geplande termijnen vanaf deze maand
  (gedekt per maand). AFGESLOTEN MAANDEN (rapport goedgekeurd/uitbetaald, maakAfsluiting) blijven EXACT: de oude
  termijnberekening in computeBonusOverview leeft nog ENKEL voor termijnen in afgesloten maanden (`bevroren: true`);
  een betaling in een afgesloten maand die in geen rapport zat = status 'afgesloten', 0 — GEEN inhaal, geen
  correctievoorstellen (knop weg), ook niet in het nadeel van het bedrijf. Voorschot = oude trajectregels in rapporten
  die aan geen bevroren factuur toegerekend zijn → eerst verrekend. FACTUURMOTOR `releaseProportionalForPaidAmount`
  rekent niet zelf: computeBonusOverview per mentor → `vrijgave_stukken` → `teSchrijvenStukken` (sleutel
  `<parent>:stuk:<factuur>:<datum>:<centen>`; oude vrijgaven in OPEN maanden eerst verrekend; idempotent). GAT
  GEDICHT: de motor draaide nooit voor facturen die in Teamleader betaald worden (BV Ky, Richiano, Rasmussen) →
  cron-finance-sync draait hem nu voor klanten met een gewijzigde betaalstand (`upsertInvoiceFromTl` →
  `betaling_gewijzigd`) + dagelijks vangnet `api/cron-commissie-vrijgave.js` (05:40 UTC, `?dry_run=1`,
  `api/_lib/commissie-vrijgave-run.js`). Ook bonus-release-sync (beide modi) en historical-event-commit gebruiken deze
  motor; de oude 1/N-termijnmotor schrijft niets meer. Toewijzing-preview `termijnSchema` = dezelfde regel. Controle:
  zou moeten zijn = rapport; grootboek OPEN maanden vs stukken (te veel/achter); `bevroren_verschil` apart;
  `vergelijking_open` = voor/na per open maand (totalen + per sale). Tests: tests/commissie-rekenregel.test.js +
  tests/commissie-rekenregel-8-klanten.test.js (echte stand 9 nov, tests/fixtures/commissie-8-klanten.json).
- Lijst crediteren (30 dec 2026, Jeffrey) — Wanbetalers › Crediteren › "Lijst crediteren" (`modules/shared/finance-crediteerlijst.js`):
  CSV `factuurnummer,reden_code,reden,open_incl_btw` → preview (`lijst` op nummer, exact, nooit gokken) → droogloop (kijkt live in
  Teamleader) → batch per klik (eerst 1, dan max 10) → verslag-CSV; lijst opnieuw laden geeft het verslag terug. `crediteer-ronde-execute`
  is in zijn geheel ALLEEN super_admin. Elke credit_only-run gaat via `api/_lib/crediteer-veilig.js`: vooraf en na een fout kijken in
  `/creditNotes.list` (nooit blind opnieuw; niet zeker = 'onzeker' en stoppen), deels betaald/deels gecrediteerd en incasso vallen af (uitzondering, eenmalig Q4 2026: `INCASSO_UITZONDERING`, 40 vaste nummers, alleen met vinkje + INCASSO typen, gelogd per factuur; na de ronde leegmaken)
  (leesfout = geen ronde), creditnotadatum = vandaag (andere dag dan de controle → 409), één live run tegelijk (app_settings
  `crediteer_ronde_slot`). De reden per creditnota staat in audit_log `invoice.credit` (credit_notes heeft er nog geen kolom voor; plan
  voor januari). Live aan/uit = app_settings `crediteer_ronde_dry_run`. De oude uuid-scope-lader in finance-crediteer.js is niet meer bereikbaar.
- Cashbetaling (6 nov 2026, Maxim) — knop "Cashbetaling registreren" op een open factuur (klantdossier ›
  Facturen › factuurdetail + finance-detail-v2). De factuur blijft staan en wordt NOOIT gecrediteerd. Kern
  `api/_lib/cash-betaling.js` → `POST /api/finance-invoice-register-cash` (recht finance.invoice.payment.register):
  invoer (bedrag ≤ open, deelbetaling mag; datum niet in de toekomst; ontvangen_door + notitie ≥5 verplicht) →
  tabel actief? (anders 503 CASH_NIET_ACTIEF, niets naar TL) → geen concept/gecrediteerd → dubbel binnen 10 min =
  409 MOGELIJK_DUBBEL tenzij bevestig_dubbel → GEWONE betaalflow `registerPaymentInternal` met payments.payment_method
  'cash' + TL `payment_method_id` (`tlPaymentMethodId`; app_settings `teamleader_cash_payment_method_id` of TL
  paymentMethods.list naam cash/contant/kas). Geen cash-methode in TL → betaling WEL naar TL, methode niet, luide
  waarschuwing + audit. Commissie = de factuurmotor in die flow, geen apart pad. Rij in `cash_ontvangsten`
  (bewijsnummer KAS-JJJJ-NNNN, ontvangen_door, notitie, payment_id ON DELETE SET NULL = teruggedraaid) + audit
  `finance_invoice.register_cash`. Ontvangstbewijs-PDF `GET /api/finance-cash-ontvangstbewijs?id=` (pdfkit, ZONDER
  de interne notitie); NIETS wordt verstuurd. Betalingen + methode per factuur: `GET /api/finance-invoice-payments`;
  label-kern `api/_lib/betaalmethode.js` (ook maandlijst incasso-abonnementen en controlescherm). Migratie
  docs/sql-migrations/2026-11-06-cash-ontvangsten.sql (BLOKKEREND voor de knop, de rest werkt zonder).
- Sales-bonussen (tabel `bonuses`, 6 nov 2026, regels Maxim) — NIET de mentorcommissie.
  REGELING (ongewijzigd, `api/_lib/sales-bonus-regels.js`): pct uit `sales_bonus_configs` (leeg → 3%)
  over het regelbedrag EXCL. btw van het eerste abonnement met 1 termijn (aanbetaling of eenmalige
  betaling) als dat ≥ threshold (leeg → € 1.000); één bonus per deal.
  VASTGELEGD (beslissing Maxim 9 nov 2026, NIET meer ter discussie): "Dave krijgt bonus op aanbetalingen en
  grote facturen" = UITSLUITEND dit eerste abonnement met één termijn (aanbetaling of eenmalige betaling) vanaf
  € 1.000, 3% excl. btw, één bonus per deal. GEEN bonus op grote termijnfacturen of andere facturen; geen
  nieuwe drempel of extra bonusregel toevoegen.
  NOG OPEN (huidige werking blijft tot Maxim beslist, niet wijzigen): (a) abonnement zonder offerte → geen
  automatische bonus, enkel handmatig toekennen; (b) betaalde reserveringsfee van de eigen offerte telt mee als
  betaling; (c) deelbetaling telt naar verhouding (Andy De Landtsheer: 46,27 + 30,00). AANMAKEN (`sales-subscription-create`,
  `magAutomatischeBonus`): NOOIT voor wie het abonnement aanmaakt — ontvanger = deals.sales_user_id van de
  OFFERTE; geen bonus zonder offerte (standalone/ghost-deal), bij aanpassing/regeling/incasso, bij een
  abonnement dat aan een andere sale hangt of als de offerte al abonnementen had (vervanging). Response
  `bonus_skip` = reden. MEETELLEN (`api/_lib/sales-bonus-stand.js`, alleen lezen): verdiend = min(bonus,
  pct × betaald excl. btw / 100) per sale, in volgorde verdeeld over de bonussen van die sale (bonus op de
  offerte eerst, dan ghost-bonussen op startdatum). Factuur ↔ sale = de regels van de mentorcommissie
  (koppeling, deal_id, abonnement/soort, ghost, enige sale) + facturen met deal_id op een ANDER klantrecord;
  gearchiveerde getekende offertes blijven de sale; gecrediteerd/concept/incasso-stilstand/facturen van
  vóór de deal (−3 d) tellen nooit; de betaalde reserveringsfee van de eigen offerte telt WEL (deel van de
  prijs). Gebruikt door Finance-dashboard (`mentorBonusPending` = sales-bonus verdiend open — legacy-naam),
  sales-dashboard (`my_bonus_verdiend_open` / `_nog_te_verdienen`), sales-rapporten en Sales › Bonussen.
  CONTROLE: Sales › Bonussen (super_admin/admin, `api/sales-bonus-overview.js`) — per bonus ontvanger,
  klant, deal, abonnementstatus, betaald, verdiend, voorstel houden/ongeldig/aanpassen + reden + signalen.
  Beslissen + handmatig toekennen (ontvanger + reden + basis of "telt volledig"): `api/sales-bonus-beslissing.js`,
  gelogd in agent_audit_log (`sales.bonus.beslissing` / `sales.bonus.toekennen`), teruggelezen door de kern.
  NIETS automatisch voiden/herberekenen; geen migratie.
- /modules/shared/agent-shared.js — cross-modulaire functies 
  (showToast, esc, formatMd, relTime, showReport, approval-helpers,
   getAvatarUrl, renderUserSection, initAuth)
- /modules/shared/agent-shared.css — gedeelde styling
- /modules/shared/supabase-client.js — browser Supabase client +
  window.AuthShared (getSession, getUser, getProfile, signOut,
  requireAuth, getAccessToken)

Auth-pagina's (pre-login, laden agent-shared.js NIET):
- /login.html — Login (wachtwoord + magic link)
- /reset-password.html — Wachtwoord instellen
- /auth-callback.html — Magic link exchange
- /api/config.js — publieke Supabase keys voor browser

## Database schema waarheid
KRITIEK: db-migrate.js kan VEROUDERD zijn. Lees autoritatieve 
sync-bestanden voor werkelijke kolomnamen.

Werkelijke kolomnamen email_messages (bron: sync-emails.js):
- id = uuid (NIET bigint)
- date_received (NIET received_at)
- snippet (NIET body_snippet)
- category_confidence (NIET confidence)
- category_reason (NIET ai_source)
- from_address, from_name (correct)
- mailbox, imap_uid, subject, category (correct)
- body_text, body_html, body_fetched_at, body_truncated, 
  body_fetch_error (Fase 4)

Werkelijke kolomnamen agent_approval_queue:
- action (NIET action_type)
- payload jsonb (geen aparte title/preview_data kolommen)
- approved_by, approved_at, rejected_at, reject_reason
- meeting_id (uuid)
- created_at, expires_at

Werkelijke kolomnamen agent_audit_log:
- action (NIET action_type)
- payload + result jsonb
- status (text, NIET success boolean)
- approval_id (uuid FK)
- triggered_by

Werkelijke kolomnamen profiles (auth — aangemaakt 14 mei 2026):
- id uuid REFERENCES auth.users(id) PRIMARY KEY
- email text UNIQUE NOT NULL
- full_name text
- role text CHECK (super_admin/admin/manager/sales/mentor/administratie/viewer)
- manager_id uuid REFERENCES profiles(id) (FK voor hiërarchie)
- is_active boolean DEFAULT true
- team_member_id uuid REFERENCES team_members
- avatar_url text
- created_at, updated_at, last_login_at timestamptz
- created_by uuid REFERENCES auth.users

Werkelijke kolomnamen dunning_pipeline_stages (migratie 034):
- id uuid PK
- slug text UNIQUE (seed: nieuw / aangemaand / in_gesprek / regeling /
  brief_verstuurd / incasso / afschrijven / opgelost — 8 fases)
- label text, sort_order int, color text
- is_active boolean DEFAULT true
- is_terminal boolean DEFAULT false (opgelost + afschrijven = true)
- created_at timestamptz

Werkelijke kolomnamen dunning_pipeline_customers (migratie 034):
- id uuid PK
- customer_id uuid UNIQUE (1 rij per klant)
- stage_slug text NOT NULL DEFAULT 'nieuw'
- stage_changed_at timestamptz, stage_changed_by text
- last_activity_at timestamptz NOT NULL DEFAULT now()
- created_at, updated_at timestamptz
- idx op stage_slug

Werkelijke kolomnamen dunning_pipeline_log (migratie 034):
- id uuid PK
- customer_id uuid NOT NULL
- entry_type text CHECK IN (note / auto_event / stage_change / appointment)
- body text, meta jsonb
- created_by text, created_at timestamptz
- idx op (customer_id, created_at desc)

Werkelijke kolomnamen dunning_pipeline_appointments (migratie 034):
- id uuid PK
- customer_id uuid NOT NULL
- title text NOT NULL, due_at timestamptz NOT NULL
- status text CHECK IN (open / done / missed) DEFAULT 'open'
- note text, created_by text
- completed_at timestamptz
- idx op (status, due_at) en op customer_id

Werkelijke kolomnamen dunning_bulk_jobs / _recipients (migratie 031):
- Bulk-aanmaan wachtrij. jobs = 1 rij per bulk-batch met status en
  approval-state; recipients = N rijen per job met per-klant status
  + wamid + retry-count. Verstuurd door cron-dunning-bulk-send
  (batches van 10 per 3 min, idempotent atomic claim
  `.eq('id',rid).eq('status','pending')`).

Werkelijke kolomnamen dunning_templates:
- kind text CHECK IN (email / whatsapp / brief) (migratie 032 splitste
  van whatsapp-only naar 3-way; migratie 033 seedt de default
  brief-template die door de PDF-generator wordt gebruikt).

Werkelijke kolomnamen deals — nieuwe kolom (migratie 035):
- subscription_marked_done boolean NOT NULL DEFAULT false
  → handmatig-afvink voor "✓ Abbo al ingevoerd" op offerte-detail/lijst
  wanneer het abo via TL-import binnenkwam en aan een andere deal hangt.
  has_subscription = deal-match OR klant-match OR marked_done.

Werkelijke kolomnamen deals — quotation_customer_note (migratie 2026-09-21):
- quotation_customer_note text NULL (max 1000 char via API-whitelist)
  → **KLANT-ZICHTBAAR**. Vrije tekst die sales in de sales-wizard invult
  (stap 4 "Betalingsvoorwaarden") en die op de Teamleader-offerte-PDF
  verschijnt als tweede blok "Afspraken:\n<tekst>" onder de bestaande
  betaalregeling-samenvatting. Route: buildPaymentSummaryText →
  quotationBody.text → /quotations.create. NOOIT hergebruiken als
  intern notitieveld — voor interne notities een aparte kolom maken.
  Alleen invulbaar bij aanmaken: api/sales-deal-update.js weigert
  wijzigingen met 403 (`QUOTATION_CUSTOMER_NOTE_LOCKED`) zodra
  tl_quotation_id gezet is, zodat DB en reeds-verzonden PDF niet uit
  sync raken.

Werkelijke kolomnamen whatsapp_conversations:
- status text CHECK IN (open / closed / archived)
  UI ↔ on-wire mapping: 'open'↔'open' (actief); 'afgehandeld'↔'closed'
  (tijdelijk weg; komt terug bij inbound); 'gearchiveerd'↔'archived'
  (definitief weg; komt NIET terug bij inbound — inbox-webhook
  respecteert dit via een status-check op de bestaande rij).

app_settings keys (nieuw sinds pipeline):
- 'dunning_cooldown_days' → jsonb `{days: int}`, default 7. Bepaalt
  minimale wachttijd tussen 2 aanmaan-runs voor dezelfde klant.
- 'dunning_pipeline_auto' → jsonb met 4 booleans (
  `on_overdue_to_nieuw`, `on_bulk_sent_to_aangemaand`,
  `on_inbound_to_in_gesprek`, `on_paid_to_opgelost`). Alle default
  true; ontbrekende/false leest als true (fail-safe). Auto-triggers
  in de pipeline draaien fail-soft: engine-fout blokkeert nooit de
  onderliggende actie (bulk-send, inbound-webhook, betaal-registratie).

Werkelijke kolomnamen team_members:
- id uuid
- name text
- role text
- type text (medewerker / mentor / etc)
- email text
- avatar_emoji, avatar_color text
- is_active boolean
- created_at timestamptz

## Werkwijze
1. ALTIJD eerst plan voor non-triviale taken (3+ stappen of nieuwe 
   architectuur). Plan rapporteren, wachten op groen licht, dan pas 
   bouwen.
2. Eén logische commit per task. Geen mix van features.
3. Commit messages: type prefix (feat:, fix:, refactor:, docs:)
4. Push naar main (--no-verify om husky-hooks te skippen indien nodig)
5. Test-instructies geven NA elke push, in stappenformaat
6. Bij twijfel: stop en vraag, niet blind doorgaan

## Cross-tool werkwijze (chat ↔ Claude Code ↔ Claude in Chrome)

Bij elke taak waar tools nodig zijn, voorziet de chat-Claude (Anthropic 
web interface) Jeffrey direct van kant-en-klare prompts. Geen 
uitzonderingen, geen excuses. Jeffrey hoeft nooit "maak een prompt" 
te vragen — die zit altijd al in het antwoord verwerkt.

Tool-verdeling:
- Chat-Claude (web/app): regie, planning, review, prompts schrijven, 
  lessons learned bewaken, sparren over aanpak
- Claude Code (terminal): file lezen/schrijven, git, commits, lokale 
  scripts, package installs
- Claude in Chrome (extensie): browser-acties — Supabase dashboard, 
  Vercel dashboard, frontend live testen, screenshots maken, DevTools 
  inspectie

Wanneer welke prompt:
- Code aanraken, commit, push → Claude Code prompt
- Browser interactie, dashboard check, live test → Claude in Chrome prompt
- Allebei nodig → twee prompts in volgorde (eerst Code, dan Chrome 
  voor validatie)

Format prompts:
- Altijd in een ```...``` code block
- Begin met context (1-3 zinnen wat de taak is)
- Daarna stappen
- Eindigen met "wat NIET doen" + "wanneer stoppen"
- Bij Claude Code: anti-patterns + push-discipline expliciet
- Bij Claude in Chrome: "geen wijzigingen, alleen rapporteren" tenzij 
  expliciet anders

Als chat-Claude per ongeluk een antwoord geeft zonder prompt waar er 
een hoort: Jeffrey herinnert hem, en chat-Claude voegt de prompt direct 
toe aan het bericht. Dat is een fout, niet een normaal patroon.

## VERPLICHTE COMMIT-WORKFLOW

Een commit zonder bewezen push is GEEN voltooide taak.

Bij elke logische taak:
1. Maak commit met logische message
2. Run: git push origin main
3. Plak de letterlijke output van git push in het rapport
   (bv. "63f03e4..907a8f1 main -> main")
4. Wacht 30 sec voor Vercel auto-deploy
5. Bij kritieke wijzigingen: verifieer met curl/HTTP dat
   live URL bijgewerkt is
6. PAS DAN melden "klaar"

Bij conflicten of "rejected" errors: STOP, geen --force,
rapporteer en wacht op instructie.

ANTI-PATTERN: rapporteren "Commit X geslaagd" zonder push-output.
Dit veroorzaakte op 13-14 mei 2026 meerdere testcycli omdat commits
nooit gepusht waren (vergaderruimte fixes 907a8f1 en auth foundation).

## Code-stijl
- Nederlandse strings in UI, Engelse code/comments
- Async/await > callbacks of .then-chains
- Try/catch per loop-iteratie (geen silent failures)
- Awaited inserts (geen fire-and-forget met .catch)
- Bij UUID kolommen: NULL als sentinel, geen 0 of "0"
- Bij Supabase queries: ALTIJD letterlijke kolomnamen verifiëren
- Geen JSON.stringify(JSON.stringify()) in HTML-attributen
- React-style state: vermijd; gebruik plain JS objecten

## Lessons Learned
Bij sessie-start lees AUDIT-VOLLEDIG.md. Voorkomt herhaling van 
deze fouten:

1. Fire-and-forget .catch() patroon werkt niet (lazy thenable). 
   Gebruik const {error} = await pattern.
2. HTML-parser breekt op JSON.stringify(JSON.stringify(o)) in 
   attributen — gebruik integer indices.
3. Loops over arrays: try/catch per item, nooit early-return op 
   één faal-item.
4. UUID cursor mismatches in backfill-jobs: gebruik status-flags 
   als impliciete cursor in plaats van last_processed_id.
5. Vercel functions hard timeout: 60s. Lange runs: checkpoint 
   mechanisme.
6. React re-render bij disabled→enabled buttons: ref kan stale 
   worden. Bij browser-tests: refresh after form_input.
7. Schema-conflict bij migraties: db-migrate.js soms verouderd, 
   sync-bestanden zijn autoritatief.
8. Bij grote refactoring: oude kolomnamen kunnen in parallelle 
   bestanden blijven hangen. Periodieke grep helpt.
9. Bij storage-keuzes: Pro plan geeft 8GB headroom voor 1-2 jaar 
   groei zonder zorgen.
10. Push verifiëren NOOIT overslaan. Claude Code rapporteert
    soms "commit X gemaakt" terwijl push niet is gebeurd.
    Dit kostte op 13-14 mei meerdere testcycli. Push-output
    letterlijk plakken is verplicht.
11. Auth-pagina's (pre-auth) laden NIET agent-shared.js.
    Bij kopiëren van sidebar-templates: verwijder
    onerror="handleLogoError()" — functie bestaat alleen in
    agent-shared.js dat hier niet beschikbaar is.
12. Sensitive env vars in Vercel zijn niet meer leesbaar na
    opslaan. Voor setup-secrets (zoals SEED_SECRET): Sensitive
    UIT houden, of waarde direct in 1Password bewaren. Voor
    productie-keys (service_role, API keys): wel Sensitive.
13. WhatsApp Coexistence werkt NIET voor EU-nummers (NL +31,
    BE +32). Bij Follow-up Module: Dave handmatig vanaf eigen
    telefoon, geen Business API + telefoon-coexistence.
14. Auth foundation soft launch principe: bouw login + admin
    panel WITHOUT verplichte auth op bestaande modules.
    Pas in Fase D voorzichtig RLS toepassen, gefaseerd over
    3 sub-sprints om data-zichtbaarheid niet te breken.

## Geheugen-bestanden
- AUDIT-VOLLEDIG.md: Lessons Learned + architectuur-historie
- TODO-VOLLEDIG.md: parkeer-lijst features + bugs + roadmap
- CLAUDE.md (dit bestand): permanente instructies

## Claude Code instructies
1. Lees AUDIT-VOLLEDIG.md aan start sessie voor Lessons Learned
2. Verifieer werkelijk database-schema voor je queries schrijft 
   (information_schema query of read sync-bestanden)
3. Bij bug-fix: check TODO-VOLLEDIG.md of het bekend probleem is
4. Verification before done: test mentaal voor je commit
5. Self-improvement loop: na correcties, update AUDIT-VOLLEDIG.md 
   met geleerde les
6. Bij context-window risico: stop op natuurlijk punt, geef status 
   zodat volgende sessie kan doorgaan
7. Subagent strategie: voor grote refactoring overweeg splitsing 
   in losse sessies (Plan → Code → Test)
8. Demand elegance: bij non-triviale changes vraag jezelf "is er 
   een elegantere oplossing?". Niet over-engineeren voor simpele 
   fixes.
9. Pause-momenten respecteren bij grote batches
10. Soft-launch principe bij auth: bouw login + admin foundation
    voor je RLS toepast op bestaande tabellen.
11. Bij MCP/external API integraties: eerst onderzoek wat
    technisch kan (web search, documentatie lezen) VOOR plan
    schrijven. Voorkomt plannen voor onhaalbare features.

## Cron jobs
Lopend op Vercel:
- /api/sync-emails (*/5 min) — live mail sync
- /api/backfill-emails (*/5 min) — metadata backfill
- /api/backfill-bodies (*/5 min) — body content backfill
- /api/agent-expire-approvals (0 * * * *) — verloop approvals
- /api/standup-weekly (maandag 08:00) — wekelijkse standup
- /api/cron-arrangements-breach-check (0 6 * * *) — D5 dagelijkse breach-detection
  voor ACTIEF payment_arrangements (UITSTEL/SPLITSING/ABONNEMENT_PAUZE → NAGEKOMEN/VERBROKEN).
  Zie docs/cleanup-batch-d5-uuid-modal-voorstel.md.
- /api/cron-dunning-bulk-send (*/3 * * * *) — verstuurt goedgekeurde
  bulk-aanmaningen uit `dunning_bulk_recipients`. Batches van 10 per run,
  idempotent atomic claim (`.eq('id',rid).eq('status','pending')`), per-recipient
  try/catch zodat één fout de rest van de batch niet blokkeert. Sinds #672
  logt elke succesvolle send ook naar `dunning_engine` zodat de cooldown-teller
  klopt en de pipeline-triggers vuren.
- /api/cron-support-mail (*/5 * * * *) — mailkant van de supportmodule:
  mailantwoorden terug in het gesprek + gebundelde antwoordmails. Zie de
  Support-sectie hierboven.
- /api/cron-support-opvolging (*/15 * * * *) — wachtrij-herinneringen, stille
  gesprekken afhandelen, dode aanwezigheid opruimen.
- /api/cron-afspraak-reminders (*/3) + /api/cron-reminder-alarm (*/15, watchdog)
  + /api/cron-reminder-alarm-digest (0 6 * * * UTC ≈ 08:00 NL) — afspraak-
  bevestiging/reminders. Sinds 2026-09-24: bevestiging per kanaal max 7
  pogingen met backoff → `bevestiging_gaveup_at`; permanente bounce of
  domein-typefout → `lead_email_undeliverable_at` (géén mail meer voor die
  afspraak, adres wordt NOOIT automatisch aangepast). Mislukte sends komen
  alleen nog in de dagelijkse digest; het real-time alarm meldt alleen
  stilgevallen cron / onverklaard niet-verstuurde reminders (max 1×/uur).
  NIET terugzetten naar een alarm per mislukte poging (gaf 95 mails/dag).
- AANMAANMOTOR 10 dec 2026 (Maxim): WhatsApp-parameters komen uit de MAPPING van de goedgekeurde
  Meta-template (`whatsapp_meta_templates.meta_param_mapping`, `api/_lib/dunning-meta-params.js`), NIET uit de
  bewerkbare CRM-body (die drift gaf twee keer weken #132000). Aantal ≠ Meta-tekst → niets naar Meta
  (`whatsapp_failed_param_mismatch`). Betaallink niet op te halen → failed (retry), nooit een lege parameter.
  Faalt de WhatsApp van een ronde, dan gaat de e-mail van die ronde toch (`restVanRonde`); later nooit dubbel
  (`isAlVerstuurd` per run+stap). Spreiding: max per uurlijkse tick (`app_settings.dunning_max_sends_per_tick`,
  standaard 15 WA / 30 mail) + rem na een Meta-429 (`api/_lib/dunning-tick-spreiding.js`).
  Bewaking: `/api/cron-dunning-gezondheid` (50 7,13 * * * UTC) mailt enkel bij een probleem (uren niets
  verstuurd terwijl er werk klaarstaat, herhaalde template-fout, 429's, runs op "mens nodig"); grenzen in
  `app_settings.dunning_gezondheid`.
  429 (11 dec 2026): 360dialog weigert met "Too many requests for one number" als het KLANTNUMMER te snel
  verstuurt (gemeten: ~4 s tussen sends → het 3e krijgt 429). `maakWaRem` (dunning-tick-spreiding.js) zet ≥10 s
  tussen twee WhatsApps (`dunning_max_sends_per_tick.wa_pauze_sec`), bij een 429 30 s wachten + één herkansing +
  pauze ×2. Blijft het 429 → event `whatsapp_rate_limited`: run ongemoeid, telt NIET als poging (motor en duwtje).
  Motor-cron nu abortMs 240 s / maxDuration 300. Spoor per tick: `engine_spreiding` in dunning_log.
- VRIENDELIJK DUWTJE (10 dec 2026): `/api/cron-dunning-duwtje` (10,40 7-18 * * * UTC) — 7 dagen na de
  factuurdatum een WhatsApp (`betaalherinnering_vriendelijk_v1`, klantnummer) als de factuur open en NOG NIET
  vervallen is. Max 1 per factuur (`dunning_duwtjes`, PK invoice_id, claim-dan-verstuur). Nooit bij lopende/
  gepauzeerde aanmaanrun, betaalafspraak, LMS-stilte (on hold), incasso, Iris-belofte, open actie, Joost-pauze op
  het gesprek, test/gearchiveerd, gecrediteerd/betaald, of als de klant al een vervallen factuur heeft; per klant
  max 1 WhatsApp per dag over alle stromen. Regels `api/_lib/dunning-duwtje.js`, IO `-server.js` (dient de template
  zelf in bij 360dialog als `indienen`, verstuurt enkel bij `aan` + APPROVED + kantooruren). Elke ronde laat de
  lijst achter in dunning_log (`duwtje_ronde`, run_id NULL) = dry-run. Telt mee in de dagcap van de motor.
  Migratie docs/sql-migrations/2026-12-10-dunning-duwtje.sql (blokkerend voor verzenden).
- /api/cron-dunning-engine (0 * * * *) — automatische aanmaan-engine.
  Selecteert wanbetalers per workflow-stap, respecteert
  `app_settings.dunning_cooldown_days` (default 7), skipt klanten met een
  actieve payment_arrangement, en kan pipeline-fase-triggers vuren
  (`on_overdue_to_nieuw`, `on_bulk_sent_to_aangemaand`) — allemaal fail-soft.

## TeamLeader (TL) — Backend-only integratie

KRITIEK voor agent-adviezen: Jeffrey klikt NIET in de TeamLeader Focus UI. De TL UI
is alleen voor read-only inspectie door een externe boekhouder (Rogier). Alle
mutaties die in TL terechtkomen worden gestart vanuit ons eigen systeem en
gesynchroniseerd via de TL API.

### Mutatie-routes (klant-mutaties die in TL eindigen):

| Mutatie-type | UI-laag (eigen systeem) | TL-sync mechanisme |
|---|---|---|
| Offerte create/edit/delete | Sales-module (sales.html / sales-wizard.html / offerte-detail.html) | quotations.create + quotations.delete via TL OAuth |
| Factuur create / book / send | Sales-module (sales.html > klant-detail > Finance-tab) | invoices.* endpoints in api/finance-* (validate-first, TL blocking) |
| Factuur crediteren | Sales-module > klant-detail | invoices.credit via TL OAuth |
| Abonnement create/pause/stop | Sales-module (subscription-wizard.html) | subscriptions.* via TL OAuth |
| Bank-balans / reconciliatie | Finance > Bank-module (finance.html > view-bank/view-camtbank) | camt-statements upload + matching (geen TL-sync) |
| Klant-data (NAW/email) | Sales-module > Klanten / klanten.html | contacts.update via TL OAuth |

### Read-only sync (TL → ons systeem):

- TL OAuth blijft draaien voor inbound data-sync (factuur/klant/abonnement updates
  die buitenom toch in TL belanden, bv. handmatige factuur door externe boekhouder).
- `teamleader_webhook` + `teamleader_webhook_events` voor change-notificaties.
- Periodieke poll-crons als webhook gemist wordt.

### NIET DOEN (voor agents):
- NOOIT adviseren om in TL UI te klikken (geen "ga naar focus.teamleader.eu en doe X").
- NOOIT TL als single source of truth voor data die ook in ons systeem leeft;
  ons systeem leidt, TL volgt via sync.
- "TL Betalingsregeling product registreren" was eerder in de D-roadmap opgenomen
  als prerequisite voor D2.1 — dat is **OBSOLETE**: payment_arrangements worden
  uitgevoerd via TL_INVOICE_UPDATE_DUE / TL_INVOICE_SPLIT / TL_SUBSCRIPTION_PAUSE
  endpoints, geen apart "Betalingsregeling"-product in TL nodig.
- Bank-saldo NIET uit TL halen — gebruik Finance > Bank-module (camt-statements
  + bank_accounts tabel + matching pipeline). TL `/financialAccounts.*` is
  defensief en optioneel (zie `api/_lib/bank-balance.js`).

## Bekende externe systemen
- TeamLeader Focus — CRM + facturatie + abonnementen, **backend-only via OAuth**
  (zie sectie hierboven). UI niet door Jeffrey gebruikt; alleen Rogier read-only.
- Mollie API — voor betalingen (Aron's payment tools wachten hierop, niet geïntegreerd)
- Bubble — het OUDE LMS. Sinds 9 okt 2026 (beslissing Maxim) staat er GEEN Bubble-code meer in het
  CRM: geen provisioning, geen schrijfacties, geen leesroutes. Het LMS (dfo-lms, `hlms_*`, via
  `api/_lib/dfo-lms-db.js`) is de bron voor studenten, mentoren en sessies. Mentor → LMS via
  `team_members.email` ↔ `hlms_personeel.email`; studenten op `hlms_student.mentor_id`.
  Studentsleutel (`student_id` in de API) = `hlms_student.bubble_user_id` als die er is, anders
  `hlms_student.id` (zie `api/_lib/mentorStudents.js`) — de kolommen `bubble_user_id` /
  `bubble_student_id` blijven bestaan als historische DB-sleutel, niets gedropt. Coaching vóór
  1 okt 2026: alleen LMS-deel + opgeslagen uitbetalingen (`payout-generate-core` rekent die maanden
  niet opnieuw). `tests/geen-bubble.test.js` bewaakt dat er geen Bubble-aanroep terugkomt.
- e-boekhouden — boekhouding (Rogier extern; eigen bank-balans endpoint
  `api/finance-bank-balance.js` blijft default-source voor backward-compat)
- GoHighLevel — marketing automation + Lisa AI agent (geïntegreerd via
  `api/lisa-*` + `api/follow-up-ghl-*`)
- Discord — community (niet geïntegreerd)
- Trustpilot — reviews (4.8, 85+ reviews, niet geïntegreerd)

## Lessons Learned — 19 mei 2026 sessie

### SQL & Database
- Voor toekomstige migraties: ALTIJD eerst Claude in Chrome pre-flight schema-check voordat we ALTER/INSERT/UPDATE schrijven. Schema-aannames (naam vs full_name, warmte vs warmte_score) hebben meerdere uren werk gekost.
- PostgREST alias-syntax in supabase-js: gebruik `alias:column` ipv SQL `column AS alias`. SQL-style is foutgevoelig (typo "full_nameASnaam" zonder spaties veroorzaakt runtime error).
- CHECK constraints na rename-operaties: code wijzigingen die nieuwe enum-values introduceren MOETEN gepaard gaan met ALTER constraint EERST, anders falen alle inserts stilletjes.
- **Supabase SQL-editor knipt input op statement-grenzen** (elk statement draait in een eigen transactie). Migraties die daar gedraaid worden mogen daarom GEEN `CREATE TEMP TABLE ... ON COMMIT DROP` gebruiken (de tabel is weg vóór het volgende statement 'em nodig heeft) en GEEN meerdere `DO $$ ... $$;` blocks waarbij het ene block state uit een ander verwacht. Alles wat pre/post-vergelijking nodig heeft: één enkel `DO`-block met de PRE-state in een lokale `jsonb`/variabele. Alles zonder pre/post: losse `UPDATE` / `SELECT` / `ALTER TABLE` statements zonder wrapper. De eerste versie van 2026-07-17-joost-intent-namen-consolideren.sql draaide gedeeltelijk en overschreef productieconfig (escalation_needed disabled → draft, general_question verloor confidence_threshold 0.75). Zie [docs/sql-migrations/archived/](docs/sql-migrations/archived/) voor het afgevoerde bestand met de waarschuwing bovenaan.
- **Kolom-migraties zijn BLOKKEREND als de code de kolom bij naam noemt.** Zodra een INSERT/UPDATE de nieuwe kolom expliciet in het column-list zet (ook al is 'ie nullable), faalt de HELE query met `column "x" does not exist` totdat de migratie is gedraaid. "Nullable dus optioneel voor bestaande rijen" geldt WEL voor rijen die er al waren, NIET voor nieuwe writes die de kolom noemen. Regels voor PR's die een kolom toevoegen én ernaar schrijven:
  1. In de PR-body prominent (bovenaan of in een "⚠ Migratie blokkerend"-blok) vermelden dat de migratie VÓÓR of DIRECT NA de merge moet draaien.
  2. Expliciet noemen wat er stukgaat als 'ie uitblijft (bv. "elke nieuwe Joost-suggestie faalt met column-error → Joost werkt niet meer").
  3. NIET claimen "code werkt ook zonder migratie" tenzij de code de kolom conditioneel meestuurt (via een aparte code-path die de kolom weglaat vóór migratie-run).
  Fouten uit de praktijk: #789 (`proposal_termijnen/uitstel_dagen/termijn_bedrag_eur` op joost_suggestions) en #801 (`promised_date_raw/promised_date_hint`). Beide inserts noemen de kolommen bij naam; zonder migratie was Joost stuk geweest.

### Vercel Functions debugging
- ALTIJD console.error in fail-branches van API-handlers. `errors++` counter zonder console.error maakt debugging onmogelijk (3,5 uur stilstand niet zichtbaar in Vercel logs zonder error-text).
- Function-level summary-logs zoals `[handler] done: { errors: 395 }` zijn nutteloos zonder individuele error-text — laat altijd minstens de eerste 3 errors per invocation door.

### Frontend rendering
- Voor date-vergelijking in UI: gebruik NOOIT `toISOString().split('T')[0]` voor day-matching. UTC-conversie veroorzaakt off-by-one bij timezone-grens. Gebruik `getFullYear/Month/Date` van Date-objecten in lokale tijd.
- Position:fixed dropdowns vereisen handmatige positioning via getBoundingClientRect + scroll-listener om te sluiten bij scroll.

### GHL integratie
- Custom Conversation Provider config zit op agency-niveau. Location-admin (onze toegang) kan webhook-URLs niet beheren. Voor outbound message visibility: poll-cron uitbreiden via API is praktischer dan workflow-trigger zoeken.
- conversations.readonly scope is vereist voor /conversations/search endpoint. /conversations/message.readonly geeft alleen losse messages.

### Werkstroom
- Drie-rol-pattern (chat-Claude regie / Claude Code filesystem / Claude in Chrome browser) werkt goed voor complexe productie-wijzigingen.
- Voor destructive SQL (DELETE/ALTER): Claude in Chrome bereidt voor, Jeffrey klikt Run. Pattern succesvol in 4 SQL-incidenten deze sessie.
- Mini-fix commits direct na grote commit zijn beter dan grote commit later corrigeren — toont bug-fix transparant in git-history.

## Lessons Learned — 20 mei 2026 sessie

### Diagnose & debugging
- Stop-and-diagnose spaart uren: bij "no_show wordt onverwacht gezet" waren er 4 mogelijke paden
  (poll-cron mapGhlStatus, no-show-detect cron PAD A, PAD B, outcomes endpoint). Eerst alle paden
  lezen met grep vóór je iets wijzigt — voorkwam 3 verkeerde fixes.
- Partial unique index kan GEEN ON CONFLICT arbiter zijn in PostgREST/supabase-js.
  Oplossing: 2-step SELECT → UPDATE/INSERT pattern (zie follow-up-ghl-appointment-poll.js commit 4ed1331).

### API & sync
- Validate-first > try-then-recover voor sync-kritieke flows: bij GHL/DB sync moet externe API-call
  ALTIJD blocking-first zijn. Als GHL faalt → 422 teruggeven, geen DB-mutaties. Undo na gedeeltelijke
  schrijf is complex en foutgevoelig.
- Duplicate helper-functies vermijden: mapGhlError() staat nu in zowel follow-up-outcomes.js als
  follow-up-verplaats-call.js. Refactor naar api/_lib/ghl-error.js staat in TODO.
- Disabled crons: bestand bewaren (niet deleten), entry verwijderen uit vercel.json. Bestand blijft
  bereikbaar via HTTP (auth-gate beschermt), maar wordt niet meer automatisch getriggerd.

### Werkstroom & tooling
- Cursor git diff UI rendert soms niet. Workaround: `git diff file > /tmp/d.txt && cat /tmp/d.txt`.
  Pas toepassen als diff in chat niet zichtbaar is. Niet standaard gebruiken (trager).
- Productie-testing vereist data-prep voorzichtigheid: geen outcomes registreren op toekomstige
  scheduled calls van echte leads. Gebruik leads die al test-rommel hebben of prep test-data via
  SQL eerst.

## Sessie 3 juni 2026 — Sales-redesign + TL-integratie + Finance prep

### Wat is gebouwd vandaag
- PR #79 sales-redesign LIVE (commit ef773ee): Dashboard / Klanten / Offertes /
  Abonnementen / Retentie / Aanbod / Rapporten + klant-detail 6 sub-tabs + Wizards +
  Onboarding eigen module
- PR #80 TL-integratie LIVE (commit 8b6c6f2): retentie-fix + TL-sync delete/cancel +
  TL-import (bulk import endpoint + admin UI) + MRR-overzicht
- Direct-op-main updates: filter defaults / retentie per klant / MRR bug-fix /
  entity-filter / periode-filter / inkomende omzet KPI / admin import-link

### Architectuur patronen (geleerd in deze sessie)
- Sales = modules/sales.html met 7 tabs (geen sub-modules)
- Klant-detail = modules/klanten.html?id=X&tab=Y met 6 sub-tabs
- Tabel-patroon: status-strip kolom 4px links + caret-expand + 3-dots met
  position:fixed + getBoundingClientRect + flip-up + close-on-scroll
- Filter pills bovenaan tabs met meest-gebruikte status als default
  (bv. Abonnementen → Actief)
- KPI-strip met 4 cells (grid template repeat(4, 1fr))
- Status-conditionele acties per row (Bevestigd→Omzetten, Verzonden→Opnieuw, etc)

### TL API findings
- quotations.delete BESTAAT (gebruikt door offerte-delete TL-sync)
- subscriptions.deactivate met {id} — geen .delete
- subscriptions.list returnt grouped_lines LEEG → call subscriptions.info per sub
  voor line_items
- tax_id zit in li.tax.id met type='taxRate' (NIET li.tax_rate.id of li.tax_rate_id)
- Rate-limit: 100 req/min → throttle 200ms + 429 exp-backoff
- Ghost-deals voor TL-imports (source='tl_import') om NOT NULL deal_id constraint te
  omzeilen, uitgefilterd in Offertes-tab

### Vercel context
- 60s function timeout = max ~80 subs per TL-import run (3 calls/sub × throttle)
- Geen aparte staging Supabase — preview frontend schrijft naar productie DB

### Conventies bevestigd
- TL-sync TL-first met rollback bij fout + force-option voor lokale override
- Audit log per actie (subscription_audit_log etc)
- Imports idempotent (skip_existing op TL-ID match)
- super_admin gate via verifyAdmin() + profile.role==='super_admin'
- MRR formule: amount_per_termijn ÷ billing_cycle_in_months
  (per_month/1, per_quarter/3, per_year/12)

### Bekende risico's vandaag ontdekt
- Activity-feed dashboard is afgeleid van stats (geen events-endpoint)
- Sub-subtitle "vanuit #OFF-XX" niet beschikbaar voor TL-imports
- Wizard-subs zetten billing_cycle niet → behandeld als per_month
- MRR-trend telt subs op start/eind-window (indicatief, niet 100% historisch correct)
- Retentie "Verlopen"-pill toont alle historische cases zonder tijdsvenster
  (kan later begrensd)

## WhatsApp template-variabelen (C4 — 9 juni 2026)

Sinds C4 ondersteunen WhatsApp-templates **named placeholders** (`{{klant.naam}}`,
`{{factuur.bedrag_open}}`, `{{bedrijf.naam}}`, …). Volledige documentatie:
[`docs/whatsapp-templates-c4-named-variables.md`](docs/whatsapp-templates-c4-named-variables.md).

### Architectuur in één alinea
- Registry + parsers + resolvers in `api/_lib/template-variables.js` (`AVAILABLE_VARIABLES`).
- Bij submit (`api/admin-meta-templates-submit.js`) worden named keys vertaald naar
  positioneel (`{{1}}`, `{{2}}`, …) en bewaard in
  `whatsapp_meta_templates.meta_param_mapping` (jsonb).
- Bij send (`api/inbox-send-template.js`) wordt de mapping toegepast: customer +
  invoice + open-invoices opgezocht, waarden geresolved, Meta-components gebouwd.
- Backward-compat: legacy positionele templates blijven werken (mapping = NULL).

### Vereiste env-vars voor `bedrijf.*`
Voeg toe in Vercel (alle environments, NIET sensitive):
```
COMPANY_NAME=De Forex Opleiding NL B.V.
COMPANY_ADDRESS=<adres + postcode + plaats>
COMPANY_KVK=<8-cijferig>
COMPANY_BTW=NL<9-cijferig>B01
COMPANY_PHONE=+31<rest>
COMPANY_EMAIL=info@deforexopleiding.nl
```
`COMPANY_NAME` heeft fallback; rest resolved naar lege string als ontbrekend.

### TL-factuurlink
`factuur.betaal_link` gebruikt `api/_lib/teamleader-invoice-link.js` — real-time
TL-fetch met 24u lazy cache in `invoices.payment_url` + `payment_url_fetched_at`.
Geen nieuwe env-vars: gebruikt bestaande `TEAMLEADER_*` OAuth.

### Lesson learned 15
Named-placeholders patroon werkt: editor blijft simpel (gewoon `{{categorie.veld}}`
typen), submit-conversie is transparent en send-time resolution is automatisch.
Belangrijk pattern hierbij: **mixed templates weigeren** (named én positioneel in
één body) — dat is ambigu voor mapping-bouw. Admin-editor checkt
`isMixedTemplateBody()` client-side; server-side niet expliciet maar
`buildPositionalMapping()` mapt alleen named en laat positionele staan, dus
resultaat zou inconsistent zijn → houd de check client-side hard.

## Lessons Learned — C4.5 TL payment-link + inbox (9 juni 2026)

Volledige documentatie: [`docs/finance-c45-tl-payment-link.md`](docs/finance-c45-tl-payment-link.md).

### Lesson learned 16 — Lazy-fetch + cache TTL voor externe API-resources
Voor externe resources die langzaam veranderen (TL payment_url, invoice-link, etc.):
sla het resultaat op in de row zelf met een `*_fetched_at`-kolom en hang een
**env-gedreven TTL** ervoor (`FINANCE_PAYMENT_LINK_CACHE_TTL_DAYS`, default 7). Cache
wordt automatisch warm bij eerste use; `?force=true` of `{ force: true }` als bypass.
Voorkomt N+1 TL-calls bij UI-refresh + WA-send binnen dezelfde minuut. Skip persist
voor signed/expiring URLs (TL `invoices.download` PDF) — die zijn te kortlevend om
zinnig te cachen.

### Lesson learned 17 — Lib + endpoint splitsing (cron + inbox + UI = één helper)
Voorkom dubbele fetch+cache+error-mapping code in cron-jobs, send-endpoints en UI-
endpoints door een **`_lib/`-helper** te maken (`api/_lib/invoice-payment-link.js`)
met de pure logica + typed `Error.code`, en daarnaast een **thin HTTP-endpoint** dat
alleen auth + code→HTTP-mapping doet (`api/finance-invoice-payment-link.js`). Drie
callers gebruiken nu één pad:
1. UI-knop in invoice-detail modal (`modules/finance.html` →
   `apiFetch('/api/finance-invoice-payment-link')`).
2. Inbox template-send lazy resolve van `{{factuur.betaal_link}}`
   (`api/inbox-send-template.js` → `ensureInvoicePaymentLink(invoice.id)`).
3. Dunning engine pre-warm (TODO in `api/_lib/dunning-step-executors.js`, wacht op
   Meta-credentials PR A2).

Zelfde patroon eerder toegepast bij `register-payment-internal.js` — werkt
consistent en bespaart 2-3 plekken onderhoud bij elke TL/Meta API-shape wijziging.

### Lesson learned 18 — Phone-normalize: `/\D/g` strip + last-9 fallback
Klant-telefoonnummers staan inconsistent in DB (met of zonder `+`, met/zonder
landcode, soms met spaties). Voor lookup-by-phone (inbox webhook, conversation
context): strip alle non-digits via `String(s).replace(/\D/g, '')` en match
**eerst exact** op het volle digit-string, **dan fallback** op `slice(-9)` voor de
lokale variant zonder landcode. Match alleen toepassen als er precies 1 hit is —
ambiguïteit (2+ klanten met laatste 9 digits gelijk) is een unmatched-conversation
case, geen "kies de eerste". Zie `api/inbox-conversation-context.js` regel 45-79
(uit recente PR #132 fix).

## Lessons Learned — D1 Payment Arrangements (9 juni 2026)

Volledige documentatie: [`docs/payment-arrangements-d1-foundation.md`](docs/payment-arrangements-d1-foundation.md).

### Lesson learned 19 — Dual-table pattern voor arrangement + pending_actions
Voor approval-flows met **één semantische actie maar meerdere uitvoer-stappen**
(bv. een `gespreid`-arrangement op 3 facturen → 3 TL-mutaties): splits in twee
tabellen — `payment_arrangements` (1 rij = 1 voorstel met klant + invoice_ids[] +
type + details jsonb) en `pending_actions` (N rijen = N uitvoer-stappen per
arrangement, elk met eigen `action_type` + `payload` + `status`).

Voordelen die we in D1 al concreet ervaren:
1. **Approval blijft atomic per actie** — admin kan in de queue per regel
   approve/reject (bv. wel uitstel op factuur A, niet op B), zonder dat een
   gedeeltelijke approval het arrangement zelf in een wankele staat zet.
2. **Executor flexibel per stap** — D2 executor leest `pending_actions` waar
   `status='approved'`, voert TL-call uit per rij, en zet status individueel op
   `executed` of `failed` met error-text in `execution_result` jsonb. Eén
   gefaalde stap blokkeert de andere niet.
3. **Audit-trail per stap** — `execution_result jsonb` per pending_action bevat
   TL-IDs, timestamps, error-codes; geen aggregate-blob op arrangement-niveau
   die je moet uitparseren.
4. **Cancel-semantiek schoon** — `arrangements-cancel` zet zowel arrangement
   `status='GEANNULEERD'` als alle bijbehorende pending_actions op `cancelled`.
   Eén SQL UPDATE per tabel, geen complexe state-machine.

Anti-pattern dat we hiermee vermijden: één tabel met `actions jsonb[]` of
`sub_action_results jsonb` waarin je per element status moet bijhouden. Dat
maakt selecties zoals "alle openstaande TL-stappen platform-breed" (D2 cron-
executor) onmogelijk zonder volledige jsonb-scan.

### Lesson learned 20 — Hoofdnav-badge met setInterval-cleanup
Pattern voor sidebar-badge-polling (taken/tickets/approvals): bewaar
`setInterval`-handle in module-scope `_xBadgeTimer`, **clear bij elke (her)mount
vóór het opnieuw starten**, en clear ook op `beforeunload`. Voorkomt
double-polling bij SPA-achtige flows en spaart API-calls bij snelle navigatie.
Polling-interval 60s is veilige default voor approval-counts (real-time genoeg,
ruim binnen Supabase Free-tier budget bij 5-10 actieve users). Permission-cache
(`_approvalsBadgeAllowed`) zorgt dat we maar 1x `RBAC.ensurePermissionsLoaded()`
hoeven na te slaan per page-load.

## Payment Arrangements naming convention
Sinds D1 polish (migratie `2026-06-09-payment-arrangements-d1-spec-naming.sql`):

- **Uppercase enum-keys voor types**: `UITSTEL`, `SPLITSING`,
  `ABONNEMENT_PAUZE`, `ABONNEMENT_STOP`, `KWIJTSCHELDING`.
  (Geen `gespreid` of `overig` meer — `SPLITSING` is de naam voor termijn-
  splits, en abonnement-pauze en abonnement-stop zijn 2 aparte types.)
- **Uppercase enum-keys voor arrangement-status**: `VOORGESTELD`, `ACTIEF`,
  `NAGEKOMEN`, `VERBROKEN`, `GEANNULEERD`.
- **Strict scheiding van statussen**:
  - `payment_arrangements.status` = lifecycle (VOORGESTELD → ACTIEF →
    NAGEKOMEN/VERBROKEN/GEANNULEERD).
  - `pending_actions.status` = approval + execution flow
    (pending → approved/rejected → executed/failed/cancelled). Lowercase
    blijft hier intact — DB-CHECK is niet aangeraakt.
- **`pending_actions.action_type` prefix `TL_`** voor TeamLeader-mappable
  acties: `TL_INVOICE_UPDATE_DUE`, `TL_INVOICE_SPLIT`,
  `TL_SUBSCRIPTION_PAUSE`, `TL_SUBSCRIPTION_STOP`, `TL_INVOICE_WRITEOFF`.
  D2-executor herkent acties via die prefix.
- Lowercase legacy waarden worden in `arrangements-list` + `arrangements-propose`
  geaccepteerd als alias voor backward-compat (oude bookmarks / agents).

## Lessons Learned — F1 Taken-foundation (9 juni 2026)

Volledige documentatie: [`docs/tasks-f1-foundation.md`](docs/tasks-f1-foundation.md).

### Lesson learned 21 — Centraal taken-dashboard via tasks-list met joins
Voor een centraal taken-bakje dat meerdere actie-categorieën dekt (D1 TL_-
arrangements + F1 MANUAL_VERIFY_PAYMENT + later F2-F4 MANUAL_PROPOSE/
ESCALATION/FOLLOWUP), bouw één **`tasks-list` endpoint** met embedded joins
op `customers + payment_arrangements + invoices` in plaats van een aparte
UI-tab per type. Voordelen die we in F1 al concreet zien:

1. **Flexibele filtering zonder UI-duplicatie** — `category` + `action_type`
   + `status` + `customer_id` + `invoice_id` + `search` zijn allemaal
   query-params op één endpoint. Frontend hoeft maar één tabel-component te
   onderhouden; nieuwe action_types verschijnen automatisch zodra ze in
   `pending_actions` staan.
2. **Counts per status én per category in één call** — `counts.byStatus`
   en `counts.byCategory` worden parallel berekend en mee-geserialiseerd.
   Pill-badges in de UI tonen real-time aantallen zonder extra round-trips.
3. **Joins één plek** — `customer.name` (via `customerDisplayName`) en
   `invoice.invoice_number` worden server-side opgelost. F2-F4 nieuwe types
   krijgen die joins gratis mee zodra ze in dezelfde tabel landen.
4. **first-class `invoice_id` FK** boven jsonb-payload-only — F1 verplaatste
   `invoice_id` naar een eigen kolom op `pending_actions`. Daarmee zijn
   queries als "alle open verify-taken voor factuur X" direct indexeerbaar
   zonder jsonb-scan.

Anti-pattern dat we hiermee vermijden: een aparte `verify_payments`-tabel
of `escalations`-tabel per actie-type. Dat zou per type een nieuwe
list/detail/approve/reject endpoint vereisen en de UI dwingen om N tabbladen
te onderhouden met grotendeels overlappende kolommen. Eén tabel +
`action_type` discriminator + helper-prefix (`TL_` vs `MANUAL_`) is de
elegantere route, vooral omdat de mark-executed cascade automatisch goed
gaat zodra `arrangement_id` NULL is voor standalone taken.

## Lessons Learned — E1.0 Joost foundation (9 juni 2026)

Volledige documentatie: [`docs/joost-e10-foundation.md`](docs/joost-e10-foundation.md).

### Lesson learned 22 — Structured output via tool-use + tool_choice forceren
Voor structured JSON-output uit Anthropic-modellen is **tool-use met
geforceerde `tool_choice`** het robuuste pad. Concreet:

1. Definieer exact 1 tool met JSONSchema voor het gewenste output-object
   (required fields, enums, descriptions per veld).
2. Zet `tool_choice = { type: 'tool', name: '<tool_name>' }` zodat het model
   verplicht is die tool aan te roepen — geen "doe wat je wilt"-fallback.
3. Lees `data.content.find(b => b.type === 'tool_use' && b.name === <name>)`
   en gebruik `block.input` direct als geparseerd object.

De helper `anthropicStructuredOutput()` in `api/_lib/anthropic-client.js`
bundelt dit pattern. Callers (Joost-suggest, en later agent-* refactors) hoeven
zich niet bezig te houden met retry / error-mapping / tool_use-extractie.

Anti-pattern dat we hiermee vermijden: prompt-engineering richting "antwoord
alleen in JSON, geen markdown" en daarna `JSON.parse(assistantText)`. Dat is
fragiel — modellen wrappen output regelmatig in ```json``` codeblocks, voegen
"Here is the JSON:" toe, of escapen quotes inconsistent. Met geforceerd
tool-use is het schema contractueel gegarandeerd door de API — geen
post-processing, geen parsing-failures. Bijkomende win: het `tool_use`-block
heeft een eigen `stop_reason='tool_use'` zodat we ook duidelijk kunnen falen
(`ANTHROPIC_TOOL_USE_MISSING`) als het model toch tekst probeert te
returneren.

## Lessons Learned — E1.2 Joost intent-to-task (10 juni 2026)

Volledige documentatie: [`docs/joost-e12-intent-to-task.md`](docs/joost-e12-intent-to-task.md).

### Lesson learned 23 — Intent-to-action mapping als interface tussen LLM en operatie
Een LLM-suggestie wordt pas echt waardevol als hij een operationele taak kan
**initiëren**, niet alleen een tekst kan voorstellen. Het patroon dat we in
E1.2 hanteren: de LLM produceert via geforceerd tool-use een gestructureerd
`detected_intent`-veld (enum), en de UI heeft een **statische intent->actie
mapping** die voor een subset van intents een contextuele knop rendert
(`verify_payment` -> verify-task, `arrangement_request` -> wizard-pre-fill,
`escalation_needed` -> escalation-flow). De andere intents tonen alleen
neutrale tekst-acties (Plak / Bewerken / Negeer).

Drie redenen waarom dit het sweet-spot tussen LLM-flex en operationele
zekerheid is:

1. **Mens blijft in controle voor het irreversibele deel** — task-aanmaak
   en arrangement-wizard openen vereisen een expliciete klik. LLM-output is
   het *signaal* dat de actie zinvol kan zijn; de mens beslist of het in de
   ops-pipeline belandt. Geen hallucination kan een spookafspraak met TL
   maken.
2. **Confidence stuurt visuele weging, niet auto-execute** — band-styling
   (high primary / medium secondary / low verbergen) maakt zichtbaar
   welk vertrouwen Joost heeft, zonder dat een lage confidence stilletjes
   doorklikt naar productie-data. Bij low-confidence verbergt de UI de
   contextuele knop volledig — een grijsgemaakte knop nodigt uit tot
   "toch maar klikken na refresh", verborgen is een hard signaal "kijk
   zelf".
3. **Traceability blijft compleet door FK-koppeling** — `linked_task_id` +
   `linked_arrangement_id` op `joost_suggestions` + `payload.source='joost'`
   + `payload.joost_suggestion_id` op `pending_actions` maakt dat we
   bidirectioneel terug kunnen kijken: vanuit Open Acties zien welke
   suggestie de task triggerde, vanuit Joost-eval zien welke suggesties
   tot operationele actie leidden. ON DELETE SET NULL behoudt de
   audit-rijen ook als de afgeleide entiteit weg is.

Anti-pattern dat we hiermee vermijden: een free-text `next_action`-veld
van de LLM (bv. "ik denk dat je een verify-task moet maken") en de UI laten
parseren wat de bedoeling is. Dat is fragiel, taal-afhankelijk en koppelt
de UI direct aan model-versies. Met een enum + statische mapping zit de
business-logica in code (één plek, testbaar) en blijft de LLM-output
contractueel gegarandeerd.

Patroon is herbruikbaar voor toekomstige agents (Aron, Simon, Leon): zodra
een intent-classificatie betrouwbaar is, hang er een statische mapping aan
naar de juiste operationele actie. De agent wordt zo een interface tussen
ongestructureerd klant-signaal en gestructureerde ops-flow — precies de
brug die ontbreekt zonder zo'n laag.

## Lessons Learned — E1.1 auto-suggest + F3 escalation (10 juni 2026)

Volledige documentatie: [`docs/joost-e11-and-f3-escalation.md`](docs/joost-e11-and-f3-escalation.md).

### Lesson learned 24 — Webhook fire-and-forget pattern voor non-critical async work
Vercel Node-runtime heeft **geen** `ctx.waitUntil()` zoals Edge of Cloudflare
Workers — er is geen formele primitive om een "background promise" te
markeren die nog mag voltooien nadat `res.json()` is gestuurd. Voor
non-critical follow-up werk (Joost auto-suggest, analytics-ping, log-flush)
is het patroon dat we hanteren:

```js
fetch(url, { method: 'POST', headers, body })
  .then(async (resp) => { if (!resp.ok) console.warn(...); })
  .catch((e) => console.warn('fetch fail:', e?.message));
// NIET awaited — caller returnt direct, response gaat naar Meta binnen budget.
```

Vier bewuste keuzes:

1. **Geen `await`** in de caller — anders blokkeert de outbound HTTP-response
   op de async-call (Anthropic kan 3s duren, Meta retried bij >5s).
2. **`.catch()` op de promise** — unhandled rejections kunnen de Lambda
   silenced doen crashen. Console.warn is voldoende voor non-critical werk.
3. **Geen retry-logica** — als de fire-and-forget faalt, accepteer het.
   De gebruiker heeft een handmatige fallback (knop in UI).
4. **Acceptatie van occasionally-dropped work** — bij Lambda cold-shutdown
   verliezen we soms een call. Acceptabel voor MVP-features met fallback.
   Voor mission-critical async werk: queue (Inngest / QStash / Vercel cron).

Anti-pattern dat we hiermee vermijden: synchroon awaiten op de async-call
en hopen dat de outer caller (Meta-webhook, frontend) genoeg tijd-budget
heeft. Bij Anthropic-calls (3s+) is dat een **gegarandeerde timeout** bij
elke piekbelasting. Beter expliciet kiezen: "deze call is best-effort, niet
contractueel" en de uitvoering loskoppelen van de respons-deadline.

Wanneer NIET dit pattern: betalingen, mail-send, irreversibele state-mutaties.
Daar moet de outer caller weten of het gelukt is — die zijn niet "non-critical".

### Lesson learned 25 — INTERNAL_API_TOKEN voor service-to-service auth
Voor server-to-server calls **binnen** het platform (webhook -> ander
endpoint, cron -> shared helper-endpoint) hebben we geen user-sessie. We
kunnen daar geen Bearer-JWT voor opzetten zonder een "system-user" in
`auth.users` aan te maken en JWT's te tekenen — over-engineered voor het
doel. Het patroon dat we hanteren: een **shared secret** in env-var
`INTERNAL_API_TOKEN`, doorgegeven als header `X-Internal-Token`. Endpoints
herkennen de header en skippen user-JWT + RBAC bij exacte match.

Implementatie (zie `api/joost-suggest.js` auth-block):

```js
const internalTokenHeader   = req.headers['x-internal-token'] || null;
const expectedInternalToken = process.env.INTERNAL_API_TOKEN || null;
const isInternalCall = !!(
  internalTokenHeader && expectedInternalToken &&
  internalTokenHeader === expectedInternalToken
);
if (isInternalCall) {
  // Skip user-JWT + RBAC. requested_by_user_id = NULL, auto_triggered = true.
} else {
  // Normale Bearer-JWT + permission-check.
}
```

Voordelen boven alternatieven:

- **Geen self-signed JWT nodig** — geen "system-user" in `auth.users`, geen
  signing-key voor JWT's. Simpel shared secret.
- **Eenvoudig te roteren** — env-var update in Vercel + redeploy. Geen
  user-management.
- **Duidelijk audit-spoor** — `requested_by_user_id IS NULL` markeert
  system-triggered rijen. Discriminator-flag (`auto_triggered`) onderscheidt
  bron-systeem als er meerdere internal callers zijn.

Risico's en mitigaties:

- **Token-leak via logs** — `INTERNAL_API_TOKEN` mag NOOIT in
  `console.log` of error-text verschijnen. Defensive: log alleen sentinel
  ("INTERNAL_API_TOKEN ontbreekt"), nooit de waarde.
- **Token-leak via request-replay** — server-only env-var, alleen bekend
  op Vercel-runtime. Niet bereikbaar vanuit browser of Meta. CSRF is niet
  relevant want er is geen browser-session.
- **Verwarring met user-tokens** — header-name `X-Internal-Token` is
  duidelijk anders dan `Authorization: Bearer ...` zodat een log-grep
  per-token-type onderscheid maakt.

Setup: `INTERNAL_API_TOKEN` als **Sensitive** env-var in alle Vercel
environments. Waarde: random 32+ byte hex/base64 (`openssl rand -hex 32`).
Backup in 1Password. Bij ontbreken: caller logt warning + skipt
(geen runtime-crash); endpoint valt terug op normale JWT-flow.

Pattern is herbruikbaar voor toekomstige service-to-service calls:
cron -> helper-endpoint, dunning-executor -> Meta-template-send, agent ->
agent meeting-trigger. Eén shared secret voor alle internal traffic; zodra
we meerdere bron-systemen krijgen kan een `X-Internal-Source`-header
(`webhook` / `cron` / `agent`) discriminator-flag bieden zonder extra
secrets.

## Lessons Learned — E2 Joost autonomy-foundation (10 juni 2026)

Volledige documentatie:
[`docs/joost-e2-autonomy-foundation.md`](docs/joost-e2-autonomy-foundation.md).

### Lesson learned 23 — Feature-flag-first deployment voor risico-volle autonomy
Bij autonomy-features (waar code zelfstandig namens het bedrijf naar
klanten communiceert) is **feature-flag-first deployment** geen optie maar
verplicht. Concreet pattern dat we in E2 hanteren:

1. **Migratie zet alle gedrag default UIT** — alleen het loggen van
   beslissingen (`e2_decision_engine_logs=true`) staat aan. Reactive send,
   outbound cron, scheduler, executor: allemaal `false`.
2. **Engine draait sowieso in shadow-mode** — zodra de migratie loopt
   berekent `evaluateAutonomy()` per inbound bericht zijn decision en
   slaat die op in `joost_suggestions.autonomy_decision`. Geen
   side-effects, alleen audit-data. Jeffrey kan 24-48u meekijken
   "wat zou Joost doen?" voordat hij ook maar één flag omhoog zet.
3. **Per-fase rollout, één flag tegelijk** — E2.1 (`e2_auto_send_text`)
   gaat als eerste live, blijft 24u draaien, dan E2.2 scheduler, dan
   executor, dan E2.3 etc. Bij regressie: flag terug op `false` en
   probleem stopt direct — geen rollback van schema nodig.
4. **Defense-in-depth tussen schedule + execute** — scheduler-flag
   (`e2_outbound_cron`) en send-flag (`e2_outbound_executor`) zijn apart
   schakelbaar. Cron kan dus pending-events selecteren en loggen ("had ik
   willen sturen") zonder dat de send-endpoint er ook maar één daadwerkelijk
   verstuurt. Twee laagjes om door te breken voordat een klant iets ziet.

Anti-pattern dat we hiermee vermijden: één big-bang feature die "klaar" is
en bij merge live gaat. Bij autonomy is dat onverantwoord — een hallucinatie
in shadow-mode is een log-regel, in productie-autonomy is het een verkeerd
bericht naar een klant met factuur-issue. Het feature-flag-first patroon
geeft Jeffrey de regie om elk autonomy-pad pas aan te zetten als hij in de
Decision Log heeft gezien dat het zinvol redeneert.

### Lesson learned 24 — Gemandateerde scope-checks voor LLM-acties
Bij autonomous arrangement-voorstellen (waar het LLM een bedrag / aantal
dagen / aantal termijnen voorstelt) zijn **mandate-checks essentieel als
hard contract om het LLM heen**. We vertrouwen het model NIET om binnen de
business rules te blijven — we **dwingen het af in code**, los van wat het
genereert:

1. **`allowed_types` enum als hard whitelist** — als
   `arrangement_mandate.allowed_types = ['UITSTEL','SPLITSING']`, dan
   wordt een LLM-voorstel met type `KWIJTSCHELDING` direct
   `BLOCKED_OUT_OF_MANDATE`, ongeacht hoe overtuigend de reasoning is.
   Engine-side, niet prompt-side.
2. **Min/max bedragen** — `min_total_amount_to_negotiate_eur` (geen
   onderhandeling onder X euro — gewoon betalen) en
   `max_total_amount_to_auto_propose_eur` (boven Y euro altijd door
   mens). Beide bedragen zijn cap-checks op `customer_context.open_amount`
   die de engine doet vóór hij ook maar overweegt door te sturen.
3. **Max termijnen + max dagen uitstel** — voor splitsing en uitstel
   afzonderlijk: `mandate.uitstel.max_dagen_zonder_approval` (default 14)
   en `mandate.splitsing.max_termijnen_zonder_approval` (default 2). Het
   LLM mag voorstellen wat het wil; voorstel boven cap → engine zet
   `stop_action='task_create'` + `MANUAL_PROPOSE_ARRANGEMENT` zodat een
   mens de afweging maakt.
4. **Sub-mandate-flags als laatste deur** — per arrangement-type een
   `auto_approve_if_within` boolean. UITSTEL binnen 14 dagen mag self-
   approve (laag risico, één factuur); SPLITSING binnen 2 termijnen niet
   (raakt N facturen + TL line-items per termijn, verdient tweede paar
   ogen).

Anti-pattern dat we hiermee vermijden: vertrouwen op "we hebben het in de
system-prompt gezegd dat Joost geen kwijtscheldingen mag voorstellen". Een
voldoende creatieve klant praat het model er alsnog toe; een hallucinatie
kan een random voorstel uit het niets genereren. Door **code-side
scope-checks na de LLM-output** is het onmogelijk om buiten mandaat te
treden, ongeacht prompt-engineering of model-keuze. Dezelfde redenering
geldt voor `communication_limits` (max berichten per dag / cooldown /
office-hours): het LLM weet er niets van — engine handhaaft het.

## Lessons Learned — D5 breach-detection (10 juni 2026)

Volledige documentatie: [`docs/cleanup-batch-d5-uuid-modal-voorstel.md`](docs/cleanup-batch-d5-uuid-modal-voorstel.md).

### Lesson learned 25 — Type-specifieke breach-logic ipv generieke deadline-kolom
Bij payment_arrangements wonen de "wanneer is deze afspraak verlopen?"-
deadlines op **per-type verschillende paths binnen `details` (jsonb)**:

- `UITSTEL` → `details.ends_on` (D1.5 canonical, legacy `new_due_date`).
- `SPLITSING` → `details.parts[].due_date` (lijst van termijnen, oudste
  verstreken telt als breach-signaal).
- `ABONNEMENT_PAUZE` → `details.pause_until`.
- `ABONNEMENT_STOP` / `KWIJTSCHELDING` → geen deadline; final actions die
  via mark-executed cascade direct naar NAGEKOMEN gaan.

Daarmee is een **generieke `details.deadline_at`-kolom + één SQL-WHERE-filter
op `deadline_at < now()` onmogelijk** zonder eerst alle bestaande arrangements
te migreren naar een gestandaardiseerde shape. We hebben hier bewust voor
gekozen om de evaluatie in JS te doen (`evaluateArrangement(arr)` met `switch
(type)` over de upper-case key), en niet over een uniform schema te
forceren. Voordelen:

1. **Wizard-output blijft semantisch** — `parts[]` voor SPLITSING bevat per
   termijn een eigen bedrag + due_date + factuur-koppeling. Plat trekken
   naar één `deadline_at` zou de invariant dat een SPLITSING N termijnen
   heeft kapot maken voor downstream-readers (TL-mutation cron, UI-detail
   modal, audit-trail).
2. **Legacy keys blijven werken** — UITSTEL met `new_due_date` (pre-D1.5)
   wordt nog door de cron als geldig herkend zonder dat we migrate-scripts
   moeten draaien. Switch-case heeft een explicit fallback.
3. **Final-types zijn no-op in de cron** — `ABONNEMENT_STOP` en
   `KWIJTSCHELDING` returnen `null` uit `evaluateArrangement`, zodat ze
   stil overgeslagen worden. Geen aparte status-handling nodig in een
   uniforme query.

Anti-pattern dat we hiermee vermijden: een database-trigger of materialized
view die "afgeleide deadline_at"-kolom berekent. Dat verschuift de
type-specifieke logica naar SQL waar het minder leesbaar en niet
testbaar-met-unit-tests is, en kost een DB-migratie + backfill bij elke
nieuwe arrangement-type-toevoeging. JS-switch in `api/cron-arrangements-
breach-check.js` is direct uitbreidbaar: nieuw type = nieuwe `case`, geen
schema-wijziging.

Bijkomende win: dit pattern dwingt af dat een nieuw arrangement-type bij
introductie expliciet kiest "heb ik een breach-deadline of niet?". Dat
voorkomt dat we per ongeluk een type leveren dat in ACTIEF-staat blijft
hangen omdat niemand de breach-evaluatie heeft bedacht.

## Lessons Learned — Joost intake-flow (10 juni 2026)

Volledige documentatie: [`docs/joost-intake-and-wanbetalers-bulk-and-datum-headers.md`](docs/joost-intake-and-wanbetalers-bulk-and-datum-headers.md).

### Lesson learned 26 — Vaste intake-tekst (geen LLM-call) voor eerste contact
Voor de allereerste interactie van Joost met een onbekende klant
(intake-vraag "met welk e-mailadres ben je bij ons bekend?") gebruiken we
**vier hardcoded tekstconstanten** in `api/inbox-webhook.js` — geen
Anthropic-call. Concreet:

- `JOOST_INTAKE_ASK_TEXT`     — eerste vraag.
- `JOOST_INTAKE_RETRY_TEXT`   — bij geen email in body.
- `JOOST_INTAKE_MATCHED_TEXT` — bij succesvolle email-match.
- `JOOST_INTAKE_FAILED_TEXT`  — bij 0 of >1 hits (escalatie naar mens).

De LLM komt pas in beeld *na* matched, wanneer de normale E1.1
auto-suggest pipeline triggert met klant-context geladen.

Voordelen die we hiermee borgen:

1. **Voorspelbaar** — elke nieuwe klant ziet exact dezelfde ask-tekst.
   Geen drift tussen calls, geen "Joost is vandaag chagrijnig"-variatie
   die merkbeeld kan schaden bij de eerste indruk.
2. **Geen kost** — intake-vraag kost ~0 Anthropic-tokens. Bij N onbekende
   inbounds per dag tikt dat anders aan tegen elke message.
3. **Geen hallucinatie-risico op eerste indruk** — een LLM die de
   eerste klant-interactie genereert kan in zeldzame gevallen iets
   onverwachts zeggen (verkeerd merkbeeld, fictieve context, of erger:
   verwijzen naar een niet-bestaand factuur-nummer). Bij de eerste
   contact-tekst is dat onaanvaardbaar.
4. **Geen ANTHROPIC_API_KEY-afhankelijkheid op de intake-pad** — als de
   key tijdelijk weg is, blijft de intake-flow gewoon werken. Pas de
   *vervolgstap* (E1.1 suggest na matched) faalt met 503, en daar is
   dat acceptabel.

Anti-pattern dat we hiermee vermijden: een LLM-call om "dynamisch een
welkomsttekst te genereren op basis van conversation-history" voor een
flow waar er nog *geen* history is. Dat is over-engineering met
asymmetrisch risico (kans op een verkeerde eerste zin > waarde van
variatie). Pas zodra Joost klant-context heeft (matched + customer-
profile + invoice-context), wordt de marginale waarde van LLM-output
groter dan het risico.

Generaliseerbare regel: **eerste-contact-teksten zijn templates, geen
LLM-output**. Pas op een vervolgstap met geladen context schakel je over
naar generatief. Geldt ook voor E2.2 outbound-scheduler eerste herinnering,
F3 escalation-confirm, en toekomstige cold-outreach flows.

## Sessie 17–18 juni 2026 — Events comms + Simone autonomie + sandbox + automation-tester + Webflow fix + Fase 4A

11 PRs gemerged (#281, #282, #283, #284, #285, #286, #288, #289, #290, #291, #292, #293). Main = 646978022ee7c64fc90f740e024e848cfc329227.

Hoofd-deliverables:
- Events comms-suite live (4 templates + 4 automations met email/WA).
- Simone events-autonomie laag gebouwd (gated UIT) + config-tooltips + Sandbox-tool + publieke-events-context.
- Automation-tester MVP (is_test pattern) + Fase 4A (1 trigger, 2 condities, 3 step-types).
- Webflow gastenlijst-clone-leak gefixt.
- Vragenlijst-link variabele toegevoegd.

### Lessons (zie TODO-VOLLEDIG.md sessie-sectie voor uitgebreide versie)
- WhatsApp Meta-templates: named placeholders + mapping non-null verplicht; link in BODY niet in button.
- Webflow clone: strip + init alle per-event runtime-velden expliciet.
- Cleanup-blokken: ALTIJD console.log per stap.
- Tester-pattern (is_test boolean) is herbruikbaar.
- ES module cycles OK zolang imports alleen in function bodies.
- Schema-recon eerst — kolomnamen wijken vaak af van wat spec verwacht.

# Handoff — Leadpot & mentor-wensen

Vastgelegd zodat wensen niet opnieuw verloren gaan. Bron: Jeffrey (opdrachtgever),
wensenlijst "Update mentoren (3)". Bijgewerkt 2026-12-24.

## Mentor-wensen (a t/m g) + B7

a. **Totaaloverzicht voor Jeffrey en Maxim** — alle leads van alle mentoren.
   Filters op mentor, bron, status en periode. Tellers per mentor. Label
   "bestond al sinds <datum>" uit `eigenaar_via_link_op`. Markering bij verzetten
   naar jezelf (audit: `door_user_id = naar_user_id`). Periode-tellingen via
   `api/_lib/nl-period.js` (Europe/Amsterdam), nooit server-lokaal/UTC.
   GELEVERD in PR a: endpoint `leadpot-totaal` (GET, beheerder-gate via
   `leadpotBeheerder`; mentor krijgt 403). Periode-filter op de EFFECTIEVE datum
   `coalesce(eigenaar_via_link_op, aangemaakt)` via een `.or()`-filter (een lead
   die later via een mentorlink binnenkomt, telt bij die maand) met `periodRange`.
   Tellers zijn EXACT via paginatie (`.range()` per 1000) i.p.v. een enkele lezing,
   dus geen PostgREST-1000-afkap; de tabel toont de nieuwste 1000 (`afgekapt`-vlag).
   Soft-deleted leads (`verwijderd_op`) tellen nergens mee. Verzet-markering uit
   `lead_eigenaar_audit` (`door_user_id = naar_user_id`). Frontend: nieuwe tab
   "Totaaloverzicht" in de leadpot-beheer-nav (`leadpot-totaal-v2.js?v=1`, groep
   `leadpot`, roles super_admin/manager + permKey `leadpot.beheer`). GEEN
   DB-migratie nodig (alle kolommen + `lead_eigenaar_audit` bestonden al uit a3/a4).

b. **Handmatig lead toevoegen** — GEDAAN in PR #2018 (`api/leadpot-lead-toevoegen.js`,
   functie `leadpot_mentor_lead_toevoegen`, toestemming verplicht, optioneel
   7-daagse-toegang).

c. **Notities met tijdlijn per lead** — datum, tijd en auteur; nooit overschrijven
   of wissen (append-only). Statuswijzigingen en afspraken komen in dezelfde
   tijdlijn. Opslag: `opvolging_taken` met `lijst='leadpot'` + `opvolging_pogingen`.
   GELEVERD in PR #2019: endpoints `leadpot-lead-tijdlijn` (lezen) +
   `leadpot-lead-actie` (notitie/status/afspraak), lib `_lib/leadpot-tijdlijn.js`.
   Migratie `2026-12-24-leadpot-cf-tijdlijn.sql` voegt `door_user_id`+`door_naam`
   op `opvolging_pogingen` toe (auteur, nullable; team-flow ongemoeid), breidt de
   soort-CHECK uit met notitie/status/afspraak, en zet de unieke index
   `opvolging_taken_leadpot_uniek`. Auteur wordt SERVER-SIDE uit het token gezet
   (`leadpotScope` → uid; naam uit `profiles`), nooit uit de request-body.
   Append-only is HARD afgedwongen in migratie `2026-12-25-...-append-only.sql`
   met twee triggers (uitzondering: rolsuper/rolbypassrls = service_role +
   SQL-editor): `opvolging_pogingen_tijdlijn_append_only` blokkeert INSERT (tegen
   vervalste auteur/tijdstip), UPDATE en DELETE van soort notitie/status/afspraak;
   `opvolging_taken_leadpot_beschermd` blokkeert DELETE van een leadpot-taak (de
   FK-cascade draait als tabeleigenaar en zou de pogingen-trigger omzeilen) en het
   herkoppelen (lijst/lead_id). Rooktest als role authenticated in de migratie.

d. **7-daagse verlengen** — `hlms_lab_lead.toegang_tot` = max(toegang_tot, nu) + 7
   dagen, maximaal 2× per lead door een niet-beheerder (mentor/sales); Jeffrey/Maxim
   onbeperkt en tellen niet mee in die limiet. Elke verlenging = append-only poging
   soort `verlenging` in de tijdlijn (teller = count daarvan door niet-beheerders,
   over alle leadpot-taken van de lead, dus eigenaarswissel reset niet).
   GELEVERD in PR d+e: endpoint `leadpot-lead-verlengen` + rpc
   `leadpot_verleng_reserveren` (migratie `2026-12-25-leadpot-d-verlenging.sql`).
   CROSS-DB (teller in CRM, 7-daagse in LMS, geen gedeelde transactie): reserveren
   onder `pg_advisory_xact_lock` (poging eerst, limiet in de rpc), dan de LMS-schrijf;
   mislukt die, dan de poging compenserend verwijderen (service_role), en lukt dat
   niet dan `console.error` met lead_id. Lead zonder `hlms_lab_lead`-rij: verlengen
   geeft 409 `geen_account`; aparte knop **7-daagse starten**
   (`leadpot-lead-7daagse-starten`) gebruikt EXACT de #2018-provisioning
   (`zorgVoorLabAccount`, toestemming verplicht), telt niet als verlenging en logt
   soort `status` "7-daagse gestart" (alleen bij een echt nieuw account).
   LET OP: `magVerlengen`/`VERLENG_NA_DAGEN=30` in `dfo-lms-lab-account.js` is de
   auto-verleng-drempel bij heraanmelding, NIET de mentor-knop; die is hier niet
   gebruikt.

e. **Voortgang in de 7-daagse bekijken** — welke dag, wat bekeken/gedaan.
   GELEVERD in PR d+e: endpoint `leadpot-lead-voortgang` (GET, alleen-lezen),
   hergebruikt `lab-dossier.leesDossier`. Geeft alleen stand terug (account, status,
   stap/stappen/voortgang/minuten, toegang_tot, verlengteller); GEEN ruwe
   quizantwoorden/kwalificatie/trades. Frontend: voortgang + verleng/start-knoppen
   in de leaddetail-modal van "Mijn leadpot" (`leadpot-mijn-v2.js?v=3`).

f. **Vervolgafspraak inplannen** — datum, tijd en korte omschrijving. Zichtbaar
   als volgende stap én in de tijdlijn. Opslag: `opvolging_taken`
   (`lijst='leadpot'`) + `opvolging_pogingen`.

g. **Events** — €50 incl. btw per aanwezige mentor op het uitbetalingsrapport.
   Hoort bij Fase C (commissie/uitbetaling).

B7. **Verlengingenlijst (6 calls of minder)** — GELEVERD (PR voor B7). Keuze A:
   de koppel-telling zit in de gedeelde helper, dus alle schermen tellen gelijk.
   - `api/_lib/mentorStudents.js`: `fetchKoppelLeden` (koppels via
     `hlms_koppel_lid`), `ruweTellingEnKoppels` + `koppelSom` (gedeelde kern),
     `telSessiesPerStudent` nu KOPPEL-BEWUST (sessies van alle leden, ontdubbeld
     op sessie-id, duurgewogen 90 min = 2), `fetchGeannuleerd`
     (`hlms_student_annulering`). `mapLmsStudentRow` kreeg `calls_total_raw` (null
     = onbekend, 0 = membership). Fail-soft: koppel-/annulering-leesfout valt terug
     op solo/niet-geannuleerd (warn), sessie-leesfout blijft `null` (telling
     ontbreekt).
   - `api/_lib/leadpot-verlengingen.js` (PURE): categorieen + `bouwVerlengingenlijst`.
   - `api/leadpot-verlengingen.js` (GET, dual-gate self/admin): de lijst.
   - `modules/klanten-v2/views/leadpot-verlengingen-v2.js` + nav-tab "Mijn leadpot
     > Verlengingen".
   - `api/leadpot-verleng-diff.js`: ALLEEN-LEZEN vóór/na-rapport (admin,
     `students.all.view`), per mentor (met `mentor_naam`) hoeveel studenten een
     andere calls_done krijgen + min/max; student-niveau alleen ids/aantallen.
   - `modules/klanten-v2/views/leadpot-voorna-v2.js` + TIJDELIJKE nav-tab "Leadpot
     > Voor-na calls" (super_admin/manager): toont dat rapport met één klik.
     Samen met het diff-endpoint te verwijderen na de merge-beoordeling.
   - Regels: actieve student = `eind_datum` leeg of ≥ vandaag (Brussel) én niet
     geannuleerd; mentorship met totaal in de lijst bij calls over ≤ 6 (oplopend);
     membership (`product_soort` membership OF `calls_totaal`=0) bij einde binnen
     90 dagen; mentorship zonder totaal = "totaal onbekend" onderaan.
   - **Bekende LMS-bug (NIET gefixt, met opzet)**: in dfo-lms telt
     `src/features/performance/studenten-page.tsx` (via `performance-data.ts`) de
     koppel-sessies NIET mee bij calls-over, dus het LMS-scherm toont voor een
     gekoppelde student te veel calls over. Alleen het CRM is nu koppel-bewust.
     Apart op te pakken in de dfo-lms-repo.

## Volgorde van de vervolg-PR's (elk los, met groene test-run)

1. **c + f** — tijdlijn (notities/status/afspraken, append-only) en vervolgafspraak.
   Mentoren hebben dit het meest nodig.
2. **d + e** — 7-daagse verlengen (max 2×) en voortgang bekijken.
3. **a** — totaaloverzicht voor Jeffrey en Maxim.
4. **B7** — verlengingenlijst (≤6 calls), met de `mentorStudents.js`-uitbreiding.

## Werkafspraken (kort)

- Elke DB-wijziging = `.sql`-migratie (up + down, controle vóór/achter), eerst naar
  Jeffrey; hij draait alle SQL zelf in de Supabase SQL-editor.
- RLS overal; anon geen rechten; schrijven via security-definer-functies met
  `revoke from public, anon, authenticated` + `grant service_role`. Geen
  service-role-key in de browser.
- Leadgegevens = persoonsgegevens: alleen eigen mentor, Jeffrey en Maxim.
- UI-teksten Nederlands, kort, zonder het gedachtestreepje in UI-strings.
- Niets mergen zonder akkoord per PR met link naar een groene volledige test-run
  op de laatste commit.

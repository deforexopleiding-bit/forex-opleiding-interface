# Handoff — Leadpot & mentor-wensen

Vastgelegd zodat wensen niet opnieuw verloren gaan. Bron: Jeffrey (opdrachtgever),
wensenlijst "Update mentoren (3)". Bijgewerkt 2026-12-24.

## Mentor-wensen (a t/m g) + B7

a. **Totaaloverzicht voor Jeffrey en Maxim** — alle leads van alle mentoren.
   Filters op mentor, bron, status en periode. Tellers per mentor. Label
   "bestond al sinds <datum>" uit `eigenaar_via_link_op`. Markering bij verzetten
   naar jezelf (audit: `door_user_id = naar_user_id`). Periode-tellingen via
   `api/_lib/nl-period.js` (Europe/Amsterdam), nooit server-lokaal/UTC.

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

d. **7-daagse verlengen** — `hlms_lab_lead.toegang_tot` +7 dagen, maximaal 2×
   per lead door de mentor; daarna alleen Jeffrey/Maxim. Zichtbaar in de tijdlijn.
   Bestaande infra: `api/_lib/dfo-lms-lab-account.js` (`magVerlengen`,
   `VERLENG_NA_DAGEN=30` — let op: dat is de auto-verleng-drempel, niet de
   mentor-knop).

e. **Voortgang in de 7-daagse bekijken** — welke dag, wat bekeken/gedaan.
   Bestaande lab-lezer hergebruiken (dfo-lms).

f. **Vervolgafspraak inplannen** — datum, tijd en korte omschrijving. Zichtbaar
   als volgende stap én in de tijdlijn. Opslag: `opvolging_taken`
   (`lijst='leadpot'`) + `opvolging_pogingen`.

g. **Events** — €50 incl. btw per aanwezige mentor op het uitbetalingsrapport.
   Hoort bij Fase C (commissie/uitbetaling).

B7. **Verlengingenlijst (6 calls of minder)** — volgens de vastgelegde besluiten:
   actieve student = `eind_datum` leeg of ≥ vandaag (Brussel) én niet
   `hlms_student_is_geannuleerd`; `product_soort` mentorship/membership (met
   `membership_type`-fallback); `calls_totaal=0` = membership; mentorship zonder
   totaal = "totaal onbekend" (niet in de ≤6-lijst). Mentor-koppeling via
   `getMentorLmsKoppeling`. **Vereist**: `api/_lib/mentorStudents.js` uitbreiden
   zodat koppel-sessies (`hlms_koppel_lid`) meetellen in "calls over"
   (`telSessiesPerStudent` telt die nu NIET). Bekende LMS-bug: in dfo-lms telt
   `performance/studenten-page.tsx` de koppels ook niet mee bij calls-over —
   documenteren, niet nu fixen.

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

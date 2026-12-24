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
   tijdlijn. Opslag: `opvolging_taken` met `lijst='leadpot'` + `opvolging_pogingen`
   (schema is compleet, okt-migraties gedraaid; geen nieuwe kolommen nodig).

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

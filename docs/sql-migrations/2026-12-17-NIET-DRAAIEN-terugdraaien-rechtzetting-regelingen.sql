-- TERUGDRAAIEN rechtzetting bestaande regelingen (uitgevoerd 17-12-2026 09:55 UTC)
-- NIET draaien zonder akkoord van Maxim. Geen mail/WhatsApp/post, niets naar Teamleader.
-- Volgorde: eerst het CRM (anders zet de spiegel de LMS-startdatum meteen weer op 15-02),
-- dan het LMS. Wat bewaard blijft als geschiedenis (alleen toevoegen): de gebeurtenissen
-- op de dossiers en kaarten, de overdracht 907c95f5 en de 2 regelingen (stand 'vervangen').

-- ===================== 1. CRM (project nsjnsvlmdhunzqkdvagm) =====================
begin;
update onboardings set start_date = '2026-11-04'
 where id = '91ac9254-60fd-4b94-875d-5483de6a8e6e' and start_date = '2027-02-15';
insert into onboarding_mentor_updates (onboarding_id, kind, status, note, created_by)
values ('91ac9254-60fd-4b94-875d-5483de6a8e6e', 'note', null,
        'Startdatum teruggezet naar 04-11-2026 (rechtzetting van 17-12 teruggedraaid)',
        'cf66585a-49a4-47bc-b3c9-50df2a0faf74');
-- De in-app melding 737d266d-b591-4555-aa3f-348439a3ba6d voor de mentor mag blijven staan.
commit;

-- ===================== 2. LMS (project absicpdidnoblirngiia) =====================
begin;
-- Opstartdossier (fase bellen zoals vóór)
update hlms_admin_dossier set
  fase = 'bellen', fase_sinds = '2026-11-11T09:33:08.163442+00:00',
  volgende_check = '2026-12-10', laatste_actie_op = '2026-12-09T17:27:24.580527+00:00',
  mentor_wacht = false, gesloten_op = null, gesloten_reden = null, gesloten_door = null
 where id = '38b82b8d-ab90-4644-b1d5-f64341c81586';
-- Betaaldossier dat open bleef: check terug op 15-02
update hlms_admin_dossier set
  volgende_check = '2027-02-15', laatste_actie_op = '2026-11-09T20:00:04.473969+00:00'
 where id = '10d7c8eb-bdc4-4186-ad78-52caa8656f8c';
-- Regeling (2 facturen tegen 01-02): weer open, geen belofte
update hlms_admin_dossier set
  belofte_tot = null, volgende_check = '2027-02-01',
  laatste_actie_op = '2026-11-09T19:38:37.042929+00:00',
  gesloten_op = null, gesloten_reden = null, gesloten_door = null
 where id = '1878609c-d5a9-4de7-8cad-06d2fb17e207';
-- Regeling (3 facturen tegen 31-12): weer open
update hlms_admin_dossier set
  belofte_tot = '2026-12-31', volgende_check = '2026-12-31',
  laatste_actie_op = '2026-12-02T14:19:05.349766+00:00',
  gesloten_op = null, gesloten_reden = null, gesloten_door = null
 where id = '948505e1-aa6c-4b0c-ba88-e0e9cfd9c6a9';
-- Dossier zonder open facturen: weer open
update hlms_admin_dossier set
  volgende_check = '2026-12-10', laatste_actie_op = '2026-12-09T17:27:21.071044+00:00',
  gesloten_op = null, gesloten_reden = null, gesloten_door = null
 where id = 'e07590cb-7ba4-4eb4-95b8-c9feea30ed36';
-- De 2 nieuwe regelingen: vervangen (rij blijft als geschiedenis)
update hlms_admin_regeling set stand = 'vervangen', afgesloten_op = now(),
  afgesloten_tekst = 'Rechtzetting van 17-12 teruggedraaid'
 where id in ('323de093-f714-4b96-9aaf-22781d3a9f48', '55f49bfc-482a-4be0-8ab2-4d1b813dc5cf');
-- Spiegel van de onboarding
update hlms_crm_onboarding set start_datum = '2026-11-04'
 where crm_onboarding_id = '91ac9254-60fd-4b94-875d-5483de6a8e6e' and start_datum = '2027-02-15';
-- Kaarten die toen dicht gingen (in_behandeling_door was niet bewaard: blijft leeg)
update hlms_signaal set status = 'opgepakt', gesloten_op = null, gesloten_reden = null,
  uitkomst = null, afgehandeld_door = null
 where id in ('07048b9a-8ddb-4985-abf4-291712926be4', '3d28fafd-f2e5-4c5e-89d3-08a1a08e794d');
update hlms_signaal set status = 'on_hold', gesloten_op = null, gesloten_reden = null,
  uitkomst = null, afgehandeld_door = null
 where id = '52633803-4f36-482b-b8b1-e77f9905e831';
-- Controle: verwacht open_dossiers +4 (55 -> 59 als er intussen niets anders veranderde)
select (select count(*) from hlms_admin_dossier where gesloten_op is null) open_dossiers,
       (select count(*) from hlms_admin_regeling where stand = 'loopt') regelingen_lopend;
commit;

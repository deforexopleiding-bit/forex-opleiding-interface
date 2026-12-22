-- TERUGDRAAIEN rechtzetting regeling dossier 646f6cb9 (uitgevoerd 22-12-2026 13:29 UTC)
-- NIET draaien zonder akkoord van Maxim. Geen mail/WhatsApp/post, niets naar Teamleader.
-- Wat er toen gebeurde (akkoord Maxim 22-12): regeling met Jeffrey, facturen gekrediteerd,
-- 0 open, alles verschoven naar 1 maart 2027. Via hlms_admin_regeling_afspreken (als Maxim)
-- + startdatum, "terug uit incasso-opvolging" en "Geen herinneringen" (anders mailde de
-- herinneringscron hem vanaf 23-12) in de CRM-onboarding.
-- Klantnaam staat niet in dit bestand; ze staat in het eindrapport. Wat bewaard blijft als
-- geschiedenis (alleen toevoegen): de gebeurtenis op het dossier, op de kaart en in de
-- onboarding-tijdlijn, en de regeling (stand wordt 'vervangen').

-- ===================== 1. CRM (project nsjnsvlmdhunzqkdvagm) =====================
begin;
update onboardings set start_date = '2026-09-10', incasso_terug_op = null, incasso_terug_door = null,
       geen_herinneringen_op = null, geen_herinneringen_door = null
 where id = 'c0168b66-5273-4a89-b2af-5611af562538' and start_date = '2027-03-01';
insert into onboarding_mentor_updates (onboarding_id, kind, status, note, created_by)
values ('c0168b66-5273-4a89-b2af-5611af562538', 'note', null,
        'Startdatum teruggezet naar 10-09-2026 en terug in incasso-opvolging (rechtzetting van 22-12 teruggedraaid)',
        'cf66585a-49a4-47bc-b3c9-50df2a0faf74');
commit;

-- ===================== 2. LMS (project absicpdidnoblirngiia) =====================
begin;
-- Betaaldossier weer open zoals vóór (fase contact, check 01-03-2027, eigenaar Seppe)
update hlms_admin_dossier set
  fase = 'contact', fase_sinds = '2026-11-03T15:09:15.815974+00:00',
  volgende_check = '2027-03-01', laatste_actie_op = '2026-11-06T14:06:20.078056+00:00',
  belofte_tot = null, regeling = true, nieuw_binnen_op = null,
  gesloten_op = null, gesloten_reden = null, gesloten_door = null
 where id = '646f6cb9-8b8f-443f-bd00-0e2ad6d70ca6';
-- De regeling: vervangen (rij blijft als geschiedenis)
update hlms_admin_regeling set stand = 'vervangen', afgesloten_op = now(),
  afgesloten_tekst = 'Rechtzetting van 22-12 teruggedraaid'
 where id = '7fb10e9f-e73c-4017-b64f-c085f2208417' and stand = 'loopt';
-- De latere start (10-09-2026 t/m 28-02-2027) opheffen; de rij blijft
update hlms_student_hold set opgeheven_op = now(), dagen_verschoven = 0, crm_status = 'niet_nodig'
 where id = 'de22d460-16f2-4cae-8968-35d5f8d43d17' and opgeheven_op is null;
-- De incassokaart weer open (stond op 'nieuw')
update hlms_signaal set status = 'nieuw', gesloten_op = null, gesloten_reden = null,
  uitkomst = null, afgehandeld_door = null
 where id = '6a3f0384-62cf-4ca1-b4ff-c4dae2c634bf';
-- Controle: verwacht open_dossiers +1 en regelingen_lopend -1 t.o.v. vlak vóór het draaien
-- (op 22-12 na de rechtzetting: 46 en 6).
select (select count(*) from hlms_admin_dossier where gesloten_op is null) open_dossiers,
       (select count(*) from hlms_admin_regeling where stand = 'loopt') regelingen_lopend;
commit;

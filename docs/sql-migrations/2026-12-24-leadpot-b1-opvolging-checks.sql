-- PROJECT: crm (forex-command-center)
--
-- 2026-12-24-leadpot-b1-opvolging-checks.sql — Fase B: de opvolging-taxonomie
-- krijgt ruimte voor leadpot-opvolging en verleng-gesprekken.
--
-- LET OP: deze migratie is AL op het CRM gedraaid en gecontroleerd (24 dec
-- 2026). Dit bestand legt exact vast wat live staat.
--
-- TAXONOMIE die hieruit volgt:
--   · leadpot-taken (Mijn leadpot, op een lead) -> lijst='leadpot',
--     bron='lead', reden='leadpot_opvolgen';
--   · verlengtaken (een student, geen lead)      -> lijst='verlenging',
--     bron='verlenging', reden='verlenging_gesprek'.
--
-- De kaarten blijven gewone rijen in opvolging_taken, zodat softphone,
-- WhatsApp-brug, pogingen en agenda-boeking blijven werken; de team-daglijst
-- filtert al op lijst='dag' (alleenDaglijst) en ziet ze dus niet.

-- UP  (controle vooraf: pg_get_constraintdef van de 3 constraints noteren)
BEGIN;
ALTER TABLE public.opvolging_taken DROP CONSTRAINT opvolging_taken_lijst_chk;
ALTER TABLE public.opvolging_taken ADD  CONSTRAINT opvolging_taken_lijst_chk
  CHECK (lijst IN ('dag','leads','automation','leadpot','verlenging'));

ALTER TABLE public.opvolging_taken DROP CONSTRAINT opvolging_taken_reden_chk;
ALTER TABLE public.opvolging_taken ADD  CONSTRAINT opvolging_taken_reden_chk
  CHECK (reden IN ('wil_nog_beslissen','no_show_event','no_show_call','afgemeld',
                   'niet_ingepland','aanmelding','zoom_nabellen','zoom_geannuleerd',
                   'zoom_bevestigen','lead_bellen','lab_bellen','automation_interesse',
                   'leadpot_opvolgen','verlenging_gesprek'));

ALTER TABLE public.opvolging_taken DROP CONSTRAINT opvolging_taken_bron_chk;
ALTER TABLE public.opvolging_taken ADD  CONSTRAINT opvolging_taken_bron_chk
  CHECK (bron IN ('event','call','handmatig','lead','import','verlenging'));
COMMIT;
-- Controle achteraf: de 3 nieuwe pg_get_constraintdef's; een 'verlenging'-rij
-- (lijst/bron='verlenging', reden='verlenging_gesprek') inserten slaagt en
-- verschijnt NIET in de team-daglijst (alleenDaglijst filtert op lijst='dag').

-- DOWN  (zet elke constraint letterlijk terug naar de oude definitie)
-- Vóór de down: eerst rijen met lijst/bron/reden uit de nieuwe set verwijderen
-- of omzetten, anders faalt de CHECK.
--   BEGIN;
--   ALTER TABLE public.opvolging_taken DROP CONSTRAINT opvolging_taken_lijst_chk;
--   ALTER TABLE public.opvolging_taken ADD  CONSTRAINT opvolging_taken_lijst_chk
--     CHECK (lijst IN ('dag','leads','automation'));
--
--   ALTER TABLE public.opvolging_taken DROP CONSTRAINT opvolging_taken_reden_chk;
--   ALTER TABLE public.opvolging_taken ADD  CONSTRAINT opvolging_taken_reden_chk
--     CHECK (reden IN ('wil_nog_beslissen','no_show_event','no_show_call','afgemeld',
--                      'niet_ingepland','aanmelding','zoom_nabellen','zoom_geannuleerd',
--                      'zoom_bevestigen','lead_bellen','lab_bellen','automation_interesse'));
--
--   ALTER TABLE public.opvolging_taken DROP CONSTRAINT opvolging_taken_bron_chk;
--   ALTER TABLE public.opvolging_taken ADD  CONSTRAINT opvolging_taken_bron_chk
--     CHECK (bron IN ('event','call','handmatig','lead','import'));
--   COMMIT;

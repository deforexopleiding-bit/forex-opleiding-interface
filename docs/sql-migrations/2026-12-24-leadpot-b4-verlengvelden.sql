-- PROJECT: crm (forex-command-center)
--
-- 2026-12-24-leadpot-b4-verlengvelden.sql — Fase B: verlengstatus + volgende
-- stap op opvolging_taken, en "één open verlengtaak per student".
--
-- LET OP: deze migratie is AL op het CRM gedraaid en gecontroleerd (24 dec
-- 2026). Dit bestand legt exact vast wat live staat.
--
-- Een verlengtaak gaat over een LMS-student (geen lead), dus een eigen
-- studentsleutel. leadpot_student_id = hlms_student.id (opake LMS-referentie,
-- geen FK; cross-DB). De partial unique index borgt dat er maar één OPEN
-- verlengtaak per student kan zijn ("open" = alles behalve gearchiveerd).

-- UP
BEGIN;
ALTER TABLE public.opvolging_taken
  ADD COLUMN IF NOT EXISTS leadpot_student_id     uuid,
  ADD COLUMN IF NOT EXISTS leadpot_verleng_status text,
  ADD COLUMN IF NOT EXISTS leadpot_volgende_stap  text;

ALTER TABLE public.opvolging_taken
  ADD CONSTRAINT opvolging_taken_verleng_status_chk
  CHECK (leadpot_verleng_status IS NULL OR leadpot_verleng_status IN
         ('nog_niet_besproken','gesprek_gepland','twijfelt','verlengd','stopt'));

-- Eén open verlengtaak per student: "open" = alles behalve 'gearchiveerd'.
CREATE UNIQUE INDEX IF NOT EXISTS opvolging_taken_verleng_uniek
  ON public.opvolging_taken (leadpot_student_id)
  WHERE lijst = 'verlenging'
    AND leadpot_student_id IS NOT NULL
    AND status IN ('open','wacht_inplanning','ingepland','wacht_verplaatsing');
COMMIT;
-- Controle achteraf: twee open verlengtaken voor hetzelfde leadpot_student_id -> 23505;
-- na archiveren van de eerste kan een nieuwe wél.

-- DOWN
--   BEGIN;
--   DROP INDEX IF EXISTS public.opvolging_taken_verleng_uniek;
--   ALTER TABLE public.opvolging_taken DROP CONSTRAINT IF EXISTS opvolging_taken_verleng_status_chk;
--   ALTER TABLE public.opvolging_taken
--     DROP COLUMN IF EXISTS leadpot_volgende_stap,
--     DROP COLUMN IF EXISTS leadpot_verleng_status,
--     DROP COLUMN IF EXISTS leadpot_student_id;
--   COMMIT;

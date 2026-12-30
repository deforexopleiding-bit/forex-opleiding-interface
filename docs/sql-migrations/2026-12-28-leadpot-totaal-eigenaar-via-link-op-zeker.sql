-- 2026-12-28 · Vangnet bij de "Totaaloverzicht laadt niet"-bug.
--
-- VERMOEDELIJKE OORZAAK: api/leadpot-totaal.js is het ENIGE dat de kolom
-- leads.eigenaar_via_link_op leest. Die kolom wordt toegevoegd door
-- docs/sql-migrations/2026-12-23-leadpot-a3-attributie.sql. Als die a3-migratie
-- in de CRM-project-Supabase niet (volledig) is gedraaid, bestaat de kolom niet
-- en faalt de basis-select altijd — ook zonder filters. Dat past precies bij het
-- beeld (laadt nooit). api/leadpot-totaal.js geeft nu de echte Supabase-fout
-- terug; bevestig eerst in de view of de melding luidt:
--   "42703 column leads.eigenaar_via_link_op does not exist".
--
-- Zo ja, draai dit. Idempotent en additief: als de kolom al bestaat, is dit een
-- no-op (geen slot, geen dataverlies). Draai op de CRM-project-Supabase (waar
-- public.leads staat). Jeffrey draait dit zelf.

alter table public.leads add column if not exists eigenaar_via_link_op timestamptz;  -- wanneer mentor via link eigenaar werd

-- CONTROLE (alleen lezen): moet 1 rij geven.
-- SELECT column_name, data_type FROM information_schema.columns
--  WHERE table_schema='public' AND table_name='leads' AND column_name='eigenaar_via_link_op';

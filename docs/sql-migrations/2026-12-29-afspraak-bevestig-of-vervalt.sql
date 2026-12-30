-- 2026-12-29 · Afspraak "bevestig-of-vervalt" — fundament (additief)
--
-- DATABASE: CRM-project Supabase (forex-opleiding-interface). NIET de LMS-/
--           website-database. Draai dit bestand zelf in de SQL-editor.
--
-- CONTEXT
-- Nieuwe no-show-rem voor de ingeplande Zoom-gesprekken: de lead krijgt bij het
-- inplannen een bevestig-verzoek (WhatsApp + mail met een bevestig-link), een
-- herinnering ~2 uur vóór de deadline, en als er niet op tijd bevestigd is
-- vervalt de afspraak automatisch (status 'cancelled' + reden-code
-- 'niet-bevestigd') en komt het slot vrij. De lead krijgt dan een
-- vervallen-bericht met een her-inplan-link, en leads@ een interne melding.
--
-- De deadline = het vroegste van (inplannen + 24 uur) of (gesprekstijd − 2 uur).
-- Valt de deadline al (bijna) samen met nu — een gesprek dat < ~2 uur na het
-- inplannen staat — dan sturen we wél het bevestig-verzoek, maar annuleren we
-- NIET automatisch (het team pakt die live op).
--
-- PER-CATEGORIE SCHAKELAAR
-- De flow staat per booking_source (categorie) aan of uit. Nieuwe kolom
-- booking_sources.bevestig_flow_actief. Afspraken zonder (of met een niet-
-- geregistreerde) booking_source vallen onder de globale default in
-- app_settings.key = 'afspraak_bevestig_default'. ALLES staat standaard UIT —
-- niets gebeurt tot je een categorie aanzet (in de CRM: Leadsonderhoud →
-- Bronnen) én de omgevingsvariabele AFSPRAAK_BEVESTIG_LIVE aanzet.
--
-- SCOPE / AFBLIJVEN
--   - Raakt public.follow_up_appointments (kolommen toevoegen), een nieuwe
--     kolom op public.booking_sources, en één rij in public.app_settings.
--   - De bestaande reminder-/bevestigings-cron (cron-afspraak-reminders) en de
--     self-service (verzetten/annuleren) blijven ongemoeid.
--   - 0 incasso-writes.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS + ON CONFLICT DO NOTHING. Veilig
-- opnieuw te draaien.

BEGIN;

-- ── A. Status-/guard-kolommen op de afspraak ────────────────────────────────
ALTER TABLE public.follow_up_appointments
  ADD COLUMN IF NOT EXISTS bevestig_deadline_at       timestamptz,
  ADD COLUMN IF NOT EXISTS bevestig_auto_annuleren    boolean,
  ADD COLUMN IF NOT EXISTS bevestig_verzoek_sent_at   timestamptz,
  ADD COLUMN IF NOT EXISTS bevestig_herinnering_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS bevestigd_via              text,
  ADD COLUMN IF NOT EXISTS vervallen_sent_at          timestamptz,
  ADD COLUMN IF NOT EXISTS vervallen_intern_sent_at   timestamptz;

COMMENT ON COLUMN public.follow_up_appointments.bevestig_deadline_at IS
  'Bevestig-of-vervalt: uiterste bevestig-tijd = min(inplannen+24u, gesprek-2u). NULL = flow nog niet op deze afspraak toegepast.';
COMMENT ON COLUMN public.follow_up_appointments.bevestig_auto_annuleren IS
  'Bevestig-of-vervalt: mag deze afspraak bij uitblijven van bevestiging automatisch vervallen? FALSE bij last-minute boekingen (team pakt live op).';
COMMENT ON COLUMN public.follow_up_appointments.bevestig_verzoek_sent_at IS
  'Bevestig-of-vervalt: het bevestig-verzoek (mail/WA) is verstuurd. NULL = nog niet.';
COMMENT ON COLUMN public.follow_up_appointments.bevestig_herinnering_sent_at IS
  'Bevestig-of-vervalt: de herinnering ~2u vóór de deadline is verstuurd. NULL = nog niet.';
COMMENT ON COLUMN public.follow_up_appointments.bevestigd_via IS
  'Bevestig-of-vervalt: hoe de lead bevestigde — ''whatsapp'' (quick-reply) of ''link'' (bevestig-pagina). NULL = niet via deze flow.';
COMMENT ON COLUMN public.follow_up_appointments.vervallen_sent_at IS
  'Bevestig-of-vervalt: de afspraak is automatisch vervallen en het vervallen-bericht naar de lead is verstuurd.';
COMMENT ON COLUMN public.follow_up_appointments.vervallen_intern_sent_at IS
  'Bevestig-of-vervalt: de interne melding (leads@) van het vervallen is verstuurd.';

-- Cron-scan: snel de nog-niet-gestempelde geplande afspraken vinden.
CREATE INDEX IF NOT EXISTS idx_fu_appointments_bevestig_deadline
  ON public.follow_up_appointments (bevestig_deadline_at)
  WHERE status = 'scheduled';

-- ── B. Per-categorie schakelaar op de bron ──────────────────────────────────
-- Standaard FALSE: de flow doet niets tot je een bron aanzet (via de Bronnen-
-- tab, of met de UPDATE hieronder). Zo kan niets per ongeluk massaal afspraken
-- laten vervallen zodra deze migratie draait.
ALTER TABLE public.booking_sources
  ADD COLUMN IF NOT EXISTS bevestig_flow_actief boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.booking_sources.bevestig_flow_actief IS
  'Bevestig-of-vervalt: staat de bevestig-/vervalt-flow aan voor afspraken met deze booking_source? Standaard uit.';

-- ── C. Globale default voor afspraken zonder (bekende) booking_source ───────
-- Afspraken met booking_source NULL of een niet-geregistreerde slug vallen
-- hieronder. value = { "actief": false }. Standaard uit.
INSERT INTO public.app_settings (key, value)
VALUES ('afspraak_bevestig_default', '{"actief": false}'::jsonb)
ON CONFLICT (key) DO NOTHING;

COMMIT;

-- ============================================================================
-- LIVEGANG — eerst alleen de Dave-gesprekken (de rest blijft uit)
-- ============================================================================
-- Je kunt dit ook in de CRM doen (Leadsonderhoud → Bronnen → schakelaar
-- "Bevestig-flow" per rij). Of hier, in één keer, alleen 'dave' aanzetten:
--
--   UPDATE public.booking_sources SET bevestig_flow_actief = true  WHERE slug = 'dave';
--   -- (optioneel, expliciet de rest uit:)
--   UPDATE public.booking_sources SET bevestig_flow_actief = false WHERE slug <> 'dave';
--
-- Zet daarna in Vercel de omgevingsvariabele AFSPRAAK_BEVESTIG_LIVE = 1
-- (zonder die vlag draait de cron in dry-run: rekenen + loggen, niets sturen,
-- geen afspraken laten vervallen).
--
-- Later alles aanzetten:
--   UPDATE public.booking_sources SET bevestig_flow_actief = true;
--   UPDATE public.app_settings
--      SET value = '{"actief": true}'::jsonb
--    WHERE key = 'afspraak_bevestig_default';
--
-- ============================================================================
-- VERIFICATIE (draai NA COMMIT)
-- ============================================================================
--   SELECT column_name FROM information_schema.columns
--    WHERE table_schema='public' AND table_name='follow_up_appointments'
--      AND column_name IN ('bevestig_deadline_at','bevestig_auto_annuleren',
--        'bevestig_verzoek_sent_at','bevestig_herinnering_sent_at','bevestigd_via',
--        'vervallen_sent_at','vervallen_intern_sent_at')
--    ORDER BY column_name;   -- verwacht: 7 rijen
--
--   SELECT column_name FROM information_schema.columns
--    WHERE table_schema='public' AND table_name='booking_sources'
--      AND column_name='bevestig_flow_actief';   -- verwacht: 1 rij
--
--   SELECT value FROM public.app_settings WHERE key='afspraak_bevestig_default';
--   -- verwacht: {"actief": false}
--
-- ============================================================================
-- ROLLBACK
-- ============================================================================
--   ALTER TABLE public.follow_up_appointments
--     DROP COLUMN IF EXISTS bevestig_deadline_at,
--     DROP COLUMN IF EXISTS bevestig_auto_annuleren,
--     DROP COLUMN IF EXISTS bevestig_verzoek_sent_at,
--     DROP COLUMN IF EXISTS bevestig_herinnering_sent_at,
--     DROP COLUMN IF EXISTS bevestigd_via,
--     DROP COLUMN IF EXISTS vervallen_sent_at,
--     DROP COLUMN IF EXISTS vervallen_intern_sent_at;
--   DROP INDEX IF EXISTS public.idx_fu_appointments_bevestig_deadline;
--   ALTER TABLE public.booking_sources DROP COLUMN IF EXISTS bevestig_flow_actief;
--   DELETE FROM public.app_settings WHERE key='afspraak_bevestig_default';
-- ============================================================================

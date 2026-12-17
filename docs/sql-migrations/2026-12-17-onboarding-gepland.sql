-- 2026-12-17 — GEPLANDE AANMELDING (onboarding pas aanmaken op een dag)
--
-- Een onboarding aanmaken stuurt METEEN de welkomstmail (automation
-- on_onboarding_created), de WhatsApp en de LMS-uitnodiging. Soms moet dat pas
-- op een latere dag (Maxim, 17 dec: aanmelding met start 1/1/2027, mail pas op
-- 1/1). Deze tabel bewaart zo'n planning; de cron api/cron/onboarding-gepland.js
-- voert hem op `uitvoeren_op` uit via DEZELFDE flow als de knop Aanmelden
-- (maakOnboarding in api/onboarding-create.js). In Onboarding › Actief staat hij
-- bovenaan met "Nu aanmaken" en "Annuleren".
--
-- Enkel een nieuwe tabel: niets bestaands wordt gewijzigd of overschreven.
-- RLS aan + REVOKE: alleen de service role (de API na onboarding.create).
--
-- NIET BLOKKEREND: zonder deze tabel geeft /api/onboarding-gepland een lege
-- lijst en doet de cron niets.

-- ── CONTROLE VÓÓR ──────────────────────────────────────────────────────────
-- VERWACHT: 0 rijen (tabel bestaat nog niet).
select to_regclass('public.onboarding_geplande_aanmeldingen') as bestaat;

-- ── DE TABEL ───────────────────────────────────────────────────────────────
create table if not exists public.onboarding_geplande_aanmeldingen (
  id               uuid primary key default gen_random_uuid(),
  customer_id      uuid not null references public.customers(id) on delete cascade,
  traject_id       uuid not null references public.onboarding_trajecten(id),
  deal_id          uuid null references public.deals(id) on delete set null,
  start_date       date not null,
  uitvoeren_op     date not null,
  status           text not null default 'gepland'
                   check (status in ('gepland', 'bezig', 'uitgevoerd', 'mislukt', 'geannuleerd')),
  pogingen         integer not null default 0,
  onboarding_id    uuid null references public.onboardings(id) on delete set null,
  resultaat        jsonb null,
  fout             text null,
  notitie          text null,
  aangemaakt_door  uuid not null,
  aangemaakt_op    timestamptz not null default now(),
  gestart_op       timestamptz null,
  uitgevoerd_op    timestamptz null,
  uitgevoerd_door  text null,
  geannuleerd_op   timestamptz null,
  geannuleerd_door uuid null,
  --  Geen start vóór de dag van de welkomstmail.
  constraint onboarding_gepland_start_na_uitvoeren check (start_date >= uitvoeren_op)
);

--  Eén open planning per klant (zoals er maar één lopende onboarding mag zijn).
create unique index if not exists onboarding_gepland_een_open_per_klant
  on public.onboarding_geplande_aanmeldingen (customer_id)
  where status in ('gepland', 'bezig');

create index if not exists onboarding_gepland_te_doen
  on public.onboarding_geplande_aanmeldingen (uitvoeren_op)
  where status = 'gepland';

alter table public.onboarding_geplande_aanmeldingen enable row level security;
revoke all on public.onboarding_geplande_aanmeldingen from anon, authenticated;

-- ── CONTROLE NÁ ────────────────────────────────────────────────────────────
-- VERWACHT: bestaat = onboarding_geplande_aanmeldingen, rls = true, rijen = 0.
select to_regclass('public.onboarding_geplande_aanmeldingen') as bestaat,
       (select relrowsecurity from pg_class where oid = 'public.onboarding_geplande_aanmeldingen'::regclass) as rls,
       (select count(*) from public.onboarding_geplande_aanmeldingen) as rijen;

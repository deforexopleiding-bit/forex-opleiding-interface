-- 2026-12-24-leadpot-cf-tijdlijn.sql
--
-- Leadpot Fase B, wensen c + f: notities met tijdlijn per lead (append-only) en
-- vervolgafspraak. De tijdlijn is één leadpot-taak (opvolging_taken,
-- lijst='leadpot') met daaronder append-only pogingen (opvolging_pogingen).
--
-- NIEUW t.o.v. live (nog NIET gedraaid):
--  1. opvolging_pogingen krijgt een auteur: door_user_id + door_naam. Zelfde
--     patroon als trial_belpogingen (2026-10-26). Nullable, zodat alle bestaande
--     rijen en de team-flow (softphone/WhatsApp, die geen auteur zetten)
--     ongemoeid blijven.
--  2. soort-CHECK uitgebreid met 'notitie' (vrije notitie), 'status'
--     (statuswijziging) en 'afspraak' (vervolgafspraak). Bestaande waarden blijven.
--  3. Unieke partiële index: hoogstens één lopende leadpot-taak per lead, net als
--     opvolging_taken_leadkaart_uniek voor lijst='leads'.
--
-- CONTROLE VOORAF:
--   select column_name from information_schema.columns
--    where table_schema='public' and table_name='opvolging_pogingen'
--      and column_name in ('door_user_id','door_naam');            -- 0 rijen
--   select pg_get_constraintdef(oid) from pg_constraint
--    where conname='opvolging_pogingen_soort_chk';                 -- zonder notitie/status/afspraak
--   select indexname from pg_indexes
--    where tablename='opvolging_taken' and indexname='opvolging_taken_leadpot_uniek'; -- 0 rijen
--
-- CONTROLE ACHTERAF: dezelfde drie queries; nu 2 kolommen, CHECK mét de drie
-- nieuwe waarden, en de index bestaat.

begin;

-- VEILIGHEIDSBLOK (zoals gedraaid): stop als de aannames niet kloppen.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.opvolging_pogingen'::regclass
      and conname = 'opvolging_pogingen_soort_chk'
  ) then
    raise exception 'STOP: soort-CHECK heet anders dan opvolging_pogingen_soort_chk.';
  end if;

  if (select count(*) from pg_constraint
      where conrelid = 'public.opvolging_pogingen'::regclass and contype = 'c'
        and pg_get_constraintdef(oid) ilike '%soort%') > 1 then
    raise exception 'STOP: er staat meer dan een CHECK op soort.';
  end if;

  if exists (select 1 from pg_constraint
             where conrelid = 'public.opvolging_taken'::regclass and contype = 'c'
               and pg_get_constraintdef(oid) ilike '%status%')
     and not exists (select 1 from pg_constraint
             where conrelid = 'public.opvolging_taken'::regclass and contype = 'c'
               and pg_get_constraintdef(oid) ilike '%''open''%'
               and pg_get_constraintdef(oid) ilike '%''wacht_inplanning''%'
               and pg_get_constraintdef(oid) ilike '%''ingepland''%') then
    raise exception 'STOP: open/wacht_inplanning/ingepland zijn niet allemaal geldige statussen van opvolging_taken.';
  end if;
end $$;

alter table public.opvolging_pogingen
  add column if not exists door_user_id uuid references auth.users(id) on delete set null;
alter table public.opvolging_pogingen
  add column if not exists door_naam text;

alter table public.opvolging_pogingen drop constraint if exists opvolging_pogingen_soort_chk;
alter table public.opvolging_pogingen add constraint opvolging_pogingen_soort_chk
  check (soort in ('call','whatsapp','spraakbericht','agenda_doorgestuurd','ingepland','agenda_herinnering','notitie','status','afspraak'));

create unique index if not exists opvolging_taken_leadpot_uniek
  on public.opvolging_taken (lead_id)
  where lijst = 'leadpot' and lead_id is not null and status in ('open','wacht_inplanning','ingepland');

commit;

-- ── DOWN (handmatig draaien bij terugdraaien) ───────────────────────────────
-- begin;
--   drop index if exists public.opvolging_taken_leadpot_uniek;
--   alter table public.opvolging_pogingen drop constraint if exists opvolging_pogingen_soort_chk;
--   alter table public.opvolging_pogingen add constraint opvolging_pogingen_soort_chk
--     check (soort in ('call','whatsapp','spraakbericht','agenda_doorgestuurd','ingepland','agenda_herinnering'));
--   alter table public.opvolging_pogingen drop column if exists door_naam;
--   alter table public.opvolging_pogingen drop column if exists door_user_id;
-- commit;

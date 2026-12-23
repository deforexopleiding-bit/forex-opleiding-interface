-- ============================================================================
-- 2026-12-23-leadpot-a2-commissie-uitsluiting.sql   (UP)
-- Uitsluitlijst (instelling, geen hardcode): accounts waarvan de sales voor
-- NIEMAND meetellen en die zelf geen commissie krijgen. Beheerd door een admin
-- (super_admin/admin). Seed: Maxim (mentoraccount) + Mentor Test.
-- Wordt in Fase C gebruikt bij de omzet-/commissieberekening. Idempotent.
-- Afhankelijkheid: a1 (helper is_leadpot_admin).
-- ============================================================================

-- === CONTROLE VOORAF ===
--   select id, email, role from public.profiles
--    where lower(email) in ('maxim@deforexopleiding.nl','test@deforexopleiding.nl');

begin;

create table if not exists public.commissie_uitsluiting (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null unique references auth.users(id) on delete cascade,
  reden           text not null default '',
  aangemaakt_op   timestamptz not null default now(),
  aangemaakt_door uuid references auth.users(id)
);
comment on table public.commissie_uitsluiting is
  'Accounts die nergens meetellen voor commissie/omzet (eigenaars, testaccounts). Beheerd door admin.';

alter table public.commissie_uitsluiting enable row level security;
drop policy if exists commissie_uitsluiting_admin on public.commissie_uitsluiting;
create policy commissie_uitsluiting_admin on public.commissie_uitsluiting
  as permissive for all to authenticated
  using      ((select public.is_leadpot_admin()))
  with check ((select public.is_leadpot_admin()));

-- Seed: Maxim (mentoraccount) en Mentor Test. Idempotent.
insert into public.commissie_uitsluiting (user_id, reden)
select p.id, 'Eigenaar/testaccount: telt nergens mee'
  from public.profiles p
 where lower(p.email) in ('maxim@deforexopleiding.nl','test@deforexopleiding.nl')
on conflict (user_id) do nothing;

commit;

-- === CONTROLE ACHTERAF ===
--   select u.email, cu.reden from public.commissie_uitsluiting cu
--     join public.profiles u on u.id = cu.user_id order by u.email;
--   -- verwacht: maxim@deforexopleiding.nl + test@deforexopleiding.nl

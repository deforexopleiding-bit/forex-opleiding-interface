-- ============================================================================
-- 2026-12-23-leadpot-a1-scoping.sql   (UP)
-- Fase A, stap 1 (eerst): privacy-scoping + gedeelde rol-helpers.
--
-- Een mentor (met de rol 'mentor', ook naast 'sales') mag alleen zijn EIGEN
-- leads en opvolgtaken zien/wijzigen. Alleen super_admin/admin/manager zien alles; de
-- salesrol heft de scoping NIET op (een mentor+sales blijft dus beperkt tot
-- eigen leads). Gelijk aan a1b, de versie die live in de database draait.
-- Reden: de leads/opvolging-RLS staat nu op is_crm_staff(), en 'mentor' valt
-- daaronder, dus zonder deze migratie ziet elke mentor alle leads.
--
-- BELANGRIJK: dit zijn RESTRICTIVE policies voor rol 'authenticated'. De
-- service-role (website-route /api/lead en alle CRM-endpoints) is een ANDERE
-- databaserol en wordt NIET geraakt: de app blijft werken zoals nu. De
-- functionele afdwinging per endpoint komt in de code-PR. Idempotent.
--
-- Twee soorten helpers:
--   * met uid-parameter: alleen service_role (endpoints/definer-functies die een
--     expliciete uid doorgeven). NIET voor authenticated, zodat een ingelogde
--     gebruiker niet de rol van een willekeurige ander kan opvragen.
--   * zonder parameter: gebruikt auth.uid(), onthult dus alleen de EIGEN rol;
--     veilig voor authenticated en gebruikt in de policies.
-- In de policies staan de functies in (select ...) zodat ze één keer per query
-- draaien (init-plan) in plaats van per rij.
-- ============================================================================

-- === CONTROLE VOORAF ===
--   select tablename, policyname, cmd from pg_policies
--    where schemaname='public' and tablename in ('leads','opvolging_taken','opvolging_pogingen');

begin;

-- 1) uid-variant (service_role only) ---------------------------------------
create or replace function public.is_leadpot_mentor_scope(p_uid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select
    exists (
      select 1 from public.profiles  pr where pr.id = p_uid       and pr.role = 'mentor'
      union all
      select 1 from public.user_roles ur where ur.user_id = p_uid and ur.role = 'mentor'
    )
    and not exists (
      select 1 from public.profiles  pr where pr.id = p_uid       and pr.role in ('super_admin','admin','manager')
      union all
      select 1 from public.user_roles ur where ur.user_id = p_uid and ur.role in ('super_admin','admin','manager')
    );
$$;

create or replace function public.is_leadpot_beheerder(p_uid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles  pr where pr.id = p_uid       and pr.role in ('super_admin','admin','manager')
    union all
    select 1 from public.user_roles ur where ur.user_id = p_uid and ur.role in ('super_admin','admin','manager')
  );
$$;

create or replace function public.is_leadpot_admin(p_uid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles  pr where pr.id = p_uid       and pr.role in ('super_admin','admin')
    union all
    select 1 from public.user_roles ur where ur.user_id = p_uid and ur.role in ('super_admin','admin')
  );
$$;

-- Server-only (service-role). Supabase geeft nieuwe functies standaard EXECUTE
-- aan anon + authenticated; 'from public' haalt dat NIET weg. Daarom expliciet
-- intrekken bij anon en authenticated.
revoke all on function public.is_leadpot_mentor_scope(uuid) from public, anon, authenticated;
revoke all on function public.is_leadpot_beheerder(uuid)    from public, anon, authenticated;
revoke all on function public.is_leadpot_admin(uuid)        from public, anon, authenticated;
grant execute on function public.is_leadpot_mentor_scope(uuid) to service_role;
grant execute on function public.is_leadpot_beheerder(uuid)    to service_role;
grant execute on function public.is_leadpot_admin(uuid)        to service_role;

-- 2) parameterloze variant (auth.uid(); veilig voor authenticated) ----------
create or replace function public.is_leadpot_mentor_scope()
returns boolean language sql stable security definer set search_path = public as $$
  select public.is_leadpot_mentor_scope(auth.uid());
$$;

create or replace function public.is_leadpot_beheerder()
returns boolean language sql stable security definer set search_path = public as $$
  select public.is_leadpot_beheerder(auth.uid());
$$;

create or replace function public.is_leadpot_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select public.is_leadpot_admin(auth.uid());
$$;

-- No-arg varianten: authenticated moet ze kunnen aanroepen (RLS-policies draaien
-- als de ingelogde gebruiker). Alleen anon uitsluiten.
revoke all on function public.is_leadpot_mentor_scope() from public, anon;
revoke all on function public.is_leadpot_beheerder()    from public, anon;
revoke all on function public.is_leadpot_admin()        from public, anon;
grant execute on function public.is_leadpot_mentor_scope() to authenticated, service_role;
grant execute on function public.is_leadpot_beheerder()    to authenticated, service_role;
grant execute on function public.is_leadpot_admin()        to authenticated, service_role;

-- 3) RESTRICTIVE policies (ge-AND'd met de bestaande is_crm_staff()-policies) -
drop policy if exists leads_mentor_eigen on public.leads;
create policy leads_mentor_eigen on public.leads
  as restrictive for all to authenticated
  using      (not (select public.is_leadpot_mentor_scope()) or eigenaar_id = (select auth.uid()))
  with check (not (select public.is_leadpot_mentor_scope()) or eigenaar_id = (select auth.uid()));

drop policy if exists opvolging_taken_mentor_eigen on public.opvolging_taken;
create policy opvolging_taken_mentor_eigen on public.opvolging_taken
  as restrictive for all to authenticated
  using      (not (select public.is_leadpot_mentor_scope()) or eigenaar_id = (select auth.uid()))
  with check (not (select public.is_leadpot_mentor_scope()) or eigenaar_id = (select auth.uid()));

drop policy if exists opvolging_pogingen_mentor_eigen on public.opvolging_pogingen;
create policy opvolging_pogingen_mentor_eigen on public.opvolging_pogingen
  as restrictive for all to authenticated
  using (
    not (select public.is_leadpot_mentor_scope())
    or exists (select 1 from public.opvolging_taken t
                where t.id = opvolging_pogingen.taak_id and t.eigenaar_id = (select auth.uid()))
  )
  with check (
    not (select public.is_leadpot_mentor_scope())
    or exists (select 1 from public.opvolging_taken t
                where t.id = opvolging_pogingen.taak_id and t.eigenaar_id = (select auth.uid()))
  );

commit;

-- === CONTROLE ACHTERAF ===
-- 1) Policies bestaan (verwacht 3 rijen, permissive = RESTRICTIVE):
--   select tablename, policyname, permissive, cmd from pg_policies
--    where policyname like '%mentor_eigen%' order by tablename;
--
-- 2) Scoping-vlag per mentor (verwacht: de 6 echte mentoren true; Maxim
--    bc87db03 (manager) en de super_admin false):
--   select p.email, public.is_leadpot_mentor_scope(p.id) as gescoped
--     from public.profiles p
--    where p.role='mentor' or p.id in (select user_id from public.user_roles where role='mentor')
--    order by p.email;
--
-- 3) Zichtbaarheid PER ROL (spiegelt de policy). Verwacht: mentoren zien alleen
--    hun eigen aantal; manager/sales/admin het totaal:
--   select p.email, p.role,
--          case when public.is_leadpot_mentor_scope(p.id)
--               then (select count(*) from public.leads l where l.eigenaar_id = p.id and l.verwijderd_op is null)
--               else (select count(*) from public.leads where verwijderd_op is null)
--          end as leads_zichtbaar
--     from public.profiles p
--    where p.is_active
--      and (p.role in ('mentor','manager','sales','super_admin','admin')
--           or p.id in (select user_id from public.user_roles
--                        where role in ('mentor','manager','sales','super_admin','admin')))
--    order by (p.role='mentor') desc, p.email;
--
-- 4) Service-role niet geraakt (verwacht: geen van deze 3 policies heeft
--    'service_role' in de rollen-lijst):
--   select policyname, roles from pg_policies where policyname like '%mentor_eigen%';
```

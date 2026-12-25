-- 2026-12-25-leadpot-d-verlenging.sql
--
-- Leadpot Fase B, wens d: de mentor kan de 7-daagse van zijn lead verlengen,
-- hoogstens 2x per lead (admin/manager onbeperkt). Elke verlenging is een
-- append-only poging in de leadpot-tijdlijn (nieuwe soort 'verlenging'), zodat de
-- teller niet te vervalsen is en meteen zichtbaar staat.
--
-- DRIE DINGEN
--  1. opvolging_pogingen_soort_chk uitbreiden met 'verlenging'.
--  2. De append-only trigger (2026-12-25-...-append-only.sql) 'verlenging' laten
--     meebeschermen: toevoegen/wijzigen/verwijderen alleen via service_role.
--  3. leadpot_verleng_reserveren(): telt de bestaande mentor-verlengingen en
--     schrijft de nieuwe poging ONDER EEN advisory lock per lead, zodat twee
--     gelijktijdige kliks samen nooit een 3e verlenging kunnen maken. De teller
--     telt ALLE 'verlenging'-pogingen van niet-admin/manager-auteurs op de lead
--     (niet alleen de huidige eigenaar), zodat een eigenaarswissel de limiet niet
--     reset. Wie admin/manager is (is_leadpot_beheerder) wordt niet beperkt en
--     telt niet mee in de mentorlimiet.
--
-- De endpoint-volgorde (LMS-schrijf vs poging loggen) en de terugval staan in de
-- PR-omschrijving; de rpc hier schrijft alleen de poging onder de lock.
--
-- CONTROLE VOORAF (uitvoerbaar): 'verlenging' zit nog NIET in de CHECK, rpc nog niet.
select
  (select pg_get_constraintdef(oid) ilike '%''verlenging''%'
     from pg_constraint where conname = 'opvolging_pogingen_soort_chk') as check_heeft_verlenging,
  exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname = 'leadpot_verleng_reserveren') as rpc_bestaat;

begin;

-- VEILIGHEIDSBLOK: stop als de aannames niet kloppen.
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

  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'opvolging_pogingen_tijdlijn_append_only'
  ) then
    raise exception 'STOP: append-only triggerfunctie ontbreekt; draai eerst 2026-12-25-leadpot-cf-tijdlijn-append-only.sql.';
  end if;

  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'is_leadpot_beheerder'
      and pg_get_function_identity_arguments(p.oid) = 'p_uid uuid'
  ) then
    raise exception 'STOP: is_leadpot_beheerder(uuid) ontbreekt; draai eerst 2026-12-23-leadpot-a1-scoping.sql.';
  end if;
end $$;

-- ── 1 · soort-CHECK uitbreiden met 'verlenging' ─────────────────────────────
alter table public.opvolging_pogingen drop constraint opvolging_pogingen_soort_chk;
alter table public.opvolging_pogingen add constraint opvolging_pogingen_soort_chk
  check (soort in ('call','whatsapp','spraakbericht','agenda_doorgestuurd','ingepland',
                   'agenda_herinnering','notitie','status','afspraak','verlenging'));

-- ── 2 · append-only trigger: 'verlenging' meebeschermen ─────────────────────
-- Alleen de functie vervangen; de trigger blijft hieraan gekoppeld.
create or replace function public.opvolging_pogingen_tijdlijn_append_only()
returns trigger
language plpgsql
as $fn$
begin
  if public.leadpot_rol_mag_bypass() then
    return case when tg_op = 'DELETE' then old else new end;
  end if;

  if (tg_op = 'INSERT'
        and new.soort in ('notitie', 'status', 'afspraak', 'verlenging'))
     or (tg_op = 'UPDATE'
        and (old.soort in ('notitie', 'status', 'afspraak', 'verlenging')
             or new.soort in ('notitie', 'status', 'afspraak', 'verlenging')))
     or (tg_op = 'DELETE'
        and old.soort in ('notitie', 'status', 'afspraak', 'verlenging')) then
    raise exception
      'Tijdlijn-pogingen (notitie/status/afspraak/verlenging) zijn append-only; toevoegen, wijzigen of verwijderen kan alleen via service_role.'
      using errcode = '42501';
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$fn$;

-- ── 3 · reserve-rpc: tel + schrijf onder advisory lock ──────────────────────
-- Alleen service_role; draait als service_role (bypass), dus de insert passeert
-- de append-only trigger. SECURITY INVOKER (geen DEFINER): drift-check ongemoeid.
create or replace function public.leadpot_verleng_reserveren(
  p_taak_id       uuid,
  p_lead_id       uuid,
  p_door_user_id  uuid,
  p_door_naam     text,
  p_resultaat     text
) returns jsonb
language plpgsql
as $fn$
declare
  _beperkt boolean;
  _aantal  integer;
  _pog     uuid;
begin
  -- Serialiseer per lead: twee gelijktijdige kliks tellen en schrijven om de beurt.
  perform pg_advisory_xact_lock(hashtext('leadpot_verleng'), hashtext(p_lead_id::text));

  -- De taak moet echt bij deze lead horen en een leadpot-taak zijn; anders zou je
  -- via een vreemde taak_id de limiet van een andere lead kunnen omzeilen.
  if not exists (
    select 1 from public.opvolging_taken t
     where t.id = p_taak_id and t.lead_id = p_lead_id and t.lijst = 'leadpot'
  ) then
    raise exception 'leadpot_verleng_reserveren: taak hoort niet bij deze lead of is geen leadpot-taak.';
  end if;

  -- Beperkte gebruiker = iedereen die geen admin/manager is (ook sales zonder
  -- mentorrol). Limiet en teller gebruiken exact dezelfde regel.
  _beperkt := not public.is_leadpot_beheerder(p_door_user_id);

  -- Alle verlengingen op deze lead door beperkte gebruikers, over alle
  -- leadpot-taken van de lead (eigenaarswissel reset de limiet dus niet).
  select count(*) into _aantal
    from public.opvolging_pogingen pog
    join public.opvolging_taken t on t.id = pog.taak_id
   where t.lead_id = p_lead_id
     and t.lijst = 'leadpot'
     and pog.soort = 'verlenging'
     and pog.door_user_id is not null
     and not public.is_leadpot_beheerder(pog.door_user_id);

  if _beperkt and _aantal >= 2 then
    return jsonb_build_object('ok', false, 'reden', 'limiet', 'aantal', _aantal);
  end if;

  insert into public.opvolging_pogingen
    (taak_id, soort, resultaat, automatisch, richting, door_user_id, door_naam)
  values (p_taak_id, 'verlenging', p_resultaat, false, 'uit', p_door_user_id, p_door_naam)
  returning id into _pog;

  update public.opvolging_taken set updated_at = now() where id = p_taak_id;

  return jsonb_build_object(
    'ok', true,
    'poging_id', _pog,
    'aantal', _aantal + (case when _beperkt then 1 else 0 end)
  );
end;
$fn$;

revoke all    on function public.leadpot_verleng_reserveren(uuid, uuid, uuid, text, text) from public, anon, authenticated;
grant  execute on function public.leadpot_verleng_reserveren(uuid, uuid, uuid, text, text) to service_role;

commit;

-- CONTROLE ACHTERAF (uitvoerbaar): CHECK bevat 'verlenging', rpc bestaat, trigger enabled,
-- en de rpc is alleen voor service_role (anon/authenticated kunnen hem niet uitvoeren).
select
  (select pg_get_constraintdef(oid) ilike '%''verlenging''%'
     from pg_constraint where conname = 'opvolging_pogingen_soort_chk') as check_heeft_verlenging,
  exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname = 'leadpot_verleng_reserveren') as rpc_bestaat,
  (select count(*) from pg_trigger
     where tgrelid = 'public.opvolging_pogingen'::regclass
       and tgname = 'opvolging_pogingen_tijdlijn_append_only'
       and tgenabled = 'O') as trigger_enabled,
  has_function_privilege('anon',
    'public.leadpot_verleng_reserveren(uuid,uuid,uuid,text,text)', 'execute') as anon_mag,
  has_function_privilege('authenticated',
    'public.leadpot_verleng_reserveren(uuid,uuid,uuid,text,text)', 'execute') as authenticated_mag,
  has_function_privilege('service_role',
    'public.leadpot_verleng_reserveren(uuid,uuid,uuid,text,text)', 'execute') as service_role_mag;


-- ============================================================================
-- ROOKTEST — binnen begin/rollback, laat NIETS staan. Bewijst:
--   A. append-only dekt nu ook 'verlenging' (mentor kan er niet direct een
--      insertten via PostgREST);
--   B. leadpot_verleng_reserveren laat een mentor hoogstens 2x toe (3e =
--      reden 'limiet') en beperkt admin/manager niet.
-- Verwachte uitvoer: 'OK:'-notices, dan 'ALLE ROOKTESTEN GESLAAGD'.
-- ============================================================================
begin;

do $rook$
declare
  _mentor uuid;
  _admin  uuid;
  _lead   uuid := gen_random_uuid();
  _ander  uuid := gen_random_uuid();
  _taak   uuid;
  _r      jsonb;
begin
  select p.id into _mentor from public.profiles p
   where public.is_leadpot_mentor_scope(p.id) limit 1;
  if _mentor is null then
    raise exception 'ROOKTEST AFGEBROKEN: geen leadpot-mentor in profiles.';
  end if;
  select p.id into _admin from public.profiles p
   where public.is_leadpot_beheerder(p.id) limit 1;
  if _admin is null then
    raise exception 'ROOKTEST AFGEBROKEN: geen admin/manager in profiles.';
  end if;

  -- leadpot-taak van die mentor (als superuser; bypass laat de insert door).
  insert into public.opvolging_taken
    (lijst, lead_id, eigenaar_id, reden, bron, status, later, naam)
  values ('leadpot', _lead, _mentor, 'leadpot_opvolgen', 'lead', 'open', false, 'Rooktest verleng')
  returning id into _taak;

  -- ── B. limiet in de rpc (als superuser) ────────────────────────────────────
  -- Test 1: 1e beperkte verlenging toegestaan (aantal=1).
  _r := public.leadpot_verleng_reserveren(_taak, _lead, _mentor, 'Mentor', 'verlenging 1');
  if (_r->>'ok')::boolean is not true or (_r->>'aantal')::int <> 1 then
    raise exception 'ROOKTEST FOUT: 1e verlenging onverwacht: %', _r;
  end if;

  -- Test 2: 2e beperkte verlenging toegestaan (aantal=2).
  _r := public.leadpot_verleng_reserveren(_taak, _lead, _mentor, 'Mentor', 'verlenging 2');
  if (_r->>'ok')::boolean is not true or (_r->>'aantal')::int <> 2 then
    raise exception 'ROOKTEST FOUT: 2e verlenging onverwacht: %', _r;
  end if;

  -- Test 3: 3e beperkte verlenging geweigerd (limiet).
  _r := public.leadpot_verleng_reserveren(_taak, _lead, _mentor, 'Mentor', 'verlenging 3');
  if (_r->>'ok')::boolean is not false or (_r->>'reden') <> 'limiet' then
    raise exception 'ROOKTEST FOUT: 3e verlenging werd niet geweigerd: %', _r;
  end if;

  -- Test 4: admin/manager is onbeperkt en telt niet mee in de limiet.
  _r := public.leadpot_verleng_reserveren(_taak, _lead, _admin, 'Admin', 'admin-verlenging');
  if (_r->>'ok')::boolean is not true then
    raise exception 'ROOKTEST FOUT: admin-verlenging werd geweigerd: %', _r;
  end if;

  -- Test 5: na de admin-verlenging blijft een beperkte verlenging geweigerd,
  -- aantal nog steeds 2 (de admin-verlenging telt niet mee).
  _r := public.leadpot_verleng_reserveren(_taak, _lead, _mentor, 'Mentor', 'verlenging na admin');
  if (_r->>'ok')::boolean is not false or (_r->>'reden') <> 'limiet'
     or (_r->>'aantal')::int <> 2 then
    raise exception 'ROOKTEST FOUT: admin-verlenging telde mee in de mentorlimiet: %', _r;
  end if;

  -- Test 6: een vreemde lead_id (taak hoort er niet bij) moet falen.
  begin
    _r := public.leadpot_verleng_reserveren(_taak, _ander, _mentor, 'Mentor', 'vreemde lead');
    raise exception 'ROOKTEST FOUT: verlenging met vreemde lead_id SLAAGDE: %', _r;
  exception
    when raise_exception then
      if sqlerrm not like '%hoort niet bij deze lead%' then
        raise exception 'ROOKTEST FOUT: vreemde lead_id faalde om de verkeerde reden: % [%].', sqlerrm, sqlstate;
      end if;
  end;

  -- ── A. append-only op 'verlenging' als mentor (laatst; blijft authenticated) ─
  perform set_config('request.jwt.claims',
                     json_build_object('sub', _mentor, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  begin
    insert into public.opvolging_pogingen (taak_id, soort, resultaat, richting, door_user_id, door_naam)
    values (_taak, 'verlenging', 'vervalst', 'uit', _mentor, 'Niet ik');
    raise exception 'ROOKTEST FOUT: directe INSERT van verlenging als mentor SLAAGDE.';
  exception
    when insufficient_privilege then
      if sqlerrm not like '%alleen via service_role%' then
        raise exception 'ROOKTEST FOUT: verlenging-INSERT geweigerd door iets anders dan de trigger: % [%].', sqlerrm, sqlstate;
      end if;
  end;

  raise notice 'ALLE ROOKTESTEN GESLAAGD';
end;
$rook$;

rollback;

-- RESIDU-CHECK (uitvoerbaar, na de rollback): de rooktest mag niets hebben laten
-- staan. Verwacht 0.
select count(*) as rooktest_resten
  from public.opvolging_taken where naam = 'Rooktest verleng';

-- ── DOWN (handmatig draaien bij terugdraaien) ───────────────────────────────
-- Vóór de down: eerst 'verlenging'-pogingen verwijderen of omzetten, anders faalt
-- de CHECK.
-- begin;
--   drop function if exists public.leadpot_verleng_reserveren(uuid, uuid, uuid, text, text);
--   create or replace function public.opvolging_pogingen_tijdlijn_append_only()
--   returns trigger language plpgsql as $fn$
--   begin
--     if public.leadpot_rol_mag_bypass() then
--       return case when tg_op = 'DELETE' then old else new end;
--     end if;
--     if (tg_op = 'INSERT' and new.soort in ('notitie','status','afspraak'))
--        or (tg_op = 'UPDATE' and (old.soort in ('notitie','status','afspraak')
--                                  or new.soort in ('notitie','status','afspraak')))
--        or (tg_op = 'DELETE' and old.soort in ('notitie','status','afspraak')) then
--       raise exception 'Tijdlijn-pogingen (notitie/status/afspraak) zijn append-only; toevoegen, wijzigen of verwijderen kan alleen via service_role.'
--         using errcode = '42501';
--     end if;
--     return case when tg_op = 'DELETE' then old else new end;
--   end; $fn$;
--   alter table public.opvolging_pogingen drop constraint opvolging_pogingen_soort_chk;
--   alter table public.opvolging_pogingen add constraint opvolging_pogingen_soort_chk
--     check (soort in ('call','whatsapp','spraakbericht','agenda_doorgestuurd','ingepland',
--                      'agenda_herinnering','notitie','status','afspraak'));
-- commit;

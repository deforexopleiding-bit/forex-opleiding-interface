-- 2026-12-25-leadpot-cf-tijdlijn-append-only.sql
--
-- Leadpot Fase B, wens c: de tijdlijn mag NOOIT overschreven, vervalst of gewist
-- worden. Dit timmert de directe PostgREST-gaten dicht; onze endpoints schrijven
-- uitsluitend via service_role (supabaseAdmin) en veranderen niet.
--
-- WAAROM
-- Op opvolging_pogingen en opvolging_taken staan 'for all'-policies voor
-- authenticated (staff + eigen-taak restrictive). Een ingelogde mentor kan
-- daardoor met zijn eigen token, buiten onze endpoints om:
--   • een poging met soort notitie/status/afspraak INSERTEN met een vervalste
--     door_user_id / door_naam / tijdstip;
--   • zo'n poging UPDATEN of DELETEN;
--   • zijn leadpot-taak DELETEN, wat via de FK (on delete cascade) de hele
--     tijdlijn meesleept. LET OP: een RI-cascade draait als de TABELEIGENAAR
--     (current_user = owner), niet als de mentor, dus een trigger op
--     opvolging_pogingen alleen zou die cascade doorlaten. Daarom blokkeren we
--     het verwijderen van de leadpot-TAAK zelf, vóór de cascade.
--
-- UITZONDERING
-- Rollen die RLS sowieso omzeilen mogen alles: service_role (rolbypassrls) en de
-- superuser-rol van migraties/SQL-editor (rolsuper). Alleen authenticated/anon
-- (mentoren via PostgREST) worden geraakt. SECURITY INVOKER (geen DEFINER): de
-- drift-check negeert triggerfuncties sowieso (sectie 5: prorettype <> trigger).
--
-- CONTROLE VOORAF (beide verwacht 0 rijen):
--   select tgname from pg_trigger
--    where tgrelid = 'public.opvolging_pogingen'::regclass
--      and tgname = 'opvolging_pogingen_tijdlijn_append_only';
--   select tgname from pg_trigger
--    where tgrelid = 'public.opvolging_taken'::regclass
--      and tgname = 'opvolging_taken_leadpot_beschermd';

begin;

-- ── 1 · Helper: mag de huidige rol RLS omzeilen? ────────────────────────────
create or replace function public.leadpot_rol_mag_bypass()
returns boolean
language sql
stable
as $fn$
  select coalesce(bool_or(r.rolsuper or r.rolbypassrls), false)
    from pg_roles r
   where r.rolname = current_user;
$fn$;

-- ── 2 · opvolging_pogingen: tijdlijn-soorten zijn append-only ───────────────
create or replace function public.opvolging_pogingen_tijdlijn_append_only()
returns trigger
language plpgsql
as $fn$
begin
  if public.leadpot_rol_mag_bypass() then
    return case when tg_op = 'DELETE' then old else new end;
  end if;

  if (tg_op = 'INSERT'
        and new.soort in ('notitie', 'status', 'afspraak'))
     or (tg_op = 'UPDATE'
        and (old.soort in ('notitie', 'status', 'afspraak')
             or new.soort in ('notitie', 'status', 'afspraak')))
     or (tg_op = 'DELETE'
        and old.soort in ('notitie', 'status', 'afspraak')) then
    raise exception
      'Tijdlijn-pogingen (notitie/status/afspraak) zijn append-only; toevoegen, wijzigen of verwijderen kan alleen via service_role.'
      using errcode = '42501';  -- insufficient_privilege
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$fn$;

drop trigger if exists opvolging_pogingen_tijdlijn_append_only on public.opvolging_pogingen;
create trigger opvolging_pogingen_tijdlijn_append_only
  before insert or update or delete on public.opvolging_pogingen
  for each row execute function public.opvolging_pogingen_tijdlijn_append_only();

-- ── 3 · opvolging_taken: leadpot-taak niet wisbaar/herkoppelbaar ────────────
-- Blokkeert het verwijderen van een leadpot-taak (anders sleept de cascade de
-- tijdlijn mee) en het herkoppelen ervan (lijst of lead_id wijzigen). Andere
-- kolommen (status, due, leadpot_volgende_stap, updated_at) blijven muteerbaar;
-- onze afspraak-actie doet dat toch via service_role.
create or replace function public.opvolging_taken_leadpot_beschermd()
returns trigger
language plpgsql
as $fn$
begin
  if public.leadpot_rol_mag_bypass() then
    return case when tg_op = 'DELETE' then old else new end;
  end if;

  if tg_op = 'DELETE' and old.lijst = 'leadpot' then
    raise exception
      'Een leadpot-taak kan niet verwijderd worden (tijdlijn blijft bewaard); alleen via service_role.'
      using errcode = '42501';
  end if;

  if tg_op = 'UPDATE' and old.lijst = 'leadpot'
     and (new.lijst is distinct from old.lijst
          or new.lead_id is distinct from old.lead_id) then
    raise exception
      'De lijst of lead van een leadpot-taak kan niet gewijzigd worden; alleen via service_role.'
      using errcode = '42501';
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$fn$;

drop trigger if exists opvolging_taken_leadpot_beschermd on public.opvolging_taken;
create trigger opvolging_taken_leadpot_beschermd
  before update or delete on public.opvolging_taken
  for each row execute function public.opvolging_taken_leadpot_beschermd();

commit;

-- CONTROLE ACHTERAF (elk 1 rij, tgenabled = 'O'):
--   select tgname, tgenabled from pg_trigger
--    where tgrelid = 'public.opvolging_pogingen'::regclass
--      and tgname = 'opvolging_pogingen_tijdlijn_append_only';
--   select tgname, tgenabled from pg_trigger
--    where tgrelid = 'public.opvolging_taken'::regclass
--      and tgname = 'opvolging_taken_leadpot_beschermd';


-- ============================================================================
-- ROOKTEST — bewijst dat een MENTOR (role authenticated + jwt-claims) de
-- tijdlijn niet kan insertten/updaten/deleten en zijn leadpot-taak niet kan
-- verwijderen. Draait binnen begin/rollback: laat NIETS staan. Veilig op
-- productie. Verwachte uitvoer: zes 'OK:'-notices, dan 'ALLE ROOKTESTEN
-- GESLAAGD'. Elke andere uitkomst gooit een exception.
-- ============================================================================
begin;

do $rook$
declare
  _uid  uuid;
  _lead uuid := gen_random_uuid();   -- lead_id heeft geen FK, random mag
  _taak uuid;
  _pog  uuid;
begin
  -- Kies een echte leadpot-mentor; anders passeert RLS niet en meet de test niets.
  select p.id into _uid
    from public.profiles p
   where public.is_leadpot_mentor_scope(p.id)
   limit 1;
  if _uid is null then
    raise exception 'ROOKTEST AFGEBROKEN: geen leadpot-mentor in profiles om als te testen.';
  end if;

  -- Testdata als superuser (bypass laat de trigger door): een leadpot-taak van
  -- die mentor met één notitie-poging eronder.
  insert into public.opvolging_taken
    (lijst, lead_id, eigenaar_id, reden, bron, status, later, naam)
  values ('leadpot', _lead, _uid, 'leadpot_opvolgen', 'lead', 'open', false, 'Rooktest lead')
  returning id into _taak;

  insert into public.opvolging_pogingen
    (taak_id, soort, resultaat, automatisch, richting, door_user_id, door_naam)
  values (_taak, 'notitie', 'rooktest basis', false, 'uit', _uid, 'Rooktest')
  returning id into _pog;

  -- Word de mentor: role authenticated + jwt-claims (zodat RLS passeert en de
  -- trigger de blokkade is, niet RLS).
  perform set_config('request.jwt.claims',
                     json_build_object('sub', _uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);

  -- 1) INSERT notitie moet falen
  begin
    insert into public.opvolging_pogingen (taak_id, soort, resultaat, richting, door_user_id, door_naam)
    values (_taak, 'notitie', 'vervalst', 'uit', _uid, 'Niet ik');
    raise exception 'ROOKTEST FOUT: INSERT van notitie als mentor SLAAGDE.';
  exception
    when insufficient_privilege then raise notice 'OK: INSERT notitie geweigerd (%).', sqlerrm;
    when others then raise exception 'ROOKTEST FOUT: INSERT faalde om andere reden: % [%].', sqlerrm, sqlstate;
  end;

  -- 2) UPDATE notitie moet falen
  begin
    update public.opvolging_pogingen set resultaat = 'herschreven' where id = _pog;
    raise exception 'ROOKTEST FOUT: UPDATE van notitie als mentor SLAAGDE.';
  exception
    when insufficient_privilege then raise notice 'OK: UPDATE notitie geweigerd (%).', sqlerrm;
    when others then raise exception 'ROOKTEST FOUT: UPDATE faalde om andere reden: % [%].', sqlerrm, sqlstate;
  end;

  -- 3) DELETE notitie moet falen
  begin
    delete from public.opvolging_pogingen where id = _pog;
    raise exception 'ROOKTEST FOUT: DELETE van notitie als mentor SLAAGDE.';
  exception
    when insufficient_privilege then raise notice 'OK: DELETE notitie geweigerd (%).', sqlerrm;
    when others then raise exception 'ROOKTEST FOUT: DELETE faalde om andere reden: % [%].', sqlerrm, sqlstate;
  end;

  -- 4) DELETE van de leadpot-taak moet falen (anders sleept de cascade de tijdlijn mee)
  begin
    delete from public.opvolging_taken where id = _taak;
    raise exception 'ROOKTEST FOUT: DELETE van leadpot-taak als mentor SLAAGDE.';
  exception
    when insufficient_privilege then raise notice 'OK: DELETE leadpot-taak geweigerd (%).', sqlerrm;
    when others then raise exception 'ROOKTEST FOUT: taak-DELETE faalde om andere reden: % [%].', sqlerrm, sqlstate;
  end;

  -- 5) Herkoppelen (lead_id wijzigen) moet falen
  begin
    update public.opvolging_taken set lead_id = gen_random_uuid() where id = _taak;
    raise exception 'ROOKTEST FOUT: lead_id wijzigen op leadpot-taak als mentor SLAAGDE.';
  exception
    when insufficient_privilege then raise notice 'OK: lead_id wijzigen geweigerd (%).', sqlerrm;
    when others then raise exception 'ROOKTEST FOUT: reparent-UPDATE faalde om andere reden: % [%].', sqlerrm, sqlstate;
  end;

  -- 6) Controle: een onschuldige kolom (status) MAG de mentor nog wel, zodat we
  --    niet per ongeluk alles dichtgooien.
  begin
    update public.opvolging_taken set status = 'wacht_inplanning' where id = _taak;
    raise notice 'OK: status wijzigen op leadpot-taak toegestaan voor mentor.';
  exception
    when others then raise exception 'ROOKTEST FOUT: status wijzigen werd onterecht geweigerd: % [%].', sqlerrm, sqlstate;
  end;

  raise notice 'ALLE ROOKTESTEN GESLAAGD';
end;
$rook$;

rollback;

-- ── DOWN (handmatig draaien bij terugdraaien) ───────────────────────────────
-- begin;
--   drop trigger if exists opvolging_taken_leadpot_beschermd on public.opvolging_taken;
--   drop trigger if exists opvolging_pogingen_tijdlijn_append_only on public.opvolging_pogingen;
--   drop function if exists public.opvolging_taken_leadpot_beschermd();
--   drop function if exists public.opvolging_pogingen_tijdlijn_append_only();
--   drop function if exists public.leadpot_rol_mag_bypass();
-- commit;

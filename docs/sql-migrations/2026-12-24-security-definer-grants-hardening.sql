-- ============================================================================
-- 2026-12-24-security-definer-grants-hardening.sql   (UP)
--
-- WAAROM
-- Supabase geeft een NIEUWE functie standaard EXECUTE aan anon + authenticated
-- (via ALTER DEFAULT PRIVILEGES). Een functie die met `revoke ... from public`
-- werd aangemaakt houdt die expliciete anon/authenticated-grants. Daardoor waren
-- diverse SECURITY DEFINER functies via /rest/v1/rpc aanroepbaar door anon.
-- De ERNSTIGSTE was run_schema_migration(text): `EXECUTE sql` als owner, dus
-- willekeurige SQL voor iedereen met de publieke anon-sleutel (RCE).
--
-- In de live DB al hersteld; deze migratie legt de rechten vast zodat de repo
-- gelijk is aan live. Idempotent (DO + to_regprocedure, revoke/grant herhaalbaar)
-- en veilig op een omgeving waar een functie niet bestaat.
--
-- De leadpot-functies (a1/a3/a4/a5) zijn hier NIET bij; die staan al goed in hun
-- eigen migratiebestanden.
-- ============================================================================

-- === CONTROLE VOORAF (noteer de huidige rechten) ===
--   select n.nspname||'.'||p.proname as fn,
--          pg_get_function_identity_arguments(p.oid) as args,
--          has_function_privilege('anon',p.oid,'EXECUTE')          as anon,
--          has_function_privilege('authenticated',p.oid,'EXECUTE') as auth,
--          has_function_privilege('service_role',p.oid,'EXECUTE')  as service
--   from pg_proc p join pg_namespace n on n.oid=p.pronamespace
--   where n.nspname='public' and p.proname in
--    ('run_schema_migration','trial_opruimen','mark_resolved_skipped_invoices',
--     'get_user_all_roles','can_access_task','is_task_assignee',
--     'user_has_permission','lms_ik_was_er','lms_verleng_toegang')
--   order by p.proname;

begin;

-- 1) KRITIEK, alleen service_role (anon + authenticated eraf).
do $$
declare f text;
begin
  foreach f in array array[
    'public.run_schema_migration(text)',
    'public.trial_opruimen(int)',
    'public.mark_resolved_skipped_invoices()'
  ] loop
    if to_regprocedure(f) is not null then
      execute format('revoke all on function %s from public, anon, authenticated', f);
      execute format('grant execute on function %s to service_role', f);
    end if;
  end loop;
end $$;

-- 2) Anon eraf; authenticated + service_role blijven (RLS-helpers en
--    ingelogde-gebruiker-functies).
do $$
declare f text;
begin
  foreach f in array array[
    'public.get_user_all_roles(uuid)',
    'public.can_access_task(uuid,uuid)',
    'public.is_task_assignee(uuid,uuid)',
    'public.user_has_permission(uuid,text)',
    'public.lms_ik_was_er()',
    'public.lms_verleng_toegang()'
  ] loop
    if to_regprocedure(f) is not null then
      execute format('revoke all on function %s from anon', f);
      execute format('grant execute on function %s to authenticated, service_role', f);
    end if;
  end loop;
end $$;

commit;

-- === CONTROLE ACHTERAF ===
-- Zelfde query als vooraf. Verwacht:
--   run_schema_migration / trial_opruimen / mark_resolved_skipped_invoices
--       -> anon=f, auth=f, service=t
--   de overige zes -> anon=f, auth=t, service=t


-- ============================================================================
-- DOWN
-- WAARSCHUWING: deze down HEROPENT de ingetrokken rechten. Voor
-- run_schema_migration betekent dat opnieuw willekeurige SQL via de publieke
-- anon-sleutel (RCE). Alleen draaien bij een volledige, bewuste rollback.
-- ============================================================================
-- begin;
-- do $$
-- declare f text;
-- begin
--   foreach f in array array[
--     'public.run_schema_migration(text)',
--     'public.trial_opruimen(int)',
--     'public.mark_resolved_skipped_invoices()'
--   ] loop
--     if to_regprocedure(f) is not null then
--       execute format('grant execute on function %s to anon, authenticated', f);
--     end if;
--   end loop;
-- end $$;
-- do $$
-- declare f text;
-- begin
--   foreach f in array array[
--     'public.get_user_all_roles(uuid)',
--     'public.can_access_task(uuid,uuid)',
--     'public.is_task_assignee(uuid,uuid)',
--     'public.user_has_permission(uuid,text)',
--     'public.lms_ik_was_er()',
--     'public.lms_verleng_toegang()'
--   ] loop
--     if to_regprocedure(f) is not null then
--       execute format('grant execute on function %s to anon', f);
--     end if;
--   end loop;
-- end $$;
-- commit;

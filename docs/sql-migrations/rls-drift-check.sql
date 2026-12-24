-- ============================================================================
-- RLS DRIFT-CHECK — vaste monitor (READ-ONLY, wijzigt NIETS)
-- Laatst bijgewerkt: 2026-08-20
--
-- WAAROM DIT BESTAAT
-- Postgres zet RLS standaard UIT op een nieuwe tabel, en een luie
-- `USING (true)`-policy is in tien seconden geschreven. Zo ontstond het lek van
-- augustus 2026: 69 policies die alleen checkten óf er een profiel bestond
-- (ronde 1), plus 34 tabellen met een kale `true`-policy (ronde 2). Zonder
-- terugkerende controle sluipt dat er bij elke nieuwe tabel opnieuw in.
--
-- Dit bestand is die controle, herbruikbaar gemaakt. Volledig read-only:
-- alleen SELECT's op de catalogus. Veilig op productie, zo vaak als je wilt.
--
-- HOE TE DRAAIEN
--   • handmatig  — plak in de Supabase SQL-editor en Run;
--   • automatisch — .github/workflows/rls-drift-check.yml draait 'm dagelijks
--     en faalt zodra sectie 9 een aantal > 0 teruggeeft.
--
-- WAT IS EEN RISICO-TABEL?
--   1. RLS staat uit terwijl `authenticated` leesrechten heeft;
--   2. een PERMISSIVE policy voor ingelogde gebruikers die NIETS checkt
--      (`true`) of alleen "is er iemand ingelogd" (`auth.uid() IS NOT NULL`,
--      `auth.role() = 'authenticated'`), ZONDER rolcheck.
--
-- WAT IS GEEN RISICO?
--   • policies die `is_crm_staff()`, `is_super_admin()`, `has_any_role()`,
--     `user_has_permission()`, `user_roles` of een `role`-kolom raadplegen;
--   • policies die de rij aan de gebruiker binden (`... = auth.uid()`);
--   • policies voor `anon`/`public` — dat zijn bewust publieke routes
--     (website-quiz, event-keuze, webhook-inserts). Die staan apart in
--     sectie 3, ter beoordeling, niet als alarm.
--   • `lms_*` / `hlms_*` — student-facing, met een eigen student-check.
-- ============================================================================


-- ── 1) RISICO: tabellen ZONDER RLS die `authenticated` mag lezen ───────────
SELECT
  'RLS_UIT'                                             AS risico,
  c.relname                                             AS tabel,
  has_table_privilege('authenticated', c.oid, 'SELECT') AS auth_mag_select,
  has_table_privilege('anon',          c.oid, 'SELECT') AS anon_mag_select
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND c.relrowsecurity = false
  AND has_table_privilege('authenticated', c.oid, 'SELECT')
ORDER BY c.relname;


-- ── 2) RISICO: policies voor ingelogde gebruikers zonder rolcheck ──────────
SELECT
  'GEEN_ROLCHECK'  AS risico,
  p.tablename,
  p.policyname,
  p.cmd,
  p.roles,
  p.qual           AS using_expr,
  p.with_check     AS with_check_expr
FROM pg_policies p
WHERE p.schemaname = 'public'
  AND p.permissive = 'PERMISSIVE'
  AND p.roles && ARRAY['authenticated']::name[]
  -- checkt niets, of alleen "er is iemand ingelogd"
  AND (
        COALESCE(p.qual,'')       = 'true'
     OR COALESCE(p.with_check,'') = 'true'
     OR (COALESCE(p.qual,'') || ' ' || COALESCE(p.with_check,''))
          ~* '(auth\.uid\(\)\s+IS\s+NOT\s+NULL|auth\.role\(\)\s*=\s*''authenticated'')'
  )
  -- ... en bevat geen enkele rol- of eigenaarsbinding
  AND (COALESCE(p.qual,'') || ' ' || COALESCE(p.with_check,''))
      !~* '(is_crm_staff|is_super_admin|has_any_role|user_has_permission|user_roles|\mrole\M)'
  AND (COALESCE(p.qual,'') || ' ' || COALESCE(p.with_check,''))
      !~* '=\s*auth\.uid\(\)'
  -- student-facing tabellen hebben hun eigen check
  AND p.tablename <> 'lms_students'
  AND p.tablename NOT LIKE 'lms\_%'
  AND p.tablename NOT LIKE 'hlms\_%'
ORDER BY p.tablename, p.policyname;


-- ── 3) TER BEOORDELING: bewust publieke routes (anon/public) ───────────────
-- Geen alarm — hier hangen de publieke token-pagina's en webhook-inserts aan.
-- Loop deze lijst door bij elke nieuwe regel: hoort die er echt te staan?
SELECT
  'PUBLIEK_BEOORDELEN' AS status,
  p.tablename,
  p.policyname,
  p.cmd,
  p.roles,
  p.qual        AS using_expr,
  p.with_check  AS with_check_expr
FROM pg_policies p
WHERE p.schemaname = 'public'
  AND p.permissive = 'PERMISSIVE'
  AND p.roles && ARRAY['anon','public']::name[]
  AND (COALESCE(p.qual,'') = 'true' OR COALESCE(p.with_check,'') = 'true')
ORDER BY p.tablename, p.policyname;


-- ── 4) TER BEOORDELING: RLS aan, maar géén enkele policy ───────────────────
-- Zo'n tabel is voor iedereen behalve service_role volledig dicht. Meestal
-- bedoeld (alleen API-toegang), maar soms een vergeten policy.
SELECT
  'RLS_AAN_ZONDER_POLICY' AS status,
  c.relname               AS tabel
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND c.relrowsecurity = true
  AND NOT EXISTS (
    SELECT 1 FROM pg_policies p
    WHERE p.schemaname = 'public' AND p.tablename = c.relname
  )
ORDER BY c.relname;


-- ── 5) RISICO: security-definer functies die `anon` mag aanroepen ──────────
-- Supabase geeft een NIEUWE functie standaard EXECUTE aan anon + authenticated
-- (via ALTER DEFAULT PRIVILEGES); een kale `revoke ... from public` haalt die
-- expliciete grants NIET weg. Een SECURITY DEFINER functie draait met owner-
-- rechten en omzeilt RLS, dus een niet-ingelogde anon mag er nooit bij, op
-- bewust-publieke routes na.
-- ALLOWLIST (bewust publiek) — hier onderhouden, nu alleen leadpot_mentor_publiek:
SELECT
  'DEFINER_ANON'                                            AS risico,
  n.nspname || '.' || p.proname                             AS functie,
  pg_get_function_identity_arguments(p.oid)                 AS args,
  has_function_privilege('anon', p.oid, 'EXECUTE')          AS anon_mag,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_mag
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prosecdef                                      -- SECURITY DEFINER
  AND p.prorettype <> 'pg_catalog.trigger'::regtype    -- triggerfuncties: n.v.t. voor /rpc
  AND has_function_privilege('anon', p.oid, 'EXECUTE')
  AND p.proname <> ALL (ARRAY[
        'leadpot_mentor_publiek',                        -- publieke link-lookup
        -- parameterloze rolhelpers: geven false voor anon, RLS gebruikt ze
        'get_user_role','has_any_role','has_role','hlms_eigen_rollen',
        'hlms_rol_omvat','is_admin','is_crm_staff','is_manager_or_above','is_super_admin'
      ])
ORDER BY p.proname;


-- ── 6) TER BEOORDELING: alle security-definer functies + wie ze mag draaien ─
-- Geen alarm. RLS-helpers (is_crm_staff, is_super_admin, user_has_permission,
-- is_leadpot_*()) horen `authenticated` te hebben; muterende of gevoelige
-- functies (upsert_lead, verzet_lead_eigenaar, dunning/cron-functies) horen
-- ALLEEN `service_role` te hebben. Loop deze lijst door bij twijfel.
SELECT
  n.nspname || '.' || p.proname                             AS functie,
  pg_get_function_identity_arguments(p.oid)                 AS args,
  has_function_privilege('anon', p.oid, 'EXECUTE')          AS anon_mag,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_mag,
  has_function_privilege('service_role', p.oid, 'EXECUTE')  AS service_mag
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.prosecdef
ORDER BY anon_mag DESC, auth_mag DESC, p.proname;


-- ── 9) SAMENVATTING — dit getal gebruikt de CI-stap ────────────────────────
-- 0 = schoon. Alles daarboven vraagt aandacht.
-- LET OP: sectie 3, 4 en 6 tellen hier BEWUST niet mee; dat zijn beoordelings-
-- lijsten. Hard falen = sectie 1 (RLS uit) + sectie 2 (geen rolcheck) +
-- sectie 5 (security-definer functie uitvoerbaar voor anon buiten de allowlist).
WITH zonder_rls AS (
  SELECT c.relname AS tabel
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = false
    AND has_table_privilege('authenticated', c.oid, 'SELECT')
),
zonder_rolcheck AS (
  SELECT p.tablename AS tabel
  FROM pg_policies p
  WHERE p.schemaname = 'public'
    AND p.permissive = 'PERMISSIVE'
    AND p.roles && ARRAY['authenticated']::name[]
    AND (
          COALESCE(p.qual,'')       = 'true'
       OR COALESCE(p.with_check,'') = 'true'
       OR (COALESCE(p.qual,'') || ' ' || COALESCE(p.with_check,''))
            ~* '(auth\.uid\(\)\s+IS\s+NOT\s+NULL|auth\.role\(\)\s*=\s*''authenticated'')'
    )
    AND (COALESCE(p.qual,'') || ' ' || COALESCE(p.with_check,''))
        !~* '(is_crm_staff|is_super_admin|has_any_role|user_has_permission|user_roles|\mrole\M)'
    AND (COALESCE(p.qual,'') || ' ' || COALESCE(p.with_check,''))
        !~* '=\s*auth\.uid\(\)'
    AND p.tablename <> 'lms_students'
    AND p.tablename NOT LIKE 'lms\_%'
    AND p.tablename NOT LIKE 'hlms\_%'
),
definer_anon AS (
  SELECT p.oid
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.prosecdef
    AND p.prorettype <> 'pg_catalog.trigger'::regtype
    AND has_function_privilege('anon', p.oid, 'EXECUTE')
    AND p.proname <> ALL (ARRAY[
          'leadpot_mentor_publiek',
          'get_user_role','has_any_role','has_role','hlms_eigen_rollen',
          'hlms_rol_omvat','is_admin','is_crm_staff','is_manager_or_above','is_super_admin'
        ])
)
SELECT
  (SELECT count(DISTINCT tabel)
     FROM (SELECT tabel FROM zonder_rls UNION SELECT tabel FROM zonder_rolcheck) x)
  + (SELECT count(*) FROM definer_anon) AS risico_totaal;

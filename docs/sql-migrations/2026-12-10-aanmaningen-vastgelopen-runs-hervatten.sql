-- 2026-12-10-aanmaningen-vastgelopen-runs-hervatten.sql
--
-- Zet de runs van "Aanmaningen" weer op gang die vastliepen op Meta #132000
-- (aanmaning_dag7 kreeg 4 parameters, Meta verwacht er 5). Pas draaien NA de
-- merge + deploy van de fix (Meta-mapping leidend, PR "aanmaanmotor").
--
-- Niet destructief: enkel needs_attention/step_failure_count/next_action_at
-- van die runs + één auditregel per run in dunning_log. Geen DELETE.
-- Idempotent: een tweede keer raakt niets (needs_attention staat dan op false).
--
-- Waarom geen stortvloed:
--   * de motor verstuurt max 15 WhatsApps + 30 mails per uurlijkse tick
--     (app_settings dunning_max_sends_per_tick) en remt na een 429;
--   * per klant max 1 WhatsApp + 1 mail per dag (dagcap);
--   * vóór elke stap kijkt de motor opnieuw of er nog een open factuur is
--     (betaald → run afgerond, niets verstuurd), en of er incasso, een
--     betaalafspraak, een open actie, LMS-stilte of een Iris-pauze is;
--   * alleen binnen kantooruren.
--
-- Supabase SQL-editor draait elk statement apart: daarom losse statements,
-- geen DO-blokken die van elkaar afhangen.

-- ── 1. VOORCONTROLE (alleen lezen) ──────────────────────────────────────────
SELECT s.step_order,
       r.last_failure_reason,
       count(*)                         AS runs,
       min(r.started_at)::date          AS oudste_start,
       max(r.last_failure_at)::date     AS laatste_fout
FROM dunning_workflow_runs r
JOIN dunning_workflows w      ON w.id = r.workflow_id AND w.name = 'Aanmaningen'
LEFT JOIN dunning_workflow_steps s ON s.id = r.current_step_id
WHERE r.status = 'active'
  AND r.needs_attention = true
  AND r.last_failure_reason LIKE 'whatsapp_send_failed:132000%'
GROUP BY 1, 2
ORDER BY 1;

-- ── 2. HERVATTEN ────────────────────────────────────────────────────────────
-- Eerst de auditregel (die moet de runs nog kunnen vinden op needs_attention).
INSERT INTO dunning_log (run_id, step_id, event_type, payload)
SELECT r.id,
       r.current_step_id,
       'hung_run_reset',
       jsonb_build_object(
         'reason',              'Meta #132000 opgelost: parameters komen nu uit de goedgekeurde Meta-mapping',
         'vorige_fout',         r.last_failure_reason,
         'vorige_pogingen',     r.step_failure_count,
         'migration',           '2026-12-10-aanmaningen-vastgelopen-runs-hervatten.sql'
       )
FROM dunning_workflow_runs r
JOIN dunning_workflows w ON w.id = r.workflow_id AND w.name = 'Aanmaningen'
WHERE r.status = 'active'
  AND r.needs_attention = true
  AND r.last_failure_reason LIKE 'whatsapp_send_failed:132000%';

UPDATE dunning_workflow_runs r
SET needs_attention    = false,
    step_failure_count = 0,
    next_action_at     = now(),
    updated_at         = now()
FROM dunning_workflows w
WHERE w.id = r.workflow_id
  AND w.name = 'Aanmaningen'
  AND r.status = 'active'
  AND r.needs_attention = true
  AND r.last_failure_reason LIKE 'whatsapp_send_failed:132000%';

-- ── 3. NACONTROLE ───────────────────────────────────────────────────────────
-- Verwacht: 0 rijen met 132000 + needs_attention; de hervatte runs staan klaar.
SELECT 'nog vast op 132000' AS wat, count(*) AS aantal
FROM dunning_workflow_runs r JOIN dunning_workflows w ON w.id = r.workflow_id AND w.name = 'Aanmaningen'
WHERE r.status = 'active' AND r.needs_attention = true AND r.last_failure_reason LIKE 'whatsapp_send_failed:132000%'
UNION ALL
SELECT 'hervat (auditregel vandaag)', count(DISTINCT run_id)
FROM dunning_log
WHERE event_type = 'hung_run_reset'
  AND payload->>'migration' = '2026-12-10-aanmaningen-vastgelopen-runs-hervatten.sql';

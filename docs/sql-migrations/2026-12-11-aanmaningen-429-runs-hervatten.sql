-- 2026-12-11-aanmaningen-429-runs-hervatten.sql
--
-- Zet de aanmaanruns weer op gang die op "mens nodig" (needs_attention) kwamen
-- door HTTP 429 "Too many requests for one number" van 360dialog. Dat was
-- AFREMMEN van het klantnummer, geen fout van de klant. Sinds de fix (PR
-- "pauze tussen WhatsApps + 429 telt niet als poging") wacht de motor tussen
-- twee WhatsApps en telt een 429 niet meer mee voor de 3 pogingen.
--
-- Pas draaien NA de merge + productiedeploy van die fix. Anders lopen deze
-- runs gewoon opnieuw vast.
--
-- Niet destructief: enkel needs_attention / step_failure_count / next_action_at
-- van die runs + één auditregel per run in dunning_log. Geen DELETE.
-- Idempotent: een tweede keer raakt niets (needs_attention staat dan op false).
--
-- Geen stortvloed: max 15 WhatsApps + 30 mails per uurlijkse tick, ≥10 s
-- tussen twee WhatsApps, per klant max 1 WhatsApp + 1 mail per dag, alleen
-- binnen kantooruren, en vóór elke stap opnieuw de check op open factuur,
-- incasso, betaalafspraak, open actie, LMS-stilte en Iris-pauze.
--
-- Supabase SQL-editor draait elk statement apart: losse statements.

-- ── 1. VOORCONTROLE (alleen lezen) ──────────────────────────────────────────
-- Verwacht op 11 dec: 32 runs (stap 0: 29, stap 3: 2, stap 12: 1).
SELECT w.name AS workflow,
       s.step_order,
       r.last_failure_reason,
       count(*)                         AS runs,
       min(r.last_failure_at)::date     AS eerste_fout,
       max(r.last_failure_at)::date     AS laatste_fout
FROM dunning_workflow_runs r
JOIN dunning_workflows w           ON w.id = r.workflow_id
LEFT JOIN dunning_workflow_steps s ON s.id = r.current_step_id
WHERE r.status = 'active'
  AND r.needs_attention = true
  AND r.last_failure_reason LIKE 'whatsapp_send_failed:429%'
GROUP BY 1, 2, 3
ORDER BY 1, 2;

-- ── 2. HERVATTEN ────────────────────────────────────────────────────────────
-- Eerst de auditregel (die vindt de runs nog op needs_attention).
INSERT INTO dunning_log (run_id, step_id, event_type, payload)
SELECT r.id,
       r.current_step_id,
       'hung_run_reset',
       jsonb_build_object(
         'reason',          '429 van het klantnummer is afremmen, geen fout van de klant; motor pauzeert nu tussen WhatsApps',
         'vorige_fout',     r.last_failure_reason,
         'vorige_pogingen', r.step_failure_count,
         'migration',       '2026-12-11-aanmaningen-429-runs-hervatten.sql'
       )
FROM dunning_workflow_runs r
WHERE r.status = 'active'
  AND r.needs_attention = true
  AND r.last_failure_reason LIKE 'whatsapp_send_failed:429%';

UPDATE dunning_workflow_runs r
SET needs_attention    = false,
    step_failure_count = 0,
    next_action_at     = now(),
    updated_at         = now()
WHERE r.status = 'active'
  AND r.needs_attention = true
  AND r.last_failure_reason LIKE 'whatsapp_send_failed:429%';

-- ── 3. NACONTROLE ───────────────────────────────────────────────────────────
-- Verwacht: 'nog vast op 429' = 0, 'hervat' = het aantal uit de voorcontrole.
SELECT 'nog vast op 429' AS wat, count(*) AS aantal
FROM dunning_workflow_runs r
WHERE r.status = 'active' AND r.needs_attention = true
  AND r.last_failure_reason LIKE 'whatsapp_send_failed:429%'
UNION ALL
SELECT 'hervat (auditregel)', count(DISTINCT run_id)
FROM dunning_log
WHERE event_type = 'hung_run_reset'
  AND payload->>'migration' = '2026-12-11-aanmaningen-429-runs-hervatten.sql'
UNION ALL
SELECT 'overige runs op mens nodig (andere fout, NIET aangeraakt)', count(*)
FROM dunning_workflow_runs r
WHERE r.status = 'active' AND r.needs_attention = true;

-- 2026-12-10-dunning-duwtje.sql
--
-- Vriendelijk duwtje: 7 dagen na de factuurdatum een WhatsApp als de factuur
-- nog openstaat (ook vóór de vervaldatum). Max 1 per factuur.
-- Code: api/_lib/dunning-duwtje.js, dunning-duwtje-server.js, api/cron-dunning-duwtje.js.
--
-- BLOKKEREND voor verzenden (de cron weigert te versturen zonder deze tabel),
-- niet voor de rest van het CRM. Niet destructief, idempotent: alles is
-- CREATE ... IF NOT EXISTS of INSERT ... WHERE NOT EXISTS. Geen DELETE/DROP.
--
-- Supabase SQL-editor: losse statements, geen afhankelijke DO-blokken.

-- ── 1. VOORCONTROLE ─────────────────────────────────────────────────────────
SELECT 'tabel dunning_duwtjes bestaat al' AS wat, count(*) AS aantal
FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'dunning_duwtjes'
UNION ALL
SELECT 'meta-template betaalherinnering_vriendelijk_v1', count(*)
FROM whatsapp_meta_templates WHERE name = 'betaalherinnering_vriendelijk_v1'
UNION ALL
SELECT 'aanmaning_dag7 (bron business_account_id)', count(*)
FROM whatsapp_meta_templates WHERE name = 'aanmaning_dag7' AND language = 'nl'
UNION ALL
SELECT 'instelling dunning_duwtje', count(*) FROM app_settings WHERE key = 'dunning_duwtje';

-- ── 2. TABEL: één rij per factuur = nooit twee duwtjes ─────────────────────
CREATE TABLE IF NOT EXISTS public.dunning_duwtjes (
  invoice_id         uuid PRIMARY KEY REFERENCES public.invoices(id) ON DELETE CASCADE,
  customer_id        uuid NOT NULL,
  status             text NOT NULL CHECK (status IN ('geclaimd','verstuurd','overgeslagen','mislukt')),
  pogingen           integer NOT NULL DEFAULT 1,
  geclaimd_op        timestamptz NOT NULL DEFAULT now(),
  verstuurd_op       timestamptz,
  meta_template_name text,
  wamid              text,
  message_id         uuid,
  conversation_id    uuid,
  fout               text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_dunning_duwtjes_klant_dag
  ON public.dunning_duwtjes (customer_id, verstuurd_op);

ALTER TABLE public.dunning_duwtjes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dunning_duwtjes FROM anon, authenticated;

-- ── 3. META-TEMPLATE (status LOCAL; de cron dient haar zelf in bij 360dialog) ─
INSERT INTO whatsapp_meta_templates
  (business_account_id, name, language, category, header_type, body_text, meta_param_mapping, status)
SELECT src.business_account_id,
       'betaalherinnering_vriendelijk_v1',
       'nl',
       'UTILITY',
       'NONE',
       E'Hoi {{klant.voornaam}},\n\nMisschien had je ''m gemist: factuur {{factuur.nummer}} staat nog open, voor een bedrag van {{factuur.bedrag_open}}. Hij vervalt op {{factuur.vervaldatum}}.\n\nWil je er even naar kijken? Via deze link betaal je hem meteen: {{factuur.betaal_link}}\n\nHeb je al betaald? Dan mag je dit bericht negeren.\n\nMet vriendelijke groet,\nTeam De Forex Opleiding',
       '{"body":{"1":"klant.voornaam","2":"factuur.nummer","3":"factuur.bedrag_open","4":"factuur.vervaldatum","5":"factuur.betaal_link"}}'::jsonb,
       'LOCAL'
FROM (SELECT business_account_id FROM whatsapp_meta_templates
      WHERE name = 'aanmaning_dag7' AND language = 'nl'
      ORDER BY updated_at DESC LIMIT 1) src
WHERE NOT EXISTS (SELECT 1 FROM whatsapp_meta_templates WHERE name = 'betaalherinnering_vriendelijk_v1' AND language = 'nl');

-- ── 4. CRM-TEMPLATE die de WhatsApp-executor gebruikt ──────────────────────
INSERT INTO dunning_templates (name, kind, subject, body, meta_template_name, language, is_active)
SELECT 'Vriendelijk duwtje — factuur nog niet vervallen (WhatsApp)',
       'whatsapp',
       NULL,
       E'Hoi {{klant.voornaam}},\n\nMisschien had je ''m gemist: factuur {{factuur.nummer}} staat nog open, voor een bedrag van {{factuur.bedrag_open}}. Hij vervalt op {{factuur.vervaldatum}}.\n\nWil je er even naar kijken? Via deze link betaal je hem meteen: {{factuur.betaal_link}}\n\nHeb je al betaald? Dan mag je dit bericht negeren.\n\nMet vriendelijke groet,\nTeam De Forex Opleiding',
       'betaalherinnering_vriendelijk_v1',
       'nl',
       true
WHERE NOT EXISTS (SELECT 1 FROM dunning_templates WHERE meta_template_name = 'betaalherinnering_vriendelijk_v1' AND kind = 'whatsapp');

-- ── 5. INSTELLING: indienen aan; verzenden aan zodra Meta goedkeurt ─────────
-- "aan": true betekent: verzenden ZODRA de template APPROVED is (de cron
-- controleert dat elke ronde). Tot dan maakt elke ronde alleen de dry-run-lijst.
INSERT INTO app_settings (key, value)
SELECT 'dunning_duwtje',
       '{"aan": false, "indienen": true, "na_dagen": 7, "max_per_tick": 8, "template_naam": "betaalherinnering_vriendelijk_v1"}'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'dunning_duwtje');

-- ── 6. NACONTROLE ───────────────────────────────────────────────────────────
SELECT 'tabel dunning_duwtjes' AS wat, count(*) AS aantal
FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'dunning_duwtjes'
UNION ALL
SELECT 'meta-template (status ' || coalesce(max(status), '-') || ')', count(*)
FROM whatsapp_meta_templates WHERE name = 'betaalherinnering_vriendelijk_v1'
UNION ALL
SELECT 'dunning_template', count(*)
FROM dunning_templates WHERE meta_template_name = 'betaalherinnering_vriendelijk_v1'
UNION ALL
SELECT 'instelling: ' || (SELECT value::text FROM app_settings WHERE key = 'dunning_duwtje'), 1;

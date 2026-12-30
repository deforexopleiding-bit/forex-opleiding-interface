-- Crediteerronde live zetten en weer terug (geen schemawijziging).
-- Draai A vlak vóór het echte crediteren en B meteen erna. Nooit samen.

-- A. LIVE AAN
insert into public.app_settings (key, value, updated_at)
values ('crediteer_ronde_dry_run', '{"enabled": false}'::jsonb, now())
on conflict (key) do update set value = excluded.value, updated_at = now()
returning key, value;

-- B. LIVE UIT (droogloop weer aan)
-- update public.app_settings set value = '{"enabled": true}'::jsonb, updated_at = now()
-- where key = 'crediteer_ronde_dry_run' returning key, value;

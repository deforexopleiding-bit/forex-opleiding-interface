-- ============================================================================
-- 2026-12-23-leadpot-a4-eigenaar-audit.sql   (UP)
-- Een lead naar een ander account verzetten mag alleen een admin (super_admin/
-- admin), en wordt gelogd: wie, wanneer, van wie naar wie. Idempotent.
-- De functie zet een transactie-lokale vlag die de guard-trigger (a5) herkent.
-- Afhankelijkheid: a1 (is_leadpot_admin/_beheerder).
-- ============================================================================

-- === CONTROLE VOORAF ===
--   select to_regclass('public.lead_eigenaar_audit');  -- verwacht: NULL

begin;

create table if not exists public.lead_eigenaar_audit (
  id            uuid primary key default gen_random_uuid(),
  lead_id       uuid not null references public.leads(id) on delete cascade,
  van_user_id   uuid references auth.users(id),
  naar_user_id  uuid references auth.users(id),
  door_user_id  uuid references auth.users(id),
  reden         text,
  aangemaakt_op timestamptz not null default now()
);
create index if not exists lead_eigenaar_audit_lead_idx on public.lead_eigenaar_audit(lead_id);

alter table public.lead_eigenaar_audit enable row level security;
drop policy if exists lead_eigenaar_audit_lezen on public.lead_eigenaar_audit;
create policy lead_eigenaar_audit_lezen on public.lead_eigenaar_audit
  as permissive for select to authenticated
  using ((select public.is_leadpot_beheerder()));

-- Verzetten + loggen. Admin-check zit OOK in het endpoint; hier als vangnet.
-- p_door_user_id = de ingelogde admin, doorgegeven door het endpoint.
create or replace function public.verzet_lead_eigenaar(
  p_lead_id uuid, p_naar_user_id uuid, p_door_user_id uuid, p_reden text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare v_van uuid;
begin
  if not public.is_leadpot_admin(p_door_user_id) then
    return jsonb_build_object('ok', false, 'reden', 'geen_admin');
  end if;

  select eigenaar_id into v_van from public.leads where id = p_lead_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reden', 'lead_niet_gevonden');
  end if;

  -- Transactie-lokale vlag: de guard-trigger (a5) staat deze eigenaar-wijziging toe.
  perform set_config('leadpot.verzet', 'on', true);
  update public.leads set eigenaar_id = p_naar_user_id, bijgewerkt = now() where id = p_lead_id;
  -- Vlag meteen weer uit, zodat latere updates in dezelfde transactie de guard niet omzeilen.
  perform set_config('leadpot.verzet', 'off', true);

  insert into public.lead_eigenaar_audit (lead_id, van_user_id, naar_user_id, door_user_id, reden)
       values (p_lead_id, v_van, p_naar_user_id, p_door_user_id, p_reden);

  return jsonb_build_object('ok', true, 'van', v_van, 'naar', p_naar_user_id);
end $$;
-- Server-only: anon/authenticated konden dit via /rpc aanroepen met een
-- zelfgekozen door_user_id. Expliciet intrekken (Supabase grant't EXECUTE
-- standaard aan anon + authenticated; 'from public' alleen is onvoldoende).
revoke all on function public.verzet_lead_eigenaar(uuid,uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.verzet_lead_eigenaar(uuid,uuid,uuid,text) to service_role;

commit;

-- === CONTROLE ACHTERAF ===
--   select to_regclass('public.lead_eigenaar_audit');  -- verwacht: lead_eigenaar_audit
--   select proname from pg_proc where proname = 'verzet_lead_eigenaar';

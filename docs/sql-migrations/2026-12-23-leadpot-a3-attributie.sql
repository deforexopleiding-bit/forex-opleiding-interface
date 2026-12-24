-- ============================================================================
-- 2026-12-23-leadpot-a3-attributie.sql   (UP)
-- Leadpot-attributie: nieuwe lead-kolommen, mentor-linktabel (1 vaste, korte,
-- onraadbare code per mentor), en de functies die een aanmelding via een
-- mentorlink aan die mentor koppelen. Eerste registratie blijft eigenaar;
-- nooit stil overschrijven.
--
-- upsert_lead raakt eigenaar_id niet aan, dus de website roept NA upsert_lead
-- koppel_leadpot_attributie() aan. Idempotent.
-- Afhankelijkheid: a1 (is_leadpot_beheerder), a2 (commissie_uitsluiting voor de seed).
--
-- LET OP (Supabase): pgcrypto staat in schema "extensions". gen_random_bytes
-- wordt daarom gezocht via search_path = public, extensions.
-- ============================================================================

-- === CONTROLE VOORAF ===
--   select column_name from information_schema.columns
--    where table_schema='public' and table_name='leads'
--      and column_name in ('sub_bron','aanbeveler','aangebracht_door_mentor_id',
--                          'aangebracht_via_code','eigenaar_via_link_op');
--   -- verwacht: 0 rijen (bestaan nog niet)

begin;

create extension if not exists pgcrypto with schema extensions;

-- 1) Nieuwe lead-kolommen (herkomst-metadata). Worden NIET door upsert_lead
--    geschreven (die heeft een vaste kolomlijst), alleen door de functies hieronder.
alter table public.leads add column if not exists sub_bron                   text;  -- 'link' | 'kaart' | 'event'
alter table public.leads add column if not exists aanbeveler                 text;  -- naam student (optioneel)
alter table public.leads add column if not exists aangebracht_door_mentor_id uuid references auth.users(id);
alter table public.leads add column if not exists aangebracht_via_code       text;
alter table public.leads add column if not exists eigenaar_via_link_op        timestamptz;  -- wanneer mentor via link eigenaar werd

-- 2) Mentor-linktabel: 1 vaste, onraadbare code per mentor.
create table if not exists public.mentor_leadpot_links (
  id              uuid primary key default gen_random_uuid(),
  mentor_user_id  uuid not null unique references auth.users(id) on delete cascade,
  code            text not null unique,
  actief          boolean not null default true,
  aangemaakt_op   timestamptz not null default now(),
  aangemaakt_door uuid references auth.users(id)
);
alter table public.mentor_leadpot_links enable row level security;

drop policy if exists mentor_leadpot_links_beheer on public.mentor_leadpot_links;
create policy mentor_leadpot_links_beheer on public.mentor_leadpot_links
  as permissive for all to authenticated
  using      ((select public.is_leadpot_beheerder()))
  with check ((select public.is_leadpot_beheerder()));

drop policy if exists mentor_leadpot_links_eigen on public.mentor_leadpot_links;
create policy mentor_leadpot_links_eigen on public.mentor_leadpot_links
  as permissive for select to authenticated
  using (mentor_user_id = (select auth.uid()));

-- 3) Code-generator: kort (standaard 7 tekens), alfabet zonder 0/O/1/I/L,
--    uniek binnen mentor_leadpot_links. gen_random_bytes zit in schema extensions.
create or replace function public.genereer_leadpot_code(p_len int default 7)
returns text language plpgsql volatile security definer set search_path = public, extensions as $$
declare
  alfabet constant text := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';  -- geen 0 O 1 I L
  v_len int := greatest(6, least(coalesce(p_len,7), 10));
  v_code text;
  v_poging int := 0;
begin
  loop
    v_code := '';
    for i in 1..v_len loop
      v_code := v_code || substr(alfabet, 1 + (get_byte(gen_random_bytes(1),0) % length(alfabet)), 1);
    end loop;
    exit when not exists (select 1 from public.mentor_leadpot_links where code = v_code);
    v_poging := v_poging + 1;
    if v_poging > 25 then raise exception 'genereer_leadpot_code: geen unieke code gevonden'; end if;
  end loop;
  return v_code;
end $$;
revoke all on function public.genereer_leadpot_code(int) from public, anon, authenticated;
grant execute on function public.genereer_leadpot_code(int) to service_role;

-- Seed: 1 code per actieve mentor die NIET op de uitsluitlijst staat (de 6 echte).
insert into public.mentor_leadpot_links (mentor_user_id, code)
select p.id, public.genereer_leadpot_code(7)
  from public.profiles p
 where p.is_active
   and (p.role='mentor' or p.id in (select user_id from public.user_roles where role='mentor'))
   and p.id not in (select user_id from public.commissie_uitsluiting)
on conflict (mentor_user_id) do nothing;

-- 4) Publieke lookup: mentor-voornaam voor op het formulier ("Je mentor: ...").
create or replace function public.leadpot_mentor_publiek(p_code text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_naam text;
begin
  select pr.full_name into v_naam
    from public.mentor_leadpot_links l
    join public.profiles pr on pr.id = l.mentor_user_id
   where l.code = p_code and l.actief
   limit 1;
  if v_naam is null then return jsonb_build_object('ok', false); end if;
  return jsonb_build_object('ok', true, 'voornaam', split_part(v_naam, ' ', 1));
end $$;
revoke all on function public.leadpot_mentor_publiek(text) from public;
grant execute on function public.leadpot_mentor_publiek(text) to anon, authenticated, service_role;

-- 5) Attributie toepassen NA upsert_lead. Zet eigenaar/herkomst alleen waar nog leeg
--    (eerste registratie blijft eigenaar). Geeft terug:
--      nieuw        = de lead had nog GEEN eigenaar (mentor wordt nu eigenaar)
--      bestond_al   = het lead-record bestond al VOOR deze aanmelding
--                     (upsert_lead liet aangemaakt ongemoeid; vergelijk met nu)
--      aangemaakt   = oorspronkelijke aanmaakdatum (voor label "bestond al sinds ...")
create or replace function public.koppel_leadpot_attributie(
  p_lead_id uuid, p_code text, p_sub_bron text, p_aanbeveler text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_mentor     uuid;
  v_sub        text := lower(coalesce(p_sub_bron, 'link'));
  v_was        uuid;
  v_aangemaakt timestamptz;
  v_bestond_al boolean;
  v_naam       text;
begin
  select mentor_user_id into v_mentor
    from public.mentor_leadpot_links where code = p_code and actief;
  if v_mentor is null then
    return jsonb_build_object('ok', false, 'reden', 'onbekende_code');
  end if;
  if v_sub not in ('link','kaart','event') then v_sub := 'link'; end if;

  select eigenaar_id, aangemaakt into v_was, v_aangemaakt
    from public.leads where id = p_lead_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reden', 'lead_niet_gevonden');
  end if;

  -- Het record bestond al als de aanmaakdatum ruim vóór nu ligt (attributie draait
  -- binnen dezelfde aanmeld-request, dus seconden na de insert/upsert).
  v_bestond_al := coalesce(v_aangemaakt < now() - interval '2 minutes', false);

  update public.leads set
    eigenaar_id                = coalesce(eigenaar_id, v_mentor),
    -- alleen gezet als de mentor NU via de link eigenaar wordt (was leeg):
    eigenaar_via_link_op       = case when v_was is null
                                      then coalesce(eigenaar_via_link_op, now())
                                      else eigenaar_via_link_op end,
    aangebracht_door_mentor_id = coalesce(aangebracht_door_mentor_id, v_mentor),
    aangebracht_via_code       = coalesce(aangebracht_via_code, p_code),
    sub_bron                   = coalesce(sub_bron, v_sub),
    aanbeveler                 = coalesce(nullif(btrim(aanbeveler), ''), nullif(btrim(p_aanbeveler), '')),
    bijgewerkt                 = now()
  where id = p_lead_id;

  select full_name into v_naam from public.profiles where id = coalesce(v_was, v_mentor);
  return jsonb_build_object(
    'ok', true,
    'nieuw', (v_was is null),
    'bestond_al', v_bestond_al,
    'aangemaakt', v_aangemaakt,
    'eigenaar_id', coalesce(v_was, v_mentor),
    'eigenaar_naam', v_naam
  );
end $$;
revoke all on function public.koppel_leadpot_attributie(uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.koppel_leadpot_attributie(uuid,text,text,text) to service_role;

-- 6) Telefoon-lookup voor dedup (handmatig toevoegen + link).
create or replace function public.zoek_lead_op_telefoon(p_telefoon_e164 text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v record; v_tel text := nullif(btrim(p_telefoon_e164), '');
begin
  if v_tel is null then return jsonb_build_object('bestaat', false); end if;
  select id, email, eigenaar_id into v
    from public.leads
   where telefoon_e164 = v_tel and verwijderd_op is null
   order by aangemaakt asc limit 1;
  if not found then return jsonb_build_object('bestaat', false); end if;
  return jsonb_build_object('bestaat', true, 'lead_id', v.id, 'email', v.email, 'eigenaar_id', v.eigenaar_id);
end $$;
revoke all on function public.zoek_lead_op_telefoon(text) from public, anon, authenticated;
grant execute on function public.zoek_lead_op_telefoon(text) to service_role;

commit;

-- === CONTROLE ACHTERAF ===
--  kolommen:  select column_name from information_schema.columns where table_name='leads'
--             and column_name in ('sub_bron','aanbeveler','aangebracht_door_mentor_id',
--                                 'aangebracht_via_code','eigenaar_via_link_op'); -- 5 rijen
--  links:     select p.email, l.code, length(l.code) as len, l.actief
--               from public.mentor_leadpot_links l join public.profiles p on p.id=l.mentor_user_id
--              order by p.email;   -- verwacht 6 rijen, code 7 tekens, geen 0/O/1/I/L
--  generator: select public.genereer_leadpot_code(7);   -- moet een code teruggeven, niet falen
--  lookup:    select public.leadpot_mentor_publiek((select code from public.mentor_leadpot_links limit 1));
```

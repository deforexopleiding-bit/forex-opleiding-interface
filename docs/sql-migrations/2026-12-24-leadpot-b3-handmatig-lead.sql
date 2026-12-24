-- PROJECT: crm (forex-command-center)
--
-- 2026-12-24-leadpot-b3-handmatig-lead.sql — Fase B: een mentor voegt handmatig
-- een lead toe aan zijn eigen leadpot (security-definer functie).
--
-- LET OP: deze migratie is AL op het CRM gedraaid en gecontroleerd (24 dec
-- 2026). Dit bestand legt exact vast wat live staat, INCLUSIEF de hardening van
-- de rechten: de functie is alleen voor de server (service-role), nooit voor
-- anon of authenticated. Zie ook [[security-definer-anon-hardening]] /
-- 2026-12-24-security-definer-grants-hardening.sql: Supabase grant't nieuwe
-- functies standaard EXECUTE aan anon + authenticated, dus 'revoke from public'
-- alleen is NIET genoeg — we revoken ook from anon, authenticated.
--
-- De functie:
--   · eist toestemming (anders exception);
--   · weigert een lege e-mail netjes ({ok:false, reden:'email_verplicht'});
--   · dedupt op e-mail (ook tegen verwijderde leads) en op de laatste 9 cijfers
--     van telefoon_e164;
--   · zet soort='handmatig', bron='handmatig', eigenaar_id=de mentor,
--     toestemming=true, toestemming_op=now().
--
-- De 7-daagse-toegang (bij keuze "toegang tot de 7-daagse") zit NIET in deze
-- functie: dat doet het endpoint ná de insert via het bestaande
-- provisioning-pad (getDfoLmsClient -> hlms_lab_lead met crm_lead_id). Cross-DB,
-- dus Node, geen SQL.

-- UP
-- Controle vooraf (zelf-check: welke leads-kolommen zijn NOT NULL zonder default?):
--   select column_name, data_type from information_schema.columns
--    where table_schema='public' and table_name='leads'
--      and is_nullable='NO' and column_default is null;
--   -- Door de functie gedekt: email, soort, eigenaar_id. Komt er méér uit, zet die
--   -- in de insert vóór je 'm draait. Controleer ook of soort een CHECK heeft die
--   -- 'handmatig' toelaat (zo niet: de CRM-waarde voor handmatige herkomst gebruiken).

create or replace function public.leadpot_mentor_lead_toevoegen(
  p_mentor_id   uuid,
  p_voornaam    text,
  p_achternaam  text,
  p_email       text,
  p_telefoon    text,
  p_toestemming boolean
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := nullif(btrim(lower(p_email)), '');
  v_tel9  text := nullif(right(regexp_replace(coalesce(p_telefoon,''),'\D','','g'), 9), '');
  v_id    uuid;
begin
  -- Verplicht vinkje toestemming.
  if coalesce(p_toestemming, false) is not true then
    raise exception 'toestemming verplicht';
  end if;
  -- E-mail verplicht (leads.email is NOT NULL); lege e-mail netjes weigeren.
  if v_email is null then
    return jsonb_build_object('ok', false, 'reden', 'email_verplicht');
  end if;

  -- Dedup op e-mail, OOK tegen verwijderde leads (de unieke index op lower(email)
  -- dekt alle rijen; anders zou de insert botsen).
  if exists (select 1 from public.leads where lower(email) = v_email) then
    return jsonb_build_object('bestaat_al', true);
  end if;
  -- Dedup op telefoon via telefoon_e164 (door de bestaande trigger gevuld),
  -- vergeleken op de laatste 9 cijfers; alleen als er een telefoon is meegegeven.
  if v_tel9 is not null and length(v_tel9) >= 8 and exists (
    select 1 from public.leads
     where right(regexp_replace(coalesce(telefoon_e164,''),'\D','','g'), 9) = v_tel9
  ) then
    return jsonb_build_object('bestaat_al', true);
  end if;

  insert into public.leads
    (voornaam, achternaam, email, telefoon, soort, bron, eigenaar_id, toestemming, toestemming_op)
  values
    (nullif(btrim(p_voornaam),''), nullif(btrim(p_achternaam),''),
     v_email, nullif(btrim(p_telefoon),''),
     'handmatig',            -- soort (NOT NULL zonder default)
     'handmatig',            -- bron
     p_mentor_id,            -- eigenaar = de mentor
     true, now())
  returning id into v_id;

  return jsonb_build_object('bestaat_al', false, 'lead_id', v_id);
end $$;

-- Rechten: alleen de server (service-role). Supabase geeft standaard EXECUTE aan
-- public/anon/authenticated, dus die allemaal revoken.
revoke all on function public.leadpot_mentor_lead_toevoegen(uuid,text,text,text,text,boolean) from public, anon, authenticated;
grant  execute on function public.leadpot_mentor_lead_toevoegen(uuid,text,text,text,text,boolean) to service_role;

-- Controle achteraf: tweemaal dezelfde e-mail -> 2e keer {bestaat_al:true}, geen 2e rij;
-- lege e-mail -> {ok:false, reden:'email_verplicht'}; toestemming=false -> exception.
-- De functie mag NIET aanroepbaar zijn voor anon/authenticated (zie de
-- rls-drift-check sectie 5).

-- DOWN
--   drop function if exists public.leadpot_mentor_lead_toevoegen(uuid,text,text,text,text,boolean);

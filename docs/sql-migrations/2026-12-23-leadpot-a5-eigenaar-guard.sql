-- ============================================================================
-- 2026-12-23-leadpot-a5-eigenaar-guard.sql   (UP)
-- Harde database-garantie bij opmerking 3: de EIGENAAR van een bestaande lead
-- kan alleen nog gewijzigd worden via verzet_lead_eigenaar() (admin, gelogd).
-- Werkt OOK tegen de service-role (die RLS omzeilt), want triggers vuren altijd.
--
-- Wat WEL gewoon blijft werken (trigger laat het door):
--   - eerste toewijzing (eigenaar van NULL naar een waarde), bv. via de link of
--     handmatig toevoegen;
--   - updates die eigenaar_id niet veranderen (status, notitie, upsert_lead, enz.).
-- Wat geBLOKKEERD wordt: een bestaande eigenaar wijzigen of weghalen buiten
--   verzet_lead_eigenaar() om.
--
-- LET OP, COORDINATIE: deze trigger blokkeert de HUIDIGE handmatige "wijzig
-- eigenaar"-knop (die zet eigenaar_id via de algemene leads-update-whitelist
-- zonder de vlag). Draai a5 daarom SAMEN met de Fase A code-PR, die eigenaar_id
-- uit die whitelist haalt en het verzetten via verzet_lead_eigenaar laat lopen.
-- a1 t/m a4 kun je wel nu al draaien; a5 bewaar je tot de code-PR klaarstaat.
-- Afhankelijkheid: a4 (verzet_lead_eigenaar zet de vlag 'leadpot.verzet').
-- ============================================================================

-- === CONTROLE VOORAF ===
--   select tgname from pg_trigger where tgname = 'trg_leadpot_eigenaar_guard';  -- verwacht: leeg

begin;

create or replace function public.leadpot_eigenaar_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if OLD.eigenaar_id is not null
     and NEW.eigenaar_id is distinct from OLD.eigenaar_id
     and coalesce(current_setting('leadpot.verzet', true), '') <> 'on'
  then
    raise exception
      'Eigenaar van een bestaande lead wijzigen mag alleen via verzet_lead_eigenaar() (admin).';
  end if;
  return NEW;
end $$;

-- Triggerfunctie: draait alleen via de trigger, nooit rechtstreeks via /rpc.
-- Toch expliciet intrekken (Supabase grant't EXECUTE standaard aan anon +
-- authenticated); geen grant nodig, hij draait als definer binnen de trigger.
revoke all on function public.leadpot_eigenaar_guard() from public, anon, authenticated;

drop trigger if exists trg_leadpot_eigenaar_guard on public.leads;
create trigger trg_leadpot_eigenaar_guard
  before update on public.leads
  for each row execute function public.leadpot_eigenaar_guard();

commit;

-- === CONTROLE ACHTERAF ===
-- 1) Trigger bestaat:
--   select tgname, tgenabled from pg_trigger where tgname = 'trg_leadpot_eigenaar_guard';
-- 2) Blokkeert een directe wijziging (verwacht: EXCEPTION). Draai los en rol terug.
--    (Postgres kent geen "update ... limit", dus via een subquery op één id.)
--   begin;
--     update public.leads set eigenaar_id = gen_random_uuid()
--      where id = (select id from public.leads where eigenaar_id is not null limit 1);
--     -- moet falen met: "Eigenaar van een bestaande lead wijzigen mag alleen via ..."
--   rollback;
-- 3) verzet_lead_eigenaar werkt wel (vervang de uuid's door echte waarden):
--   select public.verzet_lead_eigenaar('<lead_id>','<naar_user_id>','<admin_user_id>','test');
--   -- daarna terugzetten + de testrij uit lead_eigenaar_audit verwijderen indien gewenst.

-- DOWN van a4 (eigenaar-audit + verzet). Draai NA a5-down (de trigger gebruikt de vlag,
-- maar is onafhankelijk; verzet_lead_eigenaar droppen kan altijd).
begin;
  drop function if exists public.verzet_lead_eigenaar(uuid,uuid,uuid,text);
  drop table if exists public.lead_eigenaar_audit;
commit;

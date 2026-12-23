-- DOWN van a5 (eigenaar-guard trigger). Draai dit EERST van alle downs.
begin;
  drop trigger if exists trg_leadpot_eigenaar_guard on public.leads;
  drop function if exists public.leadpot_eigenaar_guard();
commit;

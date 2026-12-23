-- DOWN van a1 (scoping). Draai de downs in de volgorde a5 -> a4 -> a3 -> a2 -> a1.
begin;
  drop policy if exists leads_mentor_eigen              on public.leads;
  drop policy if exists opvolging_taken_mentor_eigen    on public.opvolging_taken;
  drop policy if exists opvolging_pogingen_mentor_eigen on public.opvolging_pogingen;
  drop function if exists public.is_leadpot_mentor_scope();
  drop function if exists public.is_leadpot_beheerder();
  drop function if exists public.is_leadpot_admin();
  drop function if exists public.is_leadpot_mentor_scope(uuid);
  drop function if exists public.is_leadpot_beheerder(uuid);
  drop function if exists public.is_leadpot_admin(uuid);
commit;

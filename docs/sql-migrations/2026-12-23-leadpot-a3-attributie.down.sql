-- DOWN van a3 (attributie). Let op: dit verwijdert de leadpot-link-codes en de
-- vier herkomst-kolommen op leads (data gaat verloren). Alleen voor rollback.
begin;
  drop function if exists public.zoek_lead_op_telefoon(text);
  drop function if exists public.koppel_leadpot_attributie(uuid,text,text,text);
  drop function if exists public.leadpot_mentor_publiek(text);
  drop function if exists public.genereer_leadpot_code(int);
  drop table if exists public.mentor_leadpot_links;
  alter table public.leads drop column if exists eigenaar_via_link_op;
  alter table public.leads drop column if exists aangebracht_via_code;
  alter table public.leads drop column if exists aangebracht_door_mentor_id;
  alter table public.leads drop column if exists aanbeveler;
  alter table public.leads drop column if exists sub_bron;
commit;

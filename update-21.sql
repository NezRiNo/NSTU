-- Поддержка нескольких дат для одного объявления афиши.
-- Существующие даты сохраняются в start_at и дублируются в массив event_dates.
alter table public.events add column if not exists event_dates jsonb not null default '[]'::jsonb;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'events_event_dates_array_check' and conrelid = 'public.events'::regclass) then
    alter table public.events add constraint events_event_dates_array_check check (jsonb_typeof(event_dates) = 'array');
  end if;
end $$;
update public.events set event_dates = jsonb_build_array(start_at) where start_at is not null and event_dates = '[]'::jsonb;

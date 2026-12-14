-- История выполнения домашних заданий для персональных итогов года.
-- Каждое завершение записывается отдельным событием для конкретного пользователя.
create table if not exists public.task_completion_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  task_id uuid null references public.tasks(id) on delete set null,
  task_title text not null,
  subject_id uuid null references public.subjects(id) on delete set null,
  subject_name text not null default '',
  completed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists task_completion_events_user_completed_idx
  on public.task_completion_events(user_id, completed_at desc);
create index if not exists task_completion_events_user_task_idx
  on public.task_completion_events(user_id, task_id);

alter table public.task_completion_events enable row level security;

drop policy if exists "Users read own task completion events" on public.task_completion_events;
create policy "Users read own task completion events"
  on public.task_completion_events for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users insert own task completion events" on public.task_completion_events;
create policy "Users insert own task completion events"
  on public.task_completion_events for insert to authenticated
  with check ((select auth.uid()) = user_id);

grant select, insert on public.task_completion_events to authenticated;

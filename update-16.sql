-- Личный календарь сессии НГТУ Трекер
-- Каждый студент видит и редактирует только собственные события.
create table if not exists public.session_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  subject_id uuid null references public.subjects(id) on delete set null,
  title text not null check (char_length(title) between 1 and 120),
  kind text not null default 'Экзамен',
  starts_at timestamptz not null,
  place text not null default '',
  teacher text not null default '',
  note text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists session_events_user_date_idx
  on public.session_events(user_id, starts_at);
alter table public.session_events enable row level security;
drop policy if exists "Students read own session events" on public.session_events;
create policy "Students read own session events"
  on public.session_events for select to authenticated
  using (auth.uid() = user_id);
drop policy if exists "Students create own session events" on public.session_events;
create policy "Students create own session events"
  on public.session_events for insert to authenticated
  with check (auth.uid() = user_id);
drop policy if exists "Students update own session events" on public.session_events;
create policy "Students update own session events"
  on public.session_events for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
drop policy if exists "Students delete own session events" on public.session_events;
create policy "Students delete own session events"
  on public.session_events for delete to authenticated
  using (auth.uid() = user_id);

-- Доступ через Supabase API только для авторизованных пользователей; RLS ограничивает строки владельцем.
grant select, insert, update, delete on public.session_events to authenticated;

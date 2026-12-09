-- Отдельная таблица нужна, чтобы папки могли существовать без лекций
-- и хранить вложенность независимо от содержимого.
create table if not exists public.lecture_folders (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  subject_id uuid not null references public.subjects(id) on delete cascade,
  parent_id uuid null references public.lecture_folders(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint lecture_folders_no_self_parent check (parent_id is null or parent_id <> id)
);

-- Названия папок остаются глобально уникальными: старое поле lectures.folder_name
-- использует название как идентификатор папки.
create unique index if not exists lecture_folders_unique_name
  on public.lecture_folders (lower(name));

alter table public.lecture_folders enable row level security;

drop policy if exists "Lecture folders are visible to everyone" on public.lecture_folders;
create policy "Lecture folders are visible to everyone"
  on public.lecture_folders for select
  using (true);

drop policy if exists "Admins manage lecture folders" on public.lecture_folders;
create policy "Admins manage lecture folders"
  on public.lecture_folders for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

grant select on public.lecture_folders to anon, authenticated;
grant insert, update, delete on public.lecture_folders to authenticated;

-- Переносим уже существующие папки, не меняя привязки лекций.
insert into public.lecture_folders (name, subject_id)
select distinct l.folder_name, coalesce(l.folder_subject_id, l.subject_id)
from public.lectures l
where nullif(btrim(l.folder_name), '') is not null
  and coalesce(l.folder_subject_id, l.subject_id) is not null
on conflict do nothing;

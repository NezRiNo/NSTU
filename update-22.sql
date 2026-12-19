-- Student-to-student material exchange
-- One fixed tag per publication; files are stored in a private bucket.
create table if not exists public.exchange_materials (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  author_name text not null default 'Студент' check (char_length(author_name) between 1 and 60),
  title text not null check (char_length(btrim(title)) between 2 and 140),
  description text not null default '' check (char_length(description) <= 2000),
  subject_id uuid references public.subjects(id) on delete set null,
  tag text not null check (tag in ('Лекция','Ответы','Задачи','Учебный материал')),
  is_hidden boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists exchange_materials_created_idx on public.exchange_materials (created_at desc);
create index if not exists exchange_materials_subject_idx on public.exchange_materials (subject_id);
create index if not exists exchange_materials_tag_idx on public.exchange_materials (tag);
alter table public.exchange_materials enable row level security;
grant select, insert, update, delete on public.exchange_materials to authenticated;
drop policy if exists "Exchange materials visible to signed-in users" on public.exchange_materials;
create policy "Exchange materials visible to signed-in users" on public.exchange_materials for select to authenticated using (not is_hidden or user_id = (select auth.uid()));
drop policy if exists "Students publish own exchange materials" on public.exchange_materials;
create policy "Students publish own exchange materials" on public.exchange_materials for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists "Students update own exchange materials" on public.exchange_materials;
create policy "Students update own exchange materials" on public.exchange_materials for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
drop policy if exists "Students delete own exchange materials" on public.exchange_materials;
create policy "Students delete own exchange materials" on public.exchange_materials for delete to authenticated using (user_id = (select auth.uid()));

create table if not exists public.exchange_material_files (
  id uuid primary key default gen_random_uuid(),
  material_id uuid not null references public.exchange_materials(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  storage_path text not null unique,
  file_name text not null check (char_length(file_name) between 1 and 240),
  mime_type text not null default 'application/octet-stream',
  size_bytes bigint not null check (size_bytes > 0 and size_bytes <= 52428800),
  created_at timestamptz not null default now()
);
create index if not exists exchange_material_files_material_idx on public.exchange_material_files (material_id);
alter table public.exchange_material_files enable row level security;
grant select, insert, delete on public.exchange_material_files to authenticated;
drop policy if exists "Exchange files visible with material" on public.exchange_material_files;
create policy "Exchange files visible with material" on public.exchange_material_files for select to authenticated using (
  exists (select 1 from public.exchange_materials m where m.id = material_id and (not m.is_hidden or m.user_id = (select auth.uid())))
);
drop policy if exists "Students attach own exchange files" on public.exchange_material_files;
create policy "Students attach own exchange files" on public.exchange_material_files for insert to authenticated with check (
  user_id = (select auth.uid()) and exists (select 1 from public.exchange_materials m where m.id = material_id and m.user_id = (select auth.uid()))
);
drop policy if exists "Students remove own exchange files" on public.exchange_material_files;
create policy "Students remove own exchange files" on public.exchange_material_files for delete to authenticated using (
  user_id = (select auth.uid()) and exists (select 1 from public.exchange_materials m where m.id = material_id and m.user_id = (select auth.uid()))
);

insert into storage.buckets (id, name, public, file_size_limit)
values ('exchange-materials', 'exchange-materials', false, 52428800)
on conflict (id) do update set public = false, file_size_limit = 52428800;
drop policy if exists "Signed-in users download published exchange files" on storage.objects;
create policy "Signed-in users download published exchange files" on storage.objects for select to authenticated using (
  bucket_id = 'exchange-materials' and exists (
    select 1 from public.exchange_material_files f
    join public.exchange_materials m on m.id = f.material_id
    where f.storage_path = name and (not m.is_hidden or m.user_id = (select auth.uid()))
  )
);
drop policy if exists "Students upload own exchange files" on storage.objects;
create policy "Students upload own exchange files" on storage.objects for insert to authenticated with check (
  bucket_id = 'exchange-materials' and (storage.foldername(name))[1] = (select auth.uid())::text
);
drop policy if exists "Students delete own exchange files" on storage.objects;
create policy "Students delete own exchange files" on storage.objects for delete to authenticated using (
  bucket_id = 'exchange-materials' and (storage.foldername(name))[1] = (select auth.uid())::text
);

-- Группировка существующих лекций по папкам.
-- Папка хранится в каждой лекции, поэтому перенос и удаление папки
-- не затрагивают сами материалы и их вложения.
alter table public.lectures
  add column if not exists folder_name text;

create index if not exists lectures_folder_name_idx
  on public.lectures (folder_name)
  where folder_name is not null;

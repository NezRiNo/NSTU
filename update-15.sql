-- Связь папки лекций с дисциплиной.
-- Для уже существующих папок дисциплина определяется по входящим лекциям.
alter table public.lectures
  add column if not exists folder_subject_id uuid
  references public.subjects(id) on delete set null;

update public.lectures
set folder_subject_id = subject_id
where folder_name is not null
  and folder_subject_id is null;

create index if not exists lectures_folder_subject_idx
  on public.lectures (folder_subject_id, folder_name)
  where folder_name is not null;

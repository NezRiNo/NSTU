-- Пороги оценок хранятся у дисциплины, а не у преподавателя.
-- Старое поле teachers.grade_breakdown оставлено в БД как архивное,
-- но приложение больше его не читает и не изменяет.
alter table public.subjects
  add column if not exists grade_3_points numeric not null default 50,
  add column if not exists grade_4_points numeric not null default 73,
  add column if not exists grade_5_points numeric not null default 87;

-- Пороги оценок хранятся у дисциплины, а не у преподавателя.
alter table public.subjects
  add column if not exists grade_3_points numeric not null default 50,
  add column if not exists grade_4_points numeric not null default 73,
  add column if not exists grade_5_points numeric not null default 87;

-- Старые индивидуальные разбалловки преподавателей больше не используются.
alter table public.teachers
  drop column if exists grade_breakdown;

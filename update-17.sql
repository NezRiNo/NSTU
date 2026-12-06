-- Общая сессия НГТУ+: даты задаёт только администратор, просмотр доступен всем.
-- Старые персональные политики заменяются общими правилами доступа.
drop policy if exists "Students create own session events" on public.session_events;
drop policy if exists "Students delete own session events" on public.session_events;
drop policy if exists "Students read own session events" on public.session_events;
drop policy if exists "Students update own session events" on public.session_events;

create policy "Everyone can read session events"
  on public.session_events for select to anon, authenticated
  using (true);

create policy "Admins create session events"
  on public.session_events for insert to authenticated
  with check (public.is_admin());

create policy "Admins update session events"
  on public.session_events for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

create policy "Admins delete session events"
  on public.session_events for delete to authenticated
  using (public.is_admin());

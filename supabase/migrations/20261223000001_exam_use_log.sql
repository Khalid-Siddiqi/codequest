-- Permanent tally of successful exam uses: one row per submitted attempt.
-- No foreign keys on purpose: the row stays when the student, the exam or the
-- attempt is deleted later, so the count only ever goes up. A reopened attempt
-- that is submitted again still counts once (primary key on attempt_id).
create table if not exists public.exam_use_log (
  attempt_id   uuid primary key,
  exam_id      uuid,
  student_id   uuid,
  submitted_at timestamptz not null default now()
);
alter table public.exam_use_log enable row level security;
revoke all on public.exam_use_log from anon, authenticated;
grant select on public.exam_use_log to authenticated; -- RLS below: admins only
drop policy if exists exam_use_log_admin_select on public.exam_use_log;
create policy exam_use_log_admin_select on public.exam_use_log
  for select to authenticated using (public.is_admin());

create or replace function public._log_exam_use()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  begin
    insert into public.exam_use_log (attempt_id, exam_id, student_id, submitted_at)
    values (new.id, new.exam_id, new.student_id, coalesce(new.submitted_at, now()))
    on conflict (attempt_id) do nothing;
  exception when others then
    null; -- the tally must never block a submit
  end;
  return new;
end;
$$;
revoke all on function public._log_exam_use() from public, anon, authenticated;

drop trigger if exists exam_attempts_log_use on public.exam_attempts;
create trigger exam_attempts_log_use
  after insert or update of status on public.exam_attempts
  for each row when (new.status = 'submitted')
  execute function public._log_exam_use();

-- Every exam already submitted counts.
insert into public.exam_use_log (attempt_id, exam_id, student_id, submitted_at)
select id, exam_id, student_id, coalesce(submitted_at, now())
from public.exam_attempts
where status = 'submitted'
on conflict (attempt_id) do nothing;

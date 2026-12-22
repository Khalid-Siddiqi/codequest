-- The invigilator can reopen an examination a student submitted by mistake (Rules.md).
--
-- The attempt goes back to "in progress" with the time that was left, plus
-- any extra minutes the invigilator gives (needed when the time is already
-- over). Locks and blocks are cleared. Automatic marks from an earlier
-- evaluation are cleared too, so stale scores are never shown; evaluate again
-- after the student submits. Manual marks and feedback are kept.
--
-- The attempt stays tied to the student's computer (one computer per Student
-- ID): continuing on a different computer still needs "Allow this computer".

alter table public.activity_events drop constraint activity_events_event_type_check;
alter table public.activity_events add constraint activity_events_event_type_check
  check (event_type in (
    'logged_in', 'exam_started', 'exam_resumed',
    'fullscreen_entered', 'fullscreen_exited',
    'tab_hidden', 'tab_visible', 'focus_lost', 'focus_regained',
    'disconnected', 'reconnected',
    'code_compiled', 'answer_saved', 'answer_submitted', 'exam_completed',
    'exam_locked', 'exam_unlocked', 'time_added',
    'device_blocked', 'device_changed',
    'exam_blocked', 'exam_reopened'));

create or replace function public.admin_reopen_attempt(p_attempt_id uuid, p_minutes integer default 0)
returns public.exam_attempts
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.exam_attempts;
  v_student public.profiles;
  v_admin   public.profiles;
  v_minutes integer := coalesce(p_minutes, 0);
  v_ends    timestamptz;
begin
  if not public.is_admin() then
    raise exception 'Admins only.' using errcode = '42501';
  end if;
  if v_minutes < 0 or v_minutes > 240 then
    raise exception 'Enter between 0 and 240 extra minutes.';
  end if;

  select * into v_attempt from public.exam_attempts where id = p_attempt_id for update;
  if not found then
    raise exception 'Attempt not found.';
  end if;
  if v_attempt.status <> 'submitted' then
    raise exception 'This examination has not been submitted.';
  end if;

  v_ends := greatest(v_attempt.ends_at, now()) + make_interval(mins => v_minutes);
  if v_ends < now() + interval '1 minute' then
    raise exception 'This student''s time is over. Give at least 1 extra minute to reopen.';
  end if;

  update public.exam_attempts set
    status                 = 'in_progress',
    submitted_at           = null,
    ends_at                = v_ends,
    locked_at              = null,
    blocked_by_invigilator = false,
    last_activity_at       = now()
  where id = p_attempt_id
  returning * into v_attempt;

  update public.submissions set auto_score = null, test_results = null
  where attempt_id = p_attempt_id;

  select * into v_student from public.profiles where id = v_attempt.student_id;
  select * into v_admin from public.profiles where id = auth.uid();
  perform public._log(v_student, v_attempt.exam_id, v_attempt.id, 'exam_reopened', false,
                      jsonb_build_object('minutes', v_minutes, 'ends_at', v_attempt.ends_at,
                                         'by', coalesce(v_admin.full_name, '')));
  return v_attempt;
end;
$$;

revoke execute on function public.admin_reopen_attempt(uuid, integer) from public, anon;
grant execute on function public.admin_reopen_attempt(uuid, integer) to authenticated;

-- The invigilator can block a student during an examination (Rules.md).
--
-- Blocking uses the same lock as running out of lifelines: the student cannot
-- save, run code or move to another computer, and the timer keeps running.
-- Their code is kept, and if time runs out the answers are still submitted.
-- The difference is only who locked it, so the student sees why.
-- Unlock (admin_unlock_attempt) lifts both kinds of lock.

alter table public.exam_attempts
  add column blocked_by_invigilator boolean not null default false;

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
    'exam_blocked'));

-- ---------------------------------------------------------------------------
-- admin_block_attempt: the invigilator blocks a student's running examination.
-- ---------------------------------------------------------------------------
create or replace function public.admin_block_attempt(p_attempt_id uuid)
returns public.exam_attempts
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.exam_attempts;
  v_student public.profiles;
  v_admin   public.profiles;
begin
  if not public.is_admin() then
    raise exception 'Admins only.' using errcode = '42501';
  end if;

  select * into v_attempt from public.exam_attempts where id = p_attempt_id for update;
  if not found then
    raise exception 'Attempt not found.';
  end if;
  if v_attempt.status <> 'in_progress' then
    raise exception 'This attempt is not in progress.';
  end if;
  if v_attempt.blocked_by_invigilator then
    return v_attempt;  -- already blocked (double click)
  end if;

  update public.exam_attempts set
    locked_at              = coalesce(locked_at, now()),
    blocked_by_invigilator = true,
    move_allowed           = false
  where id = p_attempt_id
  returning * into v_attempt;

  select * into v_student from public.profiles where id = v_attempt.student_id;
  select * into v_admin from public.profiles where id = auth.uid();
  perform public._log(v_student, v_attempt.exam_id, v_attempt.id, 'exam_blocked', false,
                      jsonb_build_object('by', coalesce(v_admin.full_name, '')));
  return v_attempt;
end;
$$;

revoke execute on function public.admin_block_attempt(uuid) from public, anon;
grant execute on function public.admin_block_attempt(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- admin_unlock_attempt: as before, and also lifts a block.
-- ---------------------------------------------------------------------------
create or replace function public.admin_unlock_attempt(p_attempt_id uuid)
returns public.exam_attempts
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.exam_attempts;
  v_student public.profiles;
  v_admin   public.profiles;
begin
  if not public.is_admin() then
    raise exception 'Admins only.' using errcode = '42501';
  end if;

  select * into v_attempt from public.exam_attempts where id = p_attempt_id for update;
  if not found then
    raise exception 'Attempt not found.';
  end if;
  if v_attempt.locked_at is null and not v_attempt.blocked_by_invigilator then
    return v_attempt;  -- already unlocked (double click)
  end if;

  update public.exam_attempts set locked_at = null, blocked_by_invigilator = false
  where id = p_attempt_id
  returning * into v_attempt;

  select * into v_student from public.profiles where id = v_attempt.student_id;
  select * into v_admin from public.profiles where id = auth.uid();
  perform public._log(v_student, v_attempt.exam_id, v_attempt.id, 'exam_unlocked', false,
                      jsonb_build_object('by', coalesce(v_admin.full_name, '')));
  return v_attempt;
end;
$$;

-- ---------------------------------------------------------------------------
-- heartbeat: as before, plus whether the lock is a block by the invigilator.
-- ---------------------------------------------------------------------------
create or replace function public.heartbeat(p_attempt_id uuid, p_active boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student public.profiles;
  v_attempt public.exam_attempts;
  v_limit   integer;
begin
  v_student := public._current_student();

  select * into v_attempt from public.exam_attempts
  where id = p_attempt_id and student_id = v_student.id
  for update;
  if not found then
    raise exception 'Attempt not found.';
  end if;

  perform public._touch(v_student, v_attempt, p_active);
  select warning_threshold into v_limit from public.exams where id = v_attempt.exam_id;

  return jsonb_build_object(
    'server_time', now(),
    'status', v_attempt.status,
    'ends_at', v_attempt.ends_at,
    'warning_count', v_attempt.warning_count,
    'warning_limit', v_limit,
    'locked', v_attempt.locked_at is not null,
    'blocked', v_attempt.blocked_by_invigilator,
    'is_fullscreen', v_attempt.is_fullscreen
  );
end;
$$;

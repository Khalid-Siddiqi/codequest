-- Lifelines and locking.
--
-- Each counted warning (leaving fullscreen, switching tab/app) uses one of the
-- exam's lifelines (exams.warning_threshold, default 3). When the last lifeline
-- is used the attempt is LOCKED: the student cannot save or compile until an
-- administrator unlocks it from Live Monitoring. The timer keeps running.
-- After an unlock, the next counted warning locks the attempt again.
--
-- While locked, submit_exam still accepts the final answers, so the code a
-- student wrote before the lock is not lost if the time runs out.

alter table public.exam_attempts add column locked_at timestamptz;

alter table public.activity_events drop constraint activity_events_event_type_check;
alter table public.activity_events add constraint activity_events_event_type_check
  check (event_type in (
    'logged_in', 'exam_started', 'exam_resumed',
    'fullscreen_entered', 'fullscreen_exited',
    'tab_hidden', 'tab_visible', 'focus_lost', 'focus_regained',
    'disconnected', 'reconnected',
    'code_compiled', 'answer_saved', 'answer_submitted', 'exam_completed',
    'exam_locked', 'exam_unlocked'));

-- ---------------------------------------------------------------------------
-- log_event: as before, plus locking when the last lifeline is used.
-- ---------------------------------------------------------------------------
create or replace function public.log_event(
  p_exam_id uuid,
  p_event_type text,
  p_details jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student  public.profiles;
  v_attempt  public.exam_attempts;
  v_limit    integer;
  v_warning  boolean := false;
  v_counted  boolean := false;
  v_details  jsonb := coalesce(p_details, '{}'::jsonb);
begin
  v_student := public._current_student();

  if length(v_details::text) > 2000 then
    v_details := '{}'::jsonb;
  end if;

  if p_event_type = 'logged_in' then
    perform public._log(v_student, null, null, 'logged_in', false, v_details);
    return jsonb_build_object('recorded', true);
  end if;

  if p_event_type not in ('fullscreen_entered', 'fullscreen_exited', 'tab_hidden', 'tab_visible',
                          'focus_lost', 'focus_regained') then
    raise exception 'Unsupported event type: %', p_event_type;
  end if;

  select * into v_attempt from public.exam_attempts
  where exam_id = p_exam_id and student_id = v_student.id
  for update;
  if not found then
    raise exception 'No attempt for this examination.';
  end if;
  if v_attempt.status <> 'in_progress' then
    return jsonb_build_object('recorded', false, 'reason', 'submitted');
  end if;

  select warning_threshold into v_limit from public.exams where id = p_exam_id;

  perform public._touch(v_student, v_attempt, true);

  -- 1. State-based de-duplication
  if (p_event_type = 'fullscreen_exited'  and not v_attempt.is_fullscreen)
  or (p_event_type = 'fullscreen_entered' and v_attempt.is_fullscreen)
  or (p_event_type = 'tab_hidden'         and not v_attempt.is_visible)
  or (p_event_type = 'tab_visible'        and v_attempt.is_visible)
  or (p_event_type = 'focus_lost'         and not v_attempt.is_focused)
  or (p_event_type = 'focus_regained'     and v_attempt.is_focused) then
    return jsonb_build_object('recorded', false, 'reason', 'duplicate',
                              'warning_count', v_attempt.warning_count,
                              'warning_limit', v_limit,
                              'locked', v_attempt.locked_at is not null);
  end if;

  v_warning := p_event_type in ('fullscreen_exited', 'tab_hidden', 'focus_lost');

  -- 2. Time-based merging of near-simultaneous warnings (one incident = one lifeline)
  if v_warning then
    v_counted := v_attempt.last_warning_at is null
                 or now() - v_attempt.last_warning_at > interval '3 seconds';
    if not v_counted then
      v_details := v_details || jsonb_build_object('merged_with_previous_warning', true);
    end if;
  end if;

  update public.exam_attempts set
    is_fullscreen    = case p_event_type when 'fullscreen_exited' then false
                                         when 'fullscreen_entered' then true else is_fullscreen end,
    is_visible       = case p_event_type when 'tab_hidden' then false
                                         when 'tab_visible' then true else is_visible end,
    is_focused       = case p_event_type when 'focus_lost' then false
                                         when 'focus_regained' then true else is_focused end,
    warning_count    = warning_count + (case when v_counted then 1 else 0 end),
    last_warning_at  = case when v_warning then now() else last_warning_at end
  where id = v_attempt.id
  returning * into v_attempt;

  if v_counted then
    v_details := v_details || jsonb_build_object('warning_number', v_attempt.warning_count,
                                                 'warning_limit', v_limit);
  end if;

  perform public._log(v_student, p_exam_id, v_attempt.id, p_event_type, v_counted, v_details);

  -- 3. Last lifeline used: lock the attempt until an administrator unlocks it.
  if v_counted and v_attempt.locked_at is null and v_attempt.warning_count >= v_limit then
    update public.exam_attempts set locked_at = now()
    where id = v_attempt.id
    returning * into v_attempt;
    perform public._log(v_student, p_exam_id, v_attempt.id, 'exam_locked', false,
                        jsonb_build_object('warning_count', v_attempt.warning_count,
                                           'warning_limit', v_limit));
  end if;

  return jsonb_build_object('recorded', true, 'warning', v_counted,
                            'warning_count', v_attempt.warning_count,
                            'warning_limit', v_limit,
                            'locked', v_attempt.locked_at is not null);
end;
$$;

-- ---------------------------------------------------------------------------
-- heartbeat: also reports the lock state (the locked page polls it to notice
-- an unlock quickly).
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
    'is_fullscreen', v_attempt.is_fullscreen
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- save_answer: refused while the attempt is locked.
-- ---------------------------------------------------------------------------
create or replace function public.save_answer(
  p_attempt_id uuid,
  p_question_id uuid,
  p_source_code text,
  p_kind text default 'autosave'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student public.profiles;
  v_attempt public.exam_attempts;
  v_sub     public.submissions;
  v_changed boolean;
begin
  v_student := public._current_student();

  if p_kind not in ('autosave', 'manual', 'navigate', 'compile') then
    raise exception 'Invalid save kind.';
  end if;
  if p_source_code is null or length(p_source_code) > 100000 then
    raise exception 'Source code is too large (limit 100,000 characters).';
  end if;

  select * into v_attempt from public.exam_attempts
  where id = p_attempt_id and student_id = v_student.id;
  if not found then
    raise exception 'Attempt not found.';
  end if;
  if v_attempt.status <> 'in_progress' then
    raise exception 'This examination has already been submitted.' using errcode = 'P0001', hint = 'submitted';
  end if;
  if v_attempt.locked_at is not null then
    raise exception 'Your examination is locked. Wait for the invigilator to unlock it.' using errcode = 'P0001', hint = 'locked';
  end if;
  if now() > v_attempt.ends_at + public.save_grace() then
    raise exception 'Examination time is over.' using errcode = 'P0001', hint = 'time_over';
  end if;

  select * into v_sub from public.submissions
  where attempt_id = p_attempt_id and question_id = p_question_id
  for update;
  if not found then
    raise exception 'This question is not part of your examination.';
  end if;

  v_changed := v_sub.source_code is distinct from p_source_code;

  update public.submissions set
    source_code = p_source_code,
    saved_at    = now(),
    save_count  = save_count + 1
  where id = v_sub.id
  returning * into v_sub;

  if v_changed or p_kind = 'manual' then
    insert into public.submission_history
      (submission_id, attempt_id, exam_id, student_id, question_id, source_code, kind)
    values (v_sub.id, p_attempt_id, v_attempt.exam_id, v_student.id, p_question_id, p_source_code, p_kind);
  end if;

  perform public._touch(v_student, v_attempt, true);

  if p_kind = 'manual' then
    perform public._log(v_student, v_attempt.exam_id, p_attempt_id, 'answer_saved', false,
                        jsonb_build_object('question_id', p_question_id));
  end if;

  return jsonb_build_object('saved_at', v_sub.saved_at, 'changed', v_changed);
end;
$$;

-- ---------------------------------------------------------------------------
-- admin_unlock_attempt: administrator gives a locked student access again.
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
  if v_attempt.locked_at is null then
    return v_attempt;  -- already unlocked (double click)
  end if;

  update public.exam_attempts set locked_at = null
  where id = p_attempt_id
  returning * into v_attempt;

  select * into v_student from public.profiles where id = v_attempt.student_id;
  select * into v_admin from public.profiles where id = auth.uid();
  perform public._log(v_student, v_attempt.exam_id, v_attempt.id, 'exam_unlocked', false,
                      jsonb_build_object('by', coalesce(v_admin.full_name, '')));
  return v_attempt;
end;
$$;

revoke execute on function public.admin_unlock_attempt(uuid) from public, anon;
grant execute on function public.admin_unlock_attempt(uuid) to authenticated;

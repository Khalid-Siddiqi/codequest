-- =============================================================================
-- Server-side functions (RPC). All timestamps come from the database clock.
-- Students write ONLY through these functions.
-- =============================================================================

-- Grace period after an attempt's end time during which in-flight saves from a
-- slow network are still accepted.
create or replace function public.save_grace()
returns interval
language sql
immutable
as $$ select interval '90 seconds' $$;

-- ---------------------------------------------------------------------------
-- login_email: maps a Student ID to the email of its auth account so students
-- can sign in with "Student ID + password" through normal Supabase Auth.
-- Only returns something for student accounts. Passwords are never involved.
-- ---------------------------------------------------------------------------
create or replace function public.login_email(p_login text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select email from public.profiles
  where role = 'student' and lower(student_no) = lower(trim(p_login))
  limit 1;
$$;

-- ---------------------------------------------------------------------------
-- server_now: lets the client compute its clock offset for the exam timer.
-- ---------------------------------------------------------------------------
create or replace function public.server_now()
returns timestamptz
language sql
stable
as $$ select now() $$;

-- Internal: the calling student's profile, or an error.
create or replace function public._current_student()
returns public.profiles
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v public.profiles;
begin
  select * into v from public.profiles where id = auth.uid();
  if not found or v.role <> 'student' then
    raise exception 'Only student accounts can do this.' using errcode = '42501';
  end if;
  if not v.is_active then
    raise exception 'Your account is deactivated. Contact the invigilator.' using errcode = '42501';
  end if;
  return v;
end;
$$;

-- Internal: insert an activity event with denormalised student details.
create or replace function public._log(
  p_student public.profiles,
  p_exam_id uuid,
  p_attempt_id uuid,
  p_type text,
  p_is_warning boolean default false,
  p_details jsonb default '{}'::jsonb,
  p_at timestamptz default now()
)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.activity_events
    (exam_id, attempt_id, student_id, student_no, student_name, event_type, is_warning, details, created_at)
  values
    (p_exam_id, p_attempt_id, (p_student).id, coalesce((p_student).student_no, ''), (p_student).full_name,
     p_type, p_is_warning, coalesce(p_details, '{}'::jsonb), p_at);
$$;

-- Internal: mark the attempt as "seen now". If the previous contact is older
-- than 60 s, record a disconnection (at the server time of last contact) and a
-- reconnection (now). Used by every student call during an attempt.
create or replace function public._touch(
  p_student public.profiles,
  p_attempt public.exam_attempts,
  p_active boolean
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_gap interval;
begin
  if p_attempt.status <> 'in_progress' then
    return;
  end if;
  v_gap := now() - p_attempt.last_heartbeat_at;
  if v_gap > interval '60 seconds' then
    perform public._log(p_student, p_attempt.exam_id, p_attempt.id, 'disconnected', false,
                        jsonb_build_object('last_contact', p_attempt.last_heartbeat_at),
                        p_attempt.last_heartbeat_at);
    perform public._log(p_student, p_attempt.exam_id, p_attempt.id, 'reconnected', false,
                        jsonb_build_object('offline_seconds', round(extract(epoch from v_gap))));
  end if;
  update public.exam_attempts set
    last_heartbeat_at = now(),
    last_activity_at  = case when p_active then now() else last_activity_at end
  where id = p_attempt.id;
end;
$$;

-- ---------------------------------------------------------------------------
-- start_exam: creates (or resumes) the student's attempt.
--   * checks assignment, status and the exam window
--   * freezes the question snapshot and the end time on the server
-- ---------------------------------------------------------------------------
create or replace function public.start_exam(p_exam_id uuid)
returns public.exam_attempts
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student   public.profiles;
  v_exam      public.exams;
  v_attempt   public.exam_attempts;
  v_settings  public.app_settings;
  v_questions jsonb;
begin
  v_student := public._current_student();

  select * into v_exam from public.exams where id = p_exam_id;
  if not found or not exists (
    select 1 from public.exam_students where exam_id = p_exam_id and student_id = v_student.id
  ) then
    raise exception 'Examination not found or not assigned to you.';
  end if;

  -- Resume an existing attempt (page refresh, new browser, reconnect).
  select * into v_attempt from public.exam_attempts
  where exam_id = p_exam_id and student_id = v_student.id;
  if found then
    if v_attempt.status = 'in_progress' then
      perform public._touch(v_student, v_attempt, true);
      perform public._log(v_student, p_exam_id, v_attempt.id, 'exam_resumed');
      select * into v_attempt from public.exam_attempts where id = v_attempt.id;
    end if;
    return v_attempt;
  end if;

  if v_exam.status not in ('published', 'active') then
    raise exception 'This examination is not open.';
  end if;
  if now() < v_exam.start_at then
    raise exception 'This examination has not started yet.';
  end if;
  if now() >= v_exam.end_at then
    raise exception 'The examination window has closed.';
  end if;

  select jsonb_agg(jsonb_build_object(
           'id', q.id,
           'title', q.title,
           'topic', q.topic,
           'description', q.description,
           'instructions', q.instructions,
           'starter_code', q.starter_code,
           'marks', eq.marks,
           'sample_input', q.sample_input,
           'sample_output', q.sample_output,
           'time_limit_seconds', q.time_limit_seconds,
           'memory_limit_kb', q.memory_limit_kb
         ) order by eq.position, q.title)
    into v_questions
  from public.exam_questions eq
  join public.questions q on q.id = eq.question_id
  where eq.exam_id = p_exam_id;

  if v_questions is null then
    raise exception 'This examination has no questions yet.';
  end if;

  select * into v_settings from public.app_settings where id = 1;

  insert into public.exam_attempts
    (exam_id, student_id, started_at, ends_at, language, compiler_standard, questions)
  values (
    p_exam_id, v_student.id, now(),
    least(now() + make_interval(mins => v_exam.duration_minutes), v_exam.end_at),
    v_exam.language,
    case when v_exam.language = 'c' then v_settings.c_standard else v_settings.cpp_standard end,
    v_questions
  )
  on conflict (exam_id, student_id) do nothing
  returning * into v_attempt;

  if v_attempt.id is null then
    -- A concurrent request (double click) created it first.
    select * into v_attempt from public.exam_attempts
    where exam_id = p_exam_id and student_id = v_student.id;
    return v_attempt;
  end if;

  -- One answer row per question, pre-filled with the starter code.
  insert into public.submissions (attempt_id, exam_id, student_id, question_id, language, source_code)
  select v_attempt.id, p_exam_id, v_student.id, (q ->> 'id')::uuid, v_exam.language, coalesce(q ->> 'starter_code', '')
  from jsonb_array_elements(v_questions) q;

  update public.exams set status = 'active' where id = p_exam_id and status = 'published';

  perform public._log(v_student, p_exam_id, v_attempt.id, 'exam_started',
                      false, jsonb_build_object('ends_at', v_attempt.ends_at));
  return v_attempt;
end;
$$;

-- ---------------------------------------------------------------------------
-- log_event: browser monitoring events from the student's page.
-- Duplicate suppression:
--   1. State based: "fullscreen_exited" is only recorded when the attempt is
--      currently marked fullscreen (same for hidden/visible, focus lost/regained),
--      so repeated browser events for one incident are ignored.
--   2. Time based: a warning within 3 seconds of the previous warning is still
--      recorded on the timeline but does not increase the warning count
--      (e.g. Alt+Tab fires focus_lost and tab_hidden together).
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

  perform public._touch(v_student, v_attempt, true);

  -- 1. State-based de-duplication
  if (p_event_type = 'fullscreen_exited'  and not v_attempt.is_fullscreen)
  or (p_event_type = 'fullscreen_entered' and v_attempt.is_fullscreen)
  or (p_event_type = 'tab_hidden'         and not v_attempt.is_visible)
  or (p_event_type = 'tab_visible'        and v_attempt.is_visible)
  or (p_event_type = 'focus_lost'         and not v_attempt.is_focused)
  or (p_event_type = 'focus_regained'     and v_attempt.is_focused) then
    return jsonb_build_object('recorded', false, 'reason', 'duplicate',
                              'warning_count', v_attempt.warning_count);
  end if;

  v_warning := p_event_type in ('fullscreen_exited', 'tab_hidden', 'focus_lost');

  -- 2. Time-based merging of near-simultaneous warnings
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
    v_details := v_details || jsonb_build_object('warning_number', v_attempt.warning_count);
  end if;

  perform public._log(v_student, p_exam_id, v_attempt.id, p_event_type, v_counted, v_details);

  return jsonb_build_object('recorded', true, 'warning', v_counted,
                            'warning_count', v_attempt.warning_count);
end;
$$;

-- ---------------------------------------------------------------------------
-- heartbeat: called every ~20 s by the exam page.
--   * keeps "last seen" fresh (admin derives Active / Idle / Disconnected)
--   * p_active = the student typed/clicked since the last heartbeat (idle detection)
--   * returns server time so the client timer can correct clock drift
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
begin
  v_student := public._current_student();

  select * into v_attempt from public.exam_attempts
  where id = p_attempt_id and student_id = v_student.id
  for update;
  if not found then
    raise exception 'Attempt not found.';
  end if;

  perform public._touch(v_student, v_attempt, p_active);

  return jsonb_build_object(
    'server_time', now(),
    'status', v_attempt.status,
    'ends_at', v_attempt.ends_at,
    'warning_count', v_attempt.warning_count,
    'is_fullscreen', v_attempt.is_fullscreen
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- save_answer: stores the student's current code for one question.
-- p_kind: autosave | manual | navigate | compile
-- A history row is added only when the code actually changed (or on manual save).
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
-- submit_exam: saves the final code for all questions and closes the attempt.
-- p_answers: [{ "question_id": "...", "source_code": "..." }, ...]
-- After the grace period the code is no longer overwritten, but the attempt is
-- still closed (late submissions are flagged in the event details).
-- ---------------------------------------------------------------------------
create or replace function public.submit_exam(p_attempt_id uuid, p_answers jsonb default '[]'::jsonb)
returns public.exam_attempts
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student public.profiles;
  v_attempt public.exam_attempts;
  v_late    boolean;
  v_answer  jsonb;
  v_sub     public.submissions;
  v_code    text;
begin
  v_student := public._current_student();

  select * into v_attempt from public.exam_attempts
  where id = p_attempt_id and student_id = v_student.id
  for update;
  if not found then
    raise exception 'Attempt not found.';
  end if;
  if v_attempt.status = 'submitted' then
    return v_attempt;  -- idempotent (retries after a network error)
  end if;

  v_late := now() > v_attempt.ends_at + public.save_grace();

  if not v_late and jsonb_typeof(p_answers) = 'array' then
    for v_answer in select * from jsonb_array_elements(p_answers) loop
      v_code := v_answer ->> 'source_code';
      continue when v_code is null or length(v_code) > 100000;

      select * into v_sub from public.submissions
      where attempt_id = p_attempt_id and question_id = (v_answer ->> 'question_id')::uuid
      for update;
      continue when not found;

      update public.submissions set source_code = v_code, saved_at = now(), save_count = save_count + 1
      where id = v_sub.id;

      insert into public.submission_history
        (submission_id, attempt_id, exam_id, student_id, question_id, source_code, kind)
      values (v_sub.id, p_attempt_id, v_attempt.exam_id, v_student.id, v_sub.question_id, v_code, 'submit');
    end loop;
  end if;

  update public.exam_attempts set
    status = 'submitted',
    submitted_at = now(),
    last_activity_at = now()
  where id = p_attempt_id
  returning * into v_attempt;

  perform public._log(v_student, v_attempt.exam_id, p_attempt_id, 'answer_submitted', false,
                      jsonb_build_object('late', v_late));
  perform public._log(v_student, v_attempt.exam_id, p_attempt_id, 'exam_completed');

  return v_attempt;
end;
$$;

-- ---------------------------------------------------------------------------
-- admin_overview: dashboard counters in one round trip.
-- ---------------------------------------------------------------------------
create or replace function public.admin_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Admins only.' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'students',         (select count(*) from public.profiles where role = 'student'),
    'active_students_accounts', (select count(*) from public.profiles where role = 'student' and is_active),
    'exams',            (select count(*) from public.exams),
    'active_exams',     (select count(*) from public.exams
                          where status = 'active'
                             or (status = 'published' and now() between start_at and end_at)),
    'online_students',  (select count(*) from public.exam_attempts
                          where status = 'in_progress' and last_heartbeat_at > now() - interval '60 seconds'),
    'submissions',      (select count(*) from public.exam_attempts where status = 'submitted')
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Function privileges: nothing is callable by anonymous users except the
-- Student-ID → email lookup used on the login page.
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from public, anon;

grant execute on function public.login_email(text) to anon, authenticated;
grant execute on function public.server_now() to authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.start_exam(uuid) to authenticated;
grant execute on function public.log_event(uuid, text, jsonb) to authenticated;
grant execute on function public.heartbeat(uuid, boolean) to authenticated;
grant execute on function public.save_answer(uuid, uuid, text, text) to authenticated;
grant execute on function public.submit_exam(uuid, jsonb) to authenticated;
grant execute on function public.admin_overview() to authenticated;
-- Internal helpers (_current_student, _log, save_grace, set_updated_at,
-- handle_new_user) stay non-executable for API roles.

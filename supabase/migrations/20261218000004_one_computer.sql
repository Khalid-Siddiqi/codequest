-- One Student ID = one computer.
-- When a student starts, the attempt is tied to that computer's login session
-- (the session_id claim of the Supabase access token). Saves, runs, heartbeats
-- and submit from any other session are refused. The same computer keeps its
-- session after a restart, so it resumes on its own; a different computer has
-- to be allowed by the invigilator, which moves the attempt there and shuts
-- the old computer out.

alter table public.exam_attempts
  add column session_id   uuid,                           -- login session the attempt is tied to
  add column move_allowed boolean not null default false; -- invigilator allowed another computer to take over

alter table public.exam_students
  add column move_requested_at timestamptz;              -- another computer is asking to continue (refreshed while it waits)

alter table public.activity_events drop constraint activity_events_event_type_check;
alter table public.activity_events add constraint activity_events_event_type_check
  check (event_type in (
    'logged_in', 'exam_started', 'exam_resumed',
    'fullscreen_entered', 'fullscreen_exited',
    'tab_hidden', 'tab_visible', 'focus_lost', 'focus_regained',
    'disconnected', 'reconnected',
    'code_compiled', 'answer_saved', 'answer_submitted', 'exam_completed',
    'exam_locked', 'exam_unlocked', 'time_added',
    'device_blocked', 'device_changed'));

-- Login session of the current request (null if the token has none).
create or replace function public._session_id()
returns uuid
language plpgsql
stable
as $$
declare
  v text;
begin
  v := nullif(current_setting('request.jwt.claims', true), '');
  if v is null then
    return null;
  end if;
  return nullif(v::jsonb ->> 'session_id', '')::uuid;
exception when others then
  return null;
end;
$$;

-- Every change a student makes to their attempt (heartbeat, save, warning,
-- submit, resume) goes through an update of exam_attempts. Refuse it when it
-- comes from a different login session, unless the invigilator allowed this
-- session to take over.
create or replace function public._guard_attempt_computer()
returns trigger
language plpgsql
as $$
declare
  v_cur uuid;
begin
  if auth.uid() is not null and auth.uid() = old.student_id and old.session_id is not null then
    v_cur := public._session_id();
    if v_cur is distinct from old.session_id
       and not (old.move_allowed and new.session_id is not distinct from v_cur) then
      raise exception 'This Student ID is in use on another computer. Ask the invigilator to allow this computer.'
        using errcode = 'P0001', hint = 'other_device';
    end if;
  end if;
  return new;
end;
$$;

create trigger exam_attempts_one_computer
  before update on public.exam_attempts
  for each row execute function public._guard_attempt_computer();

-- Start page check (called every few seconds): may this computer start or resume?
--   no attempt yet  -> waiting room rules (reason 'waiting')
--   attempt exists  -> only on its own computer, unless the invigilator allowed
--                      another one (reason 'other_device'; the request is shown
--                      to the invigilator)
create or replace function public.request_admission(p_exam_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student  public.profiles;
  v_required boolean;
  v_admitted timestamptz;
  v_moved    timestamptz;
  v_attempt  public.exam_attempts;
begin
  v_student := public._current_student();

  select e.require_admission, es.admitted_at, es.move_requested_at into v_required, v_admitted, v_moved
  from public.exams e
  join public.exam_students es on es.exam_id = e.id and es.student_id = v_student.id
  where e.id = p_exam_id;
  if not found then
    raise exception 'Examination not found or not assigned to you.';
  end if;

  select * into v_attempt from public.exam_attempts
  where exam_id = p_exam_id and student_id = v_student.id;
  if found then
    if v_attempt.status <> 'in_progress'
       or v_attempt.session_id is null
       or v_attempt.session_id = public._session_id()
       or v_attempt.move_allowed then
      return jsonb_build_object('admitted', true);
    end if;
    update public.exam_students set move_requested_at = now()
    where exam_id = p_exam_id and student_id = v_student.id;
    if v_moved is null or v_moved < now() - interval '2 minutes' then
      perform public._log(v_student, p_exam_id, v_attempt.id, 'device_blocked');
    end if;
    return jsonb_build_object('admitted', false, 'reason', 'other_device');
  end if;

  if not v_required or v_admitted is not null then
    return jsonb_build_object('admitted', true);
  end if;
  update public.exam_students set waiting_since = now()
  where exam_id = p_exam_id and student_id = v_student.id;
  return jsonb_build_object('admitted', false, 'reason', 'waiting');
end;
$$;

-- Admin: let the student continue on the computer that is asking.
create or replace function public.admin_allow_computer(p_attempt_id uuid)
returns public.exam_attempts
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.exam_attempts;
begin
  if not public.is_admin() then
    raise exception 'Admins only.' using errcode = '42501';
  end if;
  update public.exam_attempts set move_allowed = true
  where id = p_attempt_id and status = 'in_progress'
  returning * into v_attempt;
  if not found then
    raise exception 'This attempt is not in progress.';
  end if;
  return v_attempt;
end;
$$;

-- start_exam: ties a new attempt to this computer; resuming from another
-- computer needs the invigilator's permission.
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
  v_admitted  timestamptz;
  v_cur       uuid;
begin
  v_student := public._current_student();
  v_cur := public._session_id();

  select * into v_exam from public.exams where id = p_exam_id;
  select admitted_at into v_admitted from public.exam_students
  where exam_id = p_exam_id and student_id = v_student.id;
  if v_exam.id is null or not found then
    raise exception 'Examination not found or not assigned to you.';
  end if;

  -- Resume an existing attempt (page refresh, browser restart, computer restarted).
  select * into v_attempt from public.exam_attempts
  where exam_id = p_exam_id and student_id = v_student.id;
  if found then
    if v_attempt.status = 'in_progress' then
      if v_attempt.session_id is not null and v_attempt.session_id is distinct from v_cur then
        if not v_attempt.move_allowed then
          raise exception 'This Student ID is in use on another computer. Ask the invigilator to allow this computer.'
            using errcode = 'P0001', hint = 'other_device';
        end if;
        update public.exam_attempts set session_id = v_cur, move_allowed = false where id = v_attempt.id;
        update public.exam_students set move_requested_at = null
        where exam_id = p_exam_id and student_id = v_student.id;
        perform public._log(v_student, p_exam_id, v_attempt.id, 'device_changed');
      elsif v_attempt.session_id is null and v_cur is not null then
        update public.exam_attempts set session_id = v_cur where id = v_attempt.id;
      end if;
      select * into v_attempt from public.exam_attempts where id = v_attempt.id;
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
  if v_exam.require_admission and v_admitted is null then
    raise exception 'Please wait until the invigilator admits you.' using hint = 'not_admitted';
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
    (exam_id, student_id, started_at, ends_at, language, compiler_standard, questions, session_id)
  values (
    p_exam_id, v_student.id, now(),
    least(now() + make_interval(mins => v_exam.duration_minutes), v_exam.end_at),
    v_exam.language,
    case v_exam.language when 'c' then v_settings.c_standard when 'cpp' then v_settings.cpp_standard else 'python3' end,
    v_questions,
    v_cur
  )
  on conflict (exam_id, student_id) do nothing
  returning * into v_attempt;

  if v_attempt.id is null then
    -- Another request created it first (double click, or a second computer at the same moment).
    select * into v_attempt from public.exam_attempts
    where exam_id = p_exam_id and student_id = v_student.id;
    if v_attempt.session_id is distinct from v_cur then
      raise exception 'This Student ID is in use on another computer. Ask the invigilator to allow this computer.'
        using errcode = 'P0001', hint = 'other_device';
    end if;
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

revoke execute on function public.admin_allow_computer(uuid) from public, anon;
grant execute on function public.admin_allow_computer(uuid) to authenticated;

-- Waiting room (the invigilator admits each student before they can start)
-- and extra time for a student (e.g. after their computer shut down).

alter table public.exams
  add column require_admission boolean not null default false;  -- the exam form turns it on for new exams

alter table public.exam_students
  add column waiting_since timestamptz,   -- when the student last opened the start page (refreshed while waiting)
  add column admitted_at   timestamptz;   -- set by the invigilator

alter table public.activity_events drop constraint activity_events_event_type_check;
alter table public.activity_events add constraint activity_events_event_type_check
  check (event_type in (
    'logged_in', 'exam_started', 'exam_resumed',
    'fullscreen_entered', 'fullscreen_exited',
    'tab_hidden', 'tab_visible', 'focus_lost', 'focus_regained',
    'disconnected', 'reconnected',
    'code_compiled', 'answer_saved', 'answer_submitted', 'exam_completed',
    'exam_locked', 'exam_unlocked', 'time_added'));

-- Student: "I am on the start page". Called every few seconds while waiting.
-- Returns whether the student may start. A student who already has an attempt
-- (e.g. resuming after a computer shut down) never waits again.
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
begin
  v_student := public._current_student();

  select e.require_admission, es.admitted_at into v_required, v_admitted
  from public.exams e
  join public.exam_students es on es.exam_id = e.id and es.student_id = v_student.id
  where e.id = p_exam_id;
  if not found then
    raise exception 'Examination not found or not assigned to you.';
  end if;

  if not v_required
     or v_admitted is not null
     or exists (select 1 from public.exam_attempts where exam_id = p_exam_id and student_id = v_student.id) then
    return jsonb_build_object('admitted', true);
  end if;

  update public.exam_students set waiting_since = now()
  where exam_id = p_exam_id and student_id = v_student.id;
  return jsonb_build_object('admitted', false);
end;
$$;

-- Admin: admit some students (p_student_ids) or everyone currently waiting (null).
create or replace function public.admin_admit_students(p_exam_id uuid, p_student_ids uuid[] default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  if not public.is_admin() then
    raise exception 'Admins only.' using errcode = '42501';
  end if;
  update public.exam_students
     set admitted_at = now()
   where exam_id = p_exam_id
     and admitted_at is null
     and (case when p_student_ids is null then waiting_since is not null else student_id = any (p_student_ids) end);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Admin: give a student extra minutes. If their time already ran out, the
-- minutes count from now.
create or replace function public.admin_add_time(p_attempt_id uuid, p_minutes integer)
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
  if p_minutes is null or p_minutes < 1 or p_minutes > 240 then
    raise exception 'Enter between 1 and 240 minutes.';
  end if;

  update public.exam_attempts
     set ends_at = greatest(ends_at, now()) + make_interval(mins => p_minutes)
   where id = p_attempt_id and status = 'in_progress'
  returning * into v_attempt;
  if not found then
    raise exception 'This attempt is not in progress.';
  end if;

  select * into v_student from public.profiles where id = v_attempt.student_id;
  select * into v_admin from public.profiles where id = auth.uid();
  perform public._log(v_student, v_attempt.exam_id, v_attempt.id, 'time_added', false,
                      jsonb_build_object('minutes', p_minutes, 'ends_at', v_attempt.ends_at, 'by', coalesce(v_admin.full_name, '')));
  return v_attempt;
end;
$$;

-- start_exam: a new attempt needs admission when the exam requires it.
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
begin
  v_student := public._current_student();

  select * into v_exam from public.exams where id = p_exam_id;
  select admitted_at into v_admitted from public.exam_students
  where exam_id = p_exam_id and student_id = v_student.id;
  if v_exam.id is null or not found then
    raise exception 'Examination not found or not assigned to you.';
  end if;

  -- Resume an existing attempt (page refresh, new browser, computer restarted).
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
    (exam_id, student_id, started_at, ends_at, language, compiler_standard, questions)
  values (
    p_exam_id, v_student.id, now(),
    least(now() + make_interval(mins => v_exam.duration_minutes), v_exam.end_at),
    v_exam.language,
    case v_exam.language when 'c' then v_settings.c_standard when 'cpp' then v_settings.cpp_standard else 'python3' end,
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

revoke execute on function public.request_admission(uuid) from public, anon;
revoke execute on function public.admin_admit_students(uuid, uuid[]) from public, anon;
revoke execute on function public.admin_add_time(uuid, integer) from public, anon;
grant execute on function public.request_admission(uuid) to authenticated;
grant execute on function public.admin_admit_students(uuid, uuid[]) to authenticated;
grant execute on function public.admin_add_time(uuid, integer) to authenticated;

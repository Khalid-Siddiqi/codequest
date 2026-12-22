-- Per-question "Run allowed" switch.
--
-- Questions such as "predict the output" or "fix the code" lose their point if
-- the student can simply run the code. For those, the admin turns Run off: the
-- exam room hides Run, and the compile function refuses to run them. The
-- answer is typed in the editor and saved as usual, then marked by hand.

alter table public.questions add column allow_run boolean not null default true;

-- start_exam: as in 20261218000004_one_computer.sql; the question snapshot
-- now also carries allow_run.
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
           'memory_limit_kb', q.memory_limit_kb,
           'allow_run', q.allow_run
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

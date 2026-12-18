-- Python as a third language (next to C and C++).
-- * language columns accept 'python'
-- * start_exam records 'python3' as the "standard" of a Python attempt
--   (the C/C++ standards from Settings only apply to C and C++).

alter table public.questions      drop constraint questions_language_check;
alter table public.questions      add  constraint questions_language_check      check (language in ('c', 'cpp', 'python'));
alter table public.exams          drop constraint exams_language_check;
alter table public.exams          add  constraint exams_language_check          check (language in ('c', 'cpp', 'python'));
alter table public.exam_attempts  drop constraint exam_attempts_language_check;
alter table public.exam_attempts  add  constraint exam_attempts_language_check  check (language in ('c', 'cpp', 'python'));
alter table public.submissions    drop constraint submissions_language_check;
alter table public.submissions    add  constraint submissions_language_check    check (language in ('c', 'cpp', 'python'));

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

-- Late submissions are kept, flagged, never counted automatically.
--
-- If a student's time runs out while their computer has no internet, the final
-- submit reaches the server only after the 90-second grace period. Until now the
-- attempt was closed and the code from the outage was thrown away. Now every
-- answer that differs from the saved one is kept in submission_history with kind
-- 'late_submit'. The marked answer (submissions.source_code) is NOT changed: the
-- teacher sees the late version on the Results page and decides.

alter table public.submission_history drop constraint submission_history_kind_check;
alter table public.submission_history add constraint submission_history_kind_check
  check (kind in ('autosave', 'manual', 'navigate', 'compile', 'submit', 'late_submit'));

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
  v_kept    integer := 0;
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
  elsif v_late and jsonb_typeof(p_answers) = 'array' then
    -- Too late to count, but keep what the student wrote (e.g. offline at the end).
    for v_answer in select * from jsonb_array_elements(p_answers) loop
      v_code := v_answer ->> 'source_code';
      continue when v_code is null or length(v_code) > 100000;

      select * into v_sub from public.submissions
      where attempt_id = p_attempt_id and question_id = (v_answer ->> 'question_id')::uuid;
      continue when not found or v_sub.source_code = v_code;

      insert into public.submission_history
        (submission_id, attempt_id, exam_id, student_id, question_id, source_code, kind)
      values (v_sub.id, p_attempt_id, v_attempt.exam_id, v_student.id, v_sub.question_id, v_code, 'late_submit');
      v_kept := v_kept + 1;
    end loop;
  end if;

  update public.exam_attempts set
    status = 'submitted',
    submitted_at = now(),
    last_activity_at = now()
  where id = p_attempt_id
  returning * into v_attempt;

  perform public._log(v_student, v_attempt.exam_id, p_attempt_id, 'answer_submitted', false,
                      jsonb_build_object('late', v_late, 'late_answers_kept', v_kept));
  perform public._log(v_student, v_attempt.exam_id, p_attempt_id, 'exam_completed');

  return v_attempt;
end;
$$;

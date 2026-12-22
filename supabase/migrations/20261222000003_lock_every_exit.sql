-- Lock on every exit.
--
-- exams.lock_every_exit: when true, EVERY counted warning (leaving fullscreen,
-- switching tab/app) locks the attempt straight away, until an administrator
-- unlocks it in Live Monitoring. Each exit still uses one lifeline
-- (warning_threshold), so the student and the invigilator see the count
-- (e.g. 2 of 3 used). When false, the old rule applies: lock only when the last
-- lifeline is used.

alter table public.exams add column lock_every_exit boolean not null default false;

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
  v_every    boolean;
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

  select warning_threshold, lock_every_exit into v_limit, v_every from public.exams where id = p_exam_id;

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
                                                 'warning_limit', v_limit,
                                                 'lock_every_exit', v_every);
  end if;

  perform public._log(v_student, p_exam_id, v_attempt.id, p_event_type, v_counted, v_details);

  -- 3. Last lifeline used (or any exit, with lock_every_exit): lock the attempt
  --    until an administrator unlocks it.
  if v_counted and v_attempt.locked_at is null
     and (v_every or v_attempt.warning_count >= v_limit) then
    update public.exam_attempts set locked_at = now()
    where id = v_attempt.id
    returning * into v_attempt;
    perform public._log(v_student, p_exam_id, v_attempt.id, 'exam_locked', false,
                        jsonb_build_object('warning_count', v_attempt.warning_count,
                                           'warning_limit', v_limit,
                                           'lock_every_exit', v_every));
  end if;

  return jsonb_build_object('recorded', true, 'warning', v_counted,
                            'warning_count', v_attempt.warning_count,
                            'warning_limit', v_limit,
                            'locked', v_attempt.locked_at is not null);
end;
$$;

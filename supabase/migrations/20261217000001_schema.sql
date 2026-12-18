-- =============================================================================
-- Programming Examination Platform — schema, constraints, indexes and RLS
-- =============================================================================
-- Conventions
--   * profiles.student_no  = the human "Student ID" (e.g. CS-045) used to log in
--   * *.student_id (uuid)   = FK to profiles.id / auth.users.id
--   * Students never write to tables directly: every student write goes through
--     the SECURITY DEFINER functions in the next migration, which validate
--     ownership, time limits and de-duplicate monitoring events.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------------
create table public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  role        text not null default 'student' check (role in ('admin', 'student')),
  student_no  text,
  full_name   text not null default '',
  email       text,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint profiles_student_no_format check (student_no is null or student_no ~ '^[A-Za-z0-9._-]{1,40}$')
);
create unique index profiles_student_no_key on public.profiles (lower(student_no));
create index profiles_role_idx on public.profiles (role);
create trigger profiles_updated_at before update on public.profiles
  for each row execute function public.set_updated_at();

-- Every auth user gets a profile. The role is ALWAYS 'student' here; an admin is
-- promoted manually with SQL (see README). Never trust user metadata for roles.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name, student_no, role)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    nullif(new.raw_user_meta_data ->> 'student_no', ''),
    'student'
  );
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Is the current user an active administrator?
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin' and is_active
  );
$$;

-- ---------------------------------------------------------------------------
-- app_settings (single row)
-- ---------------------------------------------------------------------------
create table public.app_settings (
  id                         integer primary key default 1 check (id = 1),
  default_warning_threshold  integer not null default 3 check (default_warning_threshold between 1 and 100),
  idle_timeout_minutes       integer not null default 5 check (idle_timeout_minutes between 1 and 120),
  autosave_seconds           integer not null default 20 check (autosave_seconds between 5 and 300),
  c_standard                 text not null default 'c11' check (c_standard in ('c99', 'c11', 'c17')),
  cpp_standard               text not null default 'c++17' check (cpp_standard in ('c++11', 'c++14', 'c++17')),
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now()
);
insert into public.app_settings (id) values (1);
create trigger app_settings_updated_at before update on public.app_settings
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Question bank
-- ---------------------------------------------------------------------------
create table public.questions (
  id                  uuid primary key default gen_random_uuid(),
  title               text not null check (length(trim(title)) > 0),
  topic               text not null default '',
  description         text not null default '',
  instructions        text not null default '',
  language            text not null check (language in ('c', 'cpp')),
  starter_code        text not null default '',
  max_marks           numeric(6, 2) not null default 10 check (max_marks >= 0),
  time_limit_seconds  numeric(4, 1) not null default 2 check (time_limit_seconds between 0.5 and 15),
  memory_limit_kb     integer not null default 131072 check (memory_limit_kb between 16384 and 512000),
  sample_input        text not null default '',
  sample_output       text not null default '',
  created_by          uuid references public.profiles (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index questions_language_idx on public.questions (language);
create index questions_topic_idx on public.questions (lower(topic));
create trigger questions_updated_at before update on public.questions
  for each row execute function public.set_updated_at();

-- Hidden test cases live in their own admin-only table so they can never be
-- read by students, whatever columns a student query selects.
create table public.question_test_cases (
  id               uuid primary key default gen_random_uuid(),
  question_id      uuid not null references public.questions (id) on delete cascade,
  position         integer not null default 0,
  input            text not null default '',
  expected_output  text not null default '',
  weight           numeric(6, 2) not null default 1 check (weight > 0),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index question_test_cases_question_idx on public.question_test_cases (question_id, position);
create trigger question_test_cases_updated_at before update on public.question_test_cases
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Examinations
-- ---------------------------------------------------------------------------
create table public.exams (
  id                 uuid primary key default gen_random_uuid(),
  title              text not null check (length(trim(title)) > 0),
  course             text not null default '',
  description        text not null default '',
  language           text not null check (language in ('c', 'cpp')),
  duration_minutes   integer not null check (duration_minutes between 1 and 600),
  start_at           timestamptz not null,
  end_at             timestamptz not null,
  status             text not null default 'draft' check (status in ('draft', 'published', 'active', 'completed')),
  warning_threshold  integer not null default 3 check (warning_threshold between 1 and 100),
  created_by         uuid references public.profiles (id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint exams_window check (end_at > start_at)
);
create index exams_status_idx on public.exams (status);
create index exams_start_idx on public.exams (start_at desc);
create trigger exams_updated_at before update on public.exams
  for each row execute function public.set_updated_at();

create table public.exam_questions (
  exam_id      uuid not null references public.exams (id) on delete cascade,
  question_id  uuid not null references public.questions (id) on delete restrict,
  position     integer not null default 0,
  marks        numeric(6, 2) not null check (marks >= 0),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  primary key (exam_id, question_id)
);
create index exam_questions_question_idx on public.exam_questions (question_id);
create trigger exam_questions_updated_at before update on public.exam_questions
  for each row execute function public.set_updated_at();

create table public.exam_students (
  exam_id     uuid not null references public.exams (id) on delete cascade,
  student_id  uuid not null references public.profiles (id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (exam_id, student_id)
);
create index exam_students_student_idx on public.exam_students (student_id);

-- One attempt per student per exam. `questions` is a frozen snapshot of the
-- exam's questions (no hidden tests) taken when the student starts, so later
-- edits to the exam or bank never change a running/finished attempt.
create table public.exam_attempts (
  id                 uuid primary key default gen_random_uuid(),
  exam_id            uuid not null references public.exams (id) on delete restrict,
  student_id         uuid not null references public.profiles (id) on delete cascade,
  status             text not null default 'in_progress' check (status in ('in_progress', 'submitted')),
  started_at         timestamptz not null default now(),
  ends_at            timestamptz not null,
  submitted_at       timestamptz,
  language           text not null check (language in ('c', 'cpp')),
  compiler_standard  text not null,
  questions          jsonb not null,
  warning_count      integer not null default 0 check (warning_count >= 0),
  is_fullscreen      boolean not null default false,
  is_visible         boolean not null default true,
  is_focused         boolean not null default true,
  last_warning_at    timestamptz,
  last_heartbeat_at  timestamptz not null default now(),
  last_activity_at   timestamptz not null default now(),
  overall_feedback   text not null default '',
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (exam_id, student_id),
  constraint exam_attempts_ends check (ends_at > started_at)
);
create index exam_attempts_student_idx on public.exam_attempts (student_id);
create index exam_attempts_status_idx on public.exam_attempts (status);
create trigger exam_attempts_updated_at before update on public.exam_attempts
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Submissions: the current answer per (attempt, question) + marks/feedback,
-- and an append-only history of every saved version.
-- ---------------------------------------------------------------------------
create table public.submissions (
  id              uuid primary key default gen_random_uuid(),
  attempt_id      uuid not null references public.exam_attempts (id) on delete cascade,
  exam_id         uuid not null references public.exams (id) on delete restrict,
  student_id      uuid not null references public.profiles (id) on delete cascade,
  question_id     uuid not null references public.questions (id) on delete restrict,
  language        text not null check (language in ('c', 'cpp')),
  source_code     text not null default '' check (length(source_code) <= 100000),
  saved_at        timestamptz not null default now(),
  save_count      integer not null default 0,
  last_compile    jsonb,
  compile_count   integer not null default 0,
  test_results    jsonb,
  auto_score      numeric(6, 2),
  manual_marks    numeric(6, 2) check (manual_marks is null or manual_marks >= 0),
  feedback        text not null default '',
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (attempt_id, question_id)
);
create index submissions_exam_idx on public.submissions (exam_id);
create index submissions_student_idx on public.submissions (student_id);
create index submissions_question_idx on public.submissions (question_id);
create trigger submissions_updated_at before update on public.submissions
  for each row execute function public.set_updated_at();

create table public.submission_history (
  id             bigint generated always as identity primary key,
  submission_id  uuid not null references public.submissions (id) on delete cascade,
  attempt_id     uuid not null references public.exam_attempts (id) on delete cascade,
  exam_id        uuid not null references public.exams (id) on delete restrict,
  student_id     uuid not null references public.profiles (id) on delete cascade,
  question_id    uuid not null references public.questions (id) on delete restrict,
  source_code    text not null,
  kind           text not null check (kind in ('autosave', 'manual', 'navigate', 'compile', 'submit')),
  created_at     timestamptz not null default now()
);
create index submission_history_submission_idx on public.submission_history (submission_id, created_at desc);
create index submission_history_student_idx on public.submission_history (student_id);

-- ---------------------------------------------------------------------------
-- Activity / monitoring events (server timestamps only)
-- ---------------------------------------------------------------------------
create table public.activity_events (
  id            bigint generated always as identity primary key,
  exam_id       uuid references public.exams (id) on delete cascade,
  attempt_id    uuid references public.exam_attempts (id) on delete cascade,
  student_id    uuid not null references public.profiles (id) on delete cascade,
  student_no    text not null default '',
  student_name  text not null default '',
  event_type    text not null check (event_type in (
                  'logged_in', 'exam_started', 'exam_resumed',
                  'fullscreen_entered', 'fullscreen_exited',
                  'tab_hidden', 'tab_visible', 'focus_lost', 'focus_regained',
                  'disconnected', 'reconnected',
                  'code_compiled', 'answer_saved', 'answer_submitted', 'exam_completed')),
  is_warning    boolean not null default false,
  details       jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now()
);
create index activity_events_exam_idx on public.activity_events (exam_id, created_at desc);
create index activity_events_student_idx on public.activity_events (student_id, created_at desc);
create index activity_events_attempt_idx on public.activity_events (attempt_id, created_at desc);

-- =============================================================================
-- Privileges + Row Level Security
-- =============================================================================
revoke all on all tables in schema public from anon;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;

alter table public.profiles            enable row level security;
alter table public.app_settings        enable row level security;
alter table public.questions           enable row level security;
alter table public.question_test_cases enable row level security;
alter table public.exams               enable row level security;
alter table public.exam_questions      enable row level security;
alter table public.exam_students       enable row level security;
alter table public.exam_attempts       enable row level security;
alter table public.submissions         enable row level security;
alter table public.submission_history  enable row level security;
alter table public.activity_events     enable row level security;

-- profiles: a user can read their own profile; only admins manage accounts.
-- (Creating/deactivating auth users happens in the admin-students Edge Function.)
create policy profiles_select on public.profiles
  for select to authenticated using (id = auth.uid() or public.is_admin());
create policy profiles_admin_insert on public.profiles
  for insert to authenticated with check (public.is_admin());
create policy profiles_admin_update on public.profiles
  for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy profiles_admin_delete on public.profiles
  for delete to authenticated using (public.is_admin());

-- app_settings: readable by any signed-in user (students need autosave interval)
create policy app_settings_select on public.app_settings
  for select to authenticated using (true);
create policy app_settings_admin_update on public.app_settings
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- Question bank + hidden tests: admins only. Students receive question text
-- exclusively through their attempt snapshot.
create policy questions_admin_all on public.questions
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy question_test_cases_admin_all on public.question_test_cases
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- exams: admins manage; a student sees non-draft exams assigned to them.
create policy exams_admin_all on public.exams
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy exams_student_select on public.exams
  for select to authenticated using (
    status <> 'draft'
    and exists (
      select 1 from public.exam_students es
      where es.exam_id = exams.id and es.student_id = auth.uid()
    )
  );

create policy exam_questions_admin_all on public.exam_questions
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
-- Students may see which question ids/marks belong to an assigned exam (used for
-- "N questions, M marks" on the student home page). No question text here.
create policy exam_questions_student_select on public.exam_questions
  for select to authenticated using (
    exists (
      select 1 from public.exams e
      join public.exam_students es on es.exam_id = e.id
      where e.id = exam_questions.exam_id and e.status <> 'draft' and es.student_id = auth.uid()
    )
  );

create policy exam_students_admin_all on public.exam_students
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy exam_students_student_select on public.exam_students
  for select to authenticated using (student_id = auth.uid());

create policy exam_attempts_admin_all on public.exam_attempts
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy exam_attempts_student_select on public.exam_attempts
  for select to authenticated using (student_id = auth.uid());

create policy submissions_admin_all on public.submissions
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy submissions_student_select on public.submissions
  for select to authenticated using (student_id = auth.uid());

create policy submission_history_admin_all on public.submission_history
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy submission_history_student_select on public.submission_history
  for select to authenticated using (student_id = auth.uid());

-- Monitoring events: visible to admins only; written only via log_event() etc.
create policy activity_events_admin_select on public.activity_events
  for select to authenticated using (public.is_admin());
create policy activity_events_admin_delete on public.activity_events
  for delete to authenticated using (public.is_admin());

-- =============================================================================
-- Realtime: the admin Live Monitoring page subscribes to these tables.
-- (RLS applies to Realtime, so only admins receive the changes.)
-- =============================================================================
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.exam_attempts, public.activity_events;
  end if;
end;
$$;

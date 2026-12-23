// Runs the Supabase migrations in PGlite with a stubbed auth schema and
// exercises the RLS policies and RPCs as admin / student / anon.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Usage: npm run test:db   (no Supabase project or Docker needed)
const MIG = join(dirname(fileURLToPath(import.meta.url)), '..', 'supabase', 'migrations');
const db = new PGlite();

const STUB = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth;
grant usage on schema auth to anon, authenticated;
grant usage on schema public to anon, authenticated;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb default '{}');
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant execute on function auth.uid() to anon, authenticated;
create publication supabase_realtime;
`;
await db.exec(STUB);
for (const f of readdirSync(MIG).filter((f) => f.endsWith('.sql')).sort()) {
  await db.exec(readFileSync(join(MIG, f), 'utf8'));
  console.log('migrated', f);
}

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('  ok  ', msg); } else { fail++; console.log('  FAIL', msg); } };

async function as(uid, fn) {
  await db.exec('reset role');
  await db.exec(`select set_config('request.jwt.claim.sub', '${uid ?? ''}', false)`);
  await db.exec(uid ? 'set role authenticated' : 'set role anon');
  try { return await fn(); } finally { await db.exec('reset role'); }
}
async function q(sql, params) { return (await db.query(sql, params)).rows; }
async function err(fn) { try { await fn(); return null; } catch (e) { return e.message; } }

// --- users -----------------------------------------------------------------
const [admin] = await q(`insert into auth.users (email, raw_user_meta_data) values ('teacher@uni.edu', '{"full_name":"Teacher"}') returning id`);
const [s1] = await q(`insert into auth.users (email, raw_user_meta_data) values ('cs-045@students.exam.local', '{"full_name":"Student A","student_no":"CS-045"}') returning id`);
const [s2] = await q(`insert into auth.users (email, raw_user_meta_data) values ('cs-031@students.exam.local', '{"full_name":"Student B","student_no":"CS-031"}') returning id`);
await q(`update public.profiles set role='admin', student_no=null where id=$1`, [admin.id]);
ok((await q('select count(*)::int n from profiles'))[0].n === 3, 'profiles auto-created by trigger');
ok((await q(`select publication_tables from (select count(*)::int publication_tables from pg_publication_tables where pubname='supabase_realtime') x`))[0].publication_tables === 2, 'realtime publication has 2 tables');

// --- anon --------------------------------------------------------------------
await as(null, async () => {
  ok((await q(`select public.login_email('cs-045') e`))[0].e === 'cs-045@students.exam.local', 'anon: login_email maps student ID (case-insensitive)');
  ok((await q(`select public.login_email('teacher@uni.edu') e`))[0].e === null, 'anon: login_email returns nothing for admins');
  ok(!!(await err(() => q('select * from profiles'))), 'anon: cannot read profiles');
  ok(!!(await err(() => q('select public.start_exam(gen_random_uuid())'))), 'anon: cannot call start_exam');
});

// --- admin builds an exam ------------------------------------------------------
let exam, qn, qn2;
await as(admin.id, async () => {
  ok((await q('select public.is_admin() a'))[0].a === true, 'admin: is_admin() true');
  [qn] = await q(`insert into questions (title, topic, description, language, starter_code, max_marks, sample_input, sample_output)
                 values ('Sum of two numbers','Basics','Read two ints','c','#include <stdio.h>\nint main(){}',10,'2 3','5') returning *`);
  [qn2] = await q(`insert into questions (title, topic, language, max_marks) values ('Factorial','Loops','c',5) returning *`);
  await q(`insert into question_test_cases (question_id, input, expected_output) values ($1,'10 20','30'),($1,'-1 1','0')`, [qn.id]);
  [exam] = await q(`insert into exams (title, course, language, duration_minutes, start_at, end_at, status)
                   values ('PF Midterm','PF','c',60, now() - interval '5 min', now() + interval '2 hours','published') returning *`);
  await q(`insert into exam_questions (exam_id, question_id, position, marks) values ($1,$2,0,10),($1,$3,1,5)`, [exam.id, qn.id, qn2.id]);
  await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [exam.id, s1.id]);
  const ov = (await q('select public.admin_overview() o'))[0].o;
  ok(ov.students === 2 && ov.exams === 1 && ov.active_exams === 1, 'admin: overview counters ' + JSON.stringify(ov));
  ok((await q('update app_settings set default_warning_threshold = 4 returning *')).length === 1, 'admin: can update settings');
});

// --- student 1 ---------------------------------------------------------------
let attempt;
await as(s1.id, async () => {
  ok((await q('select * from questions')).length === 0, 'student: cannot read question bank');
  ok((await q('select * from question_test_cases')).length === 0, 'student: cannot read hidden test cases');
  ok((await q('select * from exams')).length === 1, 'student: sees assigned published exam');
  ok((await q('select * from exam_questions')).length === 2, 'student: sees exam question ids/marks');
  ok((await q('select * from profiles')).length === 1, 'student: sees only own profile');
  ok(!!(await err(() => q(`update profiles set role='admin' where id=$1`, [s1.id]))) || (await q(`select role from profiles where id=$1`, [s1.id]))[0].role === 'student', 'student: cannot promote self');
  ok(!!(await err(() => q(`insert into exam_attempts (exam_id, student_id, ends_at, language, compiler_standard, questions) values ($1,$2,now()+interval '1h','c','c11','[]')`, [exam.id, s1.id]))), 'student: cannot insert attempts directly');
  ok(!!(await err(() => q('select public.admin_overview()'))), 'student: admin_overview denied');
  ok(!!(await err(() => q(`insert into activity_events (student_id, event_type) values ($1,'logged_in')`, [s1.id]))), 'student: cannot insert events directly');

  const r = await q(`select public.log_event(null, 'logged_in', '{}') r`);
  ok(r[0].r.recorded, 'student: login event recorded');
  ok(!!(await err(() => q(`select public.log_event($1, 'fullscreen_exited', '{}')`, [exam.id]))), 'student: monitoring event before start fails');

  [attempt] = await q('select (public.start_exam($1)).*', [exam.id]);
  ok(attempt.status === 'in_progress' && attempt.questions.length === 2, 'student: start_exam creates attempt with 2-question snapshot');
  ok(!JSON.stringify(attempt.questions).includes('expected_output'), 'student: snapshot has no hidden tests');
  const mins = (new Date(attempt.ends_at) - new Date(attempt.started_at)) / 60000;
  ok(Math.abs(mins - 60) < 0.1, 'student: ends_at = start + duration (' + mins + ' min)');
  const [again] = await q('select (public.start_exam($1)).*', [exam.id]);
  ok(again.id === attempt.id, 'student: second start_exam resumes same attempt');
  const subs = await q('select * from submissions');
  ok(subs.length === 2 && subs.some((s) => s.source_code.includes('#include')), 'student: answer rows pre-filled with starter code');

  const ev = async (t) => (await q(`select public.log_event($1, $2, '{}') r`, [exam.id, t]))[0].r;
  ok((await ev('fullscreen_entered')).recorded, 'fullscreen_entered recorded');
  ok((await ev('fullscreen_entered')).recorded === false, 'duplicate fullscreen_entered ignored');
  const w1 = await ev('fullscreen_exited');
  ok(w1.recorded && w1.warning && w1.warning_count === 1, 'fullscreen_exited -> warning #1');
  ok((await ev('fullscreen_exited')).recorded === false, 'repeated fullscreen_exited ignored');
  const w2 = await ev('tab_hidden');
  ok(w2.recorded && !w2.warning && w2.warning_count === 1, 'tab_hidden within 3s merged (count stays 1)');
  ok((await ev('tab_visible')).recorded, 'tab_visible recorded');
  ok(!!(await err(() => ev('exam_completed'))), 'client cannot forge server-only event types');

  const hb = (await q('select public.heartbeat($1, true) r', [attempt.id]))[0].r;
  ok(hb.status === 'in_progress' && hb.server_time, 'heartbeat returns server time');

  const sv = (await q(`select public.save_answer($1,$2,'int main(){return 0;}','autosave') r`, [attempt.id, qn.id]))[0].r;
  ok(sv.changed === true, 'save_answer stores changed code');
  const sv2 = (await q(`select public.save_answer($1,$2,'int main(){return 0;}','autosave') r`, [attempt.id, qn.id]))[0].r;
  ok(sv2.changed === false, 'unchanged autosave detected');
  ok((await q('select * from submission_history')).length === 1, 'history row only for changed code');
  ok(!!(await err(() => q(`select public.save_answer($1, gen_random_uuid(), 'x', 'autosave')`, [attempt.id]))), 'save for foreign question rejected');
  await q(`select public.save_answer($1,$2,'int main(){return 1;}','manual')`, [attempt.id, qn2.id]);
});

// simulate a 5 minute disconnection
await q(`update exam_attempts set last_heartbeat_at = now() - interval '5 minutes' where id = $1`, [attempt.id]);
await as(s1.id, async () => { await q('select public.heartbeat($1, false)', [attempt.id]); });
const dc = await q(`select event_type, created_at from activity_events where attempt_id=$1 and event_type in ('disconnected','reconnected') order by created_at`, [attempt.id]);
ok(dc.length === 2 && dc[0].event_type === 'disconnected' && dc[0].created_at < dc[1].created_at, 'gap > 60s records disconnected (at last contact) + reconnected');

// --- student 2 (not assigned) ---------------------------------------------------
await as(s2.id, async () => {
  ok((await q('select * from exams')).length === 0, 'unassigned student: sees no exams');
  ok(!!(await err(() => q('select public.start_exam($1)', [exam.id]))), 'unassigned student: start_exam rejected');
  ok((await q('select * from exam_attempts')).length === 0, "student2: cannot see student1's attempt");
  ok((await q('select * from submissions')).length === 0, "student2: cannot see student1's submissions");
  ok(!!(await err(() => q(`select public.save_answer($1,$2,'hack','autosave')`, [attempt.id, qn.id]))), "student2: cannot save into student1's attempt");
  ok(!!(await err(() => q(`select public.log_event($1,'fullscreen_exited','{}')`, [exam.id]))), 'student2: cannot log events for unassigned exam');
});

// --- submit ----------------------------------------------------------------------
await as(s1.id, async () => {
  const [sub] = await q(`select (public.submit_exam($1, $2::jsonb)).*`, [attempt.id, JSON.stringify([{ question_id: qn.id, source_code: 'final code' }])]);
  ok(sub.status === 'submitted' && sub.submitted_at, 'submit_exam closes the attempt');
  ok((await q('select source_code from submissions where question_id=$1', [qn.id]))[0].source_code === 'final code', 'submit saved final code');
  ok(!!(await err(() => q(`select public.save_answer($1,$2,'late','autosave')`, [attempt.id, qn.id]))), 'save after submit rejected');
  const [sub2] = await q(`select (public.submit_exam($1, '[]')).*`, [attempt.id]);
  ok(sub2.status === 'submitted', 'submit_exam is idempotent');
  ok((await ev2()).recorded === false, 'monitoring ignored after submission');
  async function ev2() { return (await q(`select public.log_event($1,'tab_hidden','{}') r`, [exam.id]))[0].r; }
});

// --- time over ----------------------------------------------------------------------
await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [exam.id, s2.id]);
await as(s2.id, async () => {
  const [a2] = await q('select (public.start_exam($1)).*', [exam.id]);
  await db.exec('reset role');
  await q(`update exam_attempts set started_at = now() - interval '2 hours', ends_at = now() - interval '5 minutes' where id=$1`, [a2.id]);
  await db.exec('set role authenticated');
  const e = await err(() => q(`select public.save_answer($1,$2,'late','autosave')`, [a2.id, qn.id]));
  ok(e && e.includes('time is over'), 'save after end + grace rejected: ' + e);
  const [s] = await q(`select (public.submit_exam($1, $2::jsonb)).*`, [a2.id, JSON.stringify([{ question_id: qn.id, source_code: 'too late' }])]);
  ok(s.status === 'submitted', 'late submit still closes attempt');
  ok((await q('select source_code from submissions where attempt_id=$1 and question_id=$2', [a2.id, qn.id]))[0].source_code !== 'too late', 'late submit does not overwrite code');
  globalThis.lateAttemptId = a2.id;
});
await as(admin.id, async () => {
  const late = await q(`select source_code from submission_history where attempt_id=$1 and kind='late_submit'`, [globalThis.lateAttemptId]);
  ok(late.length === 1 && late[0].source_code === 'too late', 'late submit: the late code is kept in the history as late_submit');
  const [ev] = await q(`select details from activity_events where attempt_id=$1 and event_type='answer_submitted'`, [globalThis.lateAttemptId]);
  ok(ev?.details.late === true && ev?.details.late_answers_kept === 1, 'late submit: event says late, 1 answer kept');
});

// --- window checks / draft ----------------------------------------------------------
await as(admin.id, async () => {
  ok((await q('select * from activity_events')).length > 5, 'admin: reads all activity events');
  ok((await q('select * from submissions')).length === 4, 'admin: reads all submissions');
  await q(`update submissions set manual_marks = 8, feedback = 'Good' where question_id=$1 and student_id=$2`, [qn.id, s1.id]);
  ok(!!(await err(() => q('delete from questions where id=$1', [qn.id]))), 'admin: cannot delete a question used by an exam (FK restrict)');
  const [ex2] = await q(`insert into exams (title, language, duration_minutes, start_at, end_at, status) values ('Future','cpp',30, now()+interval '1 day', now()+interval '2 days','published') returning *`);
  await q(`insert into exam_questions (exam_id, question_id, marks) values ($1,$2,5)`, [ex2.id, qn2.id]);
  await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [ex2.id, s1.id]);
  globalThis.ex2 = ex2;
  const [draft] = await q(`insert into exams (title, language, duration_minutes, start_at, end_at) values ('Draft','c',30, now()-interval '1 h', now()+interval '2 days') returning *`);
  await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [draft.id, s1.id]);
});
await as(s1.id, async () => {
  const e = await err(() => q('select public.start_exam($1)', [globalThis.ex2.id]));
  ok(e && e.includes('not started'), 'future exam cannot be started: ' + e);
  ok((await q(`select * from exams where title='Draft'`)).length === 0, 'student cannot see draft exams');
});
// --- lifelines: lock when all are used, admin unlocks ------------------------------
let lexam, la;
await as(admin.id, async () => {
  [lexam] = await q(`insert into exams (title, language, duration_minutes, start_at, end_at, status, warning_threshold)
                    values ('Lifelines','c',60, now()-interval '5 min', now()+interval '2 hours','published', 2) returning *`);
  await q(`insert into exam_questions (exam_id, question_id, marks) values ($1,$2,5)`, [lexam.id, qn2.id]);
  await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [lexam.id, s2.id]);
});
const lev = async (t) => (await q(`select public.log_event($1, $2, '{}') r`, [lexam.id, t]))[0].r;
const pastWarning = () => q(`update exam_attempts set last_warning_at = now() - interval '10 seconds' where id = $1`, [la.id]);
await as(s2.id, async () => {
  [la] = await q('select (public.start_exam($1)).*', [lexam.id]);
  await lev('fullscreen_entered');
  const w1 = await lev('fullscreen_exited');
  ok(w1.warning_count === 1 && w1.warning_limit === 2 && w1.locked === false, 'lifeline 1 of 2 used, not locked');
  await lev('fullscreen_entered');
});
await pastWarning();
await as(s2.id, async () => {
  const w2 = await lev('fullscreen_exited');
  ok(w2.warning_count === 2 && w2.locked === true, 'last lifeline used -> locked');
  ok((await q('select public.heartbeat($1, false) r', [la.id]))[0].r.locked === true, 'heartbeat reports locked');
  const e = await err(() => q(`select public.save_answer($1,$2,'x','autosave')`, [la.id, qn2.id]));
  ok(e && e.includes('locked'), 'save_answer refused while locked: ' + e);
  ok(!!(await err(() => q('select public.admin_unlock_attempt($1)', [la.id]))), 'student cannot unlock themselves');
  await q('update exam_attempts set locked_at = null where id = $1', [la.id]).catch(() => {});
});
ok((await q('select locked_at from exam_attempts where id=$1', [la.id]))[0].locked_at !== null, 'student cannot clear the lock by updating the table');
ok((await q(`select count(*)::int n from activity_events where attempt_id=$1 and event_type='exam_locked'`, [la.id]))[0].n === 1, 'exam_locked event recorded for the admin');
await as(admin.id, async () => {
  const [u] = await q('select (public.admin_unlock_attempt($1)).*', [la.id]);
  ok(u.locked_at === null, 'admin unlocks the attempt');
  const [u2] = await q('select (public.admin_unlock_attempt($1)).*', [la.id]);
  ok(u2.locked_at === null, 'second unlock is harmless');
});
ok((await q(`select count(*)::int n from activity_events where attempt_id=$1 and event_type='exam_unlocked'`, [la.id]))[0].n === 1, 'exam_unlocked recorded once');
await as(s2.id, async () => {
  ok(!(await err(() => q(`select public.save_answer($1,$2,'after unlock','autosave')`, [la.id, qn2.id]))), 'saving works again after unlock');
  await lev('fullscreen_entered');
});
await pastWarning();
await as(s2.id, async () => {
  const w3 = await lev('tab_hidden');
  ok(w3.warning_count === 3 && w3.locked === true, 'next warning after unlock locks again');
  const [s] = await q(`select (public.submit_exam($1, $2::jsonb)).*`, [la.id, JSON.stringify([{ question_id: qn2.id, source_code: 'final while locked' }])]);
  ok(s.status === 'submitted', 'submit works while locked (time-out auto-submit)');
});
ok((await q('select source_code from submissions where attempt_id=$1', [la.id]))[0].source_code === 'final while locked', 'code from before the lock is kept on submit');

// --- Python exams ------------------------------------------------------------------
let pexam;
await as(admin.id, async () => {
  const [pq] = await q(`insert into questions (title, language, max_marks, starter_code) values ('Even or Odd','python',5,'n = int(input())') returning *`);
  [pexam] = await q(`insert into exams (title, language, duration_minutes, start_at, end_at, status)
                    values ('Python Quiz','python',30, now()-interval '5 min', now()+interval '1 hour','published') returning *`);
  await q(`insert into exam_questions (exam_id, question_id, marks) values ($1,$2,5)`, [pexam.id, pq.id]);
  await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [pexam.id, s2.id]);
  ok(!!(await err(() => q(`insert into questions (title, language, max_marks) values ('Bad','java',5)`))), 'unknown language rejected');
});
await as(s2.id, async () => {
  const [pa] = await q('select (public.start_exam($1)).*', [pexam.id]);
  ok(pa.language === 'python' && pa.compiler_standard === 'python3', 'python attempt: language python, standard python3');
  const [sub] = await q('select language, source_code from submissions where attempt_id=$1', [pa.id]);
  ok(sub.language === 'python' && sub.source_code === 'n = int(input())', 'python answer pre-filled with starter code');
});

// --- waiting room (admission) and extra time --------------------------------------
let wexam, wa;
await as(admin.id, async () => {
  [wexam] = await q(`insert into exams (title, language, duration_minutes, start_at, end_at, status, require_admission)
                    values ('Waiting room','c',30, now()-interval '5 min', now()+interval '2 hours','published', true) returning *`);
  await q(`insert into exam_questions (exam_id, question_id, marks) values ($1,$2,5)`, [wexam.id, qn2.id]);
  await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [wexam.id, s2.id]);
});
await as(s2.id, async () => {
  const r = (await q('select public.request_admission($1) r', [wexam.id]))[0].r;
  ok(r.admitted === false, 'student waits until admitted');
  const e = await err(() => q('select public.start_exam($1)', [wexam.id]));
  ok(e && e.includes('admits you'), 'start_exam refused before admission: ' + e);
  ok(!!(await err(() => q('select public.admin_admit_students($1, null)', [wexam.id]))), 'student cannot admit themselves');
  await q('update exam_students set admitted_at = now() where exam_id = $1', [wexam.id]).catch(() => {});
});
ok((await q('select admitted_at from exam_students where exam_id=$1', [wexam.id]))[0].admitted_at === null, 'student cannot admit themselves by updating the table');
ok((await q('select waiting_since from exam_students where exam_id=$1', [wexam.id]))[0].waiting_since !== null, 'admin can see the student is waiting');
await as(admin.id, async () => {
  ok((await q('select public.admin_admit_students($1, null) n', [wexam.id]))[0].n === 1, 'admit all waiting students');
  ok((await q('select public.admin_admit_students($1, null) n', [wexam.id]))[0].n === 0, 'admitting again changes nothing');
});
await as(s2.id, async () => {
  ok((await q('select public.request_admission($1) r', [wexam.id]))[0].r.admitted === true, 'student sees they are admitted');
  [wa] = await q('select (public.start_exam($1)).*', [wexam.id]);
  ok(wa.status === 'in_progress', 'admitted student can start');
});
await q('update exam_students set admitted_at = null where exam_id = $1', [wexam.id]);
await as(s2.id, async () => {
  const [again] = await q('select (public.start_exam($1)).*', [wexam.id]);
  ok(again.id === wa.id, 'resume (e.g. after a computer shut down) needs no new admission');
  ok((await q('select public.request_admission($1) r', [wexam.id]))[0].r.admitted === true, 'student with an attempt is never kept waiting');
  ok(!!(await err(() => q('select public.admin_add_time($1, 5)', [wa.id]))), 'student cannot add time');
});
await q(`update exam_attempts set started_at = now() - interval '40 minutes', ends_at = now() - interval '1 minute' where id = $1`, [wa.id]);
await as(admin.id, async () => {
  const [t] = await q('select * from public.admin_add_time($1, 10)', [wa.id]);
  const left = (new Date(t.ends_at).getTime() - Date.now()) / 60000;
  ok(left > 9 && left < 11, 'add time after time ran out counts from now (' + left.toFixed(1) + ' min)');
  const [t2] = await q('select * from public.admin_add_time($1, 5)', [wa.id]);
  ok(Math.round((new Date(t2.ends_at) - new Date(t.ends_at)) / 60000) === 5, 'add time extends the end time');
  ok(!!(await err(() => q('select public.admin_add_time($1, 0)', [wa.id]))), 'zero minutes rejected');
});
ok((await q(`select count(*)::int n from activity_events where attempt_id=$1 and event_type='time_added'`, [wa.id]))[0].n === 2, 'time_added events recorded');
await as(s2.id, async () => {
  const hb = (await q('select public.heartbeat($1, true) r', [wa.id]))[0].r;
  ok(new Date(hb.ends_at).getTime() > Date.now() + 14 * 60000, 'heartbeat tells the student the new end time');
});

// --- one Student ID = one computer ---------------------------------------------------
const PC1 = '11111111-1111-1111-1111-111111111111', PC2 = '22222222-2222-2222-2222-222222222222';
async function onPc(session, fn) {
  await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ session_id: session })]);
  try { return await as(s2.id, fn); } finally { await db.query(`select set_config('request.jwt.claims', '', false)`); }
}
let pcexam, pa1;
await as(admin.id, async () => {
  [pcexam] = await q(`insert into exams (title, language, duration_minutes, start_at, end_at, status)
                     values ('One PC','c',30, now()-interval '5 min', now()+interval '2 hours','published') returning *`);
  await q(`insert into exam_questions (exam_id, question_id, marks) values ($1,$2,5)`, [pcexam.id, qn2.id]);
  await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [pcexam.id, s2.id]);
});
await onPc(PC1, async () => {
  [pa1] = await q('select (public.start_exam($1)).*', [pcexam.id]);
  ok(pa1.session_id === PC1, 'attempt is tied to the first computer');
  ok(!(await err(() => q(`select public.save_answer($1,$2,'from pc1','autosave')`, [pa1.id, qn2.id]))), 'first computer can save');
});
await onPc(PC1, async () => {
  const [again] = await q('select (public.start_exam($1)).*', [pcexam.id]);
  ok(again.id === pa1.id, 'same computer (e.g. after a restart) resumes without permission');
});
await onPc(PC2, async () => {
  const r = (await q('select public.request_admission($1) r', [pcexam.id]))[0].r;
  ok(r.admitted === false && r.reason === 'other_device', 'second computer is told the ID is in use');
  const e = await err(() => q('select public.start_exam($1)', [pcexam.id]));
  ok(e && e.includes('another computer'), 'second computer cannot resume: ' + e);
  const e2 = await err(() => q(`select public.save_answer($1,$2,'from pc2','autosave')`, [pa1.id, qn2.id]));
  ok(e2 && e2.includes('another computer'), 'second computer cannot save');
  ok(!!(await err(() => q('select public.heartbeat($1, true)', [pa1.id]))), 'second computer: heartbeat refused');
  ok(!!(await err(() => q(`select public.log_event($1, 'tab_hidden', '{}')`, [pcexam.id]))), 'second computer cannot add warnings to the attempt');
  ok(!!(await err(() => q(`select public.submit_exam($1, '[]'::jsonb)`, [pa1.id]))), 'second computer cannot submit');
  ok(!!(await err(() => q('select public.admin_allow_computer($1)', [pa1.id]))), 'student cannot allow their own second computer');
});
ok((await q('select source_code from submissions where attempt_id=$1', [pa1.id]))[0].source_code === 'from pc1', 'second computer changed nothing');
ok((await q('select move_requested_at from exam_students where exam_id=$1', [pcexam.id]))[0].move_requested_at !== null, 'invigilator sees the request from the second computer');
ok((await q(`select count(*)::int n from activity_events where attempt_id=$1 and event_type='device_blocked'`, [pa1.id]))[0].n === 1, 'device_blocked event recorded');
await as(admin.id, async () => {
  const [u] = await q('select * from public.admin_allow_computer($1)', [pa1.id]);
  ok(u.move_allowed === true, 'admin allows the second computer');
});
await onPc(PC2, async () => {
  ok((await q('select public.request_admission($1) r', [pcexam.id]))[0].r.admitted === true, 'second computer sees it is allowed');
  const [moved] = await q('select * from public.start_exam($1)', [pcexam.id]);
  ok(moved.session_id === PC2 && moved.move_allowed === false, 'attempt moved to the second computer');
  ok(!(await err(() => q(`select public.save_answer($1,$2,'from pc2','autosave')`, [pa1.id, qn2.id]))), 'second computer can now save');
});
await onPc(PC1, async () => {
  const e = await err(() => q('select public.heartbeat($1, true)', [pa1.id]));
  ok(e && e.includes('another computer'), 'first computer is shut out after the move');
  ok(!!(await err(() => q('select public.start_exam($1)', [pcexam.id]))), 'first computer cannot take it back without permission');
});
ok((await q(`select count(*)::int n from activity_events where attempt_id=$1 and event_type='device_changed'`, [pa1.id]))[0].n === 1, 'device_changed event recorded');
await onPc(PC2, async () => {
  const [s] = await q(`select * from public.submit_exam($1, '[]'::jsonb)`, [pa1.id]);
  ok(s.status === 'submitted', 'the allowed computer submits');
});

// --- block: the invigilator blocks a student during the exam (Rules.md) ---------------
let bexam, ba;
await as(admin.id, async () => {
  [bexam] = await q(`insert into exams (title, language, duration_minutes, start_at, end_at, status, warning_threshold)
                    values ('Block','c',60, now()-interval '5 min', now()+interval '2 hours','published', 3) returning *`);
  await q(`insert into exam_questions (exam_id, question_id, marks) values ($1,$2,5)`, [bexam.id, qn2.id]);
  await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [bexam.id, s2.id]);
});
await as(s2.id, async () => {
  [ba] = await q('select (public.start_exam($1)).*', [bexam.id]);
  ok(!!(await err(() => q('select public.admin_block_attempt($1)', [ba.id]))), 'student cannot block (or call admin block)');
});
await as(admin.id, async () => {
  const [b] = await q('select * from public.admin_block_attempt($1)', [ba.id]);
  ok(b.locked_at !== null && b.blocked_by_invigilator === true, 'admin blocks the attempt');
  const [b2] = await q('select * from public.admin_block_attempt($1)', [ba.id]);
  ok(b2.blocked_by_invigilator === true, 'second block is harmless');
});
ok((await q(`select count(*)::int n from activity_events where attempt_id=$1 and event_type='exam_blocked'`, [ba.id]))[0].n === 1, 'exam_blocked recorded once');
await as(s2.id, async () => {
  const hb = (await q('select public.heartbeat($1, false) r', [ba.id]))[0].r;
  ok(hb.locked === true && hb.blocked === true, 'heartbeat reports locked + blocked');
  const e = await err(() => q(`select public.save_answer($1,$2,'x','autosave')`, [ba.id, qn2.id]));
  ok(e && e.includes('locked'), 'save_answer refused while blocked');
  await q('update exam_attempts set locked_at = null, blocked_by_invigilator = false where id = $1', [ba.id]).catch(() => {});
});
ok((await q('select blocked_by_invigilator b from exam_attempts where id=$1', [ba.id]))[0].b === true, 'student cannot lift the block by updating the table');
await as(admin.id, async () => {
  const [u] = await q('select (public.admin_unlock_attempt($1)).*', [ba.id]);
  ok(u.locked_at === null && u.blocked_by_invigilator === false, 'Unlock lifts the block');
});
await as(s2.id, async () => {
  ok((await q('select public.heartbeat($1, false) r', [ba.id]))[0].r.blocked === false, 'heartbeat reports not blocked after unlock');
  ok(!(await err(() => q(`select public.save_answer($1,$2,'after unblock','autosave')`, [ba.id, qn2.id]))), 'saving works again after unblock');
  await q(`select public.submit_exam($1, '[]'::jsonb)`, [ba.id]);
});
await as(admin.id, async () => {
  ok(!!(await err(() => q('select public.admin_block_attempt($1)', [ba.id]))), 'cannot block a submitted attempt');
});

// --- reopen: student submitted by mistake, invigilator lets them back in (Rules.md) ---
// `ba` (Block exam) was submitted above.
await q(`update submissions set auto_score = 3, test_results = '{"x":1}', manual_marks = 4 where attempt_id = $1`, [ba.id]);
await as(s2.id, async () => {
  ok(!!(await err(() => q('select public.admin_reopen_attempt($1, 0)', [ba.id]))), 'student cannot reopen their own exam');
});
await as(admin.id, async () => {
  const [r] = await q('select * from public.admin_reopen_attempt($1, 0)', [ba.id]);
  ok(r.status === 'in_progress' && r.submitted_at === null, 'admin reopens a submitted exam (time that was left is kept)');
  ok(!!(await err(() => q('select public.admin_reopen_attempt($1, 0)', [ba.id]))), 'cannot reopen an exam that is in progress');
});
const [rs] = await q('select auto_score, test_results, manual_marks from submissions where attempt_id=$1', [ba.id]);
ok(rs.auto_score === null && rs.test_results === null && Number(rs.manual_marks) === 4, 'reopen clears stale auto marks, keeps manual marks');
ok((await q(`select count(*)::int n from activity_events where attempt_id=$1 and event_type='exam_reopened'`, [ba.id]))[0].n === 1, 'exam_reopened recorded');
await as(s2.id, async () => {
  ok(!(await err(() => q(`select public.save_answer($1,$2,'after reopen','autosave')`, [ba.id, qn2.id]))), 'student can save again after reopen');
  await q(`select public.submit_exam($1, '[]'::jsonb)`, [ba.id]);
});
await q(`update exam_attempts set ends_at = now() - interval '10 minutes', started_at = now() - interval '70 minutes' where id = $1`, [ba.id]);
await as(admin.id, async () => {
  const e = await err(() => q('select public.admin_reopen_attempt($1, 0)', [ba.id]));
  ok(e && e.includes('time is over'), 'time over: reopen needs extra minutes');
  const [r] = await q('select * from public.admin_reopen_attempt($1, 5)', [ba.id]);
  const mins = (new Date(r.ends_at) - Date.now()) / 60000;
  ok(r.status === 'in_progress' && mins > 4 && mins <= 5.1, 'time over: reopen with 5 minutes gives 5 minutes from now');
  ok(!!(await err(() => q('select public.admin_reopen_attempt($1, 999)', [ba.id]))), 'extra minutes are capped');
});

// --- allow_run: the question snapshot carries the Run switch ---------------------------
let rexam;
await as(admin.id, async () => {
  const [qq] = await q(`insert into questions (title, language, max_marks, allow_run) values ('Predict','cpp',5,false) returning *`);
  ok(qq.allow_run === false, 'question can turn Run off');
  [rexam] = await q(`insert into exams (title, language, duration_minutes, start_at, end_at, status) values ('RunOff','cpp',60, now()-interval '5 min', now()+interval '2 hours','published') returning *`);
  await q(`insert into exam_questions (exam_id, question_id, position, marks) values ($1,$2,0,5),($1,$3,1,5)`, [rexam.id, qq.id, qn2.id]);
  await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [rexam.id, s2.id]);
});
await as(s2.id, async () => {
  const [ra] = await q('select * from public.start_exam($1)', [rexam.id]);
  ok(ra.questions[0].allow_run === false && ra.questions[1].allow_run === true, 'start_exam snapshot carries allow_run');
});

// --- lock_every_exit: every exit locks, lifelines still counted -------------------------
let kexam, ka;
await as(admin.id, async () => {
  [kexam] = await q(`insert into exams (title, language, duration_minutes, start_at, end_at, status, warning_threshold, lock_every_exit)
                    values ('LockEvery','c',60, now()-interval '5 min', now()+interval '2 hours','published', 3, true) returning *`);
  await q(`insert into exam_questions (exam_id, question_id, marks) values ($1,$2,5)`, [kexam.id, qn2.id]);
  await q(`insert into exam_students (exam_id, student_id) values ($1,$2)`, [kexam.id, s2.id]);
});
const kev = async (t) => (await q(`select public.log_event($1, $2, '{}') r`, [kexam.id, t]))[0].r;
await as(s2.id, async () => {
  [ka] = await q('select * from public.start_exam($1)', [kexam.id]);
  await kev('fullscreen_entered');
  const k1 = await kev('fullscreen_exited');
  ok(k1.warning_count === 1 && k1.warning_limit === 3 && k1.locked === true, 'lock_every_exit: first exit locks (1 of 3 used)');
});
ok((await q(`select details from activity_events where attempt_id=$1 and event_type='exam_locked'`, [ka.id]))[0]?.details.lock_every_exit === true,
  'lock_every_exit: lock event tells the monitor');
await as(admin.id, async () => { await q('select * from public.admin_unlock_attempt($1)', [ka.id]); });
await q(`update exam_attempts set last_warning_at = now() - interval '10 seconds' where id = $1`, [ka.id]);
await as(s2.id, async () => {
  await kev('fullscreen_entered');
  const k2 = await kev('fullscreen_exited');
  ok(k2.warning_count === 2 && k2.locked === true, 'lock_every_exit: second exit after unlock locks again');
});
await as(admin.id, async () => {
  await q('update exams set lock_every_exit = false where id = $1', [kexam.id]);
  await q('select * from public.admin_unlock_attempt($1)', [ka.id]);
});
await q(`update exam_attempts set last_warning_at = now() - interval '10 seconds' where id = $1`, [ka.id]);
await as(s2.id, async () => {
  await kev('fullscreen_entered');
  const k3 = await kev('fullscreen_exited');
  ok(k3.warning_count === 3 && k3.locked === true, 'lock_every_exit off: lock at the last lifeline as before');
});

// --- permanent tally of successful exam uses ---
{
  const uses = async () => (await q('select count(*)::int n from exam_use_log'))[0].n;
  // Every attempt that was ever submitted (some were reopened later and are in progress again).
  const everSubmitted = (await q(`select count(distinct attempt_id)::int n from activity_events where event_type='answer_submitted'`))[0].n;
  const missing = (await q(`select count(*)::int n from exam_attempts a where a.status='submitted' and not exists (select 1 from exam_use_log l where l.attempt_id=a.id)`))[0].n;
  const total = await uses();
  ok(missing === 0 && total === everSubmitted && total > 0, `use tally: every submitted exam counted exactly once (${total}), a reopen + resubmit not twice`);
  const [one] = await q(`select attempt_id from exam_use_log limit 1`);
  await q('delete from exam_attempts where id = $1', [one.attempt_id]);
  ok((await uses()) === total, 'use tally: deleting the attempt does not lower the count');
  await as(s2.id, async () => {
    ok((await q('select count(*)::int n from exam_use_log'))[0].n === 0, 'use tally: students cannot read it');
  });
  await as(admin.id, async () => {
    ok((await q('select count(*)::int n from exam_use_log'))[0].n === total, 'use tally: admins can read it');
  });
}

// deactivated student
await q(`update profiles set is_active=false where id=$1`, [s1.id]);
await as(s1.id, async () => {
  const e = await err(() => q(`select public.log_event(null,'logged_in','{}')`));
  ok(e && e.includes('deactivated'), 'deactivated student blocked: ' + e);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

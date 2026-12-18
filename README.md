<p align="center">
  <img src="docs/brand/codequest-emblem.svg" width="88" alt="CodeQuest emblem">
</p>
<h1 align="center">CodeQuest</h1>
<p align="center"><b>Programming assessments for university labs</b><br><code>Think. Code. Discover.</code></p>

<p align="center">
  <a href="https://www.youtube.com/watch?v=ZstZ1nk7B6Y">
    <img src="https://img.youtube.com/vi/ZstZ1nk7B6Y/maxresdefault.jpg" width="640" alt="Watch: How to take your programming exam on CodeQuest (2-minute student guide)">
  </a>
  <br><sub>▶ <a href="https://www.youtube.com/watch?v=ZstZ1nk7B6Y">Watch the 2-minute student guide on YouTube</a></sub>
</p>

---

**CodeQuest** is a programming examination and student monitoring platform.

An online C, C++ and Python examination platform for a university computer lab. Instructors create
examinations from a reusable question bank, assign students, watch them live, and grade
submissions. Students sign in with their Student ID, take the exam in fullscreen, write code in
a Monaco editor, compile and run it, and submit. Each examination uses one language (C, C++ or Python).

| Part | Technology |
| --- | --- |
| Frontend | React + Vite + TypeScript, Tailwind CSS, Monaco Editor (bundled, no CDN) |
| Database / Auth / Realtime | Supabase (PostgreSQL + Row Level Security, Supabase Auth, Supabase Realtime) |
| Server-side operations | Supabase Edge Functions (`compile`, `evaluate`, `admin-students`) |
| C/C++ compilation | Piston, self-hosted (default) or Judge0 — called only from the `compile` / `evaluate` Edge Functions |
| Hosting | Netlify |

Students install nothing. No Safe Exam Browser is used.

---

## 1. How it works

```
Browser (React, Netlify) ──► Supabase Postgres (RLS) ◄── Realtime ──► Admin Live Monitoring
        │                         ▲
        └──► Edge Function "compile" ──► Piston (or Judge0) — credentials stay on the server
```

* **Students never write to tables directly.** Every student action goes through a database
  function (`start_exam`, `save_answer`, `log_event`, `heartbeat`, `submit_exam`) that checks
  ownership, the exam window and the time limit, and uses the **database clock** for timestamps.
* When a student presses **Start**, the server records `started_at` and a fixed `ends_at`
  (`min(start + duration, exam end)`) and **freezes a snapshot of the questions** into the attempt.
  Later edits to the exam or question bank never change a running or finished attempt.
* **Hidden test cases** live in a separate admin-only table. Students only ever receive the
  question snapshot (title, description, instructions, starter code, sample I/O, limits).

### Database tables (`supabase/migrations/`)

| Table | Purpose |
| --- | --- |
| `profiles` | One row per auth user: role (`admin`/`student`), `student_no` (the Student ID), name, active flag |
| `app_settings` | Single row: default lifelines per student, idle timeout, autosave interval, C/C++ standards |
| `questions`, `question_test_cases` | Question bank; hidden tests are admin-only |
| `exams`, `exam_questions`, `exam_students` | Exam settings, selected questions + marks, assigned students |
| `exam_attempts` | One per student per exam: server start/end time, frozen questions, warning count, fullscreen/visibility state, last heartbeat/activity |
| `submissions` | Current code per question + last compiler result, automatic score, manual marks, feedback |
| `submission_history` | Every saved version of the code (autosave / manual / navigate / compile / submit) |
| `activity_events` | Monitoring timeline (login, start, fullscreen, tab, focus, disconnect, compile, save, submit) |

### Browser monitoring — what it can and cannot do

The exam page uses only standard browser APIs:

* **Fullscreen API** — fullscreen is requested when the student clicks *Start*. Leaving fullscreen
  is recorded, appears on the admin dashboard immediately, and the student sees a blocking
  "Return to fullscreen" screen. **The timer keeps running.**
* **Page Visibility API** — switching tabs/minimising is recorded; the student sees a warning when
  they come back.
* **Window focus** — clicking into another window is recorded (`focus_lost`).
* **Duplicate suppression** — only real state changes are sent; the database ignores repeats
  (e.g. two `fullscreen_exited` without an `entered` in between) and merges warnings that happen
  within 3 seconds of each other (Alt+Tab fires several browser events) into one counted warning.
* **Disconnections** — every page sends a heartbeat every 20 s. The dashboard shows a student as
  *Disconnected* after 60 s of silence, and when they come back the server records a
  "disconnected" event (at the time of last contact) and a "reconnected" event.
* **Lifelines.** Each counted warning uses one of the exam's lifelines (default 3, set per exam).
  The student sees how many are left. When the last one is used, the server **locks** the attempt:
  the student sees a lock screen and cannot edit, save or compile, and the admin gets a red alert
  with an **Unlock** button (also in the student's row in Live Monitoring). The timer keeps
  running while locked; if it runs out, the answers are submitted automatically. After an unlock,
  the next counted warning locks the attempt again. Nobody is removed from the exam automatically.

**Limitations (inherent to any website):** a web page cannot stop a student from leaving
fullscreen, cannot detect every application switch (e.g. a second device or a second monitor), and
cannot know which website or program was opened. The platform does **not** block ChatGPT or any
other application. Treat events as *suspicious activity to review*, not as proof of cheating.

---

## 2. Local development

```bash
npm install
cp .env.example .env.local     # fill in VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY
npm run dev                    # http://localhost:5173
```

Tests (no Supabase project, Docker or compiler server needed):

```bash
npm test          # formatter test + 58 database checks (migrations, RLS, RPCs) on an in-memory Postgres (PGlite)
npm run build     # type-check + production build
```

---

## 3. Deployment

### 3.1 Create the Supabase project

1. Create a project at <https://supabase.com/dashboard>.
2. Install the CLI and link the project (run in this folder):
   ```bash
   npx supabase login
   npx supabase link --project-ref YOUR-PROJECT-REF
   ```
3. Create the database (tables, RLS policies, functions, Realtime publication):
   ```bash
   npx supabase db push --remote --include-seed
   ```
   **Keep `--remote`.** Supabase CLI 3.x pushes to the *local* Docker database by default; without
   the flag nothing reaches the cloud project. `--include-seed` also adds the three sample questions.
   Check with `npx supabase migration list --remote` (both migrations must show a remote time).
   *Alternative without the CLI:* open **SQL Editor** in the dashboard and run
   `supabase/migrations/20261217000001_schema.sql`, then `20261217000002_functions.sql`.
4. Without the CLI, run `supabase/seed.sql` in the SQL Editor for the sample questions (optional).

### 3.2 Authentication settings

In **Authentication → Sign In / Providers**:

* **Disable "Allow new users to sign up".** Only the administrator creates accounts.
* Email provider stays **enabled** (students sign in with Student ID + password; internally each
  student account has a generated email such as `cs-045@students.exam.local` — no email is ever sent).

In **Authentication → Rate Limits**: a whole lab signs in from **one public IP address** (NAT).
Raise *"Sign-ups and sign-ins"* (default is low, around 30 per 5 minutes per IP) to at least
**150 per 5 minutes**, and *"Token refreshes"* similarly, before the first exam.

Passwords are hashed by Supabase Auth; the app never stores or displays them after creation.

### 3.3 Deploy the Edge Functions

```bash
cp supabase/.env.example supabase/.env      # fill in the compiler settings (see section 4)
npx supabase secrets set --env-file supabase/.env
npx supabase functions deploy compile evaluate admin-students --use-api
```

`--use-api` bundles the functions on Supabase's side, so Docker is not needed on your machine.

`supabase/config.toml` sets `verify_jwt = false` for these functions because each function
verifies the caller's token itself and checks the role in the database (this also works with
Supabase's newer JWT signing keys). If you deploy another way, pass `--no-verify-jwt`.

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided to functions automatically.
**Never put the service-role key in the frontend or in Netlify.**

### 3.4 Create the administrator account

1. Dashboard → **Authentication → Users → Add user → Create new user**: your email + a strong
   password, tick **Auto Confirm User**.
2. Dashboard → **SQL Editor**, run (with your email):
   ```sql
   update public.profiles
   set role = 'admin', student_no = null, full_name = 'Your Name'
   where email = 'you@university.edu';
   ```
3. Sign in on the website with that **email** in the "Student ID" box. You land on the admin dashboard.

Repeat for additional instructors.

### 3.5 Deploy the website on Netlify

**Option A: from your own computer (no GitHub needed).** Put the two values in `.env.local`
(`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`), then:

```bash
npx netlify-cli login                                   # once
npm run build
npx netlify-cli deploy --no-build --dir dist --prod --site-name YOUR-SITE   # first time
npx netlify-cli deploy --no-build --dir dist --prod                         # later updates
```

New Netlify projects can start as **Private**: Project configuration → Access & security →
Visitor access → Edit visibility → Production visibility **Public**.

**Option B: from Git (automatic deploys on every push).**

1. Push this folder to a Git repository (secrets are git-ignored: `.env*`, `supabase/.env`).
2. Netlify → **Add new site → Import from Git**. Build settings come from `netlify.toml`
   (`npm run build`, publish `dist`, SPA redirect).
3. **Site configuration → Environment variables**:
   * `VITE_SUPABASE_URL` = `https://YOUR-PROJECT-REF.supabase.co`
   * `VITE_SUPABASE_ANON_KEY` = the **anon / publishable** key (Project Settings → API)
4. Deploy, open the site, sign in as admin, go to **Settings → Compiler connection check** and test C, C++ and Python.
5. Optional hardening: set the function secret `ALLOWED_ORIGIN=https://your-site.netlify.app`.

---

## 4. Compiler setup and capacity

The `compile` and `evaluate` functions call `runCode()` in
`supabase/functions/_shared/compiler.ts`, which supports two providers selected by the
`COMPILER_PROVIDER` secret. Switching needs no code changes.

### Piston (default, recommended)

Free, open-source, self-hosted. Full instructions: **[piston/README.md](piston/README.md)**. In short:

1. A dedicated Linux machine/VM with Docker (6–8 cores, 8–16 GB RAM for ~60 students).
2. `docker compose up -d` in the `piston/` folder, then install the gcc package once.
3. Publish it with a **Cloudflare Tunnel** and protect it with a **Cloudflare Access service
   token** (Piston has no authentication of its own — never expose port 2000 directly).
4. Set the secrets `COMPILER_PROVIDER=piston`, `PISTON_URL`, `CF_ACCESS_CLIENT_ID`,
   `CF_ACCESS_CLIENT_SECRET` (see `supabase/.env.example`).

Piston compiles with the flags of its gcc package, so the C/C++ standard selected in Settings is
not applied; **Settings → Compiler connection check** shows the compiler version and the standard
actually used. Per-run limits: CPU time from the question (capped by `PISTON_MAX_RUN_TIMEOUT_MS`,
default 3 s), memory from the question, no network access, limited process count.

Capacity: each student can run code at most once every 3 seconds; 60 students typically produce
1–3 runs per second, mostly compile time (~0.3 s for C, ~1 s for C++ with iostream). Size the
server for 2–4 busy cores at peak plus headroom; `PISTON_MAX_CONCURRENT_JOBS` in
`piston/docker-compose.yml` caps parallel runs (extra requests wait in line).

### Judge0 (alternative)

| Secret | Meaning |
| --- | --- |
| `JUDGE0_URL` | Base URL of the Judge0 API |
| `JUDGE0_API_KEY` / `JUDGE0_API_HOST` | Only for RapidAPI |
| `JUDGE0_AUTH_TOKEN` | Only for a self-hosted server with `AUTHN_TOKEN` enabled |
| `JUDGE0_C_LANGUAGE_ID` / `JUDGE0_CPP_LANGUAGE_ID` | Default `50` (C, GCC 9.2) / `54` (C++, GCC 9.2) |

With Judge0 the Settings standard (C99/C11/C17, C++11/14/17) is passed as `-std=…`. The RapidAPI
free plan (tens of runs per day) and the public `ce.judge0.com` demo are not suitable for real
exams; use a paid plan or a self-hosted Judge0 CE.

Hidden-test evaluation (**Results → Run hidden tests**) runs every hidden test for every answer:
`students × questions × tests` runs — schedule it after the exam.

---

## 5. Using the platform

1. **Students → Add student** (one by one; the window stays open for the next student and fills in
   a different random password each time) or **Import list** (`Student ID, Name, Password` per
   line; leave the password empty to generate one). Every password you hand out is listed on the
   Students page with **Copy all** and **Print slips**. That list is cleared when you leave the page:
   passwords are stored hashed and cannot be viewed again. A student who forgets theirs gets a new
   one through **Edit / reset password**.
2. **Question Bank → New question.** Description, instructions, starter code, marks, limits,
   sample I/O, optional hidden tests. Use *Try it* to compile a reference solution.
3. **Examinations → New examination.** Title, course, language, duration, start/end time, lifelines
   per student, **waiting room** (on by default); add questions (marks per question can differ from the bank default); tick students;
   set status **Published**; Save. (*Duplicate* copies an exam for the next class.)
4. Share the site URL. Students sign in and open the exam. With the waiting room on, they wait on the
   start page until you press **Admit** (or **Admit all**) in Live Monitoring; their Start button
   then turns on by itself. A student who already started never waits again (see below).
5. **Live Monitoring**: live status (Not Started / Active / Locked / Idle / Disconnected / Submitted),
   lifelines used, fullscreen/tab state, sound + pop-up alerts on new warnings, a red alert and an
   **Unlock** button when a student is locked, a blue **waiting room** panel with Admit buttons, and
   a **+ time** button per student for extra minutes. Click a student for their timeline.
6. **Results**: per-question marks, review code (with every saved version), last compiler output,
   hidden-test results, manual marks and feedback, **Export CSV** (marks), and **Download code (ZIP)**:
   one folder per student (`<ID>_<Name>/Q1_<Title>.py`, or .c/.cpp), each file starting with a comment
   that names the student, question and submit time.
   Final mark per question = manual mark if entered, otherwise the automatic test score — so OOP
   questions can be graded on design (inheritance, encapsulation, polymorphism), not just output.
7. Set the exam to **Completed** afterwards (no new attempts can start).

**Exam statuses:** Draft (hidden from students) → Published (visible; can start inside the window)
→ Active (set automatically when the first student starts) → Completed.

### Reliability features

* Code is saved 3 seconds after the student stops typing, every *N* seconds (Settings), when
  switching questions, on **Save / Ctrl+S**, before every compile, and on submit. Every keystroke is also kept in the browser's local storage, so a
  refresh, crash or network drop loses nothing; unsaved code is re-sent automatically when the
  connection returns.
* The timer is based on the server's start/end time and a server clock offset, so refreshing or a
  wrong PC clock does not change it. When time runs out, answers are submitted automatically.
  Saves are accepted for 90 s after the end time to absorb slow networks.
* **Computer shut down / browser closed:** the student logs in again on any computer and presses
  **Resume**: the saved code and remaining time are restored, without waiting for admission again.
  The timer keeps running while they are away; give the lost minutes back with **+ time** in Live
  Monitoring (if their time already ran out, the minutes count from now).

---

## 6. Project structure

```
src/
  App.tsx                     routes + role guards
  lib/                        supabase client, auth, types, utils, Monaco setup, formatter
  hooks/useExamMonitor.ts     fullscreen / visibility / focus monitoring with retry queue
  components/                 UI kit, CodeEditor (Monaco), OutputPanel
  pages/Login.tsx
  pages/admin/                Overview, Exams, ExamEditor, QuestionBank, QuestionEditor,
                              Students, LiveMonitoring, Results, Settings
  pages/student/              StudentHome, ExamRoom
piston/                       docker-compose + setup guide for the Piston compiler server
supabase/
  migrations/                 schema + RLS, server functions
  functions/_shared/          auth helpers, compiler providers (Piston, Judge0)
  functions/compile|evaluate|admin-students/
  seed.sql                    sample questions
tests/                        database + formatter tests
netlify.toml, .env.example, supabase/.env.example
```

### Adding a different compiler service later

`supabase/functions/_shared/compiler.ts` exposes one function, `runCode()`, with Piston and Judge0
providers. Add another provider there and select it with the `COMPILER_PROVIDER` secret.

---

## 7. Security notes

* RLS on every table: only admins manage exams, questions, tests and accounts; students read only
  their own profile, assigned non-draft exams, and their own attempts/submissions.
* `login_email(student_id)` is callable without signing in so the login page can map a Student ID
  to its account. It reveals whether a Student ID exists, nothing else.
* Compiler credentials (Cloudflare Access token / Judge0 key) and the service-role key exist only as Edge Function secrets.
* Deactivating a student bans the auth account and blocks all exam functions immediately.

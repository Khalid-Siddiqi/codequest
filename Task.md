
# Project: Programming Examination & Student Monitoring Platform

Act as a senior full-stack developer and build a fully functional, simple, reusable online programming examination platform for a university computer laboratory.

The platform will initially be used for C and C++ examinations, particularly Programming Fundamentals (PF) and Object-Oriented Programming (OOP).

## My primary objective

I want to make conducting programming examinations easier.

I should be able to create examinations, add or modify questions, assign students, monitor their activity, and review their code submissions without modifying the application source code every time.

Students should be able to log in, enter fullscreen examination mode, write C/C++ programs, compile their code, see compiler errors, and submit their answers.

**Simplicity is extremely important. Do not overengineer this project.**

# 1. Technology Stack

Use the following technologies:

| Component            | Technology                |
| -------------------- | ------------------------- |
| Frontend             | React + Vite + TypeScript |
| Styling              | Tailwind CSS              |
| Database             | Supabase PostgreSQL       |
| Authentication       | Supabase Auth             |
| Real-time monitoring | Supabase Realtime         |
| Code editor          | Monaco Editor             |
| C/C++ compiler       | Judge0 API                |
| Backend operations   | Supabase Edge Functions   |
| Hosting              | Netlify                   |

Avoid introducing unnecessary technologies.

Do not use:

- FastAPI.
- A separate PostgreSQL server.
- Redis.
- Microservices.
- A custom compiler infrastructure.
- Docker-based application infrastructure for the main website.

Use Supabase Edge Functions for server-side operations, especially secure communication with Judge0.

# 2. Important: No Safe Exam Browser

I specifically DO NOT want to use Safe Exam Browser or any additional examination software.

The entire student examination experience and browser activity monitoring must work through my React website.

Use standard browser JavaScript APIs.

Implement browser monitoring using:

**A. Fullscreen API**

Use:

- `document.documentElement.requestFullscreen()`
- `fullscreenchange`
- `document.fullscreenElement`

Requirements:

1. When the student clicks Start Examination, request fullscreen mode.
2. Fullscreen should be initiated through the student's direct interaction because browsers require user permission/interaction.
3. Detect when the student exits fullscreen.
4. Record the incident in Supabase.
5. Immediately notify the administrator through the live monitoring dashboard.
6. Show a warning message to the student.
7. Ask the student to re-enter fullscreen before continuing the examination.

**B. Page Visibility API**

Use:

- `visibilitychange`
- `document.visibilityState`

Requirements:

1. Detect when the examination tab becomes hidden.
2. Record the event.
3. Notify the administrator.
4. Display a warning when the student returns.
5. Associate the event with the student's ID and examination.

**C. Warning System**

Every monitoring event should store:

- Student ID.
- Student name.
- Examination ID.
- Event type.
- Timestamp.
- Event details, where available.

Display the number of warnings for each student.

Allow the administrator to configure the warning threshold.

Do not automatically terminate an examination because of one warning.

Keep the original examination timer running even when the student exits fullscreen or switches tabs.

Prevent duplicate warning events caused by repeated browser events.

IMPORTANT LIMITATIONS:

- A website cannot prevent students from exiting browser fullscreen.
- JavaScript cannot guarantee detection of every application switch.
- A website cannot reliably identify which external website a student opened.
- Do not claim that the website blocks ChatGPT or other applications.
- Treat detected events as suspicious activity, not automatic proof of cheating.

The purpose of monitoring is to notify the instructor whenever detectable suspicious browser activity occurs.

# 3. User Roles

There should be two user roles.

## Admin / Teacher

The administrator should be able to:

1. Log in securely.
2. View the admin dashboard.
3. Create and manage examinations.
4. Create and manage questions.
5. Maintain a reusable question bank.
6. Add, edit, and deactivate student accounts.
7. Assign students to examinations.
8. Monitor examinations live.
9. View warnings and student activity histories.
10. View examination submissions and results.
11. Export results to CSV.

## Student

Students should be able to:

1. Log in using their assigned student ID and password.
2. View their assigned examinations.
3. Start an examination.
4. Enter browser fullscreen mode.
5. View examination questions.
6. Write C or C++ programs.
7. Compile and execute their code.
8. View compilation errors and program output.
9. Save their answers.
10. Submit their answers.

Students must never access admin functionality or other students' records.

Implement student ID-based login securely using Supabase Auth and an appropriate server-side mapping if needed. Do not store plaintext passwords.

# 4. Admin Dashboard

Create a clean dashboard with these navigation sections:

- Overview
- Examinations
- Question Bank
- Students
- Live Monitoring
- Results
- Settings

## Overview

Display:

- Total registered students.
- Total examinations.
- Active examinations.
- Currently active students.
- Total submissions.

## Question Bank

I want to create questions once and reuse them across multiple examinations.

Each question should support:

- Question title.
- Question description.
- Programming language (C or C++).
- Starter code (optional).
- Maximum marks.
- Execution time limit.
- Memory limit.
- Sample input (optional).
- Sample expected output (optional).
- Hidden test cases (optional).
- Question instructions.

Features:

- Create questions.
- Edit questions.
- Delete questions.
- Search questions.
- Filter by language.
- Filter by topic.

Never expose hidden test cases or expected answers to students.

## Examination Management

Allow the admin to create examinations using the question bank.

Each examination should have:

- Examination title.
- Course name (PF, OOP, Data Structures, etc.).
- Description.
- Programming language (C or C++).
- Examination duration.
- Start date and time.
- End date and time.
- Assigned students.
- Selected questions.
- Marks per question.
- Total marks.
- Examination status.

Examination statuses:

- Draft.
- Published.
- Active.
- Completed.

I should be able to create a C examination today and a C++ examination tomorrow without modifying application source code.

Once an examination has started, preserve its assigned questions and configuration for that attempt.

# 5. Student Examination Interface

This is the most important part of the application.

Create a professional, distraction-free coding examination interface.

Layout:

**Top navigation**

- Examination title.
- Student ID.
- Countdown timer.
- Connection status.
- Fullscreen status.

**Left panel**

- Question description.
- Question navigation.
- Marks per question.

**Main panel**

- Monaco code editor.

**Bottom panel**

- Compiler output.
- Compilation errors.
- Runtime errors.
- Program output.

The code editor must support:

- C programming.
- C++ programming.
- Syntax highlighting.
- Line numbers.
- Automatic indentation.
- Code editing.
- Basic formatting.

Use configurable compiler standards such as C11 and C++17.

## Examination workflow

1. Student logs in.
2. Student opens assigned examination.
3. Student clicks Start Examination.
4. Website requests fullscreen.
5. Timer starts using the server-recorded examination start time.
6. Student writes code.
7. Student clicks Compile & Run.
8. Compilation results appear in the output panel.
9. Student can correct mistakes and compile again.
10. Student submits answers.
11. Submission is saved in Supabase.

Provide clear warnings if fullscreen mode is exited.

When the student returns to the page, show a warning and provide a button to re-enter fullscreen.

Do not pause the examination timer when this happens.

# 6. C/C++ Compiler Integration

Integrate Judge0 through a Supabase Edge Function.

The workflow:

1. React sends the student's source code to the Edge Function.
2. The Edge Function validates the request.
3. It submits the code to Judge0.
4. Judge0 compiles and executes the code.
5. Results are returned to the student interface.

Display:

- Compilation successful.
- Compilation errors.
- Runtime errors.
- Standard output.
- Standard error.
- Execution time.
- Memory consumption.

Allow students to compile multiple times.

Security requirements:

- Never expose Judge0 API keys in React.
- Store all credentials in secure server-side environment variables.
- Configure C and C++ language IDs correctly.
- Apply time and memory limits.
- Never execute student code directly on the main application server.
- Handle compilation failures and API timeouts gracefully.

Keep the compiler integration modular so another compiler provider can be configured later.

# 7. Auto-Save and Submissions

Automatically save student code periodically.

Also save when:

- The student changes questions.
- The student navigates between questions.
- The student manually saves.
- The student submits.

Store:

- Student ID.
- Examination ID.
- Question ID.
- Source code.
- Programming language.
- Submission time.
- Compiler results, where appropriate.

Maintain submission history.

The examination must not lose student code because of a browser refresh or temporary network interruption.

Use appropriate client-side recovery and retry mechanisms for unsaved changes.

The examination timer must rely on server-recorded start time and duration, not a countdown that resets when the page is refreshed.

# 8. Live Student Monitoring Dashboard

Create a dedicated Live Monitoring page.

The admin should see a live table:

| Student ID | Name      | Status | Warnings | Last Activity |
| ---------- | --------- | ------ | -------- | ------------- |
| CS-045     | Student A | Active | 0        | 10:10         |
| CS-031     | Student B | Active | 1        | 10:15         |
| CS-018     | Student C | Active | 2        | 10:20         |

Student statuses:

- Not Started.
- Active.
- Idle.
- Disconnected.
- Submitted.

Record these events:

- Student logged in.
- Examination started.
- Fullscreen entered.
- Fullscreen exited.
- Examination tab became hidden.
- Examination tab became visible again.
- Student disconnected.
- Student reconnected.
- Code compiled.
- Answer saved.
- Answer submitted.
- Examination completed.

Use Supabase Realtime to update the administrator dashboard without refreshing the page.

When an administrator clicks a student, show their activity timeline.

Example:

10:00 — Student logged in.

10:02 — Examination started.

10:03 — Fullscreen activated.

10:10 — Code compiled.

10:15 — Fullscreen exited.

10:15 — Warning recorded.

10:16 — Fullscreen re-entered.

10:30 — Answer submitted.

Provide visual warning indicators.

Use server-generated timestamps wherever possible.

# 9. Results and Assessment

Create a results page where the administrator can:

- View all student submissions.
- View individual student code.
- View compiler outputs.
- View submission timestamps.
- View marks.
- Add manual marks and feedback.
- Export results as CSV.

Support optional hidden test-case evaluation.

Do not rely exclusively on output-based automated grading for OOP questions. Allow the instructor to manually assess code structure and implementation of required concepts such as inheritance, encapsulation, and polymorphism.

# 10. Database Design

Create a simple, maintainable Supabase database schema.

Suggested tables:

- profiles
- exams
- questions
- exam_questions
- exam_students
- exam_attempts
- submissions
- activity_events

Use:

- Appropriate foreign keys.
- Indexes.
- Created and updated timestamps.
- Appropriate constraints.
- Row Level Security.

Security requirements:

- Only admins can manage examinations.
- Only admins can manage questions.
- Only admins can manage student accounts.
- Students can access only assigned examinations.
- Students can access only their own attempts.
- Students can access only their own submissions.
- Students cannot access hidden test cases.
- Students cannot view other students' records.
- Never expose Supabase service-role keys in frontend code.

Create SQL migration files so the database can be recreated easily.

# 11. Design Requirements

I want a clean, modern university examination platform.

Use:

- Professional dark navy and neutral colors.
- Simple navigation.
- Clear typography.
- Minimal animations.
- Easy-to-understand dashboard.
- A distraction-free student interface.
- A desktop-first coding interface.

Do not make the interface unnecessarily decorative.

Prioritize functionality and usability.

# 12. Deployment

Prepare the project for deployment through Netlify and Supabase.

Provide:

- Netlify configuration.
- Environment variable example file.
- Supabase database migration files.
- Supabase Edge Functions.
- Judge0 setup instructions.
- Authentication setup instructions.
- Deployment instructions.
- Admin account creation instructions.

Do not commit secrets or API credentials to GitHub.

The application should be reusable without changing source code when creating new examinations.

# 13. Development Instructions

Before implementation:

1. Inspect the existing project directory.
2. If a project exists, understand its structure before making changes.
3. If empty, initialize React + Vite + TypeScript.
4. Create a clean folder structure.
5. Prepare the database schema.
6. Implement the application in logical stages.

Do not just create static dashboard mockups.

Implement real authentication, question management, exam creation, code compilation, submissions, and live monitoring.

Test the major workflows.

If credentials or external services are not configured, clearly identify what needs to be configured. Never pretend an integration is functional when it has not been tested.

Avoid unnecessary features and additional infrastructure.

# 14. Final Expected Outcome

I should be able to:

1. Open my examination website.
2. Log in as an administrator.
3. Create a C or C++ examination.
4. Add questions from my question bank.
5. Assign students.
6. Publish the examination.
7. Share the website URL.
8. Let students log in and start their exam.
9. Have students enter fullscreen mode.
10. Let students write and compile programs.
11. Receive alerts when students exit fullscreen or switch away from the exam page, when detectable.
12. Monitor student activity through my dashboard.
13. Review submissions.
14. Export examination results.

The platform must be reusable for future PF, OOP, C, C++, and other programming examinations.

**Final priority: Build a simple, reliable platform that makes my work as a programming instructor easier. Do not overcomplicate the architecture or introduce additional software that students need to install.**

Start by presenting a brief implementation plan and database design, then proceed with the actual implementation. Do not stop after presenting the plan.

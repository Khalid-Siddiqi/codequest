# CodeQuest Examination Rules

These are the rules the website enforces, and the steps the invigilator follows.
Values marked *(setting)* can be changed per exam in the admin portal.

## 1. Before the exam starts

1. Students sign in with their roll number and the password the invigilator gives them.
2. A student sees only the exams assigned to them.
3. **Nobody can start before the start time.** Until then the questions, test cases and reference PDFs are hidden from students.
4. If the exam needs admission *(setting)*, each student waits on the "waiting" screen until the invigilator admits them.
5. A deactivated account cannot sign in or start an exam.

## 2. One computer per student

1. Once a student has entered the exam, they cannot enter it from any other device.
2. They can move to another computer only if the invigilator clicks **Allow this computer** for them.
3. The invigilator can block a student at any time. A blocked student cannot save, run code or move to another computer until unblocked. Their code is kept and is still submitted when time runs out.

## 3. Staying in the exam window

1. The exam runs in fullscreen.
2. Each of these counts as a **warning** (a lifeline is used):
   - leaving fullscreen;
   - switching to another tab, minimising the browser or hiding the exam page;
   - the exam window losing focus: Alt+Tab, clicking another program, or opening any pop-up window or assistant.
3. Several of these within 3 seconds count as one warning.
4. Students have 3 lifelines *(setting)*. When the last one is used, the exam locks.
5. With **Lock every exit** *(setting)* on, every warning locks the exam straight away.
6. A locked exam stays locked until the invigilator unlocks it. The timer keeps running while it is locked.
7. Reading the reference PDFs inside the exam page does **not** use a lifeline.
8. Copy, cut, paste, drag-and-drop and right-click are blocked in the exam room.
9. Every warning, lock, unlock, run and submit is recorded with its time, and the invigilator can review this log after the exam.

## 4. Writing and running code

1. Answers are saved automatically a few seconds after typing stops, and every 20 seconds *(setting)*.
2. If the internet drops, the work stays on the screen and is saved when the connection returns.
3. In a C exam each question can be run as **C (gcc)** or **C++ (g++)**, using C11 and C++17. Choose the one that matches your code.
4. `scanf` / `cin` read from the **input box** below the editor, not from the keyboard while the program runs. Type all the input there before pressing Run.
5. Limits for each run:
   - one run every 3 seconds;
   - compiling may take at most 10 seconds;
   - the time and memory limits are set per question (128 MB memory by default);
   - output is cut after 20,000 characters;
   - code may be up to 100,000 characters.
6. Programs run in a sandbox with no internet access, a limit on processes, and a limit on the size of files they write.
7. Marking uses hidden test cases as well as the sample run in the question.

## 5. Reference material

1. Reference PDFs, such as the lab manuals and the question paper, appear in the **Reference PDFs** tab.
2. They are available only while the student's exam is in progress. They cannot be downloaded through a link or opened in a new tab.

## 6. Time and submission

1. The exam ends at the fixed end time. The invigilator can give a student extra time, for example after their computer shut down.
2. When time runs out, the exam is submitted automatically.
3. Answers that reach the server up to 90 seconds after the end, because of a slow connection, are kept.
4. Once submitted, answers cannot be changed.
5. If a student clicks Submit by mistake, the invigilator can reopen the exam. The student then clicks **Resume**.

## 7. For the invigilator

1. **Before the exam:**
   - start the code runner (double-click **Start Exam Runner**);
   - keep the laptop on AC power;
   - close other heavy programs.
2. **During the exam:**
   - do not publish a new version of the website;
   - keep the admin portal open to see locks, warnings and students who need to be allowed onto another computer.
3. **After the exam:**
   - check that every student shows as submitted;
   - export the submissions.
4. Exam papers, student logins and exported submissions are kept in the `Exams/` folder. That folder is never committed, because this repository is public.

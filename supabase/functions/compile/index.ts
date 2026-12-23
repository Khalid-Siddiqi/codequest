// POST /functions/v1/compile
// Student:  { attempt_id, question_id, source_code, stdin?, language? }
//   -> compiles with the attempt's language/standard and the question's limits,
//      or, in a C or C++ exam, with the language the student picked ('c' = gcc, 'cpp' = g++),
//      stores the result on the submission and logs a "code_compiled" event.
// Admin:    { language: 'c'|'cpp'|'python', source_code, stdin?, question_id? }
//   -> test runs from the Question Bank (nothing is stored).
import { HttpError, callerSessionId, getCaller, json, serve, serviceClient, str } from '../_shared/http.ts';
import { runCode, type Language } from '../_shared/compiler.ts';

const GRACE_MS = 90_000; // keep in sync with public.save_grace()
const MIN_INTERVAL_MS = 3_000; // per-attempt compile rate limit

serve(async (req, body) => {
  const db = serviceClient();
  const caller = await getCaller(req, db);
  const source = str(body.source_code, 'source_code');
  const stdin = str(body.stdin, 'stdin', { max: 20_000, required: false });

  // ---------------- Admin test run ----------------
  if (caller.role === 'admin') {
    const language = ['c', 'cpp', 'python'].includes(body.language as string) ? (body.language as Language) : null;
    if (!language) throw new HttpError(400, 'language must be "c", "cpp" or "python".');
    const { data: settings } = await db.from('app_settings').select('c_standard, cpp_standard').eq('id', 1).single();
    const result = await runCode({
      language,
      standard: language === 'c' ? settings?.c_standard ?? 'c11' : language === 'cpp' ? settings?.cpp_standard ?? 'c++17' : 'python3',
      source,
      stdin,
      timeLimitSeconds: Number(body.time_limit_seconds) || 2,
      memoryLimitKb: Number(body.memory_limit_kb) || 131072,
    });
    return json(result);
  }

  // ---------------- Student run during an exam ----------------
  const attemptId = str(body.attempt_id, 'attempt_id', { max: 64 });
  const questionId = str(body.question_id, 'question_id', { max: 64 });

  const { data: attempt } = await db
    .from('exam_attempts')
    .select('id, exam_id, student_id, status, ends_at, locked_at, language, compiler_standard, questions, session_id')
    .eq('id', attemptId)
    .maybeSingle();
  if (!attempt || attempt.student_id !== caller.id) throw new HttpError(404, 'Attempt not found.');
  // One Student ID = one computer (see migration 20261218000004_one_computer.sql).
  if (attempt.session_id && attempt.session_id !== callerSessionId(req)) {
    throw new HttpError(409, 'This Student ID is in use on another computer. Ask the invigilator to allow this computer.');
  }
  if (attempt.status !== 'in_progress') throw new HttpError(409, 'This examination has already been submitted.');
  if (attempt.locked_at) throw new HttpError(423, 'Your examination is locked. Wait for the invigilator to unlock it.');
  if (Date.now() > new Date(attempt.ends_at).getTime() + GRACE_MS) throw new HttpError(409, 'Examination time is over.');

  const question = (attempt.questions as Array<Record<string, unknown>>).find((q) => q.id === questionId);
  if (!question) throw new HttpError(400, 'This question is not part of your examination.');
  // "Predict the output" / "fix the code" questions: Run is turned off by the admin.
  if (question.allow_run === false) throw new HttpError(403, 'Running code is turned off for this question. Type your answer in the editor.');

  const { data: sub } = await db
    .from('submissions')
    .select('id, last_compile, compile_count')
    .eq('attempt_id', attemptId)
    .eq('question_id', questionId)
    .single();
  const lastAt = (sub?.last_compile as { at?: string } | null)?.at;
  if (lastAt && Date.now() - new Date(lastAt).getTime() < MIN_INTERVAL_MS) {
    throw new HttpError(429, 'Please wait a few seconds between runs.');
  }

  // C and C++ exams: the student may pick gcc (C) or g++ (C++) per question.
  let language = attempt.language as Language;
  let standard = attempt.compiler_standard as string;
  const picked = body.language as string | undefined;
  if (picked && picked !== language) {
    if (!['c', 'cpp'].includes(picked) || !['c', 'cpp'].includes(language)) throw new HttpError(400, 'This language is not allowed in this examination.');
    const { data: settings } = await db.from('app_settings').select('c_standard, cpp_standard').eq('id', 1).single();
    language = picked as Language;
    standard = language === 'c' ? settings?.c_standard ?? 'c11' : settings?.cpp_standard ?? 'c++17';
  }

  const result = await runCode({
    language,
    standard,
    source,
    stdin,
    timeLimitSeconds: Number(question.time_limit_seconds) || 2,
    memoryLimitKb: Number(question.memory_limit_kb) || 131072,
  });

  // Store the latest result and log the event (server timestamps).
  if (sub) {
    await db
      .from('submissions')
      .update({ last_compile: { ...result, stdin }, compile_count: (sub.compile_count ?? 0) + 1, language })
      .eq('id', sub.id);
  }
  await db.from('activity_events').insert({
    exam_id: attempt.exam_id,
    attempt_id: attempt.id,
    student_id: caller.id,
    student_no: caller.student_no ?? '',
    student_name: caller.full_name,
    event_type: 'code_compiled',
    details: { question_id: questionId, question_title: question.title, status: result.status, language },
  });
  await db.from('exam_attempts').update({ last_activity_at: new Date().toISOString() }).eq('id', attempt.id);

  return json(result);
});

// POST /functions/v1/evaluate   (admins only)
// { attempt_id } -> runs every answer of that attempt against the question's
// hidden test cases and stores test_results + auto_score on each submission.
// The Results page calls this once per attempt so a whole class never has to
// fit inside one function invocation.
//
// auto_score = question marks × (weight of passed tests / total weight).
// It is only a suggestion: manual marks, when entered, always take priority.
import { HttpError, getCaller, json, serve, serviceClient, str } from '../_shared/http.ts';
import { outputsMatch, runCode, type Language } from '../_shared/compiler.ts';

const CONCURRENCY = 3;

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

serve(async (req, body) => {
  const db = serviceClient();
  const caller = await getCaller(req, db);
  if (caller.role !== 'admin') throw new HttpError(403, 'Admins only.');

  const attemptId = str(body.attempt_id, 'attempt_id', { max: 64 });
  const { data: attempt } = await db
    .from('exam_attempts')
    .select('id, language, compiler_standard, questions')
    .eq('id', attemptId)
    .maybeSingle();
  if (!attempt) throw new HttpError(404, 'Attempt not found.');

  const { data: subs } = await db
    .from('submissions')
    .select('id, question_id, source_code')
    .eq('attempt_id', attemptId);

  const snapshot = attempt.questions as Array<{ id: string; marks: number; time_limit_seconds: number; memory_limit_kb: number }>;
  const summary: Array<{ question_id: string; passed: number; total: number; auto_score: number | null }> = [];

  for (const sub of subs ?? []) {
    const q = snapshot.find((x) => x.id === sub.question_id);
    if (!q) continue;
    const { data: tests } = await db
      .from('question_test_cases')
      .select('id, input, expected_output, weight')
      .eq('question_id', sub.question_id)
      .order('position');
    if (!tests || tests.length === 0) {
      summary.push({ question_id: sub.question_id, passed: 0, total: 0, auto_score: null });
      continue;
    }

    const runs = await pool(tests, CONCURRENCY, async (t) => {
      const r = await runCode({
        language: attempt.language as Language,
        standard: attempt.compiler_standard,
        source: sub.source_code,
        stdin: t.input,
        timeLimitSeconds: Number(q.time_limit_seconds) || 2,
        memoryLimitKb: Number(q.memory_limit_kb) || 131072,
      });
      const passed = r.status === 'success' && outputsMatch(r.stdout, t.expected_output);
      // Never store test inputs/expected output on the submission (students can read their submissions).
      return { passed, status: r.status, time: r.time, weight: Number(t.weight) || 1 };
    });

    const totalW = runs.reduce((a, r) => a + r.weight, 0);
    const passW = runs.reduce((a, r) => a + (r.passed ? r.weight : 0), 0);
    const auto = Math.round((Number(q.marks) * passW * 100) / totalW) / 100;
    const passedCount = runs.filter((r) => r.passed).length;

    await db
      .from('submissions')
      .update({
        auto_score: auto,
        test_results: {
          evaluated_at: new Date().toISOString(),
          passed: passedCount,
          total: runs.length,
          cases: runs.map((r, i) => ({ n: i + 1, passed: r.passed, status: r.status, time: r.time })),
        },
      })
      .eq('id', sub.id);
    summary.push({ question_id: sub.question_id, passed: passedCount, total: runs.length, auto_score: auto });
  }

  return json({ attempt_id: attemptId, results: summary });
});

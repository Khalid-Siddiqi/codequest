import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { callFunction, errorMessage, supabase } from '../../lib/supabase';
import type { Attempt, Exam, Profile, Submission, SubmissionVersion } from '../../lib/types';
import { LANGUAGE_LABEL, LIVE_STATUS_LABEL, cx, guessCLanguage, downloadFile, fmtDateTime, fmtMarks, fmtTime, liveStatus, toCsv } from '../../lib/utils';
import { Alert, Badge, Button, Card, Empty, Field, Input, Loading, Modal, PageHeader, Select, Td, Textarea, Th } from '../../components/ui';
import CodeEditor from '../../components/CodeEditor';
import OutputPanel from '../../components/OutputPanel';
import { makeZip } from '../../lib/zip';

type Student = Pick<Profile, 'id' | 'student_no' | 'full_name'>;
type SubRow = Omit<Submission, 'source_code' | 'last_compile'>;
interface QCol {
  id: string;
  title: string;
  marks: number;
}

const finalMarks = (s?: SubRow) => (s ? (s.manual_marks ?? s.auto_score ?? null) : null);

export default function Results() {
  const [params, setParams] = useSearchParams();
  const examId = params.get('exam') ?? '';
  const [exams, setExams] = useState<Exam[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [attempts, setAttempts] = useState<Record<string, Attempt>>({});
  const [subs, setSubs] = useState<SubRow[]>([]);
  const [cols, setCols] = useState<QCol[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [viewing, setViewing] = useState<string | null>(null);
  const [evalProgress, setEvalProgress] = useState<{ done: number; total: number; errors: string[] } | null>(null);
  const [search, setSearch] = useState('');

  useEffect(() => {
    supabase
      .from('exams')
      .select('*')
      .order('start_at', { ascending: false })
      .then(({ data }) => {
        const list = (data as Exam[]) ?? [];
        setExams(list);
        if (!examId && list.length) setParams({ exam: (list.find((e) => e.status !== 'draft') ?? list[0]).id }, { replace: true });
      });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const exam = exams.find((e) => e.id === examId);

  const load = useCallback(async () => {
    if (!examId) return;
    setLoading(true);
    const [es, eq, at, sb] = await Promise.all([
      supabase.from('exam_students').select('profiles(id, student_no, full_name)').eq('exam_id', examId),
      supabase.from('exam_questions').select('question_id, marks, position, questions(title)').eq('exam_id', examId).order('position'),
      supabase.from('exam_attempts').select('*, profiles(id, student_no, full_name)').eq('exam_id', examId),
      supabase
        .from('submissions')
        .select('id, attempt_id, exam_id, student_id, question_id, language, saved_at, save_count, compile_count, test_results, auto_score, manual_marks, feedback')
        .eq('exam_id', examId),
    ]);
    setLoading(false);
    const err = es.error ?? eq.error ?? at.error ?? sb.error;
    if (err) return setError(errorMessage(err));
    setError('');

    const atts = (at.data ?? []) as (Attempt & { profiles: Student })[];
    // Students: everyone assigned + anyone with an attempt (even if unassigned later)
    const map = new Map<string, Student>();
    (es.data ?? []).forEach((r) => r.profiles && map.set((r.profiles as unknown as Student).id, r.profiles as unknown as Student));
    atts.forEach((a) => a.profiles && map.set(a.profiles.id, a.profiles));
    setStudents([...map.values()].sort((a, b) => (a.student_no ?? '').localeCompare(b.student_no ?? '', undefined, { numeric: true })));
    setAttempts(Object.fromEntries(atts.map((a) => [a.student_id, a])));
    setSubs((sb.data as SubRow[]) ?? []);

    // Columns: current exam questions, plus any question that only exists in attempt snapshots
    const c: QCol[] = (eq.data ?? []).map((r) => ({
      id: r.question_id,
      title: (r.questions as unknown as { title: string } | null)?.title ?? 'Question',
      marks: Number(r.marks),
    }));
    const seen = new Set(c.map((x) => x.id));
    atts.forEach((a) =>
      a.questions.forEach((q) => {
        if (!seen.has(q.id)) {
          seen.add(q.id);
          c.push({ id: q.id, title: q.title, marks: Number(q.marks) });
        }
      }),
    );
    setCols(c);
  }, [examId]);

  useEffect(() => {
    load();
  }, [load]);

  const subIndex = useMemo(() => {
    const m = new Map<string, SubRow>();
    subs.forEach((s) => m.set(`${s.student_id}:${s.question_id}`, s));
    return m;
  }, [subs]);

  const now = Date.now();
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return students
      .filter((s) => !q || (s.student_no ?? '').toLowerCase().includes(q) || s.full_name.toLowerCase().includes(q))
      .map((s) => {
        const a = attempts[s.id];
        const marks = cols.map((c) => finalMarks(subIndex.get(`${s.id}:${c.id}`)));
        const total = marks.reduce<number>((acc, m) => acc + (m ?? 0), 0);
        const max = a ? a.questions.reduce((acc, q) => acc + Number(q.marks), 0) : cols.reduce((acc, c) => acc + c.marks, 0);
        const status = liveStatus(a, now, 1e9);
        return { s, a, marks, total, max, status };
      });
  }, [students, attempts, cols, subIndex, search, now]);

  // Every student's code as plain files: <ID>_<Name>/Q1_<Title>.py (or .c / .cpp), in one ZIP.
  const [zipping, setZipping] = useState(false);
  async function exportCode() {
    if (!exam) return;
    setZipping(true);
    const { data, error } = await supabase.from('submissions').select('student_id, question_id, source_code, saved_at, language, compile_count').eq('exam_id', exam.id);
    setZipping(false);
    if (error) return setError(errorMessage(error));
    const code = new Map((data ?? []).map((r) => [`${r.student_id}:${r.question_id}`, r]));
    const safe = (t: string) => t.replace(/[^\w-]+/g, '_').replace(/^_+|_+$/g, '');
    const files: Array<{ path: string; content: string }> = [];
    for (const s of students) {
      const a = attempts[s.id];
      if (!a) continue; // never started: nothing to export
      const rem = a.language === 'python' ? '#' : '//';
      const folder = safe(`${s.student_no ?? ''}_${s.full_name}`);
      a.questions.forEach((q, i) => {
        const sub = code.get(`${s.id}:${q.id}`);
        if (!sub) return;
        // C/C++ exams: the student picks gcc or g++ per question (the last Run's choice is stored).
        const lang = a.language === 'python' ? a.language : sub.compile_count ? sub.language ?? a.language : guessCLanguage(sub.source_code, a.language);
        const ext = lang === 'python' ? 'py' : lang;
        const header = [
          `${rem} ${exam.title}`,
          `${rem} Student: ${s.student_no ?? ''} - ${s.full_name}`,
          `${rem} Q${i + 1}. ${q.title} (${fmtMarks(Number(q.marks))} marks)`,
          `${rem} ${a.submitted_at ? `Submitted ${fmtDateTime(a.submitted_at)}` : 'Not submitted'} · last saved ${fmtDateTime(sub.saved_at)}`,
          '',
          '',
        ].join('\n');
        files.push({ path: `${folder}/Q${i + 1}_${safe(q.title.replace(/^Q\d+\s*[^\w\s]?\s*/, ''))}.${ext}`, content: header + (sub.source_code ?? '') });
      });
    }
    if (!files.length) return setError('No student has started this examination yet, so there is no code to download.');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(makeZip(files));
    a.download = `${safe(exam.title)}_answers.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function exportCsv() {
    if (!exam) return;
    const header = [
      'Student ID',
      'Name',
      'Status',
      'Started',
      'Submitted',
      'Warnings',
      ...cols.map((c, i) => `Q${i + 1} ${c.title} (/${fmtMarks(c.marks)})`),
      'Total',
      'Max',
      'Percentage',
      'Overall feedback',
      ...cols.map((_, i) => `Q${i + 1} feedback`),
    ];
    const body = rows.map(({ s, a, marks, total, max, status }) => [
      s.student_no,
      s.full_name,
      LIVE_STATUS_LABEL[status === 'active' || status === 'idle' || status === 'disconnected' ? 'active' : status] ?? status,
      a ? new Date(a.started_at).toLocaleString() : '',
      a?.submitted_at ? new Date(a.submitted_at).toLocaleString() : '',
      a?.warning_count ?? 0,
      ...marks.map((m) => (m === null ? '' : m)),
      a ? total : '',
      max,
      a && max ? ((total / max) * 100).toFixed(1) : '',
      a?.overall_feedback ?? '',
      ...cols.map((c) => subIndex.get(`${s.id}:${c.id}`)?.feedback ?? ''),
    ]);
    const safe = exam.title.replace(/[^\w-]+/g, '_');
    downloadFile(`${safe}_results.csv`, toCsv([header, ...body]));
  }

  async function runAllTests() {
    const list = Object.values(attempts);
    if (!list.length) return;
    if (!window.confirm(`Run hidden test cases for ${list.length} attempt(s)? This uses the compiler service for every test.`)) return;
    setEvalProgress({ done: 0, total: list.length, errors: [] });
    const errors: string[] = [];
    for (let i = 0; i < list.length; i++) {
      try {
        await callFunction('evaluate', { attempt_id: list[i].id });
      } catch (e) {
        const s = students.find((x) => x.id === list[i].student_id);
        errors.push(`${s?.student_no ?? list[i].student_id}: ${errorMessage(e)}`);
      }
      setEvalProgress({ done: i + 1, total: list.length, errors: [...errors] });
    }
    load();
  }

  return (
    <div>
      <PageHeader
        title="Results"
        subtitle="Final mark per question = manual mark if entered, otherwise the automatic test score."
        actions={
          <>
            <Select value={examId} onChange={(e) => setParams({ exam: e.target.value })} className="w-72">
              {!examId && <option value="">Select an examination…</option>}
              {exams.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.title}
                </option>
              ))}
            </Select>
            <Button variant="secondary" onClick={runAllTests} disabled={!Object.keys(attempts).length || (evalProgress !== null && evalProgress.done < evalProgress.total)}>
              Run hidden tests
            </Button>
            <Button variant="secondary" onClick={exportCode} loading={zipping} disabled={!exam} title="Download every student's code as files in a ZIP">
              Download code (ZIP)
            </Button>
            <Button onClick={exportCsv} disabled={!exam}>
              Export CSV
            </Button>
          </>
        }
      />
      {error && <Alert className="mb-4">{error}</Alert>}
      {evalProgress && (
        <Alert kind={evalProgress.errors.length ? 'warning' : evalProgress.done === evalProgress.total ? 'success' : 'info'} className="mb-4">
          Hidden tests: {evalProgress.done} / {evalProgress.total} attempts evaluated.
          {evalProgress.errors.map((e, i) => (
            <div key={i} className="text-xs">
              {e}
            </div>
          ))}
        </Alert>
      )}
      {exam && (
        <div className="mb-3 flex flex-wrap items-center gap-3 text-sm text-slate-600">
          <span>
            {exam.course} · {LANGUAGE_LABEL[exam.language]} · {fmtDateTime(exam.start_at)}
          </span>
          <span>
            {Object.values(attempts).filter((a) => a.status === 'submitted').length} submitted / {Object.keys(attempts).length} started /{' '}
            {students.length} students
          </span>
          <Input className="ml-auto max-w-xs" placeholder="Search student…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
      )}
      <Card className="overflow-x-auto">
        {loading ? (
          <Loading />
        ) : !examId || rows.length === 0 ? (
          <Empty>{examId ? 'No students for this examination.' : 'Select an examination.'}</Empty>
        ) : (
          <table className="w-full">
            <thead className="bg-slate-50">
              <tr>
                <Th>Student ID</Th>
                <Th>Name</Th>
                <Th>Status</Th>
                <Th>Submitted</Th>
                <Th>Warnings</Th>
                {cols.map((c, i) => (
                  <Th key={c.id} className="text-center">
                    <span title={c.title}>Q{i + 1}</span>
                    <div className="font-normal normal-case">/{fmtMarks(c.marks)}</div>
                  </Th>
                ))}
                <Th className="text-center">Total</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map(({ s, a, marks, total, max, status }) => (
                <tr key={s.id} className="hover:bg-slate-50">
                  <Td className="whitespace-nowrap font-mono font-medium text-slate-900">{s.student_no}</Td>
                  <Td>{s.full_name}</Td>
                  <Td>
                    <Badge color={status === 'submitted' ? 'navy' : status === 'not_started' ? 'gray' : status === 'time_over' ? 'amber' : 'green'}>
                      {status === 'submitted'
                        ? 'Submitted'
                        : status === 'not_started'
                          ? 'Not started'
                          : status === 'time_over'
                            ? 'Time over'
                            : 'In progress'}
                    </Badge>
                  </Td>
                  <Td className="text-xs">{a?.submitted_at ? fmtDateTime(a.submitted_at) : '—'}</Td>
                  <Td>{a ? a.warning_count : '—'}</Td>
                  {marks.map((m, i) => {
                    const sub = subIndex.get(`${s.id}:${cols[i].id}`);
                    return (
                      <Td key={i} className="text-center">
                        {m === null ? (
                          <span className="text-slate-400">{sub ? '–' : ''}</span>
                        ) : (
                          <span className={cx(sub?.manual_marks != null ? 'font-semibold text-slate-900' : 'text-slate-600')} title={sub?.manual_marks != null ? 'Manual mark' : 'Automatic test score'}>
                            {fmtMarks(m)}
                          </span>
                        )}
                      </Td>
                    );
                  })}
                  <Td className="text-center font-semibold">{a ? `${fmtMarks(total)} / ${fmtMarks(max)}` : '—'}</Td>
                  <Td className="text-right">
                    {a && (
                      <Button size="sm" variant="secondary" onClick={() => setViewing(s.id)}>
                        Review
                      </Button>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {viewing && attempts[viewing] && (
        <ReviewAttempt
          student={students.find((s) => s.id === viewing)!}
          attempt={attempts[viewing]}
          onClose={() => setViewing(null)}
          onSaved={load}
        />
      )}
    </div>
  );
}

function ReviewAttempt({ student, attempt, onClose, onSaved }: { student: Student; attempt: Attempt; onClose: () => void; onSaved: () => void }) {
  const [subs, setSubs] = useState<Submission[] | null>(null);
  const [qi, setQi] = useState(0);
  const [edits, setEdits] = useState<Record<string, { manual_marks: string; feedback: string }>>({});
  const [overall, setOverall] = useState(attempt.overall_feedback);
  const [history, setHistory] = useState<SubmissionVersion[] | null>(null);
  const [version, setVersion] = useState<SubmissionVersion | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const loadSubs = useCallback(async () => {
    const { data } = await supabase.from('submissions').select('*').eq('attempt_id', attempt.id);
    const list = (data as Submission[]) ?? [];
    setSubs(list);
    setEdits(Object.fromEntries(list.map((s) => [s.question_id, { manual_marks: s.manual_marks == null ? '' : String(s.manual_marks), feedback: s.feedback }])));
  }, [attempt.id]);

  useEffect(() => {
    loadSubs();
  }, [loadSubs]);

  const q = attempt.questions[qi];
  const sub = subs?.find((s) => s.question_id === q?.id);

  useEffect(() => {
    setHistory(null);
    setVersion(null);
    if (!sub) return;
    supabase
      .from('submission_history')
      .select('id, submission_id, source_code, kind, created_at')
      .eq('submission_id', sub.id)
      .order('created_at', { ascending: false })
      .limit(200)
      .then(({ data }) => setHistory((data as SubmissionVersion[]) ?? []));
  }, [sub?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function save() {
    if (!subs) return;
    setSaving(true);
    setMsg(null);
    try {
      for (const s of subs) {
        const e = edits[s.question_id];
        if (!e) continue;
        const marks = e.manual_marks.trim() === '' ? null : Number(e.manual_marks);
        const qm = Number(attempt.questions.find((x) => x.id === s.question_id)?.marks ?? 0);
        if (marks !== null && (Number.isNaN(marks) || marks < 0 || marks > qm)) throw new Error(`Marks must be between 0 and ${qm}.`);
        if (marks !== s.manual_marks || e.feedback !== s.feedback) {
          const { error } = await supabase.from('submissions').update({ manual_marks: marks, feedback: e.feedback }).eq('id', s.id);
          if (error) throw error;
        }
      }
      if (overall !== attempt.overall_feedback) {
        const { error } = await supabase.from('exam_attempts').update({ overall_feedback: overall }).eq('id', attempt.id);
        if (error) throw error;
      }
      setMsg({ kind: 'success', text: 'Marks and feedback saved.' });
      await loadSubs();
      onSaved();
    } catch (e) {
      setMsg({ kind: 'error', text: errorMessage(e) });
    } finally {
      setSaving(false);
    }
  }

  async function runTests() {
    setTesting(true);
    setMsg(null);
    try {
      await callFunction('evaluate', { attempt_id: attempt.id });
      await loadSubs();
      onSaved();
      setMsg({ kind: 'success', text: 'Hidden tests finished.' });
    } catch (e) {
      setMsg({ kind: 'error', text: errorMessage(e) });
    } finally {
      setTesting(false);
    }
  }

  const e = q ? edits[q.id] : undefined;
  const code = version ? version.source_code : (sub?.source_code ?? '');

  return (
    <Modal
      open
      wide
      title={`${student.student_no} — ${student.full_name}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={runTests} loading={testing}>
            Run hidden tests
          </Button>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button onClick={save} loading={saving}>
            Save marks & feedback
          </Button>
        </>
      }
    >
      {!subs ? (
        <Loading />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-3 text-xs text-slate-600">
            <span>Started {fmtDateTime(attempt.started_at)}</span>
            <span>{attempt.submitted_at ? `Submitted ${fmtDateTime(attempt.submitted_at)}` : 'Not submitted'}</span>
            <span>Warnings: {attempt.warning_count}</span>
            <span>Compiler: {attempt.compiler_standard}</span>
          </div>
          <div className="flex flex-wrap gap-1 border-b border-slate-200">
            {attempt.questions.map((x, i) => (
              <button
                key={x.id}
                onClick={() => setQi(i)}
                className={cx(
                  '-mb-px border-b-2 px-3 py-1.5 text-sm',
                  i === qi ? 'border-navy-600 font-medium text-navy-700' : 'border-transparent text-slate-500 hover:text-slate-700',
                )}
              >
                Q{i + 1}. {x.title}
              </button>
            ))}
          </div>

          {q && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  className="w-auto py-1 text-xs"
                  value={version?.id ?? ''}
                  onChange={(ev) => setVersion(history?.find((h) => String(h.id) === ev.target.value) ?? null)}
                >
                  <option value="">Latest saved code ({sub ? fmtTime(sub.saved_at) : '—'})</option>
                  {(history ?? []).map((h) => (
                    <option key={h.id} value={h.id}>
                      {fmtTime(h.created_at)} — {h.kind === 'late_submit' ? 'LATE (after time was up, not counted)' : h.kind}
                    </option>
                  ))}
                </Select>
                <span className="text-xs text-slate-500">
                  {history ? `${history.length} saved version(s)` : ''} · compiled {sub?.compile_count ?? 0} time(s)
                  {sub?.language && sub.language !== 'python' ? ` · ${sub.language === 'c' ? 'C (gcc)' : 'C++ (g++)'}` : ''}
                </span>
              </div>
              {history?.some((h) => h.kind === 'late_submit') && (
                <Alert kind="warning">
                  This answer was also submitted <b>after the time was up</b> (for example, the student's computer was offline at the end).
                  The late version is kept in the list above but is <b>not</b> the marked answer. Look at it and enter a manual mark if you accept it.
                </Alert>
              )}
              <div className="h-80 overflow-hidden rounded-md border border-slate-300">
                <CodeEditor value={code} language={sub?.language ?? attempt.language} readOnly path={`review-${attempt.id}-${q.id}-${version?.id ?? 'latest'}`} fontSize={13} />
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                <div>
                  <div className="mb-1 text-sm font-medium text-slate-700">Last compiler output</div>
                  <div className="h-48 overflow-hidden rounded-md">
                    <OutputPanel result={sub?.last_compile ?? null} language={sub?.language ?? attempt.language} placeholder="The student never compiled this answer." />
                  </div>
                </div>
                <div className="space-y-3">
                  <div className="rounded-md border border-slate-200 p-3 text-sm">
                    <div className="font-medium text-slate-700">Hidden tests</div>
                    {sub?.test_results ? (
                      <>
                        <div className="mt-1">
                          Passed {sub.test_results.passed} / {sub.test_results.total} → automatic score{' '}
                          <b>{fmtMarks(sub.auto_score)}</b> / {fmtMarks(q.marks)}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {sub.test_results.cases.map((c) => (
                            <Badge key={c.n} color={c.passed ? 'green' : 'red'}>
                              #{c.n} {c.passed ? 'pass' : c.status === 'success' ? 'wrong output' : c.status.replace('_', ' ')}
                            </Badge>
                          ))}
                        </div>
                        <div className="mt-1 text-xs text-slate-500">Evaluated {fmtDateTime(sub.test_results.evaluated_at)}</div>
                      </>
                    ) : (
                      <div className="mt-1 text-slate-500">Not evaluated (or the question has no hidden tests).</div>
                    )}
                  </div>
                  <Field label={`Manual marks (out of ${fmtMarks(q.marks)})`} hint="Leave empty to use the automatic score.">
                    <Input
                      type="number"
                      min={0}
                      max={q.marks}
                      step="0.5"
                      value={e?.manual_marks ?? ''}
                      onChange={(ev) => setEdits({ ...edits, [q.id]: { ...e!, manual_marks: ev.target.value } })}
                    />
                  </Field>
                  <Field label="Feedback for this question">
                    <Textarea rows={2} value={e?.feedback ?? ''} onChange={(ev) => setEdits({ ...edits, [q.id]: { ...e!, feedback: ev.target.value } })} />
                  </Field>
                </div>
              </div>
            </>
          )}
          <Field label="Overall feedback">
            <Textarea rows={2} value={overall} onChange={(ev) => setOverall(ev.target.value)} />
          </Field>
          {msg && <Alert kind={msg.kind}>{msg.text}</Alert>}
        </div>
      )}
    </Modal>
  );
}

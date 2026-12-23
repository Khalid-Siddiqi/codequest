import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { errorMessage, supabase } from '../../lib/supabase';
import type { Exam, ExamStatus, Language, Profile, Question } from '../../lib/types';
import { EXAM_STATUS_LABEL, LANGUAGE_LABEL, cx, fmtMarks, fromLocalInput, toLocalInput } from '../../lib/utils';
import { Alert, Badge, Button, Card, Field, Input, Loading, PageHeader, Select, Textarea } from '../../components/ui';
import ExamResourcesEditor from '../../components/ExamResourcesEditor';

interface Picked {
  question_id: string;
  marks: number;
}

type Form = Omit<Exam, 'id' | 'created_at' | 'updated_at'>;

function defaultForm(threshold: number): Form {
  const start = new Date();
  start.setMinutes(0, 0, 0);
  start.setHours(start.getHours() + 1);
  const end = new Date(start.getTime() + 3 * 3600_000);
  return {
    title: '',
    course: '',
    description: '',
    language: 'c',
    duration_minutes: 90,
    start_at: start.toISOString(),
    end_at: end.toISOString(),
    status: 'draft',
    warning_threshold: threshold,
    lock_every_exit: false,
    require_admission: true,
  };
}

export default function ExamEditor() {
  const { examId } = useParams();
  const isNew = examId === 'new';
  const navigate = useNavigate();

  const [form, setForm] = useState<Form | null>(null);
  const [picked, setPicked] = useState<Picked[]>([]);
  const [assigned, setAssigned] = useState<Set<string>>(new Set());
  const [bank, setBank] = useState<Question[]>([]);
  const [students, setStudents] = useState<Profile[]>([]);
  const [attemptCount, setAttemptCount] = useState(0);
  const [qSearch, setQSearch] = useState('');
  const [sSearch, setSSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    (async () => {
      const [qs, ss, settings] = await Promise.all([
        supabase.from('questions').select('*').order('title'),
        supabase.from('profiles').select('*').eq('role', 'student').order('student_no'),
        supabase.from('app_settings').select('default_warning_threshold').eq('id', 1).single(),
      ]);
      setBank((qs.data as Question[]) ?? []);
      setStudents((ss.data as Profile[]) ?? []);
      if (isNew) {
        setForm(defaultForm(settings.data?.default_warning_threshold ?? 3));
        return;
      }
      const [ex, eq, es, at] = await Promise.all([
        supabase.from('exams').select('*').eq('id', examId).single(),
        supabase.from('exam_questions').select('question_id, marks, position').eq('exam_id', examId).order('position'),
        supabase.from('exam_students').select('student_id').eq('exam_id', examId),
        supabase.from('exam_attempts').select('id', { count: 'exact', head: true }).eq('exam_id', examId),
      ]);
      if (ex.error) {
        setError(errorMessage(ex.error));
        return;
      }
      const { id: _id, created_at: _c, updated_at: _u, ...rest } = ex.data as Exam;
      setForm(rest);
      setPicked((eq.data ?? []).map((r) => ({ question_id: r.question_id, marks: Number(r.marks) })));
      setAssigned(new Set((es.data ?? []).map((r) => r.student_id)));
      setAttemptCount(at.count ?? 0);
    })();
  }, [examId, isNew]);

  const bankById = useMemo(() => new Map(bank.map((q) => [q.id, q])), [bank]);
  const total = picked.reduce((a, p) => a + (Number(p.marks) || 0), 0);

  const available = useMemo(() => {
    const s = qSearch.toLowerCase();
    const taken = new Set(picked.map((p) => p.question_id));
    return bank.filter(
      (q) =>
        !taken.has(q.id) &&
        q.language === form?.language &&
        (!s || q.title.toLowerCase().includes(s) || q.topic.toLowerCase().includes(s)),
    );
  }, [bank, picked, qSearch, form?.language]);

  const filteredStudents = useMemo(() => {
    const s = sSearch.toLowerCase();
    return students.filter(
      (p) => !s || (p.student_no ?? '').toLowerCase().includes(s) || p.full_name.toLowerCase().includes(s),
    );
  }, [students, sSearch]);

  if (!form) return error ? <Alert>{error}</Alert> : <Loading />;

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm({ ...form, [k]: v });

  function move(i: number, d: -1 | 1) {
    const j = i + d;
    if (j < 0 || j >= picked.length) return;
    const next = [...picked];
    [next[i], next[j]] = [next[j], next[i]];
    setPicked(next);
  }

  function toggleStudent(id: string) {
    const next = new Set(assigned);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setAssigned(next);
  }

  function setAllFiltered(on: boolean) {
    const next = new Set(assigned);
    filteredStudents.filter((s) => s.is_active).forEach((s) => (on ? next.add(s.id) : next.delete(s.id)));
    setAssigned(next);
  }

  async function save() {
    if (!form) return;
    setError('');
    setNotice('');
    if (!form.title.trim()) return setError('Title is required.');
    if (new Date(form.end_at) <= new Date(form.start_at)) return setError('End time must be after start time.');
    if (form.status !== 'draft' && picked.length === 0) return setError('Add at least one question before publishing.');
    const wrongLang = picked.filter((p) => bankById.get(p.question_id)?.language !== form.language);
    if (wrongLang.length) return setError(`Remove questions that are not ${LANGUAGE_LABEL[form.language]} questions.`);

    setSaving(true);
    try {
      let id = examId!;
      if (isNew) {
        const { data, error } = await supabase.from('exams').insert(form).select('id').single();
        if (error) throw error;
        id = data.id;
      } else {
        const { error } = await supabase.from('exams').update(form).eq('id', id);
        if (error) throw error;
      }

      // Questions: replace the set (attempts already started keep their own snapshot).
      const { error: dq } = await supabase.from('exam_questions').delete().eq('exam_id', id);
      if (dq) throw dq;
      if (picked.length) {
        const { error: iq } = await supabase
          .from('exam_questions')
          .insert(picked.map((p, i) => ({ exam_id: id, question_id: p.question_id, marks: p.marks, position: i })));
        if (iq) throw iq;
      }

      // Students: apply the difference.
      const { data: current } = await supabase.from('exam_students').select('student_id').eq('exam_id', id);
      const before = new Set((current ?? []).map((r) => r.student_id));
      const toAdd = [...assigned].filter((s) => !before.has(s));
      const toRemove = [...before].filter((s) => !assigned.has(s));
      if (toRemove.length) {
        const { error } = await supabase.from('exam_students').delete().eq('exam_id', id).in('student_id', toRemove);
        if (error) throw error;
      }
      if (toAdd.length) {
        const { error } = await supabase.from('exam_students').insert(toAdd.map((s) => ({ exam_id: id, student_id: s })));
        if (error) throw error;
      }

      if (isNew) navigate(`/admin/exams/${id}`, { replace: true });
      setNotice('Examination saved.');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="max-w-6xl">
      <PageHeader
        title={isNew ? 'New examination' : form.title || 'Edit examination'}
        subtitle={
          <Link to="/admin/exams" className="text-navy-600 hover:underline">
            ← All examinations
          </Link>
        }
        actions={
          <>
            {!isNew && (
              <Button variant="secondary" onClick={() => navigate(`/admin/monitoring?exam=${examId}`)}>
                Live monitoring
              </Button>
            )}
            <Button onClick={save} loading={saving}>
              Save examination
            </Button>
          </>
        }
      />
      {attemptCount > 0 && (
        <Alert kind="warning" className="mb-4">
          {attemptCount} student(s) have already started. Their questions, marks, duration and end time were fixed when they
          started; changes here only affect students who have not started yet.
        </Alert>
      )}
      {error && <Alert className="mb-4">{error}</Alert>}
      {notice && <Alert kind="success" className="mb-4">{notice}</Alert>}

      <Card className="grid gap-4 p-5 md:grid-cols-2">
        <Field label="Examination title">
          <Input value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="e.g. OOP Lab Final" />
        </Field>
        <Field label="Course" hint="PF, OOP, Data Structures, …">
          <Input value={form.course} onChange={(e) => set('course', e.target.value)} list="course-list" />
          <datalist id="course-list">
            <option value="Programming Fundamentals (PF)" />
            <option value="Object-Oriented Programming (OOP)" />
            <option value="Data Structures" />
          </datalist>
        </Field>
        <Field label="Description / instructions for students" className="md:col-span-2">
          <Textarea rows={3} value={form.description} onChange={(e) => set('description', e.target.value)} />
        </Field>
        <Field label="Programming language">
          <Select value={form.language} onChange={(e) => set('language', e.target.value as Language)} disabled={attemptCount > 0}>
            <option value="c">C</option>
            <option value="cpp">C++</option>
            <option value="python">Python</option>
          </Select>
        </Field>
        <Field label="Duration (minutes)" hint="Each student's timer starts when they press Start; it never runs past the end time.">
          <Input type="number" min={1} max={600} value={form.duration_minutes} onChange={(e) => set('duration_minutes', Number(e.target.value))} />
        </Field>
        <Field label="Start date and time" hint="Students can start from this time.">
          <Input type="datetime-local" value={toLocalInput(form.start_at)} onChange={(e) => e.target.value && set('start_at', fromLocalInput(e.target.value))} />
        </Field>
        <Field label="End date and time" hint="No attempt can start or continue after this time.">
          <Input type="datetime-local" value={toLocalInput(form.end_at)} onChange={(e) => e.target.value && set('end_at', fromLocalInput(e.target.value))} />
        </Field>
        <Field label="Status">
          <Select value={form.status} onChange={(e) => set('status', e.target.value as ExamStatus)}>
            {Object.entries(EXAM_STATUS_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Lifelines per student" hint="1 = lock on every exit. Leaving fullscreen or switching tab/app uses one; with none left the student's exam is locked until you unlock it in Live Monitoring (the timer keeps running).">
          <Input type="number" min={1} max={100} value={form.warning_threshold} onChange={(e) => set('warning_threshold', Number(e.target.value))} />
          <label className="mt-2 flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={!!form.lock_every_exit} onChange={(e) => set('lock_every_exit', e.target.checked)} className="accent-navy-700" />
            Lock on every exit (each exit still uses a lifeline; only you can let the student back in)
          </label>
        </Field>
        <Field label="Waiting room" hint="Students wait on the start page until you admit them in Live Monitoring. A student who already started (e.g. after their computer shut down) can resume without waiting.">
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={form.require_admission} onChange={(e) => set('require_admission', e.target.checked)} className="accent-navy-700" />
            Students must be admitted before they can start
          </label>
        </Field>
      </Card>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        {/* Questions */}
        <Card className="flex flex-col">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Selected questions ({picked.length})</h2>
            <span className="text-sm text-slate-600">
              Total marks: <b>{fmtMarks(total)}</b>
            </span>
          </div>
          <div className="divide-y divide-slate-100">
            {picked.length === 0 && <p className="px-4 py-6 text-center text-sm text-slate-500">Add questions from the bank below.</p>}
            {picked.map((p, i) => {
              const q = bankById.get(p.question_id);
              return (
                <div key={p.question_id} className="flex items-center gap-2 px-4 py-2">
                  <span className="w-6 text-xs text-slate-400">Q{i + 1}</span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-slate-800">{q?.title ?? 'Unknown question'}</div>
                    <div className="text-xs text-slate-500">
                      {q?.topic}
                      {q && q.language !== form.language && <span className="ml-2 text-red-600">Wrong language</span>}
                    </div>
                  </div>
                  <Input
                    type="number"
                    min={0}
                    step="0.5"
                    className="w-20 shrink-0"
                    value={p.marks}
                    title="Marks for this question in this examination"
                    onChange={(e) => setPicked(picked.map((x, j) => (j === i ? { ...x, marks: Number(e.target.value) } : x)))}
                  />
                  <Button size="sm" variant="ghost" onClick={() => move(i, -1)} title="Move up">
                    ↑
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => move(i, 1)} title="Move down">
                    ↓
                  </Button>
                  <Button size="sm" variant="ghost" className="text-red-600" onClick={() => setPicked(picked.filter((_, j) => j !== i))}>
                    Remove
                  </Button>
                </div>
              );
            })}
          </div>
          <div className="border-t border-slate-200 bg-slate-50 px-4 py-3">
            <div className="mb-2 flex items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Question bank — {LANGUAGE_LABEL[form.language]}
              </span>
              <Input className="ml-auto max-w-56 py-1" placeholder="Search title or topic" value={qSearch} onChange={(e) => setQSearch(e.target.value)} />
            </div>
            <div className="max-h-64 divide-y divide-slate-100 overflow-y-auto rounded border border-slate-200 bg-white">
              {available.length === 0 && (
                <p className="px-3 py-4 text-center text-xs text-slate-500">
                  No more {LANGUAGE_LABEL[form.language]} questions.{' '}
                  <Link className="text-navy-600 underline" to="/admin/questions/new">
                    Create one
                  </Link>
                </p>
              )}
              {available.map((q) => (
                <div key={q.id} className="flex items-center gap-2 px-3 py-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-slate-800">{q.title}</div>
                    <div className="text-xs text-slate-500">
                      {q.topic || 'No topic'} · {fmtMarks(q.max_marks)} marks
                    </div>
                  </div>
                  <Button size="sm" variant="secondary" onClick={() => setPicked([...picked, { question_id: q.id, marks: Number(q.max_marks) }])}>
                    Add
                  </Button>
                </div>
              ))}
            </div>
          </div>
        </Card>

        {/* Students */}
        <Card className="flex flex-col">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Assigned students ({assigned.size})</h2>
            <div className="flex gap-1">
              <Button size="sm" variant="ghost" onClick={() => setAllFiltered(true)}>
                Select all shown
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setAllFiltered(false)}>
                Clear shown
              </Button>
            </div>
          </div>
          <div className="px-4 py-2">
            <Input placeholder="Search Student ID or name (e.g. CS-0)" value={sSearch} onChange={(e) => setSSearch(e.target.value)} />
          </div>
          <div className="max-h-[28rem] flex-1 divide-y divide-slate-100 overflow-y-auto">
            {filteredStudents.length === 0 && (
              <p className="px-4 py-6 text-center text-sm text-slate-500">
                No students.{' '}
                <Link className="text-navy-600 underline" to="/admin/students">
                  Add students
                </Link>
              </p>
            )}
            {filteredStudents.map((s) => (
              <label key={s.id} className={cx('flex cursor-pointer items-center gap-3 px-4 py-1.5 hover:bg-slate-50', !s.is_active && 'opacity-50')}>
                <input type="checkbox" checked={assigned.has(s.id)} onChange={() => toggleStudent(s.id)} className="h-4 w-4 accent-navy-700" />
                <span className="w-28 font-mono text-sm text-slate-800">{s.student_no}</span>
                <span className="flex-1 truncate text-sm text-slate-700">{s.full_name}</span>
                {!s.is_active && <Badge>Inactive</Badge>}
              </label>
            ))}
          </div>
        </Card>
      </div>

      {!isNew && examId && <ExamResourcesEditor examId={examId} />}

      <div className="mt-6 flex justify-end">
        <Button onClick={save} loading={saving}>
          Save examination
        </Button>
      </div>
    </div>
  );
}

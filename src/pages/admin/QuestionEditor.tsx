import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { callFunction, errorMessage, supabase } from '../../lib/supabase';
import type { Language, Question, RunResult, TestCase } from '../../lib/types';
import { Alert, Button, Card, Field, Input, Loading, PageHeader, Select, Textarea } from '../../components/ui';
import CodeEditor from '../../components/CodeEditor';
import OutputPanel from '../../components/OutputPanel';

type Form = Omit<Question, 'id' | 'created_at' | 'updated_at'>;

const STARTER: Record<Language, string> = {
  c: '#include <stdio.h>\n\nint main(void)\n{\n\n    return 0;\n}\n',
  cpp: '#include <iostream>\nusing namespace std;\n\nint main()\n{\n\n    return 0;\n}\n',
  python: '# Read the input with input() and print the answer with print().\n\n',
};

const EMPTY: Form = {
  title: '',
  topic: '',
  description: '',
  instructions: '',
  language: 'c',
  starter_code: STARTER.c,
  max_marks: 10,
  time_limit_seconds: 2,
  memory_limit_kb: 131072,
  sample_input: '',
  sample_output: '',
  allow_run: true,
};

export default function QuestionEditor() {
  const { questionId } = useParams();
  const isNew = questionId === 'new';
  const navigate = useNavigate();
  const [form, setForm] = useState<Form | null>(isNew ? EMPTY : null);
  const [tests, setTests] = useState<TestCase[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // Test-run panel (uses the admin path of the compile function; nothing is stored)
  const [trialCode, setTrialCode] = useState('');
  const [trialStdin, setTrialStdin] = useState('');
  const [trialResult, setTrialResult] = useState<RunResult | null>(null);
  const [trialBusy, setTrialBusy] = useState(false);
  const [trialError, setTrialError] = useState('');

  useEffect(() => {
    if (isNew) {
      setForm(EMPTY);
      setTests([]);
      return;
    }
    (async () => {
      const [q, t] = await Promise.all([
        supabase.from('questions').select('*').eq('id', questionId).single(),
        supabase.from('question_test_cases').select('*').eq('question_id', questionId).order('position'),
      ]);
      if (q.error) return setError(errorMessage(q.error));
      const { id: _i, created_at: _c, updated_at: _u, ...rest } = q.data as Question;
      setForm(rest);
      setTests((t.data as TestCase[]) ?? []);
    })();
  }, [questionId, isNew]);

  const [trialReady, setTrialReady] = useState(false);
  useEffect(() => {
    if (form && !trialReady) {
      setTrialReady(true);
      setTrialCode(form.starter_code);
      setTrialStdin(form.sample_input);
    }
  }, [form, trialReady]);

  if (!form) return error ? <Alert>{error}</Alert> : <Loading />;
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm({ ...form, [k]: v });

  async function save() {
    if (!form) return;
    setError('');
    setNotice('');
    if (!form.title.trim()) return setError('Title is required.');
    setSaving(true);
    try {
      let id = questionId!;
      if (isNew) {
        const { data, error } = await supabase.from('questions').insert(form).select('id').single();
        if (error) throw error;
        id = data.id;
      } else {
        const { error } = await supabase.from('questions').update(form).eq('id', id);
        if (error) throw error;
      }
      const { error: de } = await supabase.from('question_test_cases').delete().eq('question_id', id);
      if (de) throw de;
      const valid = tests.filter((t) => t.input.trim() || t.expected_output.trim());
      if (valid.length) {
        const { error: ie } = await supabase.from('question_test_cases').insert(
          valid.map((t, i) => ({ question_id: id, position: i, input: t.input, expected_output: t.expected_output, weight: t.weight || 1 })),
        );
        if (ie) throw ie;
      }
      setNotice('Question saved.');
      if (isNew) navigate(`/admin/questions/${id}`, { replace: true });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  async function runTrial() {
    if (!form) return;
    setTrialBusy(true);
    setTrialError('');
    try {
      setTrialResult(
        await callFunction<RunResult>('compile', {
          language: form.language,
          source_code: trialCode,
          stdin: trialStdin,
          time_limit_seconds: form.time_limit_seconds,
          memory_limit_kb: form.memory_limit_kb,
        }),
      );
    } catch (e) {
      setTrialError(errorMessage(e));
    } finally {
      setTrialBusy(false);
    }
  }

  return (
    <div className="max-w-6xl">
      <PageHeader
        title={isNew ? 'New question' : 'Edit question'}
        subtitle={
          <Link to="/admin/questions" className="text-navy-600 hover:underline">
            ← Question Bank
          </Link>
        }
        actions={
          <Button onClick={save} loading={saving}>
            Save question
          </Button>
        }
      />
      {!isNew && (
        <Alert kind="info" className="mb-4">
          Editing a question does not change attempts that students have already started (they keep the version they started with).
        </Alert>
      )}
      {error && <Alert className="mb-4">{error}</Alert>}
      {notice && <Alert kind="success" className="mb-4">{notice}</Alert>}

      <Card className="grid gap-4 p-5 md:grid-cols-4">
        <Field label="Question title" className="md:col-span-2">
          <Input value={form.title} onChange={(e) => set('title', e.target.value)} />
        </Field>
        <Field label="Topic" hint="e.g. Loops, Arrays, Inheritance">
          <Input value={form.topic} onChange={(e) => set('topic', e.target.value)} />
        </Field>
        <Field label="Language">
          <Select
            value={form.language}
            onChange={(e) => {
              const l = e.target.value as Language;
              const keepStarter = form.starter_code.trim() && form.starter_code !== STARTER[form.language];
              setForm({ ...form, language: l, starter_code: keepStarter ? form.starter_code : STARTER[l] });
            }}
          >
            <option value="c">C</option>
            <option value="cpp">C++</option>
            <option value="python">Python</option>
          </Select>
        </Field>
        <Field label="Question description" className="md:col-span-4">
          <Textarea rows={6} value={form.description} onChange={(e) => set('description', e.target.value)} />
        </Field>
        <Field label="Instructions" className="md:col-span-4" hint="e.g. required concepts (inheritance, encapsulation), input/output format.">
          <Textarea rows={3} value={form.instructions} onChange={(e) => set('instructions', e.target.value)} />
        </Field>
        <Field label="Maximum marks">
          <Input type="number" min={0} step="0.5" value={form.max_marks} onChange={(e) => set('max_marks', Number(e.target.value))} />
        </Field>
        <Field label="Time limit (seconds)" hint="CPU time per run, 0.5–15">
          <Input type="number" min={0.5} max={15} step="0.5" value={form.time_limit_seconds} onChange={(e) => set('time_limit_seconds', Number(e.target.value))} />
        </Field>
        <Field label="Memory limit (MB)" hint="16–500">
          <Input
            type="number"
            min={16}
            max={500}
            value={Math.round(form.memory_limit_kb / 1024)}
            onChange={(e) => set('memory_limit_kb', Math.round(Number(e.target.value) * 1024))}
          />
        </Field>
        <label className="flex items-start gap-2 self-end pb-2 text-sm text-slate-700">
          <input
            type="checkbox"
            className="mt-0.5 accent-navy-700"
            checked={form.allow_run !== false}
            onChange={(e) => set('allow_run', e.target.checked)}
          />
          <span>
            Students may run code
            <span className="block text-xs text-slate-500">Turn off for written answers (predict the output, fix the code, MCQs).</span>
          </span>
        </label>
        <Field label="Sample input (shown to students, optional)" className="md:col-span-2">
          <Textarea rows={3} className="font-mono" value={form.sample_input} onChange={(e) => set('sample_input', e.target.value)} />
        </Field>
        <Field label="Sample expected output (shown to students, optional)" className="md:col-span-2">
          <Textarea rows={3} className="font-mono" value={form.sample_output} onChange={(e) => set('sample_output', e.target.value)} />
        </Field>
        <div className="md:col-span-4">
          <span className="mb-1 block text-sm font-medium text-slate-700">Starter code (optional, shown in the student's editor)</span>
          <div className="h-56 overflow-hidden rounded-md border border-slate-300">
            <CodeEditor value={form.starter_code} language={form.language} path={`starter-${questionId}`} onChange={(v) => set('starter_code', v)} />
          </div>
        </div>
      </Card>

      <Card className="mt-6 p-5">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Hidden test cases (optional)</h2>
            <p className="text-xs text-slate-500">
              Never shown to students. Used by “Run hidden tests” on the Results page to suggest an automatic score; the
              instructor’s manual marks always take priority.
            </p>
          </div>
          <Button size="sm" variant="secondary" onClick={() => setTests([...tests, { position: tests.length, input: '', expected_output: '', weight: 1 }])}>
            + Add test case
          </Button>
        </div>
        {tests.length === 0 && <p className="text-sm text-slate-500">No hidden test cases.</p>}
        <div className="space-y-3">
          {tests.map((t, i) => (
            <div key={i} className="grid gap-3 rounded-md border border-slate-200 p-3 md:grid-cols-[1fr_1fr_6rem_auto]">
              <Field label={`Test ${i + 1} — input`}>
                <Textarea rows={3} className="font-mono" value={t.input} onChange={(e) => setTests(tests.map((x, j) => (j === i ? { ...x, input: e.target.value } : x)))} />
              </Field>
              <Field label="Expected output">
                <Textarea
                  rows={3}
                  className="font-mono"
                  value={t.expected_output}
                  onChange={(e) => setTests(tests.map((x, j) => (j === i ? { ...x, expected_output: e.target.value } : x)))}
                />
              </Field>
              <Field label="Weight">
                <Input type="number" min={0.5} step="0.5" value={t.weight} onChange={(e) => setTests(tests.map((x, j) => (j === i ? { ...x, weight: Number(e.target.value) } : x)))} />
              </Field>
              <div className="flex items-end">
                <Button size="sm" variant="ghost" className="text-red-600" onClick={() => setTests(tests.filter((_, j) => j !== i))}>
                  Remove
                </Button>
              </div>
            </div>
          ))}
        </div>
        <p className="mt-2 text-xs text-slate-500">Output comparison ignores trailing spaces and trailing blank lines.</p>
      </Card>

      <Card className="mt-6 p-5">
        <h2 className="text-sm font-semibold text-slate-900">Try it (test run)</h2>
        <p className="mb-3 text-xs text-slate-500">
          Write a reference solution here to check the question, limits and test data. This code is not saved.
        </p>
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="h-72 overflow-hidden rounded-md border border-slate-300">
            <CodeEditor value={trialCode} language={form.language} path={`trial-${questionId}`} onChange={setTrialCode} onRunShortcut={runTrial} />
          </div>
          <div className="flex flex-col gap-2">
            <Field label="Input (stdin)">
              <Textarea rows={3} className="font-mono" value={trialStdin} onChange={(e) => setTrialStdin(e.target.value)} />
            </Field>
            <div className="flex gap-2">
              <Button size="sm" onClick={runTrial} loading={trialBusy}>
                Compile & Run
              </Button>
              {tests.map((t, i) => (
                <Button key={i} size="sm" variant="ghost" onClick={() => setTrialStdin(t.input)}>
                  Use test {i + 1} input
                </Button>
              ))}
            </div>
            {trialError && <Alert>{trialError}</Alert>}
            <div className="h-48 overflow-hidden rounded-md">
              <OutputPanel result={trialResult} running={trialBusy} language={form.language} />
            </div>
          </div>
        </div>
      </Card>

      <div className="mt-6 flex justify-end">
        <Button onClick={save} loading={saving}>
          Save question
        </Button>
      </div>
    </div>
  );
}

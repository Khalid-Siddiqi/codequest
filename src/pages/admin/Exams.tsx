import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { errorMessage, supabase } from '../../lib/supabase';
import type { Exam, ExamStatus } from '../../lib/types';
import { EXAM_STATUS_LABEL, LANGUAGE_LABEL, fmtDateTime } from '../../lib/utils';
import { Alert, Badge, Button, Card, Empty, Loading, PageHeader, Select, Td, Th } from '../../components/ui';

export const statusColor = (s: ExamStatus) =>
  (({ draft: 'gray', published: 'blue', active: 'green', completed: 'navy' }) as const)[s];

type Row = Exam & { exam_questions: { count: number }[]; exam_students: { count: number }[]; exam_attempts: { count: number }[] };

export default function Exams() {
  const navigate = useNavigate();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'' | ExamStatus>('');
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    let q = supabase
      .from('exams')
      .select('*, exam_questions(count), exam_students(count), exam_attempts(count)')
      .order('start_at', { ascending: false });
    if (filter) q = q.eq('status', filter);
    const { data, error } = await q;
    if (error) setError(errorMessage(error));
    setRows((data as Row[]) ?? []);
  }, [filter]);

  useEffect(() => {
    load();
  }, [load]);

  async function setStatus(e: Exam, status: ExamStatus) {
    setBusy(e.id);
    const { error } = await supabase.from('exams').update({ status }).eq('id', e.id);
    setBusy('');
    if (error) setError(errorMessage(error));
    else load();
  }

  async function duplicate(e: Exam) {
    setBusy(e.id);
    setError('');
    try {
      const { data: copy, error: e1 } = await supabase
        .from('exams')
        .insert({
          title: `${e.title} (copy)`,
          course: e.course,
          description: e.description,
          language: e.language,
          duration_minutes: e.duration_minutes,
          start_at: e.start_at,
          end_at: e.end_at,
          warning_threshold: e.warning_threshold,
          lock_every_exit: e.lock_every_exit ?? false,
          status: 'draft',
        })
        .select()
        .single();
      if (e1) throw e1;
      const { data: qs } = await supabase.from('exam_questions').select('question_id, position, marks').eq('exam_id', e.id);
      if (qs?.length) {
        const { error: e2 } = await supabase.from('exam_questions').insert(qs.map((q) => ({ ...q, exam_id: copy.id })));
        if (e2) throw e2;
      }
      navigate(`/admin/exams/${copy.id}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy('');
    }
  }

  async function remove(e: Row) {
    if (!window.confirm(`Delete "${e.title}"? This cannot be undone.`)) return;
    setBusy(e.id);
    const { error } = await supabase.from('exams').delete().eq('id', e.id);
    setBusy('');
    if (error) setError(errorMessage(error));
    else load();
  }

  return (
    <div>
      <PageHeader
        title="Examinations"
        subtitle="Create an examination, choose questions from the bank, assign students, then publish it."
        actions={
          <>
            <Select value={filter} onChange={(e) => setFilter(e.target.value as ExamStatus | '')} className="w-40">
              <option value="">All statuses</option>
              {Object.entries(EXAM_STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
            <Button onClick={() => navigate('/admin/exams/new')}>+ New examination</Button>
          </>
        }
      />
      {error && <Alert className="mb-4">{error}</Alert>}
      <Card>
        {!rows ? (
          <Loading />
        ) : rows.length === 0 ? (
          <Empty>No examinations yet.</Empty>
        ) : (
          <table className="w-full">
            <thead className="bg-slate-50">
              <tr>
                <Th>Examination</Th>
                <Th>Language</Th>
                <Th>Window</Th>
                <Th>Duration</Th>
                <Th>Questions</Th>
                <Th>Students</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((e) => {
                const attempts = e.exam_attempts[0]?.count ?? 0;
                return (
                  <tr key={e.id} className="align-top">
                    <Td>
                      <Link to={`/admin/exams/${e.id}`} className="font-medium text-slate-900 hover:text-navy-600 hover:underline">
                        {e.title}
                      </Link>
                      <div className="text-xs text-slate-500">{e.course}</div>
                    </Td>
                    <Td>{LANGUAGE_LABEL[e.language]}</Td>
                    <Td className="whitespace-nowrap text-xs">
                      {fmtDateTime(e.start_at)}
                      <br />→ {fmtDateTime(e.end_at)}
                    </Td>
                    <Td>{e.duration_minutes} min</Td>
                    <Td>{e.exam_questions[0]?.count ?? 0}</Td>
                    <Td>
                      {e.exam_students[0]?.count ?? 0}
                      {attempts > 0 && <div className="text-xs text-slate-500">{attempts} started</div>}
                    </Td>
                    <Td>
                      <Badge color={statusColor(e.status)}>{EXAM_STATUS_LABEL[e.status]}</Badge>
                    </Td>
                    <Td className="text-right">
                      <div className="flex flex-wrap justify-end gap-1">
                        {e.status === 'draft' && (
                          <Button size="sm" variant="success" loading={busy === e.id} onClick={() => setStatus(e, 'published')}>
                            Publish
                          </Button>
                        )}
                        {(e.status === 'published' || e.status === 'active') && (
                          <>
                            <Button size="sm" variant="secondary" onClick={() => navigate(`/admin/monitoring?exam=${e.id}`)}>
                              Monitor
                            </Button>
                            <Button size="sm" variant="secondary" loading={busy === e.id} onClick={() => setStatus(e, 'completed')}>
                              Complete
                            </Button>
                          </>
                        )}
                        <Button size="sm" variant="secondary" onClick={() => navigate(`/admin/results?exam=${e.id}`)}>
                          Results
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => navigate(`/admin/exams/${e.id}`)}>
                          Edit
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => duplicate(e)} title="Copy settings and questions into a new draft">
                          Duplicate
                        </Button>
                        {attempts === 0 && (
                          <Button size="sm" variant="ghost" className="text-red-600" onClick={() => remove(e)}>
                            Delete
                          </Button>
                        )}
                      </div>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
      <p className="mt-3 text-xs text-slate-500">
        Draft: hidden from students · Published: visible, can be started inside its time window · Active: at least one student has
        started · Completed: no new attempts can be started.
      </p>
    </div>
  );
}

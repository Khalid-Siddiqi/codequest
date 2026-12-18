import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { errorMessage, supabase } from '../../lib/supabase';
import type { Language, Question } from '../../lib/types';
import { LANGUAGE_LABEL, fmtDateTime, fmtMarks } from '../../lib/utils';
import { Alert, Badge, Button, Card, Empty, Input, Loading, PageHeader, Select, Td, Th } from '../../components/ui';

type Row = Question & { question_test_cases: { count: number }[]; exam_questions: { count: number }[] };

export default function QuestionBank() {
  const navigate = useNavigate();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [search, setSearch] = useState('');
  const [lang, setLang] = useState<'' | Language>('');
  const [topic, setTopic] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from('questions')
      .select('*, question_test_cases(count), exam_questions(count)')
      .order('updated_at', { ascending: false });
    if (error) setError(errorMessage(error));
    setRows((data as Row[]) ?? []);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const topics = useMemo(() => [...new Set((rows ?? []).map((r) => r.topic).filter(Boolean))].sort(), [rows]);

  const shown = useMemo(() => {
    const s = search.trim().toLowerCase();
    return (rows ?? []).filter(
      (q) =>
        (!lang || q.language === lang) &&
        (!topic || q.topic === topic) &&
        (!s || q.title.toLowerCase().includes(s) || q.description.toLowerCase().includes(s) || q.topic.toLowerCase().includes(s)),
    );
  }, [rows, search, lang, topic]);

  async function remove(q: Row) {
    if (!window.confirm(`Delete question "${q.title}" and its hidden test cases?`)) return;
    const { error } = await supabase.from('questions').delete().eq('id', q.id);
    if (error) setError(errorMessage(error));
    else load();
  }

  async function duplicate(q: Row) {
    const { id: _i, created_at: _c, updated_at: _u, question_test_cases: _t, exam_questions: _e, ...rest } = q;
    const { data, error } = await supabase.from('questions').insert({ ...rest, title: `${q.title} (copy)` }).select('id').single();
    if (error) return setError(errorMessage(error));
    const { data: tests } = await supabase.from('question_test_cases').select('position, input, expected_output, weight').eq('question_id', q.id);
    if (tests?.length) await supabase.from('question_test_cases').insert(tests.map((t) => ({ ...t, question_id: data.id })));
    navigate(`/admin/questions/${data.id}`);
  }

  return (
    <div>
      <PageHeader
        title="Question Bank"
        subtitle="Write a question once and reuse it in any number of examinations."
        actions={<Button onClick={() => navigate('/admin/questions/new')}>+ New question</Button>}
      />
      {error && <Alert className="mb-4">{error}</Alert>}
      <div className="mb-4 flex flex-wrap gap-2">
        <Input className="max-w-xs" placeholder="Search questions…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <Select className="w-36" value={lang} onChange={(e) => setLang(e.target.value as Language | '')}>
          <option value="">All languages</option>
          <option value="c">C</option>
          <option value="cpp">C++</option>
          <option value="python">Python</option>
        </Select>
        <Select className="w-48" value={topic} onChange={(e) => setTopic(e.target.value)}>
          <option value="">All topics</option>
          {topics.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </Select>
      </div>
      <Card>
        {!rows ? (
          <Loading />
        ) : shown.length === 0 ? (
          <Empty>{rows.length ? 'No questions match the filters.' : 'The question bank is empty. Create your first question.'}</Empty>
        ) : (
          <table className="w-full">
            <thead className="bg-slate-50">
              <tr>
                <Th>Title</Th>
                <Th>Topic</Th>
                <Th>Language</Th>
                <Th>Marks</Th>
                <Th>Hidden tests</Th>
                <Th>Used in</Th>
                <Th>Updated</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {shown.map((q) => {
                const used = q.exam_questions[0]?.count ?? 0;
                return (
                  <tr key={q.id}>
                    <Td>
                      <Link to={`/admin/questions/${q.id}`} className="font-medium text-slate-900 hover:text-navy-600 hover:underline">
                        {q.title}
                      </Link>
                    </Td>
                    <Td>{q.topic || <span className="text-slate-400">—</span>}</Td>
                    <Td>
                      <Badge color={q.language === 'c' ? 'blue' : q.language === 'cpp' ? 'navy' : 'green'}>{LANGUAGE_LABEL[q.language]}</Badge>
                    </Td>
                    <Td>{fmtMarks(q.max_marks)}</Td>
                    <Td>{q.question_test_cases[0]?.count ?? 0}</Td>
                    <Td>{used ? `${used} exam${used > 1 ? 's' : ''}` : '—'}</Td>
                    <Td className="whitespace-nowrap text-xs">{fmtDateTime(q.updated_at)}</Td>
                    <Td className="text-right whitespace-nowrap">
                      <Button size="sm" variant="ghost" onClick={() => navigate(`/admin/questions/${q.id}`)}>
                        Edit
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => duplicate(q)}>
                        Duplicate
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-red-600"
                        disabled={used > 0}
                        title={used ? 'Used by an examination — remove it from the examination first' : ''}
                        onClick={() => remove(q)}
                      >
                        Delete
                      </Button>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}

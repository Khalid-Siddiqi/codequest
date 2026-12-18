import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { errorMessage, supabase } from '../../lib/supabase';
import type { Exam } from '../../lib/types';
import { LANGUAGE_LABEL, fmtDateTime, fmtMarks, serverNow, syncServerClock } from '../../lib/utils';
import { Alert, Badge, Button, Card, Empty, Loading } from '../../components/ui';
import { Logo } from '../../components/Logo';

type Row = Exam & { exam_questions: { marks: number }[] };
interface AttemptLite {
  exam_id: string;
  status: 'in_progress' | 'submitted';
  ends_at: string;
  submitted_at: string | null;
}

export default function StudentHome() {
  const { profile, signOut } = useAuth();
  const navigate = useNavigate();
  const [exams, setExams] = useState<Row[] | null>(null);
  const [attempts, setAttempts] = useState<Record<string, AttemptLite>>({});
  const [error, setError] = useState('');
  const [, tick] = useState(0);

  useEffect(() => {
    syncServerClock();
    const load = async () => {
      const [ex, at] = await Promise.all([
        supabase.from('exams').select('*, exam_questions(marks)').order('start_at'),
        supabase.from('exam_attempts').select('exam_id, status, ends_at, submitted_at'),
      ]);
      if (ex.error) setError(errorMessage(ex.error));
      setExams((ex.data as Row[]) ?? []);
      setAttempts(Object.fromEntries(((at.data as AttemptLite[]) ?? []).map((a) => [a.exam_id, a])));
    };
    load();
    const t1 = setInterval(load, 30_000); // picks up newly published exams
    const t2 = setInterval(() => tick((n) => n + 1), 1000);
    return () => {
      clearInterval(t1);
      clearInterval(t2);
    };
  }, []);

  const now = serverNow();

  return (
    <div className="min-h-full bg-slate-100">
      <header className="border-b-2 border-brand-600 bg-navy-900 text-white">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-4 px-6 py-4">
          <Logo caption="Programming assessments" />
          <div className="flex items-center gap-4">
            <div className="text-right">
              <div className="font-semibold">{profile?.full_name}</div>
              <div className="font-mono text-xs text-brand-300">{profile?.student_no}</div>
            </div>
            <Button variant="dark" onClick={signOut}>
              Sign out
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-6 py-8">
        <h1 className="mb-4 text-lg font-semibold text-slate-900">My examinations</h1>
        {error && <Alert className="mb-4">{error}</Alert>}
        {!exams ? (
          <Loading />
        ) : exams.length === 0 ? (
          <Card>
            <Empty>No examinations are assigned to you right now.</Empty>
          </Card>
        ) : (
          <div className="space-y-3">
            {exams.map((e) => {
              const a = attempts[e.id];
              const start = new Date(e.start_at).getTime();
              const end = new Date(e.end_at).getTime();
              const total = e.exam_questions.reduce((s, q) => s + Number(q.marks), 0);
              let state: { label: string; color: 'gray' | 'green' | 'blue' | 'navy' | 'amber'; action?: string } = { label: 'Closed', color: 'gray' };
              if (a?.status === 'submitted') state = { label: 'Submitted', color: 'navy' };
              else if (a && now < new Date(a.ends_at).getTime()) state = { label: 'In progress', color: 'green', action: 'Resume examination' };
              else if (a) state = { label: 'Time over', color: 'amber', action: 'Open' };
              else if (e.status === 'completed') state = { label: 'Closed', color: 'gray' };
              else if (now < start) state = { label: `Opens ${fmtDateTime(e.start_at)}`, color: 'blue', action: 'View' };
              else if (now < end) state = { label: 'Open now', color: 'green', action: 'Open examination' };

              return (
                <Card key={e.id} className="flex flex-wrap items-center gap-4 p-5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <h2 className="font-semibold text-slate-900">{e.title}</h2>
                      <Badge color={state.color}>{state.label}</Badge>
                    </div>
                    <div className="mt-1 text-sm text-slate-600">
                      {e.course} · {LANGUAGE_LABEL[e.language]} · {e.duration_minutes} minutes · {e.exam_questions.length} question(s),{' '}
                      {fmtMarks(total)} marks
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500">
                      Window: {fmtDateTime(e.start_at)} – {fmtDateTime(e.end_at)}
                      {a?.submitted_at && ` · Submitted ${fmtDateTime(a.submitted_at)}`}
                    </div>
                  </div>
                  {state.action && <Button onClick={() => navigate(`/student/exam/${e.id}`)}>{state.action}</Button>}
                </Card>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { errorMessage, supabase } from '../../lib/supabase';
import type { Exam } from '../../lib/types';
import { EXAM_STATUS_LABEL, LANGUAGE_LABEL, fmtDateTime } from '../../lib/utils';
import { Alert, Badge, Card, Empty, Loading, PageHeader, Stat, Td, Th } from '../../components/ui';
import { statusColor } from './Exams';

interface Counts {
  students: number;
  exams: number;
  active_exams: number;
  online_students: number;
  submissions: number;
}

export default function Overview() {
  const [counts, setCounts] = useState<Counts | null>(null);
  const [exams, setExams] = useState<Exam[]>([]);
  const [uses, setUses] = useState<number | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const load = async () => {
      const [c, e, done] = await Promise.all([
        supabase.rpc('admin_overview'),
        supabase.from('exams').select('*').neq('status', 'completed').order('start_at').limit(10),
        // Permanent tally: one row per submitted exam, never lowered by deletions.
        supabase.from('exam_use_log').select('attempt_id', { count: 'exact', head: true }),
      ]);
      if (c.error) setError(errorMessage(c.error));
      else setCounts(c.data as Counts);
      setExams((e.data as Exam[]) ?? []);
      if (!done.error) setUses(done.count ?? 0);
    };
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, []);

  return (
    <div>
      <PageHeader title="Overview" subtitle="Live summary of the examination platform." />
      {error && <Alert className="mb-4">{error}</Alert>}
      {!counts && !error ? (
        <Loading />
      ) : (
        counts && (
          <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
            <Stat label="Registered students" value={counts.students} />
            <Stat label="Examinations" value={counts.exams} />
            <Stat label="Active examinations" value={counts.active_exams} tone={counts.active_exams ? 'green' : undefined} />
            <Stat label="Students online now" value={counts.online_students} tone={counts.online_students ? 'green' : undefined} />
            <Stat label="Exams completed (all time)" value={uses ?? counts.submissions} />
          </div>
        )
      )}

      <Card className="mt-6">
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">Upcoming and current examinations</h2>
          <Link to="/admin/exams/new" className="text-sm font-medium text-navy-600 hover:underline">
            + New examination
          </Link>
        </div>
        {exams.length === 0 ? (
          <Empty>No upcoming examinations.</Empty>
        ) : (
          <table className="w-full">
            <thead className="bg-slate-50">
              <tr>
                <Th>Title</Th>
                <Th>Course</Th>
                <Th>Language</Th>
                <Th>Starts</Th>
                <Th>Status</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {exams.map((e) => (
                <tr key={e.id}>
                  <Td className="font-medium text-slate-900">{e.title}</Td>
                  <Td>{e.course}</Td>
                  <Td>{LANGUAGE_LABEL[e.language]}</Td>
                  <Td>{fmtDateTime(e.start_at)}</Td>
                  <Td>
                    <Badge color={statusColor(e.status)}>{EXAM_STATUS_LABEL[e.status]}</Badge>
                  </Td>
                  <Td className="text-right">
                    <Link className="text-navy-600 hover:underline" to={`/admin/monitoring?exam=${e.id}`}>
                      Monitor
                    </Link>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}

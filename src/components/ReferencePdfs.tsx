import { useEffect, useRef, useState } from 'react';
import { errorMessage, supabase } from '../lib/supabase';
import { cx } from '../lib/utils';
import { Spinner } from './ui';

// Reference PDFs of an exam: private Storage bucket "exam-resources", files under
// "<exam id>/". Students can read them only while their attempt is in progress.
export const RESOURCE_BUCKET = 'exam-resources';

export interface ResourceFile {
  name: string;
  path: string;
  size: number;
}

export async function listResources(examId: string): Promise<ResourceFile[]> {
  const { data, error } = await supabase.storage
    .from(RESOURCE_BUCKET)
    .list(examId, { limit: 200, sortBy: { column: 'name', order: 'asc' } });
  if (error) throw error;
  return (data ?? [])
    .filter((f) => f.name.toLowerCase().endsWith('.pdf'))
    .map((f) => ({ name: f.name, path: `${examId}/${f.name}`, size: Number(f.metadata?.size ?? 0) }));
}

/** "03_Inheritance_notes.pdf" -> "03 Inheritance notes" */
// "00_Question_Paper.pdf" -> "Question Paper": a leading number only sets the order; "Cpp" reads as C++.
export const pdfLabel = (name: string) =>
  name.replace(/\.pdf$/i, '').replace(/^\d+_/, '').replace(/[_]+/g, ' ').replace(/\bCpp\b/g, 'C++');

/** The exam's PDFs while `enabled`; retried quietly, since they are optional. */
export function useExamResources(examId: string | undefined, enabled: boolean) {
  const [files, setFiles] = useState<ResourceFile[]>([]);
  useEffect(() => {
    if (!examId || !enabled) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async (tries: number) => {
      try {
        const f = await listResources(examId);
        if (!stop) setFiles(f);
      } catch {
        if (!stop && tries < 5) timer = setTimeout(() => load(tries + 1), 5000);
      }
    };
    load(0);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [examId, enabled]);
  return files;
}

/**
 * PDF reader for the exam room. The PDF is downloaded with the student's own
 * login and shown from a local blob: URL inside this page (no shareable link,
 * no new tab). The iframe carries data-exam-resource so the exam monitor knows
 * that clicking into it is not leaving the exam.
 */
export default function ReferencePdfs({ files }: { files: ResourceFile[] }) {
  const [current, setCurrent] = useState(files[0]?.path ?? '');
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const cache = useRef(new Map<string, string>());

  useEffect(() => {
    const urls = cache.current;
    return () => urls.forEach((u) => URL.revokeObjectURL(u));
  }, []);

  useEffect(() => {
    if (!current && files[0]) setCurrent(files[0].path);
  }, [files, current]);

  useEffect(() => {
    if (!current) return;
    const cached = cache.current.get(current);
    if (cached) {
      setUrl(cached);
      setError('');
      return;
    }
    let stop = false;
    setLoading(true);
    setError('');
    supabase.storage
      .from(RESOURCE_BUCKET)
      .download(current)
      .then(({ data, error }) => {
        if (stop) return;
        setLoading(false);
        if (error || !data) return setError(error ? errorMessage(error) : 'Could not open this PDF.');
        const u = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
        cache.current.set(current, u);
        setUrl(u);
      });
    return () => {
      stop = true;
    };
  }, [current]);

  const index = files.findIndex((f) => f.path === current);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-slate-200 p-2">
        <select
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          className="min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm"
          aria-label="Choose a reference PDF"
        >
          {files.map((f, i) => (
            <option key={f.path} value={f.path}>
              {i + 1}. {pdfLabel(f.name)}
            </option>
          ))}
        </select>
        <span className="shrink-0 text-xs text-slate-500">
          {index + 1} / {files.length}
        </span>
      </div>
      <div className="relative min-h-0 flex-1 bg-slate-200">
        {loading && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-slate-600">
            <Spinner /> Opening…
          </div>
        )}
        {error && <div className="p-4 text-sm text-red-700">{error}</div>}
        {url && !loading && !error && (
          <iframe
            key={url}
            data-exam-resource="1"
            title={pdfLabel(files[index]?.name ?? 'Reference PDF')}
            src={`${url}#toolbar=0&navpanes=0&view=FitH`}
            className={cx('h-full w-full border-0')}
          />
        )}
      </div>
    </div>
  );
}

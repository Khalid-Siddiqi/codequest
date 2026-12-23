import { useCallback, useEffect, useState } from 'react';
import { errorMessage, supabase } from '../lib/supabase';
import { RESOURCE_BUCKET, listResources, pdfLabel, type ResourceFile } from './ReferencePdfs';
import { Alert, Button, Card } from './ui';

const MAX_MB = 25;

/** Admin: upload, list and remove an exam's reference PDFs. */
export default function ExamResourcesEditor({ examId }: { examId: string }) {
  const [files, setFiles] = useState<ResourceFile[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setFiles(await listResources(examId));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [examId]);

  useEffect(() => {
    load();
  }, [load]);

  async function upload(list: FileList | null) {
    if (!list?.length) return;
    setError('');
    const problems: string[] = [];
    for (const f of Array.from(list)) {
      if (!/\.pdf$/i.test(f.name) || (f.type && f.type !== 'application/pdf')) {
        problems.push(`${f.name}: not a PDF`);
        continue;
      }
      if (f.size > MAX_MB * 1024 * 1024) {
        problems.push(`${f.name}: larger than ${MAX_MB} MB`);
        continue;
      }
      // Storage keys: keep letters, digits, dot, dash and underscore.
      const name = f.name.replace(/\.pdf$/i, '').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') + '.pdf';
      setBusy(`Uploading ${f.name}…`);
      const { error } = await supabase.storage
        .from(RESOURCE_BUCKET)
        .upload(`${examId}/${name}`, f, { contentType: 'application/pdf', upsert: true });
      if (error) problems.push(`${f.name}: ${errorMessage(error)}`);
    }
    setBusy('');
    if (problems.length) setError(problems.join(' · '));
    load();
  }

  async function remove(f: ResourceFile) {
    if (!confirm(`Remove "${pdfLabel(f.name)}" from this examination?`)) return;
    setBusy(`Removing ${f.name}…`);
    const { error } = await supabase.storage.from(RESOURCE_BUCKET).remove([f.path]);
    setBusy('');
    if (error) setError(errorMessage(error));
    load();
  }

  const totalMb = files.reduce((a, f) => a + f.size, 0) / 1024 / 1024;

  return (
    <Card className="mt-6 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Reference PDFs</h2>
          <p className="mt-1 text-xs text-slate-500">
            Students read these inside the exam page (left panel, "Reference PDFs"), only while their exam is in progress. They are
            listed in file-name order, so start names with 01_, 02_ … to set the order. Up to {MAX_MB} MB each; smaller is faster.
          </p>
        </div>
        <label className="cursor-pointer rounded-md bg-navy-700 px-3 py-2 text-sm font-medium text-white hover:bg-navy-800">
          Upload PDFs
          <input type="file" accept="application/pdf,.pdf" multiple className="hidden" onChange={(e) => { upload(e.target.files); e.target.value = ''; }} />
        </label>
      </div>
      {busy && <p className="mt-3 text-sm text-slate-600">{busy}</p>}
      {error && <Alert className="mt-3">{error}</Alert>}
      {files.length === 0 ? (
        <p className="mt-4 text-sm text-slate-500">No reference PDFs. Students see only the questions.</p>
      ) : (
        <ul className="mt-4 divide-y divide-slate-100 rounded-md border border-slate-200">
          {files.map((f, i) => (
            <li key={f.path} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
              <span className="min-w-0 truncate">
                {i + 1}. {pdfLabel(f.name)}
              </span>
              <span className="flex shrink-0 items-center gap-3">
                <span className="text-xs text-slate-500">{(f.size / 1024 / 1024).toFixed(1)} MB</span>
                <Button size="sm" variant="secondary" onClick={() => remove(f)} disabled={!!busy}>
                  Remove
                </Button>
              </span>
            </li>
          ))}
          <li className="px-3 py-2 text-xs text-slate-500">
            {files.length} PDF{files.length === 1 ? '' : 's'}, {totalMb.toFixed(1)} MB in total
          </li>
        </ul>
      )}
    </Card>
  );
}

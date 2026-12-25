import { useEffect, useRef, useState, type RefObject } from 'react';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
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
 * login and drawn by pdf.js onto canvases inside this page: no iframe, no
 * browser PDF viewer, no new tab. Reading or scrolling a PDF therefore never
 * takes focus away from the exam page, so any loss of focus really means the
 * student switched to something else (Alt+Tab, a pop-up assistant, ...).
 */
export default function ReferencePdfs({ files }: { files: ResourceFile[] }) {
  const [current, setCurrent] = useState(files[0]?.path ?? '');
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [sizes, setSizes] = useState<{ w: number; h: number }[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const cache = useRef(new Map<string, PDFDocumentProxy>());
  const tasks = useRef<PDFDocumentLoadingTask[]>([]);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const all = tasks.current;
    return () => all.forEach((t) => void t.destroy());
  }, []);

  useEffect(() => {
    if (!current && files[0]) setCurrent(files[0].path);
  }, [files, current]);

  // Width of the reading area: pages are drawn to fit it (times the zoom).
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!current) return;
    let stop = false;
    setError('');
    setDoc(null);
    setSizes([]);
    const open = async () => {
      let d = cache.current.get(current);
      if (!d) {
        setLoading(true);
        const { data, error } = await supabase.storage.from(RESOURCE_BUCKET).download(current);
        if (error || !data) throw error ?? new Error('Could not open this PDF.');
        const pdfjs = await loadPdfjs();
        const task = pdfjs.getDocument({ data: new Uint8Array(await data.arrayBuffer()) });
        tasks.current.push(task);
        d = await task.promise;
        cache.current.set(current, d);
      }
      const s: { w: number; h: number }[] = [];
      for (let i = 1; i <= d.numPages; i++) {
        const v = (await d.getPage(i)).getViewport({ scale: 1 });
        s.push({ w: v.width, h: v.height });
      }
      if (stop) return;
      setDoc(d);
      setSizes(s);
      scroller.current?.scrollTo({ top: 0 });
    };
    open()
      .catch((e) => !stop && setError(errorMessage(e) || 'Could not open this PDF.'))
      .finally(() => !stop && setLoading(false));
    return () => {
      stop = true;
    };
  }, [current]);

  const index = files.findIndex((f) => f.path === current);
  const pageWidth = Math.max(200, (width - 16) * zoom);
  const zoomBtn = 'rounded-md border border-slate-300 bg-white px-2 py-1 text-sm hover:bg-slate-50 disabled:opacity-40';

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
        <button type="button" className={zoomBtn} onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)))} disabled={zoom <= 0.5} aria-label="Zoom out">
          −
        </button>
        <button type="button" className={cx(zoomBtn, 'w-14 text-xs')} onClick={() => setZoom(1)} title="Fit to width">
          {Math.round(zoom * 100)}%
        </button>
        <button type="button" className={zoomBtn} onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))} disabled={zoom >= 3} aria-label="Zoom in">
          +
        </button>
      </div>
      <div ref={scroller} tabIndex={0} className="relative min-h-0 flex-1 overflow-auto bg-slate-200 p-2 outline-none" aria-label="Reference PDF">
        {loading && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-slate-600">
            <Spinner /> Opening…
          </div>
        )}
        {error && <div className="p-4 text-sm text-red-700">{error}</div>}
        {doc && width > 0 &&
          sizes.map((s, i) => (
            <PdfPage key={`${current}-${i}`} doc={doc} n={i + 1} width={pageWidth} height={(pageWidth * s.h) / s.w} root={scroller} />
          ))}
      </div>
    </div>
  );
}

/** One page: drawn when it scrolls near the visible area, redrawn when the width changes. */
function PdfPage({ doc, n, width, height, root }: { doc: PDFDocumentProxy; n: number; width: number; height: number; root: RefObject<HTMLDivElement | null> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { root: root.current, rootMargin: '800px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    if (!near || !canvas.current) return;
    const el = canvas.current;
    let task: RenderTask | undefined;
    let stop = false;
    // Wait a moment so a burst of zoom clicks or resizing draws only once.
    const t = setTimeout(async () => {
      const page = await doc.getPage(n);
      if (stop) return;
      const base = page.getViewport({ scale: 1 });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: (width / base.width) * dpr });
      el.width = Math.floor(viewport.width);
      el.height = Math.floor(viewport.height);
      task = page.render({ canvas: el, viewport });
      task.promise.catch(() => {
        /* cancelled by a newer draw */
      });
    }, 120);
    return () => {
      stop = true;
      clearTimeout(t);
      task?.cancel();
    };
  }, [near, doc, n, width]);

  return <canvas ref={canvas} style={{ width, height }} className="mx-auto mb-2 block bg-white shadow-sm" aria-label={`Page ${n}`} />;
}

let pdfjsPromise: Promise<typeof import('pdfjs-dist')> | null = null;
/** pdf.js is loaded only when a student first opens a reference PDF. */
function loadPdfjs() {
  pdfjsPromise ??= Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    return pdfjs;
  });
  return pdfjsPromise;
}

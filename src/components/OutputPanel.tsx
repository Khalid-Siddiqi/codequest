import type { Language, RunResult } from '../lib/types';
import { cx, fmtTime } from '../lib/utils';
import { Spinner } from './ui';

const HEAD: Record<RunResult['status'], { label: string; cls: string }> = {
  success: { label: 'Compilation successful — program finished', cls: 'text-emerald-400' },
  compile_error: { label: 'Compilation error', cls: 'text-red-400' },
  runtime_error: { label: 'Runtime error', cls: 'text-orange-400' },
  time_limit: { label: 'Time limit exceeded', cls: 'text-orange-400' },
  memory_limit: { label: 'Memory limit exceeded', cls: 'text-orange-400' },
  internal_error: { label: 'Compiler service problem', cls: 'text-amber-300' },
};

function Block({ title, text, tone }: { title: string; text: string; tone?: 'error' }) {
  if (!text) return null;
  return (
    <div className="mt-3">
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">{title}</div>
      <pre className={cx('whitespace-pre-wrap break-words font-mono text-[13px] leading-snug', tone === 'error' ? 'text-red-300' : 'text-slate-100')}>
        {text}
      </pre>
    </div>
  );
}

export default function OutputPanel({
  result,
  running,
  placeholder,
  language,
}: {
  result: RunResult | null;
  running?: boolean;
  placeholder?: string;
  language?: Language;
}) {
  // Python is not compiled: word the headings accordingly.
  const py = language === 'python';
  const head = (s: RunResult['status']) =>
    py && s === 'success' ? 'Program finished' : py && s === 'compile_error' ? 'Syntax error' : HEAD[s].label;
  return (
    <div className="h-full overflow-auto bg-[#1b1f27] px-4 py-3 text-sm text-slate-200">
      {running ? (
        <div className="flex items-center gap-2 text-slate-300">
          <Spinner className="h-4 w-4" /> {py ? 'Running…' : 'Compiling and running…'}
        </div>
      ) : !result ? (
        <div className="text-slate-500">{placeholder ?? (py ? 'Press “Run” (Ctrl+Enter) to see the output here.' : 'Press “Compile & Run” (Ctrl+Enter) to see the compiler output here.')}</div>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span className={cx('font-semibold', HEAD[result.status].cls)}>{head(result.status)}</span>
            {result.status !== 'compile_error' && result.status !== 'internal_error' && (
              <span className="text-xs text-slate-400">
                Time: {result.time ?? '—'} s · Memory: {result.memory != null ? `${(result.memory / 1024).toFixed(1)} MB` : '—'}
                {result.exit_code != null && ` · Exit code: ${result.exit_code}`}
              </span>
            )}
            <span className="ml-auto text-xs text-slate-500">{fmtTime(result.at)}</span>
          </div>
          {result.status !== 'success' && result.status !== 'compile_error' && (
            <div className="mt-1 text-xs text-slate-400">{result.description}</div>
          )}
          <Block
            title={result.status === 'compile_error' ? 'Compiler errors' : 'Compiler messages'}
            text={result.compile_output}
            tone={result.status === 'compile_error' ? 'error' : undefined}
          />
          <Block title="Program output (stdout)" text={result.stdout} />
          <Block title="Error output (stderr)" text={result.stderr} tone="error" />
          {result.status === 'success' && !result.stdout && !result.stderr && (
            <div className="mt-3 text-slate-500">(The program produced no output.)</div>
          )}
        </>
      )}
    </div>
  );
}

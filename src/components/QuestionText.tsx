// Readable question text: a small, safe subset of Markdown rendered as React elements
// (no HTML is ever injected). Plain text without any markers looks the same as before.
//   ## Heading            -> section heading
//   - item / * item       -> bullet list
//   1. item               -> numbered list (keeps the author's numbers)
//   ``` ... ```           -> monospace box (code, tables, sample runs)
//   **bold**, `code`      -> inline bold / inline code
//   blank line            -> new paragraph
import type { ReactNode } from 'react';
import { cx } from '../lib/utils';

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) out.push(<strong key={`${keyBase}-${n++}`} className="font-semibold text-slate-900">{tok.slice(2, -2)}</strong>);
    else out.push(<code key={`${keyBase}-${n++}`} className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[0.85em] text-rose-800">{tok.slice(1, -1)}</code>);
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

type Block =
  | { kind: 'h'; text: string }
  | { kind: 'p'; lines: string[] }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: Array<{ n: string; text: string }> }
  | { kind: 'pre'; text: string; label: string };

function parse(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^```\s*(.*)$/);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) body.push(lines[i++]);
      i++; // closing fence
      blocks.push({ kind: 'pre', text: body.join('\n'), label: fence[1].trim() });
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^#{2,3}\s+(.*)$/);
    if (h) { blocks.push({ kind: 'h', text: h[1] }); i++; continue; }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        let t = lines[i++].replace(/^\s*[-*]\s+/, '');
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*]|\d+\.)\s+/.test(lines[i])) t += ' ' + lines[i++].trim();
        items.push(t);
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: Array<{ n: string; text: string }> = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const m = lines[i++].match(/^\s*(\d+)\.\s+(.*)$/)!;
        let t = m[2];
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*]|\d+\.)\s+/.test(lines[i])) t += ' ' + lines[i++].trim();
        items.push({ n: m[1], text: t });
      }
      blocks.push({ kind: 'ol', items });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^```/.test(lines[i]) && !/^#{2,3}\s/.test(lines[i]) && !/^\s*([-*]|\d+\.)\s+/.test(lines[i])) para.push(lines[i++]);
    blocks.push({ kind: 'p', lines: para });
  }
  return blocks;
}

export default function QuestionText({ text, className }: { text: string; className?: string }) {
  const blocks = parse(text ?? '');
  return (
    <div className={cx('space-y-3 text-sm leading-relaxed text-slate-700', className)}>
      {blocks.map((b, bi) => {
        const k = `b${bi}`;
        switch (b.kind) {
          case 'h':
            return (
              <h3 key={k} className="border-b border-slate-200 pb-1 pt-2 text-sm font-semibold uppercase tracking-wide text-navy-800">
                {inline(b.text, k)}
              </h3>
            );
          case 'ul':
            return (
              <ul key={k} className="list-disc space-y-1 pl-5">
                {b.items.map((t, j) => <li key={j}>{inline(t, `${k}-${j}`)}</li>)}
              </ul>
            );
          case 'ol':
            return (
              <ol key={k} className="space-y-1.5">
                {b.items.map((t, j) => (
                  <li key={j} className="flex gap-2">
                    <span className="mt-px flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-navy-100 px-1 text-xs font-semibold text-navy-800">{t.n}</span>
                    <span>{inline(t.text, `${k}-${j}`)}</span>
                  </li>
                ))}
              </ol>
            );
          case 'pre':
            return (
              <div key={k}>
                {b.label && <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{b.label}</div>}
                <pre className="overflow-x-auto rounded-md border border-slate-200 bg-slate-50 p-3 font-mono text-xs leading-5 text-slate-800">{b.text}</pre>
              </div>
            );
          default:
            return (
              <p key={k} className="whitespace-pre-wrap">
                {b.lines.map((l, j) => (
                  <span key={j}>
                    {j > 0 && '\n'}
                    {inline(l, `${k}-${j}`)}
                  </span>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}

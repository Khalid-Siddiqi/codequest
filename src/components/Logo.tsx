import { cx } from '../lib/utils';

// CodeQuest identity (from "CodeQuest · Logo suite"): navy #10172b, cyan #42d9e8, teal #007783.
const EMBLEM_BODY =
  'M22.5 0H85L116 31V76L94 54V41.5L75 22.5H40A17.5 17.5 0 0 0 22.5 40V82.5A17.5 17.5 0 0 0 40 100H64L86.5 122.5H22.5A22.5 22.5 0 0 1 0 100V22.5A22.5 22.5 0 0 1 22.5 0Z';
const EMBLEM_TAIL = 'M47.5 63.25H80L138.75 122.5H106.25Z';

type Tone = 'dark' | 'light'; // dark = on a navy background, light = on a white background

export function Emblem({ tone = 'dark', className }: { tone?: Tone; className?: string }) {
  return (
    <svg viewBox="0 0 139 123" className={className} aria-hidden="true">
      <path d={EMBLEM_BODY} fill={tone === 'dark' ? '#edf3f6' : '#10172b'} />
      <path d={EMBLEM_TAIL} fill={tone === 'dark' ? '#42d9e8' : '#007783'} />
    </svg>
  );
}

/** Horizontal signature: emblem + CODEQUEST + optional caption. */
export function Logo({ tone = 'dark', caption, size = 'md', className }: { tone?: Tone; caption?: string; size?: 'sm' | 'md'; className?: string }) {
  return (
    <div className={cx('flex items-center', size === 'sm' ? 'gap-2' : 'gap-3', className)}>
      <Emblem tone={tone} className={size === 'sm' ? 'h-6 w-auto' : 'h-9 w-auto'} />
      <div className="leading-none">
        <div className={cx('font-brand font-bold tracking-tight', size === 'sm' ? 'text-base' : 'text-2xl', tone === 'dark' ? 'text-white' : 'text-navy-900')}>
          CODEQUEST
        </div>
        {caption && (
          <div className={cx('mt-1 font-mono text-[10px] uppercase tracking-[0.18em]', tone === 'dark' ? 'text-brand-300' : 'text-slate-500')}>{caption}</div>
        )}
      </div>
    </div>
  );
}

/** Primary signature: large emblem, wordmark and tagline, stacked. */
export function Signature({ tone = 'dark' }: { tone?: Tone }) {
  return (
    <div className="text-center">
      <Emblem tone={tone} className="mx-auto h-20 w-auto" />
      <div className={cx('mt-4 font-brand text-4xl font-bold tracking-tight', tone === 'dark' ? 'text-white' : 'text-navy-900')}>CODEQUEST</div>
      <div className={cx('mt-2 font-mono text-sm', tone === 'dark' ? 'text-slate-400' : 'text-slate-500')}>Think. Code. Discover.</div>
    </div>
  );
}

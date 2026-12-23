import { supabase } from './supabase';
import type { Attempt, EventType, ExamStatus, Language } from './types';

export const LANGUAGE_LABEL: Record<Language, string> = { c: 'C', cpp: 'C++', python: 'Python' };

export const EXAM_STATUS_LABEL: Record<ExamStatus, string> = {
  draft: 'Draft',
  published: 'Published',
  active: 'Active',
  completed: 'Completed',
};

export const EVENT_LABEL: Record<EventType, string> = {
  logged_in: 'Student logged in',
  exam_started: 'Examination started',
  exam_resumed: 'Examination resumed (page reloaded)',
  fullscreen_entered: 'Fullscreen entered',
  fullscreen_exited: 'Fullscreen exited',
  tab_hidden: 'Examination tab became hidden',
  tab_visible: 'Examination tab visible again',
  focus_lost: 'Exam window lost focus',
  focus_regained: 'Exam window focused again',
  disconnected: 'Student disconnected',
  reconnected: 'Student reconnected',
  code_compiled: 'Code compiled',
  answer_saved: 'Answer saved',
  answer_submitted: 'Answer submitted',
  exam_completed: 'Examination completed',
  exam_locked: 'Examination LOCKED',
  exam_unlocked: 'Unlocked by the invigilator',
  time_added: 'Extra time added',
  device_blocked: 'Tried to open the exam on another computer',
  device_changed: 'Moved to another computer (allowed)',
  exam_blocked: 'BLOCKED by the invigilator',
  exam_reopened: 'Reopened by the invigilator (after submitting)',
};

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

// ---------------------------------------------------------------------------
// Server clock. The exam timer is based on the server-recorded start/end time;
// the offset corrects for a wrong clock on the student's computer.
// ---------------------------------------------------------------------------
let clockOffset = 0;
export const serverNow = () => Date.now() + clockOffset;

export function applyServerTime(serverIso: string, requestStartedAt: number) {
  const now = Date.now();
  const rtt = now - requestStartedAt;
  if (rtt > 5000) return; // too slow to be accurate
  clockOffset = new Date(serverIso).getTime() + rtt / 2 - now;
}

export async function syncServerClock() {
  const t0 = Date.now();
  const { data, error } = await supabase.rpc('server_now');
  if (!error && data) applyServerTime(data as string, t0);
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------
export const fmtTime = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';

export const fmtShortTime = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';

export const fmtDateTime = (iso?: string | null) =>
  iso
    ? new Date(iso).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '—';

export function fmtDuration(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export const fmtMarks = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : Number.isInteger(Number(n)) ? String(Number(n)) : Number(n).toFixed(2);

/** ISO string -> value for <input type="datetime-local"> (local time). */
export function toLocalInput(iso: string) {
  const d = new Date(iso);
  const off = d.getTimezoneOffset();
  return new Date(d.getTime() - off * 60000).toISOString().slice(0, 16);
}
export const fromLocalInput = (v: string) => new Date(v).toISOString();

// ---------------------------------------------------------------------------
// Live status of a student in an exam (admin side)
// ---------------------------------------------------------------------------
export type LiveStatus = 'not_started' | 'active' | 'locked' | 'idle' | 'disconnected' | 'submitted' | 'time_over';

export const LIVE_STATUS_LABEL: Record<LiveStatus, string> = {
  not_started: 'Not Started',
  active: 'Active',
  locked: 'Locked',
  idle: 'Idle',
  disconnected: 'Disconnected',
  submitted: 'Submitted',
  time_over: 'Time over (not submitted)',
};

export const DISCONNECT_AFTER_MS = 60_000;
export const SAVE_GRACE_MS = 90_000;

export function liveStatus(a: Attempt | undefined, now: number, idleMinutes: number): LiveStatus {
  if (!a) return 'not_started';
  if (a.status === 'submitted') return 'submitted';
  if (now > new Date(a.ends_at).getTime() + SAVE_GRACE_MS) return 'time_over';
  if (a.locked_at) return 'locked';
  if (now - new Date(a.last_heartbeat_at).getTime() > DISCONNECT_AFTER_MS) return 'disconnected';
  if (now - new Date(a.last_activity_at).getTime() > idleMinutes * 60_000) return 'idle';
  return 'active';
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------
export function toCsv(rows: (string | number | null | undefined)[][]) {
  return rows
    .map((r) =>
      r
        .map((v) => {
          let s = v === null || v === undefined ? '' : String(v);
          if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // avoid spreadsheet formula injection
          return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(','),
    )
    .join('\r\n');
}

export function downloadFile(filename: string, content: string, type = 'text/csv;charset=utf-8') {
  const blob = new Blob(['\ufeff' + content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Minimal CSV line parser (supports quoted fields) for student import. */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',' || c === '\t' || c === ';') {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

/** Question tab label: the title's own number ("Q0 — Blur" -> "Q0"), else Q1, Q2, ... */
const Q_PREFIX = /^(Q\d+[a-z]?(?:\([a-z]\))?)(?=\s*[—–\-.:])/i;
export const questionLabel = (title: string, index: number) => title.match(Q_PREFIX)?.[1] ?? `Q${index + 1}`;
/** Question heading: the title as is when it already carries its number, else "Q1. Title". */
export const questionHeading = (title: string, index: number) => (Q_PREFIX.test(title) ? title : `Q${index + 1}. ${title}`);

/** C or C++ from the code itself (starter code, or an answer that was never run). */
export function guessCLanguage<T extends string>(code: string | null | undefined, fallback: T): 'c' | 'cpp' | T {
  const s = code ?? '';
  if (/#include\s*<(iostream|iomanip|string|cstring|cctype|cmath|cstdio|cstdlib|vector|fstream|sstream)>|using\s+namespace\s+std|\b(cout|cin)\s*(<<|>>)/.test(s)) return 'cpp';
  if (/#include\s*<(stdio|string|stdlib|ctype|math)\.h>/.test(s)) return 'c';
  return fallback;
}

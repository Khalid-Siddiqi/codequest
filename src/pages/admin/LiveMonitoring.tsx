import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { errorMessage, supabase } from '../../lib/supabase';
import type { ActivityEvent, Attempt, Exam, Profile } from '../../lib/types';
import {
  EVENT_LABEL,
  LIVE_STATUS_LABEL,
  type LiveStatus,
  cx,
  fmtDuration,
  fmtShortTime,
  fmtTime,
  liveStatus,
  serverNow,
  syncServerClock,
} from '../../lib/utils';
import { Alert, Badge, Button, Card, Empty, Loading, PageHeader, Select, Td, Th } from '../../components/ui';

type Student = Pick<Profile, 'id' | 'student_no' | 'full_name'>;
type AttemptRow = Omit<Attempt, 'questions'>;

const STATUS_COLOR: Record<LiveStatus, 'gray' | 'green' | 'amber' | 'red' | 'navy' | 'blue'> = {
  not_started: 'gray',
  active: 'green',
  locked: 'red',
  idle: 'amber',
  disconnected: 'red',
  submitted: 'navy',
  time_over: 'gray',
};

const ATTEMPT_COLS =
  'id, exam_id, student_id, status, started_at, ends_at, submitted_at, warning_count, is_fullscreen, is_visible, is_focused, last_heartbeat_at, last_activity_at, locked_at, move_allowed, blocked_by_invigilator';

function beep(times = 1) {
  for (let i = 1; i < times; i++) setTimeout(() => beep(), i * 260);
  try {
    const ctx = new AudioContext();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = 880;
    g.gain.value = 0.08;
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.18);
    o.onended = () => ctx.close();
  } catch {
    /* audio not available */
  }
}

const canNotify = typeof window !== 'undefined' && 'Notification' in window;

/** A Windows/browser desktop notification, shown even when this tab is in the background. */
function desktopAlert(title: string, body: string, tag: string) {
  if (!canNotify || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(title, { body, tag, requireInteraction: true });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {
    /* notifications not available */
  }
}

export default function LiveMonitoring() {
  const [params, setParams] = useSearchParams();
  const examId = params.get('exam') ?? '';
  const [exams, setExams] = useState<Exam[] | null>(null);
  const [students, setStudents] = useState<Student[]>([]);
  const [attempts, setAttempts] = useState<Record<string, AttemptRow>>({});
  const [feed, setFeed] = useState<ActivityEvent[]>([]);
  const [idleMinutes, setIdleMinutes] = useState(5);
  const [now, setNow] = useState(serverNow());
  const [rt, setRt] = useState('connecting');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [flash, setFlash] = useState<Record<string, number>>({});
  const [toasts, setToasts] = useState<ActivityEvent[]>([]);
  const [sound, setSound] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<LiveStatus | ''>('');
  const [sortByWarnings, setSortByWarnings] = useState(false);
  const soundRef = useRef(sound);
  soundRef.current = sound;
  const [notifyPerm, setNotifyPerm] = useState(canNotify ? Notification.permission : 'denied');
  const studentsRef = useRef(students);
  studentsRef.current = students;

  const exam = exams?.find((e) => e.id === examId);

  // Exam list + settings
  useEffect(() => {
    syncServerClock();
    (async () => {
      const [ex, st] = await Promise.all([
        supabase.from('exams').select('*').neq('status', 'draft').order('start_at', { ascending: false }),
        supabase.from('app_settings').select('idle_timeout_minutes').eq('id', 1).single(),
      ]);
      const list = (ex.data as Exam[]) ?? [];
      setExams(list);
      if (st.data) setIdleMinutes(st.data.idle_timeout_minutes);
      if (!examId && list.length) {
        const pick = list.find((e) => e.status === 'active') ?? list.find((e) => e.status === 'published') ?? list[0];
        setParams({ exam: pick.id }, { replace: true });
      }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async () => {
    if (!examId) return;
    const [es, at, ev] = await Promise.all([
      supabase.from('exam_students').select('profiles(id, student_no, full_name)').eq('exam_id', examId),
      supabase.from('exam_attempts').select(ATTEMPT_COLS).eq('exam_id', examId),
      supabase.from('activity_events').select('*').eq('exam_id', examId).order('created_at', { ascending: false }).limit(100),
    ]);
    if (es.error || at.error) {
      setError(errorMessage(es.error ?? at.error));
      return;
    }
    setError('');
    const list = (es.data ?? [])
      .map((r) => r.profiles as unknown as Student)
      .filter(Boolean)
      .sort((a, b) => (a.student_no ?? '').localeCompare(b.student_no ?? '', undefined, { numeric: true }));
    setStudents(list);
    setAttempts(Object.fromEntries(((at.data as AttemptRow[]) ?? []).map((a) => [a.student_id, a])));
    setFeed((ev.data as ActivityEvent[]) ?? []);
  }, [examId]);

  // Initial load, realtime subscription, periodic fallback refresh
  useEffect(() => {
    if (!examId) return;
    setLoading(true);
    setSelected(null);
    load().finally(() => setLoading(false));

    const channel = supabase
      .channel(`monitor-${examId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'exam_attempts', filter: `exam_id=eq.${examId}` },
        (payload) => {
          const a = payload.new as AttemptRow;
          if (a?.student_id) setAttempts((prev) => ({ ...prev, [a.student_id]: { ...prev[a.student_id], ...a } }));
        },
      )
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'activity_events', filter: `exam_id=eq.${examId}` },
        (payload) => {
          const e = payload.new as ActivityEvent;
          setFeed((prev) => [e, ...prev].slice(0, 200));
          if (e.is_warning || e.event_type === 'exam_locked') {
            const isLock = e.event_type === 'exam_locked';
            setFlash((f) => ({ ...f, [e.student_id]: Date.now() }));
            // With 1 lifeline (or lock on every exit) every warning is followed by a lock: show only the lock alert.
            const lockFollows = e.is_warning && (Number(e.details?.warning_limit) === 1 || e.details?.lock_every_exit === true);
            if (!lockFollows) {
              setToasts((t) => {
                const next = [e, ...t];
                return [...next.filter((x) => x.event_type === 'exam_locked').slice(0, 8), ...next.filter((x) => x.event_type !== 'exam_locked').slice(0, 3)];
              });
              // Lock alerts stay until the student is unlocked (or the alert is closed).
              if (!isLock) setTimeout(() => setToasts((t) => t.filter((x) => x.id !== e.id)), 8000);
            }
            if (soundRef.current && !lockFollows) beep(isLock ? 3 : 1);
            if (isLock) {
              const s = studentsRef.current.find((x) => x.id === e.student_id);
              const who = s ? `${s.student_no} — ${s.full_name}` : 'A student';
              desktopAlert(`🔒 ${who} is LOCKED`, 'A lifeline was used. Open Live Monitoring to unlock.', `lock-${e.id}`);
            }
          }
        },
      )
      .subscribe((status) => setRt(status));

    const refresh = setInterval(load, 60_000);
    return () => {
      clearInterval(refresh);
      supabase.removeChannel(channel);
    };
  }, [examId, load]);

  // Waiting room: who is on the start page waiting to be admitted (checked every 3 seconds).
  const [admission, setAdmission] = useState<Record<string, { waiting_since: string | null; admitted_at: string | null; move_requested_at: string | null }>>({});
  const seenWaiting = useRef<Set<string>>(new Set());
  const loadAdmission = useCallback(async () => {
    if (!examId) return;
    const { data } = await supabase.from('exam_students').select('student_id, waiting_since, admitted_at, move_requested_at').eq('exam_id', examId);
    if (data) setAdmission(Object.fromEntries(data.map((r) => [r.student_id, { waiting_since: r.waiting_since, admitted_at: r.admitted_at, move_requested_at: (r as { move_requested_at?: string | null }).move_requested_at ?? null }])));
  }, [examId]);
  useEffect(() => {
    seenWaiting.current = new Set();
    void loadAdmission();
    const t = setInterval(loadAdmission, 3000);
    return () => clearInterval(t);
  }, [loadAdmission]);

  // Re-evaluate Active / Idle / Disconnected every 5 seconds
  useEffect(() => {
    const t = setInterval(() => setNow(serverNow()), 5000);
    return () => clearInterval(t);
  }, []);

  const rows = useMemo(() => {
    const r = students.map((s) => {
      const a = attempts[s.id];
      return { s, a, status: liveStatus(a as Attempt | undefined, now, idleMinutes) };
    });
    const filtered = statusFilter ? r.filter((x) => x.status === statusFilter) : r;
    if (sortByWarnings) filtered.sort((x, y) => (y.a?.warning_count ?? 0) - (x.a?.warning_count ?? 0));
    return filtered;
  }, [students, attempts, now, idleMinutes, statusFilter, sortByWarnings]);

  const counts = useMemo(() => {
    const c: Record<LiveStatus, number> = { not_started: 0, active: 0, locked: 0, idle: 0, disconnected: 0, submitted: 0, time_over: 0 };
    students.forEach((s) => c[liveStatus(attempts[s.id] as Attempt | undefined, now, idleMinutes)]++);
    return c;
  }, [students, attempts, now, idleMinutes]);

  // A student counts as waiting while their start page keeps checking in (every 3 s).
  const isWaiting = (id: string) => {
    const w = admission[id];
    return !!w && !w.admitted_at && !attempts[id] && !!w.waiting_since && now - new Date(w.waiting_since).getTime() < 15_000;
  };
  const waitingRows = exam?.require_admission ? students.filter((s) => isWaiting(s.id)) : [];
  // One Student ID = one computer: another computer is asking to continue this student's exam.
  const moveRows = students.filter((s) => {
    const a = attempts[s.id];
    const m = admission[s.id]?.move_requested_at;
    return !!a && a.status === 'in_progress' && !a.move_allowed && !!m && now - new Date(m).getTime() < 15_000;
  });
  const [allowing, setAllowing] = useState<string | null>(null);
  async function allowComputer(a: AttemptRow) {
    setAllowing(a.id);
    const { data, error } = await supabase.rpc('admin_allow_computer', { p_attempt_id: a.id });
    setAllowing(null);
    if (error) return setError(errorMessage(error));
    const u = data as AttemptRow;
    setAttempts((prev) => ({ ...prev, [u.student_id]: { ...prev[u.student_id], ...u } }));
  }
  const [admitting, setAdmitting] = useState<string | null>(null);
  async function admit(ids: string[] | null) {
    setAdmitting(ids ? ids[0] : 'all');
    const { error } = await supabase.rpc('admin_admit_students', { p_exam_id: examId, p_student_ids: ids });
    setAdmitting(null);
    if (error) setError(errorMessage(error));
    await loadAdmission();
  }
  // Beep once when a new student arrives in the waiting room (twice for another computer).
  useEffect(() => {
    const fresh = waitingRows.filter((s) => !seenWaiting.current.has(s.id));
    fresh.forEach((s) => seenWaiting.current.add(s.id));
    if (fresh.length && soundRef.current) beep(1);
  }, [waitingRows.map((s) => s.id).join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const seenMoves = useRef<Set<string>>(new Set());
  useEffect(() => {
    const fresh = moveRows.filter((s) => !seenMoves.current.has(s.id));
    fresh.forEach((s) => seenMoves.current.add(s.id));
    if (fresh.length && soundRef.current) beep(2);
    // forget students who stopped asking, so a new request beeps again
    seenMoves.current.forEach((id) => !moveRows.some((s) => s.id === id) && seenMoves.current.delete(id));
  }, [moveRows.map((s) => s.id).join()]); // eslint-disable-line react-hooks/exhaustive-deps

  async function addTime(a: AttemptRow, s: Student) {
    const v = window.prompt(`Extra minutes for ${s.student_no} — ${s.full_name}:`, '10');
    if (v === null) return;
    const minutes = Math.round(Number(v));
    if (!Number.isFinite(minutes) || minutes < 1) return setError('Enter a number of minutes (1 or more).');
    const { data, error } = await supabase.rpc('admin_add_time', { p_attempt_id: a.id, p_minutes: minutes });
    if (error) return setError(errorMessage(error));
    const u = data as AttemptRow;
    setAttempts((prev) => ({ ...prev, [u.student_id]: { ...prev[u.student_id], ...u } }));
  }

  const threshold = exam?.warning_threshold ?? 3;
  const flagged = students.filter((s) => (attempts[s.id]?.warning_count ?? 0) >= threshold).length;
  const [unlocking, setUnlocking] = useState<string | null>(null);
  const lockedRows = students
    .map((s) => ({ s, a: attempts[s.id] }))
    .filter(({ a }) => a?.locked_at && a.status === 'in_progress');

  // Tab title shows locked students, so an alert is noticed from another tab.
  useEffect(() => {
    const base = document.title;
    if (lockedRows.length) document.title = `🔒 ${lockedRows.length} LOCKED — ${base}`;
    return () => {
      document.title = base;
    };
  }, [lockedRows.length]);

  async function unlock(a: AttemptRow) {
    setUnlocking(a.id);
    const { data, error } = await supabase.rpc('admin_unlock_attempt', { p_attempt_id: a.id });
    setUnlocking(null);
    if (error) {
      setError(errorMessage(error));
      return;
    }
    const u = data as AttemptRow;
    setAttempts((prev) => ({ ...prev, [u.student_id]: { ...prev[u.student_id], ...u } }));
    setToasts((t) => t.filter((x) => !(x.event_type === 'exam_locked' && x.student_id === u.student_id)));
  }

  // Reopen: a student submitted by mistake (Rules.md). They continue with the time
  // that was left; extra minutes are needed when their time is already over.
  async function reopen(a: AttemptRow, s: Student) {
    const left = Math.floor((new Date(a.ends_at).getTime() - serverNow()) / 60_000);
    const v = window.prompt(
      left >= 1
        ? `Reopen the examination for ${s.student_no} — ${s.full_name}?\n\nThey still have about ${left} minute(s) left. Extra minutes to add (0 = none):`
        : `Reopen the examination for ${s.student_no} — ${s.full_name}?\n\nTheir time is over. How many minutes do they get?`,
      left >= 1 ? '0' : '10',
    );
    if (v === null) return;
    const minutes = Math.round(Number(v));
    if (!Number.isFinite(minutes) || minutes < 0) return setError('Enter a number of minutes (0 or more).');
    const { data, error } = await supabase.rpc('admin_reopen_attempt', { p_attempt_id: a.id, p_minutes: minutes });
    if (error) return setError(errorMessage(error));
    const u = data as AttemptRow;
    setAttempts((prev) => ({ ...prev, [u.student_id]: { ...prev[u.student_id], ...u } }));
  }

  // Block: the invigilator locks a student's running examination (Rules.md).
  // Unlock lifts it again. The student's code is kept and the timer keeps running.
  const [blocking, setBlocking] = useState<string | null>(null);
  async function block(a: AttemptRow, s: Student) {
    if (!window.confirm(`Block ${s.student_no} — ${s.full_name}?\n\nTheir examination is locked straight away: they cannot type, save or run code until you press Unlock. Their code is kept and the timer keeps running.`)) return;
    setBlocking(a.id);
    const { data, error } = await supabase.rpc('admin_block_attempt', { p_attempt_id: a.id });
    setBlocking(null);
    if (error) return setError(errorMessage(error));
    const u = data as AttemptRow;
    setAttempts((prev) => ({ ...prev, [u.student_id]: { ...prev[u.student_id], ...u } }));
  }
  const warningsFeed = feed.filter((e) => e.is_warning);
  const selectedStudent = students.find((s) => s.id === selected);

  return (
    <div>
      <PageHeader
        title="Live Monitoring"
        subtitle="Detected browser activity is suspicious activity, not proof of cheating. Review the timeline before acting."
        actions={
          <>
            <Select value={examId} onChange={(e) => setParams({ exam: e.target.value })} className="w-72">
              {!examId && <option value="">Select an examination…</option>}
              {(exams ?? []).map((e) => (
                <option key={e.id} value={e.id}>
                  {e.title} ({e.status})
                </option>
              ))}
            </Select>
            <label className="flex items-center gap-1.5 text-sm text-slate-600">
              <input type="checkbox" checked={sound} onChange={(e) => setSound(e.target.checked)} className="accent-navy-700" />
              Sound
            </label>
            {canNotify &&
              (notifyPerm === 'granted' ? (
                <span className="text-sm text-emerald-700">Desktop alerts on</span>
              ) : (
                <button
                  type="button"
                  onClick={() => Notification.requestPermission().then(setNotifyPerm)}
                  className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-sm text-amber-800 hover:bg-amber-100"
                  title={notifyPerm === 'denied' ? 'Notifications are blocked: allow them in the browser address bar (site settings).' : undefined}
                >
                  {notifyPerm === 'denied' ? 'Desktop alerts blocked' : 'Turn on desktop alerts'}
                </button>
              ))}
            <span className={cx('flex items-center gap-1.5 text-xs', rt === 'SUBSCRIBED' ? 'text-emerald-700' : 'text-amber-700')}>
              <span className={cx('h-2 w-2 rounded-full', rt === 'SUBSCRIBED' ? 'bg-emerald-500' : 'bg-amber-500')} />
              {rt === 'SUBSCRIBED' ? 'Live' : 'Connecting…'}
            </span>
          </>
        }
      />
      {error && <Alert className="mb-4">{error}</Alert>}
      {lockedRows.length > 0 && (
        <div className="mb-4 rounded-lg border-2 border-red-600 bg-red-50 p-3">
          <div className="mb-2 text-sm font-semibold text-red-800">
            🔒 {lockedRows.length} student{lockedRows.length > 1 ? 's are' : ' is'} locked and waiting for you to unlock
          </div>
          <div className="flex flex-wrap gap-2">
            {lockedRows.map(({ s, a }) => (
              <span key={s.id} className="flex items-center gap-2 rounded-md border border-red-200 bg-white py-1 pl-3 pr-1 text-sm">
                <span className="font-mono font-medium">{s.student_no}</span>
                <span className="text-slate-600">{s.full_name}</span>
                {a!.blocked_by_invigilator && <Badge color="red">Blocked by you</Badge>}
                <span className="text-xs text-slate-400">since {fmtTime(a!.locked_at!)}</span>
                <Button size="sm" variant="danger" loading={unlocking === a!.id} onClick={() => unlock(a!)}>
                  Unlock
                </Button>
              </span>
            ))}
          </div>
        </div>
      )}
      {moveRows.length > 0 && (
        <div className="mb-4 rounded-lg border-2 border-amber-500 bg-amber-50 p-3">
          <div className="mb-1 text-sm font-semibold text-amber-900">
            🖥 {moveRows.length} student ID{moveRows.length > 1 ? 's are' : ' is'} being opened on another computer
          </div>
          <div className="mb-2 text-xs text-amber-800">
            Each Student ID works on one computer. Allow only if the student really moved (e.g. their computer shut down) — the old
            computer is then shut out. Otherwise check who is using that ID.
          </div>
          <div className="flex flex-wrap gap-2">
            {moveRows.map((s) => (
              <span key={s.id} className="flex items-center gap-2 rounded-md border border-amber-200 bg-white py-1 pl-3 pr-1 text-sm">
                <span className="font-mono font-medium">{s.student_no}</span>
                <span className="text-slate-600">{s.full_name}</span>
                <Button size="sm" variant="secondary" loading={allowing === attempts[s.id]!.id} onClick={() => allowComputer(attempts[s.id]!)}>
                  Allow this computer
                </Button>
              </span>
            ))}
          </div>
        </div>
      )}
      {waitingRows.length > 0 && (
        <div className="mb-4 rounded-lg border-2 border-brand-500 bg-brand-50 p-3">
          <div className="mb-2 flex items-center gap-3 text-sm font-semibold text-brand-900">
            🚪 {waitingRows.length} student{waitingRows.length > 1 ? 's are' : ' is'} waiting to start
            <Button size="sm" loading={admitting === 'all'} onClick={() => admit(null)}>
              Admit all
            </Button>
          </div>
          <div className="flex flex-wrap gap-2">
            {waitingRows.map((s) => (
              <span key={s.id} className="flex items-center gap-2 rounded-md border border-brand-200 bg-white py-1 pl-3 pr-1 text-sm">
                <span className="font-mono font-medium">{s.student_no}</span>
                <span className="text-slate-600">{s.full_name}</span>
                <Button size="sm" variant="secondary" loading={admitting === s.id} onClick={() => admit([s.id])}>
                  Admit
                </Button>
              </span>
            ))}
          </div>
        </div>
      )}
      {exams && exams.length === 0 && <Alert kind="info">No published examinations yet.</Alert>}

      {/* Toast alerts for new warnings */}
      <div className="fixed right-4 top-4 z-40 w-80 space-y-2">
        {toasts.map((t) => {
          const isLock = t.event_type === 'exam_locked';
          const a = attempts[t.student_id];
          if (isLock && a && !a.locked_at) return null; // already unlocked
          // What caused the lock: the latest warning of this student (feed is newest first).
          const cause = isLock ? feed.find((x) => x.student_id === t.student_id && x.is_warning && x.created_at <= t.created_at) : undefined;
          return (
            <div key={t.id} className={cx('relative rounded-md border p-3 text-sm shadow-lg', isLock ? 'border-red-700 bg-red-600 text-white' : 'border-red-300 bg-red-50')}>
              {isLock && (
                <button
                  className="absolute right-2 top-1 text-red-100 hover:text-white"
                  aria-label="Close alert"
                  onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}
                >
                  ✕
                </button>
              )}
              <div className={cx('font-semibold', isLock ? 'text-white' : 'text-red-800')}>
                {isLock ? '🔒' : '⚠'} {t.student_no} — {t.student_name}
              </div>
              <div className={isLock ? 'text-red-50' : 'text-red-700'}>
                {isLock ? `LOCKED${cause ? ` — ${EVENT_LABEL[cause.event_type]}` : ''}` : EVENT_LABEL[t.event_type]} at {fmtTime(t.created_at)}
              </div>
              {isLock ? (
                a?.locked_at && (
                  <Button size="sm" variant="secondary" className="mt-2" loading={unlocking === a.id} onClick={() => unlock(a)}>
                    Unlock now
                  </Button>
                )
              ) : (
                <div className="text-xs text-red-600">
                  Lifeline {String(t.details?.warning_number ?? '')} of {String(t.details?.warning_limit ?? threshold)} used
                </div>
              )}
            </div>
          );
        })}
      </div>

      {examId && (
        <>
          <div className="mb-4 flex flex-wrap gap-2">
            <button
              onClick={() => setStatusFilter('')}
              className={cx('rounded-full border px-3 py-1 text-xs', !statusFilter ? 'border-navy-700 bg-navy-700 text-white' : 'border-slate-300 bg-white')}
            >
              All {students.length}
            </button>
            {(Object.keys(counts) as LiveStatus[]).map((k) => (
              <button
                key={k}
                onClick={() => setStatusFilter(statusFilter === k ? '' : k)}
                className={cx(
                  'rounded-full border px-3 py-1 text-xs',
                  statusFilter === k ? 'border-navy-700 bg-navy-700 text-white' : 'border-slate-300 bg-white text-slate-700',
                )}
              >
                {LIVE_STATUS_LABEL[k]} {counts[k]}
              </button>
            ))}
            {flagged > 0 && threshold > 1 && (
              <Badge color="red" className="ml-2 self-center">
                ⚠ {flagged} used all {threshold} lifelines
              </Badge>
            )}
            <label className="ml-auto flex items-center gap-1.5 text-xs text-slate-600">
              <input type="checkbox" checked={sortByWarnings} onChange={(e) => setSortByWarnings(e.target.checked)} className="accent-navy-700" />
              Most warnings first
            </label>
          </div>

          <div className="grid gap-6 xl:grid-cols-[1fr_22rem]">
            <Card>
              {loading ? (
                <Loading />
              ) : rows.length === 0 ? (
                <Empty>No students {statusFilter ? 'with this status' : 'are assigned to this examination'}.</Empty>
              ) : (
                <table className="w-full">
                  <thead className="bg-slate-50">
                    <tr>
                      <Th>Student ID</Th>
                      <Th>Name</Th>
                      <Th>Status</Th>
                      <Th>{threshold === 1 ? 'Times left exam' : 'Lifelines used'}</Th>
                      <Th>Browser</Th>
                      <Th>Last activity</Th>
                      <Th>Time left</Th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map(({ s, a, status }) => {
                      const w = a?.warning_count ?? 0;
                      const over = w >= threshold;
                      return (
                        <tr
                          key={`${s.id}-${flash[s.id] ?? 0}`}
                          onClick={() => setSelected(s.id)}
                          className={cx(
                            'cursor-pointer hover:bg-slate-50',
                            !!flash[s.id] && Date.now() - flash[s.id] < 3000 && 'flash-warning',
                            over && 'bg-red-50/60',
                            selected === s.id && 'outline outline-2 -outline-offset-2 outline-navy-400',
                          )}
                        >
                          <Td className="whitespace-nowrap font-mono font-medium text-slate-900">{s.student_no}</Td>
                          <Td className="whitespace-nowrap">{s.full_name}</Td>
                          <Td>
                            <span className="flex items-center gap-2">
                              <Badge color={STATUS_COLOR[status]}>
                                {status === 'locked' && '🔒 '}
                                {LIVE_STATUS_LABEL[status]}
                              </Badge>
                              {!a && exam?.require_admission && isWaiting(s.id) && <Badge color="blue">Waiting</Badge>}
                              {!a && exam?.require_admission && admission[s.id]?.admitted_at && <Badge color="green">Admitted</Badge>}
                              {a?.locked_at && a.status === 'in_progress' && (
                                <Button
                                  size="sm"
                                  variant="danger"
                                  loading={unlocking === a.id}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    void unlock(a);
                                  }}
                                >
                                  Unlock
                                </Button>
                              )}
                              {a?.blocked_by_invigilator && a.status === 'in_progress' && <Badge color="red">Blocked</Badge>}
                              {a && a.status === 'in_progress' && !a.locked_at && (
                                <button
                                  type="button"
                                  title="Lock this student's examination now. Unlock lifts it."
                                  className="rounded border border-red-300 px-1.5 py-0.5 text-[11px] text-red-700 hover:bg-red-50 disabled:opacity-50"
                                  disabled={blocking === a.id}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    void block(a, s);
                                  }}
                                >
                                  {blocking === a.id ? 'Blocking…' : 'Block'}
                                </button>
                              )}
                            </span>
                          </Td>
                          <Td>
                            {w === 0 ? (
                              <span className="text-slate-400">0</span>
                            ) : (
                              <Badge color={over ? 'red' : 'amber'}>
                                {over && '⚠ '}
                                {threshold === 1 ? w : `${w} / ${threshold}`}
                              </Badge>
                            )}
                          </Td>
                          <Td className="text-xs">
                            {a && a.status === 'in_progress' ? (
                              <span className="flex gap-1">
                                <Badge color={a.is_fullscreen ? 'green' : 'red'}>{a.is_fullscreen ? 'Fullscreen' : 'Not fullscreen'}</Badge>
                                {!a.is_visible && <Badge color="red">Tab hidden</Badge>}
                                {a.is_visible && !a.is_focused && <Badge color="amber">Unfocused</Badge>}
                              </span>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </Td>
                          <Td className="text-xs">{a ? fmtShortTime(a.last_activity_at) : '—'}</Td>
                          <Td className="font-mono text-xs">
                            {!a
                              ? '—'
                              : a.status === 'submitted'
                                ? (
                                    <span className="flex items-center gap-2 whitespace-nowrap">
                                      Submitted {fmtShortTime(a.submitted_at)}
                                      <button
                                        type="button"
                                        title="The student submitted by mistake: let them back into the examination"
                                        className="rounded border border-slate-300 px-1.5 py-0.5 font-sans text-[11px] text-slate-600 hover:bg-slate-100"
                                        onClick={(ev) => {
                                          ev.stopPropagation();
                                          void reopen(a, s);
                                        }}
                                      >
                                        Reopen
                                      </button>
                                    </span>
                                  )
                                : (
                                    <span className="flex items-center gap-2 whitespace-nowrap">
                                      {fmtDuration(new Date(a.ends_at).getTime() - now)}
                                      <button
                                        type="button"
                                        title="Give this student extra time (e.g. after their computer shut down)"
                                        className="rounded border border-slate-300 px-1.5 py-0.5 font-sans text-[11px] text-slate-600 hover:bg-slate-100"
                                        onClick={(ev) => {
                                          ev.stopPropagation();
                                          void addTime(a, s);
                                        }}
                                      >
                                        + time
                                      </button>
                                    </span>
                                  )}
                          </Td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </Card>

            <div className="space-y-6">
              {selectedStudent ? (
                <Timeline
                  key={selectedStudent.id}
                  student={selectedStudent}
                  exam={exam}
                  attempt={attempts[selectedStudent.id]}
                  liveEvents={feed}
                  onClose={() => setSelected(null)}
                />
              ) : (
                <Card>
                  <div className="border-b border-slate-200 px-4 py-3 text-sm font-semibold text-slate-900">Recent warnings</div>
                  {warningsFeed.length === 0 ? (
                    <Empty>No warnings recorded.</Empty>
                  ) : (
                    <ul className="max-h-[32rem] divide-y divide-slate-100 overflow-y-auto">
                      {warningsFeed.slice(0, 50).map((e) => (
                        <li key={e.id} className="cursor-pointer px-4 py-2 text-sm hover:bg-slate-50" onClick={() => setSelected(e.student_id)}>
                          <div className="flex justify-between">
                            <span className="font-medium text-slate-900">
                              {e.student_no} <span className="font-normal text-slate-500">{e.student_name}</span>
                            </span>
                            <span className="text-xs text-slate-500">{fmtTime(e.created_at)}</span>
                          </div>
                          <div className="text-xs text-red-700">⚠ {EVENT_LABEL[e.event_type]}</div>
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="border-t border-slate-100 px-4 py-2 text-xs text-slate-500">Click a student to see their full activity timeline.</p>
                </Card>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function Timeline({
  student,
  exam,
  attempt,
  liveEvents,
  onClose,
}: {
  student: Student;
  exam?: Exam;
  attempt?: AttemptRow;
  liveEvents: ActivityEvent[];
  onClose: () => void;
}) {
  const [events, setEvents] = useState<ActivityEvent[] | null>(null);

  useEffect(() => {
    if (!exam) return;
    // Exam events + login events around the exam window.
    const from = new Date(new Date(exam.start_at).getTime() - 3 * 3600_000).toISOString();
    const to = new Date(exam.end_at).toISOString();
    supabase
      .from('activity_events')
      .select('*')
      .eq('student_id', student.id)
      .or(`exam_id.eq.${exam.id},and(exam_id.is.null,created_at.gte.${from},created_at.lte.${to})`)
      .order('created_at')
      .limit(1000)
      .then(({ data }) => setEvents((data as ActivityEvent[]) ?? []));
  }, [student.id, exam]);

  // Merge events that arrive live while the panel is open.
  const merged = useMemo(() => {
    if (!events) return null;
    const ids = new Set(events.map((e) => e.id));
    const extra = liveEvents.filter((e) => e.student_id === student.id && !ids.has(e.id));
    return [...events, ...extra].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
  }, [events, liveEvents, student.id]);

  return (
    <Card>
      <div className="flex items-start justify-between border-b border-slate-200 px-4 py-3">
        <div>
          <div className="text-sm font-semibold text-slate-900">
            {student.student_no} — {student.full_name}
          </div>
          <div className="text-xs text-slate-500">
            Activity timeline ·{' '}
            {(exam?.warning_threshold ?? 3) === 1
              ? `left the exam ${attempt?.warning_count ?? 0} time(s)`
              : `${attempt?.warning_count ?? 0} of ${exam?.warning_threshold ?? 3} lifelines used`}
            {attempt && ` · started ${fmtShortTime(attempt.started_at)}`}
          </div>
        </div>
        <Button size="sm" variant="ghost" onClick={onClose}>
          ✕
        </Button>
      </div>
      {!merged ? (
        <Loading />
      ) : merged.length === 0 ? (
        <Empty>No activity yet.</Empty>
      ) : (
        <ol className="max-h-[36rem] space-y-0 overflow-y-auto px-4 py-3">
          {merged.map((e) => (
            <li key={e.id} className="flex gap-3 py-1 text-sm">
              <span className="w-24 shrink-0 whitespace-nowrap font-mono text-xs leading-5 text-slate-500">{fmtTime(e.created_at)}</span>
              <span
                className={cx(
                  'leading-5',
                  e.is_warning || e.event_type === 'exam_locked' || e.event_type === 'exam_blocked'
                    ? 'font-medium text-red-700'
                    : e.event_type === 'exam_unlocked' || e.event_type === 'exam_reopened'
                      ? 'font-medium text-emerald-700'
                      : 'text-slate-700',
                )}
              >
                {e.is_warning && '⚠ '}
                {(e.event_type === 'exam_locked' || e.event_type === 'exam_blocked') && '🔒 '}
                {EVENT_LABEL[e.event_type]}
                {e.is_warning &&
                  e.details?.warning_number != null &&
                  Number(e.details.warning_limit ?? exam?.warning_threshold ?? 3) > 1 &&
                  ` — lifeline ${String(e.details.warning_number)} of ${String(e.details.warning_limit ?? exam?.warning_threshold ?? 3)} used`}
                {e.event_type === 'code_compiled' && e.details?.status != null && (
                  <span className="text-xs text-slate-500"> ({String(e.details.question_title ?? '')}: {String(e.details.status).replace('_', ' ')})</span>
                )}
                {e.event_type === 'reconnected' && e.details?.offline_seconds != null && (
                  <span className="text-xs text-slate-500"> (offline {String(e.details.offline_seconds)} s)</span>
                )}
                {Boolean(e.details?.merged_with_previous_warning) && (
                  <span className="text-xs text-slate-500"> (same incident as previous warning)</span>
                )}
                {Boolean(e.details?.late) && <span className="text-xs text-red-600"> (after time limit)</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

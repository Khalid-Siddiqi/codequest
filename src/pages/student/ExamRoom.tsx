import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { callFunction, errorMessage, supabase } from '../../lib/supabase';
import type { Attempt, Exam, Language, RunResult, Submission } from '../../lib/types';
import { LANGUAGE_LABEL, applyServerTime, guessCLanguage, questionHeading, questionLabel, cx, fmtDateTime, fmtDuration, fmtMarks, fmtTime, serverNow, syncServerClock } from '../../lib/utils';
import { enterFullscreen, fullscreenSupported, useExamMonitor } from '../../hooks/useExamMonitor';
import { usePanelSize } from '../../hooks/usePanelSize';
import CodeEditor, { type EditorInstance } from '../../components/CodeEditor';
import OutputPanel from '../../components/OutputPanel';
import { Alert, Button, Loading, Modal, Spinner } from '../../components/ui';
import { Emblem, Logo } from '../../components/Logo';
import ReferencePdfs, { useExamResources } from '../../components/ReferencePdfs';
import QuestionText from '../../components/QuestionText';

type Phase = 'loading' | 'intro' | 'resume' | 'running' | 'submitted' | 'error';
type Conn = 'online' | 'saving' | 'offline';
type SaveKind = 'autosave' | 'manual' | 'navigate' | 'compile';

interface Backup {
  [questionId: string]: { code: string; ts: number; dirty: boolean };
}

const HEARTBEAT_MS = 20_000;
const TYPING_SAVE_MS = 3_000;
const ADMISSION_POLL_MS = 3_000;
/** Server answer when this Student ID's exam is tied to a different computer. */
const OTHER_COMPUTER = /another computer/i;
const backupKey = (attemptId: string) => `exam-backup:${attemptId}`;

// Adjustable layout (pixels): default size and largest size of each panel.
const QUESTION_W = () => 380;
const QUESTION_MAX = () => window.innerWidth * 0.65;
const BOTTOM_H = () => Math.round((window.innerHeight - 88) * 0.34);
const BOTTOM_MAX = () => window.innerHeight - 48 - 40 - 120; // header, editor toolbar, keep 120 px of editor
const STDIN_W = () => 260;
const STDIN_MAX = () => window.innerWidth * 0.5;

const langKey = (attemptId: string) => `cq-lang-${attemptId}`;
function readLangs(attemptId: string): Record<string, Language> {
  try {
    return JSON.parse(localStorage.getItem(langKey(attemptId)) ?? '{}') as Record<string, Language>;
  } catch {
    return {};
  }
}
function readBackup(attemptId: string): Backup {
  try {
    return JSON.parse(localStorage.getItem(backupKey(attemptId)) ?? '{}') as Backup;
  } catch {
    return {};
  }
}

export default function ExamRoom() {
  const { examId } = useParams();
  const { profile } = useAuth();
  const navigate = useNavigate();

  const [phase, setPhase] = useState<Phase>('loading');
  const [exam, setExam] = useState<Exam | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [autosaveSeconds, setAutosaveSeconds] = useState(20);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  // Waiting room: null = still checking, false = waiting for the invigilator.
  const [admitted, setAdmitted] = useState<boolean | null>(null);
  // Why not admitted: 'waiting' (waiting room) or 'other_device' (ID in use on another computer).
  const [admitReason, setAdmitReason] = useState<string | null>(null);

  // The invigilator moved this exam to another computer: stop here.
  function shutOut() {
    setError(
      'This examination is now open on another computer (allowed by the invigilator), so it cannot continue on this one. You can close this page.',
    );
    setPhase('error');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }

  // Answers
  const [codes, setCodes] = useState<Record<string, string>>({});
  const codesRef = useRef<Record<string, string>>({});
  const dirtyRef = useRef<Set<string>>(new Set());
  const [dirtyTick, setDirtyTick] = useState(0);
  const [current, setCurrent] = useState(0);
  const [conn, setConn] = useState<Conn>('online');
  const [lastSaved, setLastSaved] = useState<number | null>(null);
  const [saveError, setSaveError] = useState('');

  // Compiler
  const [stdin, setStdin] = useState<Record<string, string>>({});
  // C/C++ exams: compiler picked per question ('c' = gcc, 'cpp' = g++).
  const [langs, setLangs] = useState<Record<string, Language>>({});
  const [results, setResults] = useState<Record<string, RunResult | null>>({});
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState('');

  // Submission
  const [confirmSubmit, setConfirmSubmit] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const autoSubmitted = useRef(false);

  const [, setTick] = useState(0);
  const activeRef = useRef(true);
  const editorRef = useRef<EditorInstance | null>(null);

  const monitoring = phase === 'running' && !submitting;
  const monitor = useExamMonitor(examId, monitoring);

  // Lifelines: every counted warning uses one. When none are left the server
  // locks the attempt until the invigilator unlocks it (the timer keeps running).
  const lifelineLimit = exam?.warning_threshold ?? 3;
  const lockEveryExit = !!exam?.lock_every_exit;
  const lifelinesUsed = monitor.warningCount ?? attempt?.warning_count ?? 0;
  const lifelinesLeft = Math.max(0, lifelineLimit - lifelinesUsed);
  const locked = phase === 'running' && (monitor.locked ?? !!attempt?.locked_at);
  // The lock was set by the invigilator (Block), not by running out of lifelines.
  const [blockedState, setBlocked] = useState<boolean | null>(null);
  const blocked = blockedState ?? !!attempt?.blocked_by_invigilator;
  const lockedRef = useRef(false);
  lockedRef.current = locked;

  // Adjustable layout: question panel width, output/input height, input width.
  const questionPanel = usePanelSize('exam.layout.question', QUESTION_W, 240, QUESTION_MAX, 'right');
  const bottomPanel = usePanelSize('exam.layout.bottom', BOTTOM_H, 96, BOTTOM_MAX, 'up');
  const stdinPanel = usePanelSize('exam.layout.stdin', STDIN_W, 160, STDIN_MAX, 'left');

  const questions = useMemo(() => attempt?.questions ?? [], [attempt]);
  const q = questions[current];

  // Reference PDFs (optional): shown in the left panel instead of the question.
  const pdfs = useExamResources(examId, phase === 'running');
  const [leftTab, setLeftTab] = useState<'question' | 'pdfs'>('question');

  // ------------------------------------------------------------------ load
  useEffect(() => {
    (async () => {
      await syncServerClock();
      const [ex, at, st] = await Promise.all([
        supabase.from('exams').select('*').eq('id', examId).maybeSingle(),
        supabase.from('exam_attempts').select('*').eq('exam_id', examId).maybeSingle(),
        supabase.from('app_settings').select('autosave_seconds').eq('id', 1).single(),
      ]);
      if (ex.error || !ex.data) {
        setError(ex.error ? errorMessage(ex.error) : 'This examination is not available to you.');
        setPhase('error');
        return;
      }
      setExam(ex.data as Exam);
      if (st.data) setAutosaveSeconds(st.data.autosave_seconds);
      const a = at.data as Attempt | null;
      if (a) {
        setAttempt(a);
        setPhase(a.status === 'submitted' ? 'submitted' : 'resume');
      } else setPhase('intro');
    })();
  }, [examId]);

  // ------------------------------------------------------------------ answers
  const writeBackup = useCallback(
    (qid: string, dirty: boolean) => {
      if (!attempt) return;
      try {
        const b = readBackup(attempt.id);
        b[qid] = { code: codesRef.current[qid] ?? '', ts: serverNow(), dirty };
        localStorage.setItem(backupKey(attempt.id), JSON.stringify(b));
      } catch {
        /* storage full or disabled */
      }
    },
    [attempt],
  );

  async function loadAnswers(a: Attempt) {
    const { data, error } = await supabase.from('submissions').select('*').eq('attempt_id', a.id);
    if (error) throw error;
    const backup = readBackup(a.id);
    const next: Record<string, string> = {};
    const res: Record<string, RunResult | null> = {};
    const input: Record<string, string> = {};
    const picked: Record<string, Language> = {};
    const savedLangs = readLangs(a.id);
    dirtyRef.current = new Set();
    for (const qq of a.questions) {
      const s = (data as Submission[]).find((x) => x.question_id === qq.id);
      const b = backup[qq.id];
      // Recover unsaved local edits (refresh / network loss) if newer than the server copy.
      if (b && b.dirty && (!s || b.ts > new Date(s.saved_at).getTime())) {
        next[qq.id] = b.code;
        dirtyRef.current.add(qq.id);
      } else {
        next[qq.id] = s?.source_code ?? qq.starter_code ?? '';
      }
      res[qq.id] = s?.last_compile ?? null;
      input[qq.id] = s?.last_compile?.stdin ?? qq.sample_input ?? '';
      // Picked on this computer > the compiler of the last Run > what the starter code is written in.
      picked[qq.id] =
        savedLangs[qq.id] ??
        (a.language === 'python' ? a.language : s?.compile_count ? s.language : guessCLanguage(qq.starter_code, a.language));
    }
    codesRef.current = next;
    setCodes(next);
    setResults(res);
    setStdin(input);
    setLangs(picked);
    setDirtyTick((n) => n + 1);
  }

  const saveQuestion = useCallback(
    async (qid: string, kind: SaveKind): Promise<boolean> => {
      if (!attempt || lockedRef.current) return false; // locked: code stays on this computer until unlocked
      if (kind !== 'manual' && !dirtyRef.current.has(qid)) return true;
      const code = codesRef.current[qid] ?? '';
      setConn('saving');
      const { error } = await supabase.rpc('save_answer', {
        p_attempt_id: attempt.id,
        p_question_id: qid,
        p_source_code: code,
        p_kind: kind,
      });
      if (error) {
        if (OTHER_COMPUTER.test(error.message)) {
          shutOut();
          return false;
        }
        if (/submitted/i.test(error.message)) {
          setPhase('submitted');
          return false;
        }
        if (/locked/i.test(error.message)) {
          monitor.setLocked(true);
          setConn('online');
          return false;
        }
        if (/time is over/i.test(error.message)) {
          setConn('online');
          setSaveError('Time is over — changes can no longer be saved.');
          return false;
        }
        setConn('offline');
        return false;
      }
      if (codesRef.current[qid] === code) {
        dirtyRef.current.delete(qid);
        writeBackup(qid, false);
        setDirtyTick((n) => n + 1);
      }
      setConn('online');
      setSaveError('');
      setLastSaved(Date.now());
      return true;
    },
    [attempt, writeBackup],
  );

  const saveAllDirty = useCallback(
    async (kind: SaveKind) => {
      for (const qid of [...dirtyRef.current]) await saveQuestion(qid, kind);
    },
    [saveQuestion],
  );

  // Save to the server a few seconds after the student stops typing, so a
  // computer that shuts down loses at most those seconds.
  const typingSaveRef = useRef<number | undefined>(undefined);

  function onCodeChange(value: string) {
    if (!q) return;
    codesRef.current = { ...codesRef.current, [q.id]: value };
    setCodes(codesRef.current);
    if (!dirtyRef.current.has(q.id)) {
      dirtyRef.current.add(q.id);
      setDirtyTick((n) => n + 1);
    }
    writeBackup(q.id, true);
    activeRef.current = true;
    const qid = q.id;
    window.clearTimeout(typingSaveRef.current);
    typingSaveRef.current = window.setTimeout(() => void saveQuestion(qid, 'autosave'), TYPING_SAVE_MS);
  }

  function goTo(i: number) {
    if (i === current || i < 0 || i >= questions.length) return;
    if (q) void saveQuestion(q.id, 'navigate');
    setCurrent(i);
    setRunError('');
  }

  // ------------------------------------------------------------------ waiting room / one computer
  // While the student is on the start page the server is told every few
  // seconds that they are waiting; it answers once they may start or resume:
  // after the invigilator admits them, or — when the exam is already tied to
  // another computer — after the invigilator allows this computer.
  useEffect(() => {
    if ((phase !== 'intro' && phase !== 'resume') || !exam) return;
    let stopped = false;
    const check = async () => {
      const { data, error } = await supabase.rpc('request_admission', { p_exam_id: exam.id });
      if (stopped || error) return;
      const r = data as { admitted: boolean; reason?: string };
      setAdmitted(r.admitted);
      setAdmitReason(r.admitted ? null : (r.reason ?? 'waiting'));
      if (r.admitted) clearInterval(timer);
    };
    void check();
    const timer = setInterval(check, ADMISSION_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [phase, exam]);

  // ------------------------------------------------------------------ start / resume
  async function begin() {
    // requestFullscreen must run synchronously inside the click handler.
    const fsPromise = enterFullscreen();
    setStarting(true);
    setError('');
    try {
      await fsPromise;
      const { data, error } = await supabase.rpc('start_exam', { p_exam_id: examId });
      if (error) throw error;
      const a = data as Attempt;
      setAttempt(a);
      if (a.status === 'submitted') {
        setPhase('submitted');
        return;
      }
      await loadAnswers(a);
      await syncServerClock();
      setPhase('running');
    } catch (e) {
      const msg = errorMessage(e);
      // The panels on the start page explain these two; polling continues.
      if (/admits you/i.test(msg)) {
        setAdmitted(false);
        setAdmitReason('waiting');
      } else if (OTHER_COMPUTER.test(msg)) {
        setAdmitted(false);
        setAdmitReason('other_device');
      } else setError(msg);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    } finally {
      setStarting(false);
    }
  }

  // ------------------------------------------------------------------ background tasks while running
  useEffect(() => {
    if (phase !== 'running' || !attempt) return;

    const autosave = setInterval(() => void saveAllDirty('autosave'), autosaveSeconds * 1000);
    const retry = setInterval(() => {
      if (dirtyRef.current.size && navigator.onLine) void saveAllDirty('autosave');
    }, 7000);

    const heartbeat = async () => {
      const t0 = Date.now();
      const active = activeRef.current;
      activeRef.current = false;
      const { data, error } = await supabase.rpc('heartbeat', { p_attempt_id: attempt.id, p_active: active });
      if (error) {
        if (OTHER_COMPUTER.test(error.message)) return shutOut();
        setConn('offline');
        return;
      }
      const r = data as { server_time: string; status: string; ends_at: string; warning_count: number; locked?: boolean; blocked?: boolean };
      if (typeof r.blocked === 'boolean') setBlocked(r.blocked);
      applyServerTime(r.server_time, t0);
      // The invigilator may have given extra time.
      if (r.ends_at)
        setAttempt((prev) =>
          prev && new Date(prev.ends_at).getTime() !== new Date(r.ends_at).getTime() ? { ...prev, ends_at: r.ends_at } : prev,
        );
      monitor.setWarningCount(r.warning_count);
      if (typeof r.locked === 'boolean') monitor.setLocked(r.locked);
      if (r.status === 'submitted') setPhase('submitted');
      setConn((c) => (c === 'offline' ? 'online' : c));
    };
    void heartbeat();
    const hb = setInterval(heartbeat, HEARTBEAT_MS);

    const tick = setInterval(() => setTick((n) => n + 1), 1000);
    const markActive = () => (activeRef.current = true);
    const onOffline = () => setConn('offline');
    const onOnline = () => void saveAllDirty('autosave');
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current.size) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    // Search is allowed, but only inside the code editor: the browser's own find
    // bar takes focus away from the page, which would count as leaving it (and lock).
    // Ctrl/Cmd+F, Ctrl/Cmd+G and F3 always open the editor's search box instead;
    // Ctrl/Cmd+H opens its find-and-replace (in the browser it would open History).
    const onFindKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      const find = (mod && !e.altKey && (k === 'f' || k === 'g')) || e.key === 'F3';
      const replace = mod && !e.altKey && k === 'h';
      if (!find && !replace) return;
      e.preventDefault();
      e.stopPropagation();
      const ed = editorRef.current;
      if (!ed) return;
      ed.focus();
      void ed.getAction(replace && !lockedRef.current ? 'editor.action.startFindReplaceAction' : 'actions.find')?.run();
    };
    window.addEventListener('keydown', onFindKey, true);
    window.addEventListener('keydown', markActive);
    window.addEventListener('mousedown', markActive);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      clearInterval(autosave);
      clearInterval(retry);
      clearInterval(hb);
      clearInterval(tick);
      window.clearTimeout(typingSaveRef.current);
      window.removeEventListener('keydown', onFindKey, true);
      window.removeEventListener('keydown', markActive);
      window.removeEventListener('mousedown', markActive);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('beforeunload', beforeUnload);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, attempt, autosaveSeconds, saveAllDirty]);

  // ------------------------------------------------------------------ lock
  // While locked: the editor is read-only and the server is asked every few
  // seconds whether the invigilator has unlocked the examination.
  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly: locked });
    if (!locked || !attempt) return;
    (document.activeElement as HTMLElement | null)?.blur?.();
    const poll = setInterval(async () => {
      const { data } = await supabase.rpc('heartbeat', { p_attempt_id: attempt.id, p_active: false });
      const r = data as { status: string; warning_count: number; locked?: boolean; blocked?: boolean } | null;
      if (!r) return;
      if (typeof r.blocked === 'boolean') setBlocked(r.blocked);
      monitor.setWarningCount(r.warning_count);
      if (typeof r.locked === 'boolean') monitor.setLocked(r.locked);
      if (r.status === 'submitted') setPhase('submitted');
    }, 4000);
    return () => clearInterval(poll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locked, attempt]);

  // ------------------------------------------------------------------ compile
  async function compile() {
    if (!q || !attempt || running || lockedRef.current || q.allow_run === false) return;
    setRunning(true);
    setRunError('');
    try {
      dirtyRef.current.add(q.id);
      await saveQuestion(q.id, 'compile');
      const r = await callFunction<RunResult>('compile', {
        attempt_id: attempt.id,
        question_id: q.id,
        source_code: codesRef.current[q.id] ?? '',
        stdin: stdin[q.id] ?? '',
        language: qLang,
      });
      setResults((prev) => ({ ...prev, [q.id]: r }));
    } catch (e) {
      if (OTHER_COMPUTER.test(errorMessage(e))) return shutOut();
      setRunError(errorMessage(e));
    } finally {
      setRunning(false);
    }
  }

  // ------------------------------------------------------------------ submit
  const submit = useCallback(
    async (auto: boolean) => {
      if (!attempt) return;
      setSubmitting(true);
      setSubmitError('');
      const answers = attempt.questions.map((x) => ({ question_id: x.id, source_code: codesRef.current[x.id] ?? '' }));
      for (let tryNo = 0; tryNo < 4; tryNo++) {
        const { data, error } = await supabase.rpc('submit_exam', { p_attempt_id: attempt.id, p_answers: answers });
        if (!error) {
          setAttempt(data as Attempt);
          try {
            localStorage.removeItem(backupKey(attempt.id));
          } catch {
            /* ignore */
          }
          dirtyRef.current.clear();
          setConfirmSubmit(false);
          setPhase('submitted');
          setSubmitting(false);
          if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
          return;
        }
        await new Promise((r) => setTimeout(r, 1500 * (tryNo + 1)));
      }
      setSubmitting(false);
      setSubmitError(
        auto
          ? 'Time is up, but the submission could not reach the server. Your code is kept on this computer — the page will keep retrying. Do not close it.'
          : 'Could not submit — check the network. Your code is kept on this computer. Try again.',
      );
      if (auto) autoSubmitted.current = false; // allow the timer to retry
    },
    [attempt],
  );

  const remaining = attempt ? new Date(attempt.ends_at).getTime() - serverNow() : 0;
  useEffect(() => {
    if (phase === 'running' && remaining <= 0 && !autoSubmitted.current && !submitting) {
      autoSubmitted.current = true;
      void submit(true);
    }
  }, [phase, remaining, submit, submitting]);

  // No copy / cut / paste / drag-and-drop / right-click anywhere on the exam page,
  // so code cannot be moved between questions (e.g. from a "Run is off" question
  // into one that runs) or brought in from outside. Students type everything.
  const [clipNote, setClipNote] = useState(false);
  useEffect(() => {
    if (phase !== 'running') return;
    let t: number | undefined;
    const block = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      setClipNote(true);
      window.clearTimeout(t);
      t = window.setTimeout(() => setClipNote(false), 2500);
    };
    const events = ['copy', 'cut', 'paste', 'drop', 'dragstart', 'contextmenu'] as const;
    events.forEach((ev) => document.addEventListener(ev, block, true));
    return () => {
      events.forEach((ev) => document.removeEventListener(ev, block, true));
      window.clearTimeout(t);
    };
  }, [phase]);

  // Submitted by mistake: the invigilator can reopen the examination (Rules.md).
  // The submitted page checks every few seconds and offers "Resume" when it is reopened.
  useEffect(() => {
    if (phase !== 'submitted' || !attempt) return;
    const t = setInterval(async () => {
      const { data } = await supabase.from('exam_attempts').select('*').eq('id', attempt.id).maybeSingle();
      const a = data as Attempt | null;
      if (a && a.status === 'in_progress') {
        autoSubmitted.current = false;
        setSubmitError('');
        setAttempt(a);
        setPhase('resume');
      }
    }, 5000);
    return () => clearInterval(t);
  }, [phase, attempt]);

  // ------------------------------------------------------------------ render helpers
  void dirtyTick;
  const isPython = attempt?.language === 'python';
  const qLang: Language = (q && langs[q.id]) || attempt?.language || 'cpp';
  const ext = qLang === 'c' ? 'c' : qLang === 'python' ? 'py' : 'cpp';
  function pickLang(l: Language) {
    if (!q || !attempt || l === qLang) return;
    setLangs((prev) => {
      const next = { ...prev, [q.id]: l };
      try {
        localStorage.setItem(langKey(attempt.id), JSON.stringify(next));
      } catch {
        /* storage full or blocked: the choice still applies until reload */
      }
      return next;
    });
  }
  const lowTime = remaining < 5 * 60_000;
  const needsFullscreen = monitoring && fullscreenSupported() && !monitor.isFullscreen;

  if (phase === 'loading') return <Loading label="Loading examination…" />;

  if (phase === 'error')
    return (
      <CenteredCard>
        <Alert>{error}</Alert>
        <Link to="/student" className="mt-4 inline-block text-sm text-navy-600 hover:underline">
          ← Back to my examinations
        </Link>
      </CenteredCard>
    );

  if (phase === 'submitted')
    return (
      <CenteredCard>
        <div className="text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 text-2xl text-emerald-700">✓</div>
          <h1 className="text-lg font-semibold text-slate-900">Examination submitted</h1>
          <p className="mt-1 text-sm text-slate-600">{exam?.title}</p>
          {attempt?.submitted_at && <p className="mt-1 text-sm text-slate-500">Submitted at {fmtDateTime(attempt.submitted_at)}</p>}
          <p className="mt-3 text-sm text-slate-600">Your answers have been saved. You may now close this page or sign out.</p>
          <p className="mt-2 text-xs text-slate-500">
            Submitted by mistake? Tell the invigilator and keep this page open. If they reopen your examination, a Resume button appears here.
          </p>
          <Button className="mt-5" variant="secondary" onClick={() => navigate('/student')}>
            Back to my examinations
          </Button>
        </div>
      </CenteredCard>
    );

  if (phase === 'intro' || phase === 'resume') {
    const now = serverNow();
    const notOpen = exam && now < new Date(exam.start_at).getTime();
    const closed = exam && (now >= new Date(exam.end_at).getTime() || exam.status === 'completed');
    const otherComputer = admitted === false && admitReason === 'other_device';
    const waitingRoom = phase === 'intro' && !!exam?.require_admission && !notOpen && !closed && !otherComputer;
    const canStart = admitted === true && (phase === 'resume' || (!notOpen && !closed));
    return (
      <CenteredCard wide>
        <h1 className="text-xl font-semibold text-slate-900">{exam?.title}</h1>
        <p className="mt-1 text-sm text-slate-600">
          {exam?.course} · {exam && LANGUAGE_LABEL[exam.language]} · {exam?.duration_minutes} minutes
        </p>
        {exam?.description && <QuestionText text={exam.description} className="mt-4" />}

        <div className="mt-5 rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <div className="font-semibold">Before you start</div>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>The examination opens in fullscreen mode. Stay in fullscreen until you submit.</li>
            <li>
              Leaving fullscreen, switching to another tab or window, or losing the connection is <b>recorded and shown to the invigilator</b>.
            </li>
            {lifelineLimit === 1 ? (
              <li>
                <b>Leaving fullscreen or switching to another tab or application locks your examination immediately.</b> Only the
                invigilator can unlock it, and the timer keeps running while it is locked.
              </li>
            ) : lockEveryExit ? (
              <li>
                You have <b>{lifelineLimit} lifelines</b>.{' '}
                <b>Every time you leave fullscreen or switch to another tab or application, your examination is locked</b> and one lifeline is
                used. Only the invigilator can unlock it, and the timer keeps running while it is locked.
              </li>
            ) : (
              <li>
                You have <b>{lifelineLimit} lifelines</b>. Each time you leave fullscreen or switch to another tab or application, one lifeline is
                used. When all are used, <b>your examination is locked</b> until the invigilator unlocks it — and the timer keeps running.
              </li>
            )}
            <li>The timer starts when you press Start and keeps running even if you leave the page or reload it.</li>
            <li>
              Your code is saved automatically a few seconds after you stop typing. If your computer shuts down or the browser closes, open
              the website again on the same computer and press <b>Resume</b> — your saved code and remaining time are kept.
            </li>
            <li>
              Your Student ID works on <b>one computer only</b>. Continuing on a different computer needs the invigilator's permission.
            </li>
            <li>When the time is over, your answers are submitted automatically.</li>
          </ul>
        </div>

        {waitingRoom && admitted !== true && (
          <div className="mt-4 flex items-center gap-3 rounded-md border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-900">
            <Spinner />
            <div>
              <div className="font-semibold">Waiting for the invigilator to admit you…</div>
              <div>Keep this page open. The Start button turns on by itself as soon as you are admitted.</div>
            </div>
          </div>
        )}
        {waitingRoom && admitted === true && (
          <Alert kind="success" className="mt-4">
            <b>You have been admitted.</b> Press Start when you are ready.
          </Alert>
        )}
        {otherComputer && (
          <div className="mt-4 flex items-center gap-3 rounded-md border-2 border-amber-400 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <Spinner />
            <div>
              <div className="font-semibold">This Student ID is already in use on another computer.</div>
              <div>
                Each Student ID can take the examination on one computer only. If your computer shut down or you were moved to this
                computer, ask the invigilator to allow it. Keep this page open — the button turns on by itself.
              </div>
            </div>
          </div>
        )}

        {phase === 'resume' && attempt && (
          <Alert kind="info" className="mt-4">
            You already started this examination at {fmtTime(attempt.started_at)}. Time remaining:{' '}
            <b>{fmtDuration(new Date(attempt.ends_at).getTime() - now)}</b>.
          </Alert>
        )}
        {notOpen && phase === 'intro' && <Alert kind="info" className="mt-4">This examination opens at {fmtDateTime(exam!.start_at)}.</Alert>}
        {closed && phase === 'intro' && <Alert className="mt-4">This examination is closed.</Alert>}
        {!fullscreenSupported() && (
          <Alert kind="warning" className="mt-4">
            This browser does not support fullscreen mode. Please use an up-to-date Chrome, Edge or Firefox.
          </Alert>
        )}
        {error && <Alert className="mt-4">{error}</Alert>}

        <div className="mt-6 flex items-center justify-between">
          <Link to="/student" className="text-sm text-slate-500 hover:underline">
            ← Back
          </Link>
          <Button onClick={begin} loading={starting} disabled={!canStart}>
            {phase === 'resume' ? 'Resume examination (fullscreen)' : 'Start examination'}
          </Button>
        </div>
      </CenteredCard>
    );
  }

  // ------------------------------------------------------------------ running
  const result = q ? results[q.id] : null;
  const unsaved = dirtyRef.current.size;

  return (
    <div className="flex h-screen flex-col bg-slate-900 text-slate-100">
      {/* Top navigation */}
      <header className="flex h-12 shrink-0 items-center gap-4 border-b border-slate-700 bg-navy-950 px-4 text-sm">
        <Emblem className="h-5 w-auto shrink-0" />
        <div className="min-w-0 flex-1 truncate font-semibold">{exam?.title}</div>
        <div className="font-mono text-slate-300">{profile?.student_no}</div>
        <div
          className={cx(
            'rounded px-2.5 py-1 font-mono text-base font-semibold tabular-nums',
            remaining <= 0 ? 'bg-red-700' : lowTime ? 'bg-amber-600 text-white' : 'bg-slate-800',
          )}
          title="Time remaining (server time)"
        >
          {fmtDuration(remaining)}
        </div>
        <ConnBadge conn={conn} unsaved={unsaved} lastSaved={lastSaved} />
        <span className={cx('flex items-center gap-1.5 text-xs', monitor.isFullscreen ? 'text-emerald-400' : 'text-red-400')}>
          <span className={cx('h-2 w-2 rounded-full', monitor.isFullscreen ? 'bg-emerald-400' : 'bg-red-500')} />
          {monitor.isFullscreen ? 'Fullscreen' : 'Not fullscreen'}
        </span>
        {lifelineLimit === 1 ? (
          <span className="text-xs text-amber-300" title="Leaving fullscreen or switching to another tab or application locks the examination.">
            🔒 Leaving fullscreen locks the exam
          </span>
        ) : (
        <span
          className="flex items-center gap-1 text-xs"
          title={
            lockEveryExit
              ? 'Every time you leave fullscreen or switch to another tab or application, the examination is locked and one lifeline is used.'
              : 'Each time you leave fullscreen or switch to another tab or application, one lifeline is used. With none left, the examination is locked.'
          }
        >
          {lockEveryExit && <span className="text-amber-300">🔒 Every exit locks ·</span>}
          <span className="text-slate-400">Lifelines</span>
          {lifelineLimit <= 10 &&
            Array.from({ length: lifelineLimit }, (_, i) => (
              <span key={i} className={cx('text-sm leading-none', i < lifelinesLeft ? 'text-red-500' : 'text-slate-600')}>
                ♥
              </span>
            ))}
          <span className={cx('font-mono', lifelinesLeft === 0 ? 'text-red-400' : 'text-slate-300')}>
            {lifelinesLeft}/{lifelineLimit}
          </span>
        </span>
        )}
        <Button size="sm" variant="success" onClick={() => setConfirmSubmit(true)} disabled={submitting || locked}>
          Submit
        </Button>
      </header>
      {(saveError || submitError) && <div className="bg-red-800 px-4 py-1.5 text-sm text-white">{submitError || saveError}</div>}

      <div className="flex min-h-0 flex-1">
        {/* Left panel: question */}
        <aside style={{ width: questionPanel.size }} className="flex shrink-0 flex-col bg-slate-50 text-slate-900">
          {pdfs.length > 0 && (
            <div className="flex border-b border-slate-200 bg-white text-sm font-medium">
              {(['question', 'pdfs'] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setLeftTab(t)}
                  className={cx(
                    'flex-1 px-3 py-2',
                    leftTab === t ? 'border-b-2 border-navy-700 text-navy-800' : 'text-slate-500 hover:bg-slate-100',
                  )}
                >
                  {t === 'question' ? 'Question' : `Reference PDFs (${pdfs.length})`}
                </button>
              ))}
            </div>
          )}
          {leftTab === 'pdfs' && pdfs.length > 0 ? (
            <ReferencePdfs files={pdfs} />
          ) : (
          <>
          <nav className="flex flex-wrap gap-1.5 border-b border-slate-200 p-3">
            {questions.map((x, i) => (
              <button
                key={x.id}
                onClick={() => goTo(i)}
                className={cx(
                  'relative rounded-md border px-3 py-1.5 text-sm font-medium',
                  i === current ? 'border-navy-700 bg-navy-700 text-white' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100',
                )}
                title={`${x.title} (${fmtMarks(x.marks)} marks)`}
              >
                {questionLabel(x.title, i)}
                {dirtyRef.current.has(x.id) && <span className="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-amber-400" title="Unsaved changes" />}
              </button>
            ))}
          </nav>
          {q && (
            <div className="flex-1 overflow-y-auto p-4">
              <div className="flex items-start justify-between gap-2">
                <h2 className="text-base font-semibold">{questionHeading(q.title, current)}</h2>
                <span className="shrink-0 rounded bg-navy-100 px-2 py-0.5 text-xs font-semibold text-navy-800">{fmtMarks(q.marks)} marks</span>
              </div>
              <QuestionText text={q.description} className="mt-3" />
              {q.instructions && (
                <div className="mt-4 rounded-md border border-brand-200 bg-brand-50 p-3">
                  <div className="text-xs font-semibold uppercase tracking-wide text-brand-800">Instructions</div>
                  <p className="prose-question mt-1 text-brand-950">{q.instructions}</p>
                </div>
              )}
              {(q.sample_input || q.sample_output) && (
                <div className="mt-4 space-y-2">
                  {q.sample_input && (
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Sample input</div>
                      <pre className="mt-1 rounded bg-slate-200 p-2 font-mono text-xs whitespace-pre-wrap">{q.sample_input}</pre>
                    </div>
                  )}
                  {q.sample_output && (
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Sample output</div>
                      <pre className="mt-1 rounded bg-slate-200 p-2 font-mono text-xs whitespace-pre-wrap">{q.sample_output}</pre>
                    </div>
                  )}
                </div>
              )}
              <div className="mt-4 text-xs text-slate-500">
                Limits: {q.time_limit_seconds} s CPU time · {Math.round(q.memory_limit_kb / 1024)} MB memory · {attempt?.compiler_standard}
              </div>
            </div>
          )}
          <div className="flex justify-between border-t border-slate-200 p-3">
            <Button size="sm" variant="secondary" disabled={current === 0} onClick={() => goTo(current - 1)}>
              ← Previous
            </Button>
            <Button size="sm" variant="secondary" disabled={current >= questions.length - 1} onClick={() => goTo(current + 1)}>
              Next →
            </Button>
          </div>
          </>
          )}
        </aside>
        <DragHandle axis="x" label="Resize the question panel" {...questionPanel.handle} />

        {/* Main + bottom panels */}
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-10 shrink-0 items-center gap-2 border-b border-slate-700 bg-slate-800 px-3">
            {isPython ? (
              <span className="text-xs text-slate-400">
                {attempt && LANGUAGE_LABEL[attempt.language]} · main.{ext}
              </span>
            ) : (
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <div className="flex overflow-hidden rounded border border-slate-600" role="group" aria-label="Compiler">
                  {(['c', 'cpp'] as const).map((l) => (
                    <button
                      key={l}
                      type="button"
                      onClick={() => pickLang(l)}
                      disabled={running}
                      aria-pressed={qLang === l}
                      title={l === 'c' ? 'Compile this question as C with gcc' : 'Compile this question as C++ with g++'}
                      className={`px-2 py-1 font-semibold ${qLang === l ? 'bg-brand-600 text-white' : 'text-slate-300 hover:bg-slate-700'}`}
                    >
                      {l === 'c' ? 'C (gcc)' : 'C++ (g++)'}
                    </button>
                  ))}
                </div>
                <span>main.{ext}</span>
              </div>
            )}
            <div className="ml-auto flex gap-2">
              <Button size="sm" variant="dark" onClick={() => setConfirmReset(true)}>
                Reset to starter code
              </Button>
              {!isPython && (
                <Button
                  size="sm"
                  variant="dark"
                  onClick={() => editorRef.current?.getAction('editor.action.formatDocument')?.run()}
                >
                  Format
                </Button>
              )}
              <Button size="sm" variant="secondary" onClick={() => q && saveQuestion(q.id, 'manual')} title="Ctrl+S">
                Save
              </Button>
              {q?.allow_run === false ? (
                <span className="rounded border border-slate-600 px-2 py-1 text-xs text-slate-300" title="This question is answered in writing: running code is turned off.">
                  Written answer: Run is off
                </span>
              ) : (
                <Button size="sm" onClick={compile} loading={running} title="Ctrl+Enter">
                  {isPython ? '▶ Run' : <>▶ Compile &amp; Run</>}
                </Button>
              )}
            </div>
          </div>
          <div className="min-h-0 flex-1">
            {q && (
              <CodeEditor
                key={`${q.id}-${ext}`}
                path={`${attempt?.id}/q${current + 1}.${ext}`}
                value={codes[q.id] ?? ''}
                language={qLang}
                onChange={onCodeChange}
                onMount={(ed) => {
                  editorRef.current = ed;
                  ed.updateOptions({ readOnly: lockedRef.current });
                  if (!lockedRef.current) ed.focus();
                }}
                onSaveShortcut={() => q && saveQuestion(q.id, 'manual')}
                onRunShortcut={compile}
                noClipboard
              />
            )}
          </div>
          <DragHandle axis="y" label="Resize the output and input area" {...bottomPanel.handle} />
          <div style={{ height: bottomPanel.size }} className="flex shrink-0">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div className="flex h-8 items-center border-b border-slate-700 bg-slate-800 px-3 text-xs font-semibold uppercase tracking-wide text-slate-400">
                Output
              </div>
              <div className="min-h-0 flex-1">
                {q?.allow_run === false ? (
                  <div className="h-full bg-[#1b1f27] p-4 text-sm text-slate-400">
                    Running code is turned off for this question. Type your answer in the editor above; it is saved automatically.
                  </div>
                ) : runError ? (
                  <div className="h-full bg-[#1b1f27] p-4 text-sm text-amber-300">{runError}</div>
                ) : (
                  <OutputPanel result={result ?? null} running={running} language={qLang} />
                )}
              </div>
            </div>
            <DragHandle axis="x" label="Resize the program input box" {...stdinPanel.handle} />
            <div style={{ width: stdinPanel.size }} className="flex min-h-0 shrink-0 flex-col">
              <div className="flex h-8 items-center border-b border-slate-700 bg-slate-800 px-3 text-xs font-semibold uppercase tracking-wide text-slate-400">
                Program input (stdin)
              </div>
              <textarea
                className="min-h-0 flex-1 resize-none bg-[#1b1f27] p-3 font-mono text-[13px] text-slate-100 outline-none"
                placeholder="Type the input your program reads (scanf / cin) here before running."
                value={q ? (stdin[q.id] ?? '') : ''}
                onChange={(e) => q && setStdin({ ...stdin, [q.id]: e.target.value })}
                spellCheck={false}
              />
            </div>
          </div>
        </section>
      </div>

      {clipNote && (
        <div className="pointer-events-none fixed bottom-6 left-1/2 z-[70] -translate-x-1/2 rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-slate-950 shadow-lg">
          Copy and paste are turned off during the examination. Type your code.
        </div>
      )}

      {/* Must return to fullscreen before continuing. The timer keeps running. */}
      {needsFullscreen && !locked && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/95 p-6">
          <div className="max-w-md rounded-lg bg-white p-6 text-center text-slate-900 shadow-2xl">
            <div className="text-3xl">⚠</div>
            <h2 className="mt-2 text-lg font-semibold text-red-700">You left fullscreen mode</h2>
            <p className="mt-2 text-sm text-slate-600">
              {monitor.lastExitAt ? `This was recorded at ${fmtTime(new Date(monitor.lastExitAt).toISOString())} ` : 'This was recorded '}
              and reported to the invigilator. Return to fullscreen to continue your examination.
            </p>
            <LifelineNote left={lifelinesLeft} limit={lifelineLimit} every={lockEveryExit} />
            <p className="mt-2 text-sm text-slate-600">
              The timer is still running: <b className="font-mono">{fmtDuration(remaining)}</b> remaining.
            </p>
            <Button className="mt-5 w-full" onClick={() => enterFullscreen()}>
              Return to fullscreen
            </Button>
          </div>
        </div>
      )}

      {/* Shown when the student comes back after leaving the page / window */}
      <Modal open={!needsFullscreen && !locked && !!monitor.warning} title="Warning recorded" onClose={monitor.dismissWarning}
        footer={<Button onClick={monitor.dismissWarning}>I understand — continue</Button>}>
        <p className="text-sm text-slate-700">
          {monitor.warning?.kind === 'left_page'
            ? 'You switched away from the examination tab.'
            : 'The examination window lost focus (another window or application was used).'}{' '}
          This has been recorded and reported to the invigilator.
        </p>
        <LifelineNote left={lifelinesLeft} limit={lifelineLimit} every={lockEveryExit} />
        <p className="mt-2 text-sm text-slate-500">Stay on this page until you submit. The timer did not stop.</p>
      </Modal>

      {/* All lifelines used: locked until the invigilator unlocks. The timer keeps running. */}
      {locked && !submitting && (
        <div className="fixed inset-0 z-[55] flex items-center justify-center bg-red-950/95 p-6">
          <div className="max-w-md rounded-lg bg-white p-6 text-center text-slate-900 shadow-2xl">
            <div className="text-4xl">🔒</div>
            <h2 className="mt-2 text-lg font-semibold text-red-700">{blocked ? 'Your examination has been blocked' : 'Your examination is locked'}</h2>
            <p className="mt-2 text-sm text-slate-700">
              {blocked
                ? 'The invigilator has blocked your examination.'
                : lifelineLimit === 1
                  ? 'You left fullscreen or switched away from the examination. The invigilator has been alerted.'
                  : `You have used all ${lifelineLimit} lifelines. The invigilator has been alerted.`}
            </p>
            <p className="mt-2 text-sm text-slate-700">
              Stay at your computer. Only the invigilator can unlock your examination. Your code is kept.
            </p>
            <p className="mt-3 text-sm text-slate-600">
              The timer is still running: <b className="font-mono">{fmtDuration(remaining)}</b> remaining. If the time runs out, your answers are
              submitted automatically.
            </p>
            <p className="mt-4 text-xs text-slate-400">Waiting for the invigilator…</p>
          </div>
        </div>
      )}

      <Modal
        open={confirmSubmit}
        title="Submit examination?"
        onClose={() => !submitting && setConfirmSubmit(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmSubmit(false)} disabled={submitting}>
              Keep working
            </Button>
            <Button variant="success" onClick={() => submit(false)} loading={submitting}>
              Submit final answers
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-700">
          Your current code for all {questions.length} question(s) will be submitted. You cannot change your answers after submitting.
        </p>
        <p className="mt-2 text-sm text-slate-500">Time remaining: {fmtDuration(remaining)}</p>
        {submitError && <Alert className="mt-3">{submitError}</Alert>}
      </Modal>

      <Modal
        open={confirmReset}
        title="Reset this answer?"
        onClose={() => setConfirmReset(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmReset(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (q) onCodeChange(q.starter_code ?? '');
                setConfirmReset(false);
              }}
            >
              Replace my code
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-700">Replace your code for this question with the starter code? (Earlier saved versions stay in the history.)</p>
      </Modal>

      {submitting && !confirmSubmit && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/80 text-white">
          <Spinner /> <span className="ml-3">Submitting your answers…</span>
        </div>
      )}
    </div>
  );
}

/** Drag (or arrow keys) to resize the panel next to it; double-click resets it. */
function DragHandle({ axis, label, ...events }: { axis: 'x' | 'y'; label: string } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-label={label}
      title={`${label} (drag; double-click to reset)`}
      tabIndex={0}
      className={cx(
        'group relative shrink-0 touch-none bg-slate-700 outline-none transition-colors hover:bg-navy-500 focus-visible:bg-navy-500',
        axis === 'x' ? 'w-1.5 cursor-col-resize' : 'h-1.5 cursor-row-resize',
      )}
      {...events}
    >
      {/* grip dots */}
      <span
        className={cx(
          'pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-slate-400 group-hover:bg-white',
          axis === 'x' ? 'h-8 w-0.5' : 'h-0.5 w-8',
        )}
      />
    </div>
  );
}

function ConnBadge({ conn, unsaved, lastSaved }: { conn: Conn; unsaved: number; lastSaved: number | null }) {
  if (conn === 'offline')
    return (
      <span className="flex items-center gap-1.5 rounded bg-red-900/70 px-2 py-0.5 text-xs text-red-100" title="Your code is kept on this computer and will be saved when the connection returns.">
        <span className="h-2 w-2 rounded-full bg-red-400" /> Offline — saved locally{unsaved ? ` (${unsaved} unsaved)` : ''}
      </span>
    );
  return (
    <span className="flex items-center gap-1.5 text-xs text-slate-300">
      <span className={cx('h-2 w-2 rounded-full', conn === 'saving' ? 'bg-amber-400' : 'bg-emerald-400')} />
      {conn === 'saving' ? 'Saving…' : unsaved ? 'Online · unsaved changes' : lastSaved ? `Online · saved ${fmtTime(new Date(lastSaved).toISOString())}` : 'Online'}
    </span>
  );
}

function LifelineNote({ left, limit, every }: { left: number; limit: number; every?: boolean }) {
  if (every && limit > 1)
    return (
      <p className="mt-2 rounded-md bg-red-50 px-3 py-2 text-sm font-medium text-red-800">
        Lifelines left: {left} of {limit}. Every exit locks your examination until the invigilator unlocks it.
      </p>
    );
  if (limit === 1)
    return (
      <p className="mt-2 rounded-md bg-red-50 px-3 py-2 text-sm font-medium text-red-800">
        Leaving fullscreen or switching away locks your examination until the invigilator unlocks it.
      </p>
    );
  return (
    <p className={cx('mt-2 rounded-md px-3 py-2 text-sm font-medium', left <= 1 ? 'bg-red-50 text-red-800' : 'bg-amber-50 text-amber-900')}>
      Lifelines left: {left} of {limit}.{' '}
      {left <= 1 && 'Next time your examination will be locked.'}
    </p>
  );
}

function CenteredCard({ children, wide }: { children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="flex min-h-full flex-col items-center justify-center bg-slate-100 p-6">
      <div className={cx('w-full', wide ? 'max-w-2xl' : 'max-w-md')}>
        <Logo tone="light" size="sm" className="mb-3" />
        <div className="rounded-lg border border-t-4 border-slate-200 border-t-brand-600 bg-white p-6 shadow-sm">{children}</div>
      </div>
    </div>
  );
}

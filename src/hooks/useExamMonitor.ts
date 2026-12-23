// Browser activity monitoring for the exam page, using only standard APIs:
//   * Fullscreen API        — requestFullscreen / fullscreenchange / document.fullscreenElement
//   * Page Visibility API   — visibilitychange / document.visibilityState
//   * window blur / focus   — the exam window lost focus (e.g. another app was clicked)
//
// Limitations (by design of the web platform):
//   * A website cannot stop a student from leaving fullscreen or switching apps.
//   * Not every application switch is detectable, and the site cannot know what
//     the student opened. Events are reported as suspicious activity only.
//
// Duplicate suppression happens twice: here (only state *changes* are sent) and
// in the database (log_event ignores repeats and merges near-simultaneous warnings).
import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../lib/supabase';

type MonitorEvent = 'fullscreen_entered' | 'fullscreen_exited' | 'tab_hidden' | 'tab_visible' | 'focus_lost' | 'focus_regained';

export interface MonitorWarning {
  kind: 'left_page' | 'lost_focus';
  at: number;
}

export const fullscreenSupported = () => typeof document !== 'undefined' && document.fullscreenEnabled !== false && !!document.documentElement.requestFullscreen;

/** Must be called directly from a click handler (browsers require a user gesture). */
export async function enterFullscreen(): Promise<boolean> {
  if (document.fullscreenElement) return true;
  if (!fullscreenSupported()) return false;
  try {
    await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    return true;
  } catch {
    return false;
  }
}

export function useExamMonitor(examId: string | undefined, enabled: boolean) {
  const [isFullscreen, setIsFullscreen] = useState(() => !!document.fullscreenElement);
  const [warningCount, setWarningCount] = useState<number | null>(null);
  // Lock state reported by the server (null = not reported yet; the page falls back to the attempt row).
  const [locked, setLocked] = useState<boolean | null>(null);
  const [warning, setWarning] = useState<MonitorWarning | null>(null);
  const [lastExitAt, setLastExitAt] = useState<number | null>(null);

  const queue = useRef<{ type: MonitorEvent; details: Record<string, unknown> }[]>([]);
  const sending = useRef(false);
  const sent = useRef<{ fullscreen?: boolean; visible?: boolean; focused?: boolean }>({});
  const pendingAway = useRef<MonitorWarning['kind'] | null>(null);

  const flush = useCallback(async () => {
    if (sending.current || !examId) return;
    sending.current = true;
    try {
      while (queue.current.length) {
        const ev = queue.current[0];
        const { data, error } = await supabase.rpc('log_event', {
          p_exam_id: examId,
          p_event_type: ev.type,
          p_details: ev.details,
        });
        if (error) {
          // Network problem: keep the event and retry later (order is preserved).
          if (/fetch|network|Failed/i.test(error.message)) break;
          queue.current.shift(); // rejected by the server (e.g. already submitted): drop it
          continue;
        }
        queue.current.shift();
        const r = data as { warning_count?: number; locked?: boolean } | null;
        if (r && typeof r.warning_count === 'number') setWarningCount(r.warning_count);
        if (r && typeof r.locked === 'boolean') setLocked(r.locked);
      }
    } finally {
      sending.current = false;
    }
  }, [examId]);

  const record = useCallback(
    (type: MonitorEvent) => {
      // Client-side de-duplication: only send real state changes.
      const s = sent.current;
      const change: Record<MonitorEvent, [keyof typeof s, boolean]> = {
        fullscreen_entered: ['fullscreen', true],
        fullscreen_exited: ['fullscreen', false],
        tab_visible: ['visible', true],
        tab_hidden: ['visible', false],
        focus_regained: ['focused', true],
        focus_lost: ['focused', false],
      };
      const [key, value] = change[type];
      if (s[key] === value) return;
      s[key] = value;
      queue.current.push({ type, details: { client_time: new Date().toISOString() } });
      void flush();
    },
    [flush],
  );

  useEffect(() => {
    if (!enabled || !examId) return;

    // Initial state sync when the exam page becomes active.
    sent.current = {};
    const fs = !!document.fullscreenElement;
    setIsFullscreen(fs);
    if (fullscreenSupported()) record(fs ? 'fullscreen_entered' : 'fullscreen_exited');
    if (document.visibilityState === 'hidden') record('tab_hidden');
    else sent.current.visible = true;
    if (!document.hasFocus()) record('focus_lost');
    else sent.current.focused = true;

    const onFullscreen = () => {
      const now = !!document.fullscreenElement;
      setIsFullscreen(now);
      if (now) record('fullscreen_entered');
      else {
        setLastExitAt(Date.now());
        record('fullscreen_exited');
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        pendingAway.current = 'left_page';
        record('tab_hidden');
      } else {
        record('tab_visible');
        if (pendingAway.current) setWarning({ kind: pendingAway.current, at: Date.now() });
        pendingAway.current = null;
      }
    };
    const lostFocus = () => {
      if (!pendingAway.current) pendingAway.current = 'lost_focus';
      record('focus_lost');
    };
    // Clicking into a reference PDF (an iframe inside this page, marked
    // data-exam-resource) also blurs the window, but the student is still in
    // the exam. While the PDF has focus, check every second that the browser
    // window itself still has focus, so switching to another program is caught.
    const inResource = () => !!(document.activeElement as HTMLElement | null)?.dataset?.examResource;
    let resourcePoll: ReturnType<typeof setInterval> | undefined;
    const watchResource = () => {
      clearInterval(resourcePoll);
      resourcePoll = setInterval(() => {
        if (!inResource()) return clearInterval(resourcePoll);
        if (!document.hasFocus()) {
          clearInterval(resourcePoll);
          lostFocus();
        }
      }, 1000);
    };
    const onBlur = () => {
      setTimeout(() => {
        if (inResource() && document.hasFocus()) watchResource();
        else lostFocus();
      }, 0);
    };
    const onFocus = () => {
      record('focus_regained');
      if (document.visibilityState === 'visible' && pendingAway.current) {
        setWarning({ kind: pendingAway.current, at: Date.now() });
        pendingAway.current = null;
      }
    };
    const onOnline = () => void flush();

    document.addEventListener('fullscreenchange', onFullscreen);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    const retry = setInterval(() => queue.current.length && flush(), 5000);

    return () => {
      document.removeEventListener('fullscreenchange', onFullscreen);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      clearInterval(retry);
      clearInterval(resourcePoll);
    };
  }, [enabled, examId, record, flush]);

  return {
    isFullscreen,
    warningCount,
    setWarningCount,
    locked,
    setLocked,
    warning,
    dismissWarning: () => setWarning(null),
    lastExitAt,
    pendingEvents: () => queue.current.length,
  };
}

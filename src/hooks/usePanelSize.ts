import { useCallback, useEffect, useState, type KeyboardEvent, type PointerEvent } from 'react';

/**
 * A panel size in pixels that the student can change by dragging a handle.
 * The size is remembered in this browser (localStorage) and kept within
 * [min, max()] when the window is resized.
 *
 * `grow` says which way the handle grows the panel:
 *   'right' / 'down' — dragging right/down makes it bigger (panel is left of / above the handle)
 *   'left'  / 'up'   — dragging left/up makes it bigger (panel is right of / below the handle)
 */
export function usePanelSize(key: string, initial: () => number, min: number, max: () => number, grow: 'right' | 'down' | 'left' | 'up') {
  const clamp = useCallback((v: number) => Math.round(Math.min(Math.max(v, min), Math.max(min, max()))), [min, max]);
  const [size, setSize] = useState(() => {
    try {
      const v = Number(localStorage.getItem(key));
      if (Number.isFinite(v) && v > 0) return clamp(v);
    } catch {
      /* storage blocked */
    }
    return clamp(initial());
  });

  useEffect(() => {
    try {
      localStorage.setItem(key, String(size));
    } catch {
      /* storage blocked */
    }
  }, [key, size]);

  useEffect(() => {
    const onResize = () => setSize((s) => clamp(s));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [clamp]);

  const axis = grow === 'right' || grow === 'left' ? 'x' : 'y';
  const sign = grow === 'right' || grow === 'down' ? 1 : -1;

  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    const start = axis === 'x' ? e.clientX : e.clientY;
    const base = size;
    el.setPointerCapture(e.pointerId);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
    const move = (ev: globalThis.PointerEvent) => setSize(clamp(base + sign * ((axis === 'x' ? ev.clientX : ev.clientY) - start)));
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const keys = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    const i = keys.indexOf(e.key);
    if (i < 0) return;
    e.preventDefault();
    const dir = i === 1 ? 1 : -1; // right/down = +1
    setSize((s) => clamp(s + dir * sign * 24));
  };

  const reset = () => setSize(clamp(initial()));

  return { size, handle: { onPointerDown, onKeyDown, onDoubleClick: reset } };
}

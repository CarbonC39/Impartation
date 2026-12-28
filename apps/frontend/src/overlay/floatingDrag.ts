import type { Point } from '@impartation/shared';

type Size = { width: number; height: number };
type DefaultPosition = (panel: Size, viewport: Size) => Point;

/** Positions a fixed panel, keeping its drag handle and contents in the viewport. */
export function bindFloatingDrag(
  panel: HTMLElement,
  handle: HTMLElement,
  defaultPosition: DefaultPosition,
  savedPosition?: Point,
  savePosition?: (position: Point) => void,
) {
  const doc = panel.ownerDocument;
  const win = doc.defaultView!;
  const controller = new AbortController();
  const options = { signal: controller.signal };
  let position = savedPosition;
  let drag: { id: number; x: number; y: number; origin: Point } | undefined;

  function place(preferred?: Point): Point {
    const viewport = { width: doc.documentElement.clientWidth, height: doc.documentElement.clientHeight };
    const size = { width: panel.offsetWidth, height: panel.offsetHeight };
    const desired = preferred ?? defaultPosition(size, viewport);
    const margin = 8;
    const clamped = {
      x: Math.round(Math.max(margin, Math.min(desired.x, viewport.width - size.width - margin))),
      y: Math.round(Math.max(margin, Math.min(desired.y, viewport.height - size.height - margin))),
    };
    panel.style.left = `${clamped.x}px`;
    panel.style.top = `${clamped.y}px`;
    return clamped;
  }

  function reclamp(): void {
    if (panel.getClientRects().length) place(position);
  }

  function cancel(): void {
    if (!drag) return;
    const { id } = drag;
    drag = undefined;
    handle.classList.remove('is-dragging');
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
  }

  handle.classList.add('floating-drag-handle');
  handle.addEventListener('pointerdown', event => {
    if (drag || event.button !== 0 ||
        (event.target instanceof Element && event.target.closest('button, a, input, textarea, select, label, [contenteditable]'))) return;
    try { handle.setPointerCapture(event.pointerId); } catch { return; }
    event.preventDefault();
    const rect = panel.getBoundingClientRect();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: { x: rect.left, y: rect.top } };
    handle.classList.add('is-dragging');
  }, options);
  handle.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    position = place({
      x: drag.origin.x + event.clientX - drag.x,
      y: drag.origin.y + event.clientY - drag.y,
    });
    savePosition?.(position);
  }, options);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    handle.addEventListener(type, event => {
      if (drag?.id === event.pointerId) cancel();
    }, options);
  }
  win.addEventListener('resize', reclamp, options);
  const resize = new ResizeObserver(reclamp);
  resize.observe(panel);
  reclamp();

  return {
    reclamp,
    cancel,
    dispose() {
      cancel();
      controller.abort();
      resize.disconnect();
    },
  };
}

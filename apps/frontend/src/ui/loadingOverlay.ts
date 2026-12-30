import { drawAppearancePreview } from '../appearancePreview';
import { avatarDefinition } from '../characters';
import type { Appearance } from '../wardrobe';

const FADE_DURATION_MS = 220;

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/**
 * Smoothly fades out and hides the cold-boot anti-flash screen (`#boot-loader`).
 * Respects `prefers-reduced-motion` and is safe to call multiple times.
 */
export function hideBootLoader(loader: HTMLElement | null = document.getElementById('boot-loader')): void {
  if (!loader || loader.hidden || loader.dataset.state === 'hidden' || loader.dataset.state === 'hiding') {
    return;
  }

  const removeCriticalStyle = () => {
    document.getElementById('boot-critical')?.remove();
  };

  if (prefersReducedMotion()) {
    loader.classList.remove('is-leaving');
    loader.dataset.state = 'hidden';
    loader.hidden = true;
    loader.setAttribute('aria-hidden', 'true');
    removeCriticalStyle();
    return;
  }

  loader.dataset.state = 'hiding';
  loader.setAttribute('aria-hidden', 'true');

  let timer: number | undefined;

  const finish = () => {
    loader.removeEventListener('transitionend', onTransitionEnd);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
    loader.classList.remove('is-leaving');
    loader.dataset.state = 'hidden';
    loader.hidden = true;
    loader.setAttribute('aria-hidden', 'true');
    removeCriticalStyle();
  };

  const onTransitionEnd = (event: TransitionEvent) => {
    if (event.target === loader && event.propertyName === 'opacity') finish();
  };

  const startFade = () => {
    if (loader.dataset.state !== 'hiding') return;
    loader.addEventListener('transitionend', onTransitionEnd);
    loader.classList.add('is-leaving');
    timer = window.setTimeout(finish, FADE_DURATION_MS + 60);
  };

  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(startFade);
  });
}

/**
 * Renders clean shimmer skeleton cards inside the Lobby space showcase grid while
 * `/api/worlds` is loading. Uses only CSS shapes (zero emojis).
 */
export function renderSpaceSkeletons(container: HTMLElement, count = 2): void {
  const total = Math.max(1, Math.floor(count));
  const cards: HTMLElement[] = [];

  for (let i = 0; i < total; i += 1) {
    const card = document.createElement('div');
    card.className = 'imp-space-skeleton imp-skeleton-card';
    card.setAttribute('aria-hidden', 'true');

    const art = document.createElement('div');
    art.className = 'imp-skeleton imp-space-skeleton-art';

    const body = document.createElement('div');
    body.className = 'imp-space-skeleton-body';

    const title = document.createElement('div');
    title.className = 'imp-skeleton imp-skeleton-line imp-space-skeleton-title';

    const badge = document.createElement('div');
    badge.className = 'imp-skeleton imp-skeleton-line imp-space-skeleton-badge';

    const descA = document.createElement('div');
    descA.className = 'imp-skeleton imp-skeleton-line imp-space-skeleton-desc';

    const descB = document.createElement('div');
    descB.className = 'imp-skeleton imp-skeleton-line imp-space-skeleton-desc is-short';

    body.append(title, badge, descA, descB);
    card.append(art, body);
    cards.push(card);
  }

  container.setAttribute('aria-busy', 'true');
  container.replaceChildren(...cards);
}

export interface MapLoader {
  show(label: string, appearance?: Appearance): void;
  setProgress(ratio: number, label?: string): void;
  hide(): void;
}

interface MapLoaderParts {
  stage: HTMLElement;
  canvas: HTMLCanvasElement;
  label: HTMLElement;
  track: HTMLElement;
  fill: HTMLElement;
}

function resolveMapLoaderParts(root: HTMLElement): MapLoaderParts {
  const frame = avatarDefinition('mint');
  const existingCanvas = root.querySelector<HTMLCanvasElement>('[data-map-loader-canvas], canvas');
  const existingLabel = root.querySelector<HTMLElement>('[data-map-loader-label]');
  const existingTrack = root.querySelector<HTMLElement>('[data-map-loader-track], [role="progressbar"]');
  const existingFill = root.querySelector<HTMLElement>('[data-map-loader-fill]');
  const existingStage = root.querySelector<HTMLElement>('[data-map-loader-stage]')
    ?? existingCanvas?.parentElement
    ?? null;

  if (existingStage && existingCanvas && existingLabel && existingTrack && existingFill) {
    existingCanvas.width = frame.frameWidth;
    existingCanvas.height = frame.frameHeight;
    return {
      stage: existingStage,
      canvas: existingCanvas,
      label: existingLabel,
      track: existingTrack,
      fill: existingFill,
    };
  }

  const card = document.createElement('div');
  card.className = 'imp-map-loader-card';

  const stage = document.createElement('div');
  stage.className = 'imp-map-loader-stage';
  stage.dataset.mapLoaderStage = '';
  stage.setAttribute('aria-hidden', 'true');

  const canvas = document.createElement('canvas');
  canvas.className = 'imp-map-loader-canvas imp-loader-hop u-pixel-art';
  canvas.width = frame.frameWidth;
  canvas.height = frame.frameHeight;
  canvas.dataset.mapLoaderCanvas = '';

  const shadow = document.createElement('span');
  shadow.className = 'imp-map-loader-shadow';
  stage.append(canvas, shadow);

  const label = document.createElement('p');
  label.className = 'imp-map-loader-label';
  label.dataset.mapLoaderLabel = '';
  label.setAttribute('role', 'status');
  label.setAttribute('aria-live', 'polite');

  const track = document.createElement('div');
  track.className = 'imp-map-loader-track';
  track.dataset.mapLoaderTrack = '';
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.setAttribute('aria-valuenow', '0');

  const fill = document.createElement('span');
  fill.className = 'imp-map-loader-fill';
  fill.dataset.mapLoaderFill = '';
  fill.style.width = '0%';
  track.append(fill);

  card.append(stage, label, track);
  root.replaceChildren(card);

  return { stage, canvas, label, track, fill };
}

/**
 * Controls the map / portal transition veil (`#map-loader`).
 * Draws the player's actual pixel appearance onto a small hopping preview canvas,
 * updates the pure-color progress fill (`0%`–`100%`), and safely cancels pending
 * fade-out timers when `show()` is called rapidly during map switches.
 */
export function createMapLoader(root: HTMLElement): MapLoader {
  const parts = resolveMapLoaderParts(root);
  let hideTimer: number | undefined;
  let activeTransitionEnd: ((event: TransitionEvent) => void) | undefined;
  let drawGeneration = 0;

  function cancelPendingHide(): void {
    if (hideTimer !== undefined) {
      window.clearTimeout(hideTimer);
      hideTimer = undefined;
    }
    if (activeTransitionEnd) {
      root.removeEventListener('transitionend', activeTransitionEnd);
      activeTransitionEnd = undefined;
    }
  }

  function applyProgress(ratio: number, label?: string): void {
    const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
    const percent = Math.round(clamped * 100);
    parts.fill.style.width = `${percent}%`;
    parts.track.setAttribute('aria-valuenow', String(percent));
    if (label !== undefined) {
      parts.label.textContent = label;
    }
  }

  return {
    show(label: string, appearance?: Appearance): void {
      cancelPendingHide();
      const currentDraw = ++drawGeneration;

      root.classList.remove('is-leaving');
      root.dataset.state = 'visible';
      root.hidden = false;
      root.removeAttribute('aria-hidden');

      applyProgress(0, label);

      if (appearance) {
        parts.stage.hidden = false;
        parts.canvas.classList.add('imp-loader-hop');
        void drawAppearancePreview(parts.canvas, appearance, 0).catch(() => {
          if (currentDraw === drawGeneration) {
            parts.stage.hidden = true;
          }
        });
      } else {
        parts.stage.hidden = true;
      }
    },

    setProgress(ratio: number, label?: string): void {
      applyProgress(ratio, label);
    },

    hide(): void {
      if (root.hidden || hideTimer !== undefined) {
        return;
      }

      const finishHide = () => {
        cancelPendingHide();
        root.classList.remove('is-leaving');
        root.dataset.state = 'hidden';
        root.hidden = true;
        root.setAttribute('aria-hidden', 'true');
      };

      if (prefersReducedMotion()) {
        finishHide();
        return;
      }

      root.dataset.state = 'hiding';
      root.setAttribute('aria-hidden', 'true');
      root.classList.add('is-leaving');

      activeTransitionEnd = (event: TransitionEvent) => {
        if (event.target === root) finishHide();
      };
      root.addEventListener('transitionend', activeTransitionEnd);
      hideTimer = window.setTimeout(finishHide, FADE_DURATION_MS);
    },
  };
}

import type { ResolvedEmote } from './catalog.js';

export function isReducedMotionPreferred(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export interface EmoteMediaOptions {
  reducedMotion: boolean;
  lazy?: boolean;
  decorative?: boolean;
}

function freezeImageToCanvas(
  doc: Document,
  img: HTMLImageElement,
  resolved: ResolvedEmote,
  decorative: boolean,
): void {
  const parent = img.parentElement;
  if (!parent) return;
  try {
    const canvas = doc.createElement('canvas');
    const width = Math.max(1, img.naturalWidth || resolved.item.width);
    const height = Math.max(1, img.naturalHeight || resolved.item.height);
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, width, height);
    context.drawImage(img, 0, 0, width, height);
    canvas.className = img.className;
    if (decorative) {
      canvas.setAttribute('aria-hidden', 'true');
    } else {
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', resolved.item.label);
    }
    if (typeof img.replaceWith === 'function') {
      img.replaceWith(canvas);
    } else if (typeof parent.replaceChild === 'function') {
      parent.replaceChild(canvas, img);
    }
  } catch {
    // Fall back to the loaded <img> when canvas/context is unavailable.
  }
}

export function createEmoteMedia(
  doc: Document,
  resolved: ResolvedEmote,
  options: EmoteMediaOptions,
): HTMLElement {
  const decorative = options.decorative ?? false;
  const img = doc.createElement('img');
  img.src = resolved.item.url;
  img.alt = decorative ? '' : resolved.item.label;
  img.decoding = 'async';
  if (options.lazy) img.loading = 'lazy';
  img.draggable = false;
  img.className = resolved.pack.pixelArt ? 'emote-media emote-pixel' : 'emote-media';
  if (decorative) img.setAttribute('aria-hidden', 'true');

  if (resolved.item.animated && options.reducedMotion) {
    const onLoad = () => {
      freezeImageToCanvas(doc, img, resolved, decorative);
    };
    if (img.complete && img.naturalWidth > 0) {
      onLoad();
    } else if (typeof img.addEventListener === 'function') {
      img.addEventListener('load', onLoad, { once: true });
    }
  }

  return img;
}

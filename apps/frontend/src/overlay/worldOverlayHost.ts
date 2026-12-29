export interface CameraProjection {
  scrollX: number;
  scrollY: number;
  zoomX: number;
  zoomY: number;
  width: number;
  height: number;
  originX: number;
  originY: number;
}

export interface CanvasRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ViewportProjection {
  x: number;
  y: number;
  visible: boolean;
}

export interface WorldOverlayCameraSource {
  getCamera(): CameraProjection | undefined;
  getCanvas(): HTMLCanvasElement | undefined;
}

export interface WorldOverlayAnchorOptions {
  element: HTMLElement;
  worldX: number;
  worldY: number;
  offsetX?: number;
  offsetY?: number;
  clampToViewport?: boolean;
  interactive?: boolean;
  hidden?: boolean;
}

export interface WorldOverlayAnchorPatch {
  worldX?: number;
  worldY?: number;
  offsetX?: number;
  offsetY?: number;
  hidden?: boolean;
}

interface AnchorRecord {
  element: HTMLElement;
  worldX: number;
  worldY: number;
  offsetX: number;
  offsetY: number;
  clampToViewport: boolean;
  interactive: boolean;
  hidden: boolean;
  lastTransform: string;
}

const DEFAULT_VISIBILITY_MARGIN = 64;
const DEFAULT_CLAMP_PADDING = 8;

/**
 * Projects a Phaser world coordinate into CSS viewport coordinates using the exact
 * Phaser 4 `Camera.preRender()` transform:
 * `applyITRS(originX, originY, 0, zoom) * translate(-scroll - origin)`.
 */
export function projectWorldToViewport(
  worldX: number,
  worldY: number,
  camera: CameraProjection,
  canvasRect: CanvasRect,
  margin = DEFAULT_VISIBILITY_MARGIN,
): ViewportProjection {
  const originX = camera.width * camera.originX;
  const originY = camera.height * camera.originY;
  const sx = (worldX - camera.scrollX - originX) * camera.zoomX + originX;
  const sy = (worldY - camera.scrollY - originY) * camera.zoomY + originY;
  const scaleX = camera.width > 0 ? canvasRect.width / camera.width : 1;
  const scaleY = camera.height > 0 ? canvasRect.height / camera.height : 1;
  const x = canvasRect.left + sx * scaleX;
  const y = canvasRect.top + sy * scaleY;
  const visible =
    sx >= -margin &&
    sx <= camera.width + margin &&
    sy >= -margin &&
    sy <= camera.height + margin;
  return { x, y, visible };
}

/**
 * Computes a viewport-clamped top-left coordinate for an overlay element anchored
 * horizontally centered on `x` and bottom-aligned at `y`.
 */
export function clampOverlayPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = DEFAULT_CLAMP_PADDING,
): { x: number; y: number } {
  const safeWidth = Math.max(0, width);
  const safeHeight = Math.max(0, height);
  const safePadding = Math.max(0, padding);
  const maxX = Math.max(safePadding, viewportWidth - safePadding - safeWidth);
  const maxY = Math.max(safePadding, viewportHeight - safePadding - safeHeight);
  return {
    x: Math.min(Math.max(x - safeWidth / 2, safePadding), maxX),
    y: Math.min(Math.max(y - safeHeight, safePadding), maxY),
  };
}

/**
 * Reusable host that positions DOM overlays against Phaser world coordinates.
 * Container covers the viewport with `pointer-events: none`; interactive anchors opt in.
 */
export class WorldOverlayHost {
  private cameraSource?: WorldOverlayCameraSource;
  private anchors = new Map<string, AnchorRecord>();
  private disposed = false;
  private readonly handleResize = () => this.sync();

  constructor(private container: HTMLElement) {
    this.container.style.pointerEvents = 'none';
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', this.handleResize);
    }
  }

  attachCamera(source: WorldOverlayCameraSource): void {
    if (this.disposed) return;
    this.cameraSource = source;
  }

  detachCamera(): void {
    this.cameraSource = undefined;
    for (const anchor of this.anchors.values()) {
      anchor.element.hidden = true;
    }
  }

  setAnchor(id: string, options: WorldOverlayAnchorOptions): void {
    if (this.disposed) return;
    const existing = this.anchors.get(id);
    const sameElement = existing?.element === options.element;
    if (existing && !sameElement) {
      existing.element.remove();
    }

    const element = options.element;
    element.style.position = 'fixed';
    element.style.left = '0';
    element.style.top = '0';
    element.style.willChange = 'transform';
    element.style.pointerEvents = options.interactive ? 'auto' : 'none';

    if (element.parentElement !== this.container) {
      this.container.append(element);
    }

    if (!sameElement || options.hidden) {
      element.hidden = true;
    }

    this.anchors.set(id, {
      element,
      worldX: options.worldX,
      worldY: options.worldY,
      offsetX: options.offsetX ?? 0,
      offsetY: options.offsetY ?? 0,
      clampToViewport: options.clampToViewport ?? false,
      interactive: options.interactive ?? false,
      hidden: options.hidden ?? false,
      lastTransform: sameElement ? existing.lastTransform : '',
    });
  }

  updateAnchor(id: string, patch: WorldOverlayAnchorPatch): void {
    const anchor = this.anchors.get(id);
    if (!anchor) return;
    if (patch.worldX !== undefined) anchor.worldX = patch.worldX;
    if (patch.worldY !== undefined) anchor.worldY = patch.worldY;
    if (patch.offsetX !== undefined) anchor.offsetX = patch.offsetX;
    if (patch.offsetY !== undefined) anchor.offsetY = patch.offsetY;
    if (patch.hidden !== undefined) {
      anchor.hidden = patch.hidden;
      if (patch.hidden) anchor.element.hidden = true;
    }
  }

  removeAnchor(id: string): void {
    const anchor = this.anchors.get(id);
    if (!anchor) return;
    anchor.element.remove();
    this.anchors.delete(id);
  }

  sync(): void {
    if (this.anchors.size === 0) return;

    const camera = this.cameraSource?.getCamera();
    const canvas = this.cameraSource?.getCanvas();
    if (!camera || !canvas) {
      for (const anchor of this.anchors.values()) anchor.element.hidden = true;
      return;
    }

    let hasActiveAnchor = false;
    for (const anchor of this.anchors.values()) {
      if (anchor.hidden) {
        anchor.element.hidden = true;
      } else {
        hasActiveAnchor = true;
      }
    }
    if (!hasActiveAnchor) return;

    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      for (const anchor of this.anchors.values()) anchor.element.hidden = true;
      return;
    }

    const viewportWidth =
      typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
        ? window.innerWidth
        : rect.left + rect.width;
    const viewportHeight =
      typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
        ? window.innerHeight
        : rect.top + rect.height;

    for (const anchor of this.anchors.values()) {
      if (anchor.hidden) continue;

      const projected = projectWorldToViewport(anchor.worldX, anchor.worldY, camera, rect);
      if (!projected.visible && !anchor.clampToViewport) {
        anchor.element.hidden = true;
        continue;
      }

      anchor.element.hidden = false;

      const anchorX = projected.x + anchor.offsetX;
      const anchorY = projected.y + anchor.offsetY;
      const width = Number.isFinite(anchor.element.offsetWidth) ? anchor.element.offsetWidth : 0;
      const height = Number.isFinite(anchor.element.offsetHeight) ? anchor.element.offsetHeight : 0;
      const positioned = anchor.clampToViewport
        ? clampOverlayPosition(anchorX, anchorY, width, height, viewportWidth, viewportHeight)
        : { x: anchorX - width / 2, y: anchorY - height };

      const tx = Math.round(positioned.x) || 0;
      const ty = Math.round(positioned.y) || 0;
      const transform = `translate3d(${tx}px, ${ty}px, 0)`;
      if (anchor.lastTransform !== transform) {
        anchor.element.style.transform = transform;
        anchor.lastTransform = transform;
      }
    }
  }

  clear(): void {
    for (const anchor of this.anchors.values()) {
      anchor.element.remove();
    }
    this.anchors.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', this.handleResize);
    }
    this.clear();
    this.detachCamera();
  }
}

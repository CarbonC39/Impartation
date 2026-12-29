import { readPreference, writePreference } from './preferences';

const ZOOM_KEY = 'virtual-workspace-camera-zoom';
export const MIN_CAMERA_ZOOM = 0.5;
export const MAX_CAMERA_ZOOM = 6;
export const CAMERA_ZOOM_STEP = 0.25;
const TARGET_TILE_PIXELS = 48;

function isValidCameraZoom(value: number): boolean {
  if (!Number.isFinite(value) || value < MIN_CAMERA_ZOOM || value > MAX_CAMERA_ZOOM) return false;
  const steps = value / CAMERA_ZOOM_STEP;
  return Math.abs(steps - Math.round(steps)) < 1e-9;
}

function normalizeCameraZoom(value: number): number {
  return Math.round(value / CAMERA_ZOOM_STEP) * CAMERA_ZOOM_STEP;
}

export function formatCameraZoom(value: number): string {
  return `${Number(value.toFixed(2))}x`;
}

export function automaticCameraZoom(tileWidth: number, tileHeight: number): number {
  const size = Math.max(tileWidth, tileHeight);
  if (!Number.isFinite(size) || size <= 0) return MIN_CAMERA_ZOOM;
  const raw = TARGET_TILE_PIXELS / size;
  const snapped = normalizeCameraZoom(raw);
  return Math.min(MAX_CAMERA_ZOOM, Math.max(MIN_CAMERA_ZOOM, snapped));
}

export function cameraZoomPreference(): number | null {
  const raw = readPreference(ZOOM_KEY);
  const value = Number(raw);
  return raw !== null && raw !== '' && isValidCameraZoom(value) ? normalizeCameraZoom(value) : null;
}

export function setCameraZoomPreference(value: number | null) {
  if (value !== null && !isValidCameraZoom(value)) return;
  writePreference(ZOOM_KEY, value === null ? '' : String(normalizeCameraZoom(value)));
}

export function cameraZoom(tileWidth: number, tileHeight: number): number {
  return cameraZoomPreference() ?? automaticCameraZoom(tileWidth, tileHeight);
}

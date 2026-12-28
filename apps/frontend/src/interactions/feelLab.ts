export const approachCueModes = ['hop', 'dot', 'hop-dot', 'glow', 'none'] as const;
export const promptStyleModes = ['caption', 'hover-only', 'hotspot', 'none'] as const;
export const surfaceStyleModes = ['modern', 'legacy-modal'] as const;

export type ApproachCueMode = typeof approachCueModes[number];
export type PromptStyleMode = typeof promptStyleModes[number];
export type SurfaceStyleMode = typeof surfaceStyleModes[number];

export interface FeelLabConfig {
  approachCue: ApproachCueMode;
  extraGlow: boolean;
  promptStyle: PromptStyleMode;
  dwellMs: number;
  leavePaddingTiles: number;
  surfaceStyle: SurfaceStyleMode;
}

const storageKey = 'virtual-workspace-feel-lab';
const defaults: Readonly<FeelLabConfig> = Object.freeze({
  approachCue: 'hop', extraGlow: false, promptStyle: 'caption',
  dwellMs: 0, leavePaddingTiles: 1.5, surfaceStyle: 'modern',
});

function choice<T>(value: unknown, options: readonly T[], fallback: T): T {
  return options.find(option => option === value) ?? fallback;
}

function readConfig(value: unknown, fallback: Readonly<FeelLabConfig>): FeelLabConfig {
  const input = value && typeof value === 'object' ? value as Partial<Record<keyof FeelLabConfig, unknown>> : {};
  return {
    approachCue: choice(input.approachCue, approachCueModes, fallback.approachCue),
    extraGlow: typeof input.extraGlow === 'boolean' ? input.extraGlow : fallback.extraGlow,
    promptStyle: choice(input.promptStyle, promptStyleModes, fallback.promptStyle),
    dwellMs: choice(input.dwellMs, [0, 80, 160], fallback.dwellMs),
    leavePaddingTiles: choice(input.leavePaddingTiles, [0, 1.5, 2.5], fallback.leavePaddingTiles),
    surfaceStyle: choice(input.surfaceStyle, surfaceStyleModes, fallback.surfaceStyle),
  };
}

export class FeelLabStore {
  private config = defaults;
  private listeners = new Set<(config: Readonly<FeelLabConfig>) => void>();

  constructor(private storage?: Pick<Storage, 'getItem' | 'setItem'>) {
    try {
      this.storage ??= globalThis.localStorage;
      this.config = Object.freeze(readConfig(JSON.parse(this.storage?.getItem(storageKey) ?? 'null'), defaults));
    } catch {
      // The live session still works if storage is blocked or the saved entry is invalid.
    }
  }

  get(): Readonly<FeelLabConfig> { return this.config; }

  update(patch: Partial<FeelLabConfig>): void { this.set(readConfig(patch, this.config)); }

  reset(): void { this.set(defaults); }

  subscribe(listener: (config: Readonly<FeelLabConfig>) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private set(config: Readonly<FeelLabConfig>): void {
    this.config = Object.freeze(config);
    try { this.storage?.setItem(storageKey, JSON.stringify(config)); } catch { /* Keep the live values. */ }
    for (const listener of this.listeners) listener(this.config);
  }
}

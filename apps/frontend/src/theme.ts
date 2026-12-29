import { hexToRgb, rgbToHex } from '@impartation/shared';
import { createColorPicker } from './colorPicker';
import { readJsonPreference, readPreference, writePreference } from './preferences';
import { createIcon } from './ui/icons';

export type PresetThemeId = 'lilac' | 'mint' | 'night';
export type ThemeId = PresetThemeId | 'custom';

export interface ThemeColors {
  bg: string;
  bgDot: string;
  surface: string;
  tint: string;
  tint2: string;
  field: string;
  ink: string;
  ink2: string;
  ink3: string;
  line: string;
  lineSoft: string;
  drop: string;
  primary: string;
  primaryHover: string;
  primaryInk: string;
  primarySoft: string;
  primarySoftInk: string;
  secondary: string;
  secondarySoft: string;
  secondaryInk: string;
  tertiary: string;
  tertiarySoft: string;
  tertiaryInk: string;
  warn: string;
  warnSoft: string;
  warnInk: string;
  danger: string;
  dangerSoft: string;
  dangerInk: string;
  mapBg: string;
  hudGlass: string;
  hudText: string;
  hudStroke: string;
  backdrop: string;
  ownName: string;
  isDark: boolean;
}

type CustomColors = {
  bg: string;
  surface: string;
  line: string;
  primary: string;
  secondary: string;
};

type PresetDefinition = ThemeColors & {
  label: string;
  subtitle: string;
};

const PRESETS: Record<PresetThemeId, PresetDefinition> = {
  lilac: {
    label: '丁香果茶',
    subtitle: '浅色默认',
    bg: '#f6f1fa',
    bgDot: '#e4daf0',
    surface: '#fffdf9',
    tint: '#f1eaf8',
    tint2: '#e7ddf3',
    field: '#ffffff',
    ink: '#463a5c',
    ink2: '#6a5c85',
    ink3: '#8a7da3',
    line: '#7e6e9c',
    lineSoft: '#c5b8dc',
    drop: '#d5c9e8',
    primary: '#826eb8',
    primaryHover: '#725da8',
    primaryInk: '#ffffff',
    primarySoft: '#e6def8',
    primarySoftInk: '#463a5c',
    secondary: '#e296b2',
    secondarySoft: '#fbe6ee',
    secondaryInk: '#4c2e3d',
    tertiary: '#6ca699',
    tertiarySoft: '#e0f2ed',
    tertiaryInk: '#1e3a34',
    warn: '#d99d4e',
    warnSoft: '#fbf0d8',
    warnInk: '#543c1a',
    danger: '#d97a7e',
    dangerSoft: '#fce5e6',
    dangerInk: '#5a282b',
    mapBg: '#e3ddf0',
    hudGlass: '#fffdf9db',
    hudText: '#463a5c',
    hudStroke: '#fffdf9',
    backdrop: '#2b233b66',
    ownName: '#b8527a',
    isDark: false,
  },
  mint: {
    label: '薄荷奶盐',
    subtitle: '浅色清新',
    bg: '#eff7f3',
    bgDot: '#d7eae0',
    surface: '#fffef9',
    tint: '#e6f2ec',
    tint2: '#d8eae1',
    field: '#ffffff',
    ink: '#31483f',
    ink2: '#526d62',
    ink3: '#738f83',
    line: '#638375',
    lineSoft: '#b2ccc0',
    drop: '#c6dfd2',
    primary: '#57967d',
    primaryHover: '#49846d',
    primaryInk: '#ffffff',
    primarySoft: '#d7efe5',
    primarySoftInk: '#2a443a',
    secondary: '#e29d78',
    secondarySoft: '#fcede3',
    secondaryInk: '#472818',
    tertiary: '#749cc4',
    tertiarySoft: '#e1eef8',
    tertiaryInk: '#1d364d',
    warn: '#d49b4b',
    warnSoft: '#faf0d7',
    warnInk: '#543c18',
    danger: '#d67c79',
    dangerSoft: '#fbe6e5',
    dangerInk: '#592a28',
    mapBg: '#d9ebe1',
    hudGlass: '#fffef9db',
    hudText: '#31483f',
    hudStroke: '#fffef9',
    backdrop: '#1e312a66',
    ownName: '#b86137',
    isDark: false,
  },
  night: {
    label: '暮紫夜间',
    subtitle: '深色护眼',
    bg: '#1e1a29',
    bgDot: '#2c263c',
    surface: '#2a2438',
    tint: '#342d46',
    tint2: '#3e3654',
    field: '#221d2e',
    ink: '#f4effc',
    ink2: '#c6bddb',
    ink3: '#988db3',
    line: '#726494',
    lineSoft: '#4a4066',
    drop: '#13101b',
    primary: '#a492db',
    primaryHover: '#b5a5e6',
    primaryInk: '#1e172e',
    primarySoft: '#3f355c',
    primarySoftInk: '#f4effc',
    secondary: '#e39db7',
    secondarySoft: '#4d3245',
    secondaryInk: '#261420',
    tertiary: '#7dc0b0',
    tertiarySoft: '#284440',
    tertiaryInk: '#142925',
    warn: '#e6b36a',
    warnSoft: '#4a3b24',
    warnInk: '#291e0e',
    danger: '#e88c90',
    dangerSoft: '#4d2b30',
    dangerInk: '#2b1417',
    mapBg: '#231e30',
    hudGlass: '#2a2438de',
    hudText: '#f4effc',
    hudStroke: '#1a1624',
    backdrop: '#0d0a148c',
    ownName: '#f2a8c4',
    isDark: true,
  },
};

const PRESET_IDS: readonly PresetThemeId[] = ['lilac', 'mint', 'night'];
const CUSTOM_SLOTS = [
  ['bg', '底色'],
  ['surface', '面板'],
  ['line', '描边'],
  ['primary', '主色'],
  ['secondary', '辅色'],
] as const;

const THEME_KEY = 'virtual-workspace-theme';
const CUSTOM_KEY = 'virtual-workspace-theme-custom';
const HEX = /^#[0-9a-f]{6}$/i;

const CSS_VAR_MAP: ReadonlyArray<readonly [keyof Omit<ThemeColors, 'isDark' | 'ownName'>, string]> = [
  ['bg', '--bg'],
  ['bgDot', '--bg-dot'],
  ['surface', '--surface'],
  ['tint', '--tint'],
  ['tint2', '--tint-2'],
  ['field', '--field'],
  ['ink', '--ink'],
  ['ink2', '--ink-2'],
  ['ink3', '--ink-3'],
  ['line', '--line'],
  ['lineSoft', '--line-soft'],
  ['drop', '--drop'],
  ['primary', '--primary'],
  ['primaryHover', '--primary-hover'],
  ['primaryInk', '--primary-ink'],
  ['primarySoft', '--primary-soft'],
  ['primarySoftInk', '--primary-soft-ink'],
  ['secondary', '--secondary'],
  ['secondarySoft', '--secondary-soft'],
  ['secondaryInk', '--secondary-ink'],
  ['tertiary', '--tertiary'],
  ['tertiarySoft', '--tertiary-soft'],
  ['tertiaryInk', '--tertiary-ink'],
  ['warn', '--warn'],
  ['warnSoft', '--warn-soft'],
  ['warnInk', '--warn-ink'],
  ['danger', '--danger'],
  ['dangerSoft', '--danger-soft'],
  ['dangerInk', '--danger-ink'],
  ['mapBg', '--map-bg'],
  ['hudGlass', '--hud-glass'],
  ['hudText', '--hud-text'],
  ['hudStroke', '--hud-stroke'],
  ['backdrop', '--backdrop'],
];

const LEGACY_PLUGIN_VARS: ReadonlyArray<readonly [string, (c: ThemeColors) => string]> = [
  ['--panel', c => c.surface],
  ['--ink2', c => c.ink2],
  ['--soft', c => c.tint],
  ['--cell', c => c.tint2],
  ['--sel', c => c.secondarySoft],
  ['--sel-ink', c => (c.isDark ? c.ink : c.secondaryInk)],
  ['--accent', c => c.primary],
  ['--accent-ink', c => c.primaryInk],
  ['--dot', c => c.bgDot],
];

function mix(a: string, b: string, amount: number): string {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return rgbToHex(
    ...(x.map((channel, index) => Math.round(channel + (y[index]! - channel) * amount)) as [number, number, number]),
  );
}

function withAlpha(hex: string, alphaHex: string): string {
  return `${hex}${alphaHex}`;
}

function luminance(hex: string): number {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = hexToRgb(hex).map(linear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function bestInkOn(background: string, darkFallback: string): string {
  return contrast('#ffffff', background) >= contrast(darkFallback, background) ? '#ffffff' : darkFallback;
}

/**
 * Derives the full semantic theme palette from the five player-picked custom colors.
 * Never blocks or clamps player choices; readability feedback is shown non-blockingly in the UI.
 */
function deriveCustomPalette(colors: CustomColors): ThemeColors {
  const isDark = luminance(colors.bg) < 0.2;
  const ink = isDark ? mix(colors.line, '#ffffff', 0.86) : mix(colors.line, '#1c1528', 0.62);
  const ink2 = isDark ? mix(colors.line, '#ffffff', 0.56) : mix(colors.line, '#1c1528', 0.36);
  const ink3 = isDark ? mix(colors.line, '#ffffff', 0.34) : mix(colors.line, '#1c1528', 0.14);
  const tint = isDark ? mix(colors.surface, colors.line, 0.14) : mix(colors.bg, colors.surface, 0.38);
  const tint2 = isDark ? mix(colors.surface, colors.line, 0.24) : mix(colors.bg, colors.line, 0.14);
  const lineSoft = isDark ? mix(colors.surface, colors.line, 0.45) : mix(colors.surface, colors.line, 0.42);
  const drop = isDark ? mix(colors.bg, '#000000', 0.42) : mix(colors.bg, colors.line, 0.28);
  const primaryDarkInk = mix(colors.primary, '#140f1e', 0.82);
  const secondaryDarkInk = mix(colors.secondary, '#1a1018', 0.8);
  const tertiary = isDark ? '#7dc0b0' : '#6ca699';
  const tertiarySoft = isDark ? mix(colors.surface, tertiary, 0.24) : mix(colors.surface, tertiary, 0.18);
  const tertiaryInk = isDark ? '#142925' : '#1e3a34';
  const warn = isDark ? '#e6b36a' : '#d99d4e';
  const warnSoft = isDark ? mix(colors.surface, warn, 0.22) : mix(colors.surface, warn, 0.18);
  const warnInk = isDark ? '#291e0e' : '#543c1a';
  const danger = isDark ? '#e88c90' : '#d97a7e';
  const dangerSoft = isDark ? mix(colors.surface, danger, 0.24) : mix(colors.surface, danger, 0.16);
  const dangerInk = isDark ? '#2b1417' : '#5a282b';
  const primarySoft = isDark ? mix(colors.surface, colors.primary, 0.26) : mix(colors.surface, colors.primary, 0.18);
  const secondarySoft = isDark ? mix(colors.surface, colors.secondary, 0.28) : mix(colors.surface, colors.secondary, 0.22);

  return {
    bg: colors.bg,
    bgDot: mix(colors.bg, colors.line, 0.16),
    surface: colors.surface,
    tint,
    tint2,
    field: isDark ? mix(colors.surface, '#000000', 0.2) : '#ffffff',
    ink,
    ink2,
    ink3,
    line: colors.line,
    lineSoft,
    drop,
    primary: colors.primary,
    primaryHover: isDark ? mix(colors.primary, '#ffffff', 0.12) : mix(colors.primary, '#1c1528', 0.14),
    primaryInk: bestInkOn(colors.primary, primaryDarkInk),
    primarySoft,
    primarySoftInk: ink,
    secondary: colors.secondary,
    secondarySoft,
    secondaryInk: bestInkOn(colors.secondary, secondaryDarkInk),
    tertiary,
    tertiarySoft,
    tertiaryInk,
    warn,
    warnSoft,
    warnInk,
    danger,
    dangerSoft,
    dangerInk,
    mapBg: isDark ? mix(colors.bg, colors.surface, 0.45) : mix(colors.bg, colors.line, 0.16),
    hudGlass: withAlpha(colors.surface, isDark ? 'de' : 'db'),
    hudText: ink,
    hudStroke: isDark ? mix(colors.bg, '#000000', 0.25) : colors.surface,
    backdrop: isDark ? '#0d0a148c' : '#2b233b66',
    ownName: isDark ? mix(colors.secondary, '#ffffff', 0.2) : mix(colors.secondary, '#2b1220', 0.28),
    isDark,
  };
}

function readCustom(): CustomColors {
  const stored = readJsonPreference(CUSTOM_KEY);
  const base = PRESETS.lilac;
  const fallback: CustomColors = {
    bg: base.bg,
    surface: base.surface,
    line: base.line,
    primary: base.primary,
    secondary: base.secondary,
  };
  if (!stored || typeof stored !== 'object') return fallback;
  const record = stored as Record<string, unknown>;
  const pick = (keys: readonly string[], def: string) => {
    for (const key of keys) {
      const candidate = record[key];
      if (typeof candidate === 'string' && HEX.test(candidate)) return candidate.toLowerCase();
    }
    return def;
  };
  return {
    bg: pick(['bg'], fallback.bg),
    surface: pick(['surface', 'panel'], fallback.surface),
    line: pick(['line'], fallback.line),
    primary: pick(['primary', 'accent'], fallback.primary),
    secondary: pick(['secondary'], fallback.secondary),
  };
}

function migrateStoredTheme(raw: string | null): ThemeId {
  if (raw === 'custom') return 'custom';
  if (raw === 'lilac' || raw === 'mint' || raw === 'night') return raw;
  if (raw === 'lavender') return 'lilac';
  return 'lilac';
}

let current: ThemeId = migrateStoredTheme(readPreference(THEME_KEY));
let custom: CustomColors = readCustom();
const listeners = new Set<() => void>();

function resolvePalette(id: ThemeId): ThemeColors {
  return id === 'custom' ? deriveCustomPalette(custom) : PRESETS[id];
}

function apply(): void {
  const root = document.documentElement;
  const colors = resolvePalette(current);
  root.dataset.theme = current;
  root.style.colorScheme = colors.isDark ? 'dark' : 'light';

  if (current === 'custom') {
    for (const [key, prop] of CSS_VAR_MAP) {
      root.style.setProperty(prop, colors[key]);
    }
    for (const [prop, getter] of LEGACY_PLUGIN_VARS) {
      root.style.setProperty(prop, getter(colors));
    }
  } else {
    // Built-in presets come from @layer tokens in themes.css so unlayered /api/custom.css can override cleanly.
    for (const [, prop] of CSS_VAR_MAP) {
      root.style.removeProperty(prop);
    }
    for (const [prop] of LEGACY_PLUGIN_VARS) {
      root.style.removeProperty(prop);
    }
  }

  listeners.forEach(listener => listener());
}

export function getThemeId(): ThemeId {
  return current;
}

export function getThemeColors(): ThemeColors {
  return resolvePalette(current);
}

export function setTheme(id: ThemeId): void {
  current = id;
  writePreference(THEME_KEY, id);
  apply();
}

export function onThemeChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

apply();

function createSwatchDots(colors: ThemeColors): HTMLSpanElement {
  const holder = document.createElement('span');
  holder.className = 'theme-dots imp-theme-swatches';
  holder.setAttribute('aria-hidden', 'true');
  for (const color of [colors.bg, colors.surface, colors.primary, colors.secondary, colors.tertiary]) {
    const dot = document.createElement('span');
    dot.style.background = color;
    holder.append(dot);
  }
  return holder;
}

/**
 * Mounts the full theme preset selector and unrestricted 5-slot customizer into a container
 * (used inside the Settings TV Modal's "外观主题" channel).
 */
export function mountThemeSettings(container: HTMLElement): () => void {
  const root = document.createElement('div');
  root.className = 'imp-theme-settings';

  const presetGrid = document.createElement('div');
  presetGrid.className = 'theme-presets imp-theme-grid';
  presetGrid.setAttribute('role', 'radiogroup');
  presetGrid.setAttribute('aria-label', '界面配色方案');

  const customSection = document.createElement('div');
  customSection.className = 'theme-custom imp-theme-custom';

  const slots = document.createElement('div');
  slots.className = 'theme-custom-slots imp-theme-slots';

  const hint = document.createElement('p');
  hint.className = 'theme-contrast imp-theme-contrast';
  hint.setAttribute('role', 'status');

  let editing: keyof CustomColors = 'primary';
  const picker = createColorPicker('自定义界面颜色', custom[editing], hex => {
    custom = { ...custom, [editing]: hex.toLowerCase() };
    writePreference(CUSTOM_KEY, JSON.stringify(custom));
    setTheme('custom');
  });

  const pickerTitle = document.createElement('p');
  pickerTitle.className = 'theme-picker-title imp-theme-picker-title';

  const pickerColumn = document.createElement('div');
  pickerColumn.className = 'theme-picker-column imp-theme-picker-column';
  pickerColumn.append(pickerTitle, picker.root);

  customSection.append(slots, hint, pickerColumn);
  root.append(presetGrid, customSection);
  container.replaceChildren(root);

  function render(): void {
    const options: readonly ThemeId[] = [...PRESET_IDS, 'custom'];
    presetGrid.replaceChildren(
      ...options.map(id => {
        const colors = resolvePalette(id);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theme-option imp-theme-card';
        button.setAttribute('role', 'radio');
        button.setAttribute('aria-checked', String(id === current));
        button.setAttribute('aria-pressed', String(id === current));

        const top = document.createElement('span');
        top.className = 'imp-theme-card-head';
        const title = document.createElement('strong');
        title.textContent = id === 'custom' ? '自定义配色' : PRESETS[id].label;
        top.append(title);
        if (id === current) {
          const checkBadge = document.createElement('span');
          checkBadge.className = 'imp-theme-check';
          checkBadge.append(createIcon('check', 'imp-icon-sm'));
          top.append(checkBadge);
        }

        const sub = document.createElement('small');
        sub.textContent = id === 'custom' ? '自由搭配 5 个色位' : PRESETS[id].subtitle;

        button.append(top, createSwatchDots(colors), sub);
        button.addEventListener('click', () => setTheme(id));
        return button;
      }),
    );

    const isCustom = current === 'custom';
    customSection.hidden = !isCustom;

    slots.replaceChildren(
      ...CUSTOM_SLOTS.map(([key, label]) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theme-slot imp-theme-slot';
        button.setAttribute('aria-pressed', String(key === editing));

        const chip = document.createElement('span');
        chip.className = 'theme-slot-chip imp-theme-slot-chip';
        chip.style.background = custom[key];

        const labelNode = document.createElement('span');
        labelNode.className = 'imp-theme-slot-label';
        labelNode.textContent = label;

        const code = document.createElement('small');
        code.textContent = custom[key];

        button.append(chip, labelNode, code);
        button.addEventListener('click', () => {
          editing = key;
          picker.setValue(custom[key]);
          render();
        });
        return button;
      }),
    );

    const activeSlot = CUSTOM_SLOTS.find(([key]) => key === editing)!;
    pickerTitle.textContent = `正在调整：${activeSlot[1]}`;

    const customColors = resolvePalette('custom');
    const lowContrast =
      contrast(customColors.ink, customColors.surface) < 4.5
      || contrast(customColors.primaryInk, customColors.primary) < 4.5
      || contrast(customColors.secondaryInk, customColors.secondary) < 4.5;
    hint.hidden = !lowContrast;
    hint.textContent = lowContrast ? '当前部分文字对比度偏低，可继续使用或微调深浅' : '';
  }

  const unsubscribe = onThemeChange(render);
  render();
  return unsubscribe;
}

/**
 * Legacy collapsible toggle wrapper retained for compatibility until Wave 2 migrates the
 * theme picker into the Settings TV Modal via `mountThemeSettings`.
 */
export function mountThemePanel(toggle: HTMLButtonElement, panel: HTMLElement): () => void {
  const dispose = mountThemeSettings(panel);
  const syncToggle = () => {
    toggle.querySelector('.theme-dots')?.replaceWith(createSwatchDots(getThemeColors()));
  };
  const unsubscribe = onThemeChange(syncToggle);
  syncToggle();

  const onToggleClick = () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
  };
  toggle.addEventListener('click', onToggleClick);

  return () => {
    dispose();
    unsubscribe();
    toggle.removeEventListener('click', onToggleClick);
  };
}

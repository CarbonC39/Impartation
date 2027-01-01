# Frontend Maintenance Guide

This document defines the architecture, visual system, CSS contract, HUD layout rules, and verification requirements for `apps/frontend`. Both human contributors and AI coding agents must follow these conventions when modifying frontend code or styles.

## 1. Tech Stack & Module Boundaries

- **Stack**: Strict TypeScript (`noImplicitAny`, no `any`), Vite, Phaser 4 (map canvas only), Colyseus 0.18 SDK, and modular native CSS (`@layer`). Do not introduce a UI framework or CSS preprocessor unless explicitly planned at the architecture level.
- **Dependency boundary**: Frontend code imports protocol and world types exclusively from `@impartation/shared` — never from `apps/backend`.
- **UI module organization**:
  - `apps/frontend/src/ui/icons.ts` — curated monochrome SVG icon primitives (MIT Lucide paths).
  - `apps/frontend/src/ui/loadingOverlay.ts` — cold-boot veil dismissal, space/admin shimmer skeletons, and Phaser map transition loader.
  - `apps/frontend/src/ui/settingsModal.ts` — global 4-tab Tabletop TV settings modal (`#settings-panel`).
  - `apps/frontend/src/ui/lobbyVoice.ts` — inline Lobby voice readiness & stream handover.
  - `apps/frontend/src/ui/quickOutfits.ts` — Lobby 1-click saved outfit chips.
  - `apps/frontend/src/ui/voiceQuickMenu.ts` — right-click / long-press quick volume & microphone popovers.
  - `apps/frontend/src/theme.ts` — built-in theme switching (`lilac`, `mint`, `night`), unrestricted player `custom` theme, and live Phaser theme subscription.
  - `apps/frontend/src/styles/` — modular layered stylesheets imported via `styles/index.css`.

## 2. Visual Language & Non-Negotiable Rules

### Cozy Outlined Soft Craft
- **Pixel art stays on world content**: Keep `image-rendering: pixelated` strictly on the Phaser map canvas, character sprites, outfit previews, and pixel emotes.
- **Soft rounded UI chrome**: Use tokenized radii (`--radius-xs` through `--radius-tv` / `--radius-pill`) and a two-weight tinted outline hierarchy:
  - **Major windows, Tabletop TV modals, and primary cards**: `--border-window` (`3px solid var(--line)`) + `--shadow-window`.
  - **Standard controls, capsules, and popovers**: `--border-control` (`2px solid var(--line)`) + `--shadow-sm` / `--shadow-control`.
- **Anti-Nesting Rule**: Never nest bordered boxes inside bordered boxes. Inside cards, modals, TV screens, or HUD bars, separate sections with spacing, flat solid tints (`var(--tint)`), or dashed hairlines (`var(--border-control) dashed var(--line-soft)`).
- **No Gradients Rule**: Do not use CSS gradients (`linear-gradient`, `radial-gradient`, `conic-gradient`) in UI chrome. The only permitted exceptions are:
  1. Skeleton shimmer animations (`styles/components/loader.css`)
  2. HSV color picker field (`styles/components/color-picker.css`)
  3. Subtle background dot grid on `body` (`styles/base.css`)
- **Zero Emojis in UI Chrome**: Never place OS emojis in buttons, tabs, badges, headings, or HUD status indicators (chat emote pickers still offer selectable emojis for user messages). Always use monochrome SVG icons from `src/ui/icons.ts` styled with `currentColor`.
- **Theme Harmony & Secondary Presence**:
  - Built-in presets are flat (`lilac` default light, `mint` light, `night` dark), plus an unrestricted 5-slot `custom` mode (non-blocking contrast hint only) for players without CSS/admin access.
  - Each preset uses 3 harmonized low/medium-saturation hues (`--primary`, `--secondary`, `--tertiary`). Give `--secondary` substantial visual presence (at least ~1/3 relative to `--primary`) across active tabs, TV trim/handles, slider thumbs, keybind pills, selected chips, and warm highlights.
  - Never hardcode hex/rgb/hsl colors in component/layout CSS or Phaser canvas status rendering (`characterStatus.ts` and `SpaceScene.ts` subscribe to `onThemeChange` / `getThemeColors()`).

### Control & Alignment Rules
- **4-tier button hierarchy**: Only one Primary (`button.primary` / `.imp-btn-primary`) CTA per card or dialog; Secondary (`.secondary`) for regular actions; Ghost/Soft (`.imp-btn-ghost`) for low-frequency utilities; Danger (`.danger` / `.imp-hud-leave`) for destructive or exit actions.
- **Toggle switches (`.switch`, `.imp-switch`)**: Must always remain left-aligned (`justify-content: flex-start; align-self: flex-start; text-align: left;`) so switches never center awkwardly inside flex columns.
- **Unboxed floating HUD controls**: Hovering unboxed floating HUD elements (top-left world title, top-right Settings/Leave icons) must use a **translucent solid tint wash** (`color-mix(in srgb, var(--surface) 58%, transparent)`) with `border-color: transparent; box-shadow: none;` — never pop in a bordered capsule on hover.
- **No capsule-in-capsule**: Multi-button pills such as `#voice-dock` (`.imp-voice-pill`) use one outer `2px` pill border; inner buttons stay borderless and signal state via solid tint fills (`--tint` hover, `--secondary-soft` muted speaker, `--tertiary` active mic).

## 3. CSS Architecture, Tokens & External Overrides

### Layer Order & File Map
`apps/frontend/src/styles/index.css` declares the global cascade order first:

```css
@layer reset, tokens, base, components, layout, utilities;
```

Every stylesheet under `apps/frontend/src/styles/` (except `index.css`) must wrap all rules inside its designated `@layer`:

| Directory / File | Layer | Responsibility |
| --- | --- | --- |
| `reset.css` | `reset` | Box sizing, margin resets, dialog/media defaults, `[hidden]` |
| `tokens.css` | `tokens` | Radii, outline widths, shadows, spacing, typography, Z-index ladder, default `lilac` palette, legacy plugin aliases |
| `themes.css` | `tokens` | `[data-theme="lilac"]`, `[data-theme="mint"]`, `[data-theme="night"]` palettes |
| `base.css` | `base` | Document typography, dot background, `<kbd>`, `:focus-visible`, `.imp-icon*`, scrollbars, `prefers-reduced-motion` |
| `components/*.css` | `components` | `button.css`, `surface.css`, `tv-modal.css`, `form.css`, `loader.css`, `color-picker.css` |
| `screens/*.css` | `layout` | `auth.css`, `lobby.css`, `wardrobe.css` |
| `hud/*.css` | `layout` | `topbar.css`, `dock.css`, `actions.css`, `chat.css`, `interactions.css`, `tool-tv.css`, `touch.css` |
| `utilities.css` | `utilities` | Low-surface helper classes |

### Z-Index Ladder (`tokens.css`)
Never write raw numeric `z-index` values outside `tokens.css`. Always reference one of:

| Token | Value | Usage |
| --- | --- | --- |
| `--z-map` | `1` | Base canvas / relative local stacking |
| `--z-backdrop` | `3` | Tool window map washout backdrop |
| `--z-hud` | `5` | Top bar, voice dock, chat card, action bar, mobile D-pad |
| `--z-hud-floating` | `7` | Zen exit pill, floating HUD hints |
| `--z-overlay` | `8` | `#world-overlay` (overhead emote bubbles & whispers), touch hint |
| `--z-surface` | `10` | `.interaction-surface` anchored world bubbles |
| `--z-tool` | `20` | `#tool-window` embedded web tool TV |
| `--z-stage` | `22` | `#tool-stage` seated avatars desk; chat/dock raised in `body.tool-open` |
| `--z-popover` | `24` | `#map-navigation-panel`, `#emote-picker`, `.imp-voice-popover` |
| `--z-autocomplete` | `26` | `#emote-autocomplete` |
| `--z-modal` | `30` | `<dialog>` modals (`#settings-panel`, account/outfit/queue dialogs), `#map-loader` |
| `--z-notice` | `40` | `#connection-notice` disconnect/reconnect overlay |
| `--z-loader` | `50` | `#boot-loader` cold-boot anti-flash veil |

### Selector & Override Rules
- **No `#id` selectors in CSS**: Style with semantic classes (`.imp-*`, `.interaction-surface`, `.world-tile`, etc.) and state attributes (`data-*`, `aria-pressed`, `aria-selected`, `aria-expanded`, `aria-checked`). Reserve `#id` strictly for DOM lookups, ARIA links, and E2E hooks.
- **External `<WORLD_DIR>/custom.css` override**:
  - The backend exposes `GET /api/custom.css` (`apps/backend/src/custom-css.ts`), serving `<WORLD_DIR>/custom.css` when present or an empty `200 OK` comment when absent.
  - `apps/frontend/index.html` loads `<link rel="stylesheet" href="/api/custom.css" />` as an **unlayered** stylesheet. Because all built-in styles live inside `@layer`, unlayered rules in `custom.css` automatically override built-in styles without `!important`.
  - For built-in presets (`lilac`, `mint`, `night`), `theme.ts` only sets `document.documentElement.dataset.theme` and clears inline `--*` properties on `:root`, ensuring external `:root` overrides in `custom.css` take precedence. Inline `--*` variables are only written when `data-theme="custom"` is active.

### Plugin CSS Compatibility Aliases
Official and external client plugins load their v2 `style.css` inside the host's content `ShadowRoot`. The official and example plugins use CSS variables inherited from the host. Keep these aliases mapped in `tokens.css` and in `theme.ts` custom mode.

`--panel`, `--ink`, `--ink2`, `--soft`, `--cell`, `--field`, `--sel`, `--sel-ink`, `--accent`, `--accent-ink`, `--line`, `--drop`, `--dot`, `--bg`, `--pixel`, `--px`, `--px-sm`, `--px-flat`.

## 4. Screen Flows, Popups & HUD Conventions

### Loading & Cold-Boot Transitions
- **Cold boot (`#boot-loader`)**: `index.html` includes a minimal pre-paint theme-sync `<script>` and inline `<style id="boot-critical">` so `#boot-loader` renders centered and themed from millisecond 0 (preventing FOUC and login-form flash). `hideBootLoader()` waits two animation frames, fades out smoothly, and removes `#boot-critical`.
- **Lists & async tables**: Space cards (`renderSpaceSkeletons`) and admin user lists render shimmer skeletons instead of bare loading text.
- **Map & portal loads (`#map-loader`)**: `SceneHost` / `SpaceScene` report real `this.load.on('progress')` values and `onSceneCreated()` so `#map-loader` displays the player's hopping pixel sprite and a solid-fill progress bar until the map is ready.

### Lobby Direct Entry & Wardrobe
- **Minimal masthead**: `#masthead` holds only the brand emblem (`.brand`). Do not duplicate account menus or Settings buttons in the top-right of the Lobby.
- **Left profile card (`.imp-profile-card`)**: Owns everything about the current player — flat two-tone avatar preview + inline `#open-wardrobe` button, 1-click `#quick-outfits` chips, collapsible `<details id="lobby-voice">` voice readiness (`lobbyVoice.ts`), and `.imp-profile-footer` hosting `#lobby-settings` and `#account-actions` (`#open-password`, `#open-admin`, `#sign-out`).
- **Right space area (`.imp-spaces-area`)**: Sits directly on the dotted canvas without an outer wrapper box. Clicking `.world-tile[data-world]` enters directly using `lobbyVoice.consumePlan()`. Single-space worlds (`data-count="1"`) use a compact, capped horizontal card (`max-width: 580px`); multi-space worlds use an adaptive grid with capped cover height.
- **Wardrobe (`#avatar-screen`)**: Accessed via `#open-wardrobe` from Lobby (saves and returns to Lobby) or via an in-world `wardrobe` zone (saves and returns to map).

### Tabletop TV Modals & Web Tool Window
- **Settings TV Modal (`#settings-panel`)**: Fixed-height (`min(560px, calc(100dvh - 32px))`) rounded Tabletop TV dialog shared by Lobby and Map. Left panel (`.imp-tv-panel`) holds the `设置` header + LED, 4 channel tabs (`CH 01 外观主题`, `CH 02 显示与界面`, `CH 03 音频与语音`, `CH 04 提醒与暂离`), speaker vents, and close button; right panel (`.imp-tv-screen`) scrolls internally so switching tabs never resizes the window.
- **Portable-TV dialogs & Web Tool TV**: `#password-dialog`, `#admin-dialog`, `#outfit-dialog`, `#space-queue-panel`, `#connection-notice`, `#layout-panel`, and `#tool-window` follow the same 3px rounded TV framing with top accent handle / dots and clean un-nested interiors. Opening `#tool-window` fades out `.positional-controls` so `#tool-stage` never overlaps the action bar.

### In-Game HUD Zones & Shortcut Contract
- **Top-Left (`.imp-hud-left`)**:
  - Unboxed stroked world/map title button (`#map-navigation-toggle`) opening `#map-navigation-panel` (with `地图` heading on the left and `#map-navigation-position` on the right of the same row).
  - Active status capsules (`#status` hidden when empty, `#pomodoro-pinned-hud`, `#attachment-clear` using monochrome Lucide icons from `ui/icons.ts`, `#voice-status` hidden when `off`).
  - Inline `.world-prompts` (`#world-caption` `[E]` + `#world-caption-cycle` `Tab`) placed at the rightmost end of `.imp-hud-left`.
- **Top-Right (`.imp-hud-right`)**: Compact `专注` / `挂机` mode pills separated from unboxed floating `设置` / `离开` icon buttons.
- **Bottom-Left**: Soft translucent draggable/resizable/collapsible `#chat-card` (dark-mode-safe contrast across `clear` / `half` / `solid` modes).
- **Bottom-Center**: Single-layer Voice-Only pill (`#voice-dock`) containing `#sound-toggle` and `#voice-mic`. Right-click or 450ms long-press opens `#voice-volume-popover` (4 sliders, no duplicate mute button) or `#voice-mic-popover` (device switcher + disconnect + audio settings link).
- **Bottom-Right (Desktop)**: De-nested Pony Town horizontal action bar (`#positional-controls`). Facing buttons stay calm and neutral (`aria-pressed="true"` does not flash pink).
- **Compact HUD**: A viewport at most 700px wide or a coarse primary pointer uses the compact header and lower controls. The direction pad (`#touch-controls`) appears on coarse pointers. The voice pill shares the status row and moves into the title row in landscape viewports at most 420px high. The default action bar sits above the chat card and starts collapsed on the smallest or shortest screens. Custom positions remain independent.
- **Mobile chat**: Collapsing chat preserves its expanded size, and saved positions are constrained to the current viewport. Focusing the composer gives it a wider layout above the visible keyboard area. The default direction pad and lower controls respect screen safe areas, and only the direction keys and grip receive touches on the pad during play.
- **Adjusting touch controls**: Double-tap the direction pad grip or open the layout editor from display settings. The layout editor chooses its position based on the current pad and action bar positions so their drag targets stay available.
- **`E` shortcut boundary**: `E` triggers only the highlighted world `primaryTarget` (including seats when standing at a seat). Action buttons never bind `data-key="E"`, and `InputRouter.activateFallbackAction` must not trigger floor sitting.

## 5. Automated Guardrails & Verification

Run the full frontend verification loop before committing UI or CSS changes:

```sh
npm run check:css      # Static CSS linter (scripts/check-frontend-css.mjs)
npm run typecheck      # Strict TS check across all workspaces + E2E specs
npm test               # Backend & frontend unit tests (incl. overlay/emote hosts)
npm run build          # Production build across shared, backend, and frontend
npm run test:e2e       # Playwright browser tests
```

`scripts/check-frontend-css.mjs` automatically enforces:
1. `@layer reset, tokens, base, components, layout, utilities;` declaration in `index.css` and `@layer` wrapping in all other CSS files.
2. Zero `#id` selectors in stylesheets.
3. Zero hardcoded hex/rgb/hsl/oklch color literals outside `tokens.css`, `themes.css`, and `components/color-picker.css`.
4. Zero CSS gradients outside `components/loader.css`, `components/color-picker.css`, and `base.css`.
5. Zero raw numeric `z-index` values outside `tokens.css`.

# Interactions and External Services

Impartation manages the state and rules for built-in map interactions. Official and external plugins extend map interactions through Plugin API v2. The official `web` plugin opens pages managed by external services. See [Tiled map authoring](tiled.en.md), [external tool configuration](external-tools.en.md), [plugins & extensions (zh-CN)](plugins.md), and the [Plugin API v2 reference (zh-CN)](plugin-api-v2.md).

Click or tap the prop itself to interact. Empty floor inside its area does nothing. While seated, click the linked desktop to reopen furniture choices. A unique attachment disappears from the map and target list until returned. Embedded tool windows allow movement while blocking map interaction shortcuts and clicks.

When several targets overlap, press `Tab` on the map or use the cycle button to select one. Press `E` or click the caption to activate it. In chat, `Tab` returns focus to the map. Selecting a specific chair turns the character to its authored direction after the server checks reach, occupancy and the path to the seat. Generic sit actions still require matching the chair's direction to claim it.

Built-in area panels and plugin sessions open as non-modal bubbles anchored to the map object (preferring above, falling back below, or docking to the bottom of the visible viewport with clamped height on short/narrow screens while the anchor remains in view). Built-in area panels can stay visible for 1.5 tiles after exit; the server still checks the exact interaction area on each request. Plugin sessions close immediately on exit. Entering Zen mode closes the active panel and disables interaction prompts.

## Built-in interactions

| Interaction | Map type | Purpose | State scope |
| --- | --- | --- | --- |
| Board | `board` | Post and delete messages in a map area | Stored by Space and `resourceId`; maps in a Space can share it |
| Shared Timer | `timer` | Countdown, stopwatch, and Pomodoro modes | Shared by Space and `resourceId` (cannot cross privacy domains); resets when the Space room is recreated |
| Portal | `Portal` | Move between maps in one Space | Server validates destination map, spawn, and private-area access |
| Private area | `privateArea`, `privateAreaControl` | Active occupants invite members and lock or unlock entry from a matching control | Temporary within the Space room |
| Wardrobe | `wardrobe` | Open the character appearance editor | Appearance is saved in the account profile |
| Action and furniture selector | `action`, `variantSelector` | Perform a character action or switch linked furniture tiles | Current action and selection belong to map state in the room |
| Attachment source | `attachment` | Let a character take an attachment from the map | Current attachment and unique-source occupancy belong to room state |

A board stores up to 100 posts per resource, each 1–500 characters. Authors can delete their own posts; admins can delete any post. The server derives the author from the account identity; clients cannot provide author information.

`timer` supports `countdown` (default; presets 1/5/10 min and custom `1`–`180` min), `stopwatch`, and `pomodoro` (default 25 min focus / 5 min break, manual next round). Logged-in members in the area can start, pause, resume, or reset (resetting an active timer requires confirmation). Labels are single-line up to 40 characters. Pinning (`#timer-pinned-hud`) and end alerts are personal preferences. Public timers are shared per Space; private timers are sent only to entitled members via `timer:sync` and never placed in room-wide Schema state. Exiting a private area or losing permission immediately clears private timer state, pinned bars, and alerts. All timers reset when the room is destroyed or the server restarts.

Board and Timer operations require a valid account connection and presence in the corresponding interaction area. The server validates identity, current position, and resource ID, and rate-limits consecutive operations. Other interaction types apply their own map-position and membership checks. See [account rules](account-system.en.md).

## Official and external plugins (API v2)

Official plugins live in `plugins/<id>/`, build to `plugins/dist/<id>`, and are bundled with no `OFFICIAL_PLUGINS` toggle:

- `web`: external webpage entries (link card or strictly sandboxed iframe).
- `random`: shared dice, coin, and integer range tool (default D6, zero config, Node `crypto.randomInt`, recent 20 results in room memory isolated by map, resource, and private area).
- `jukebox`: spatial shared jukebox playing host-supplied audio from `<WORLD_DIR>/audio/jukebox/<collection>/` with a Space-scoped timeline, shared shuffle/loop modes, and crossfade with map BGM.

External plugins live under `<WORLD_DIR>/plugins/<id>/` and require explicit `ENABLED_PLUGINS`. Both use self-contained JS ESM bundles; `server.js` and `config.json` are never exposed over HTTP. Plugins communicate via `plugin:request`/`plugin:event`, persist data in Space-scoped `plugin_kv`, and borrow host-managed `ToolStage`, `ToolWindow` (supporting native `<link>` stylesheets inside `ShadowRoot`), and `MusicController` controls (with `serverNow()`, playback status notifications, and local retry), released on exit, map change, disconnect, or close. See [external tool configuration](external-tools.en.md), [plugins & extensions (zh-CN)](plugins.md), and the [Plugin API v2 reference (zh-CN)](plugin-api-v2.md).

## External services

A map `web` interaction is handled by the official `web` plugin. Each area maps its `resourceId` to a URL in `<WORLD_DIR>/plugins/web/config.json`. Entering the area displays an in-world entry; the link card or embedded window opens only after the player triggers it.

| Example map resource ID | Example purpose | Service status |
| --- | --- | --- |
| `shared-canvas` | Whiteboard | Deploy WBO or another whiteboard service separately |
| `shared-drawing` | Collaborative drawing for artists | Deploy a compatible service separately |
| `lounge-screen` | Synchronized YouTube/Bilibili viewing | Deploy a compatible service separately |
| `shared-document` | Collaborative document | Deploy Etherpad or another collaboration service separately |

These are example map entries. They do not mean a service is deployed or has passed browser acceptance in a target environment. The shared Neko browser does not synchronize video playback. The project does not include video calls or screen sharing.

External services manage their own accounts, permissions, content, and persistence. The project does not map Impartation accounts or admin roles to tools, proxy tool traffic, issue tool credentials, or manage external containers. Entry URLs are public to browsers and must not contain passwords, access tokens, or private invitation details. Access restrictions belong in the external service or deployer's reverse proxy.

A tool can open in a new `external` tab or an `embed` iframe. Embedding depends on the target service's CSP, login method, and browser policy. See [external tool configuration](external-tools.en.md) for iframe sandbox rules. The project has no iframe bridge or service-specific adapter. Leaving the area closes the embedded window but does not revoke the external service's login session.

## Verification scope

Automated tests cover built-in interaction rules, plugin runtime and `plugin_kv` isolation, and `web` entry configuration and opening behavior. They do not verify real third-party login, collaboration, persistence, or media synchronization. When enabling an external service, check browser access, permissions, and required features in the target environment. See the [testing guide](testing.en.md).

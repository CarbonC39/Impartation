# Interactions and External Services

Impartation manages the state and rules for built-in map interactions. Official and external plugins extend map interactions through Plugin API v2. The official `web` plugin opens pages managed by external services. See [Tiled map authoring](tiled.en.md), [external tool configuration](external-tools.en.md), [plugins & extensions (zh-CN)](plugins.md), and the [Plugin API v2 reference (zh-CN)](plugin-api-v2.md).

Click or tap the prop itself to interact. Empty floor inside its area does nothing. While seated, click the linked desktop to reopen furniture choices. A unique attachment disappears from the map and target list until returned. Embedded tool windows allow movement while blocking map interaction shortcuts and clicks.

When several targets overlap, press `Tab` on the map or use the cycle button to select one. Press `E` or click the caption to activate it. In chat, `Tab` returns focus to the map. Selecting a specific chair turns the character to its authored direction after the server checks reach, occupancy and the path to the seat. Generic sit actions still require matching the chair's direction to claim it.

Built-in area panels can stay visible for 1.5 tiles after exit. The server still checks the exact interaction area on each request. Plugin sessions close immediately on exit. Entering Zen mode closes the active panel and disables interaction prompts.

## Built-in interactions

| Interaction | Map type | Purpose | State scope |
| --- | --- | --- | --- |
| Board | `board` | Post and delete messages in a map area | Stored by Space and `resourceId`; maps in a Space can share it |
| Shared Pomodoro | `pomodoro` | Shared 25-minute focus and 5-minute break timer | Shared by Space and `resourceId`; resets when the Space room is recreated |
| Portal | `Portal` | Move between maps in one Space | Server validates destination map, spawn, and private-area access |
| Private area | `privateArea`, `privateAreaControl` | Active occupants invite members and lock or unlock entry from a matching control | Temporary within the Space room |
| Wardrobe | `wardrobe` | Open the character appearance editor | Appearance is saved in the account profile |
| Action and furniture selector | `action`, `variantSelector` | Perform a character action or switch linked furniture tiles | Current action and selection belong to map state in the room |
| Attachment source | `attachment` | Let a character take an attachment from the map | Current attachment and unique-source occupancy belong to room state |

A board stores up to 100 posts per resource, each 1–500 characters. Authors can delete their own posts; admins can delete any post. The server derives the author from the account identity; clients cannot provide author information.

Logged-in members in the area control the Pomodoro timer: start, pause, resume, or reset. Starting the next round after completion is manual. Areas with the same resource ID in one Space share a timer; different Spaces are isolated. The timer resets when its room is destroyed or the server restarts.

Board and Pomodoro operations require a valid account connection and presence in the corresponding interaction area. The server validates identity, current position, and resource ID, and rate-limits consecutive operations. Other interaction types apply their own map-position and membership checks. See [account rules](account-system.en.md).

## External services

A map `web` interaction is handled by the official `web` plugin (`plugins/web/`). Each area maps its `resourceId` to a URL in `<WORLD_DIR>/plugins/web/config.json`. Entering the area displays an in-world entry; the link card or embedded window opens only after the player triggers it. Official and external plugins share Plugin API v2 (self-contained JS ESM per side; external plugins enabled explicitly via `ENABLED_PLUGINS`; `server.js` and `config.json` are never exposed over HTTP). They communicate via `plugin:request`/`plugin:event`, persist data in Space-scoped `plugin_kv`, and borrow host-managed `ToolStage`, `ToolWindow` (supporting native `<link>` stylesheets inside `ShadowRoot`), and `MusicController` controls that are released on exit, map change, disconnect, or close. See [plugins & extensions (zh-CN)](plugins.md) and the [Plugin API v2 reference (zh-CN)](plugin-api-v2.md).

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

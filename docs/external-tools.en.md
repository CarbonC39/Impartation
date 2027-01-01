# External Tool Entry Configuration

This document explains how the official `web` plugin (`plugins/web/`) maps a map `web` interaction's `resourceId` to an external webpage. The project does not install or manage external services; see [interactions and external services](integrations.en.md) for deployment and permission boundaries.

## Configure entries

Create `<WORLD_DIR>/plugins/web/config.json` inside your world directory (no plugin source copy is needed; the file stays inside `WORLD_DIR`, is read server-side only, and is never served over HTTP). Each key must match a `resourceId` used by a map `web` interaction:

```json
{
  "tools": {
    "shared-canvas": {
      "url": "https://board.example.com/boards/workspace"
    },
    "shared-document": {
      "url": "https://docs.example.com/p/workspace",
      "mode": "embed",
      "manualExternalOpen": true
    }
  }
}
```

A flat JSON object without the `"tools"` wrapper is also accepted.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `url` | HTTP(S) URL | Required | Target opened in the browser; must not contain a username or password |
| `mode` | `external` / `embed` | `external` | Open via a link card (new tab) or embed in the host `ToolWindow` |
| `manualExternalOpen` | boolean | `false` | In embed mode, also show a manual link to open a new tab |
| `allowSameOrigin` | boolean | `false` | Add `allow-same-origin` only for **cross-origin** self-hosted services |

Restart the backend after changing the configuration, or validate statically with `npm run validate:world -- --world <WORLD_DIR>`. Startup and static validation check that each entry matches at least one `web` area (and that every zone reusing the resource ID is of kind `web`), and reject `allowSameOrigin: true` for URLs sharing the Impartation host origin. The official `web` plugin is bundled with no toggle variable; the server starts normally without any external service or `config.json`.

## Opening behavior and security

- `external` (default): opens a link card showing the target host and opens the URL in a new tab with `noopener noreferrer` when clicked.
- `embed`: creates a sandboxed iframe inside the draggable/resizable host `ToolWindow` only after the player triggers the entry, and shows same-zone/same-private-area participants on the host `ToolStage`. The iframe and stage seat are released when leaving the area, switching maps, disconnecting, or closing the window.
- Default sandbox permissions are `allow-scripts allow-forms allow-popups`; `referrerPolicy` is `no-referrer`.
- `manualExternalOpen: true` only provides an extra link. It does not detect iframe load failures or automatically switch to a new tab.
- **No same-origin elevation**: `allowSameOrigin: true` is allowed only for trusted **cross-origin** self-hosted services; both server validation and client sandbox construction reject it when the target shares the Impartation origin (`IDENTITY_BASE_URL` / page origin).

Prefer `external` by default. Before enabling `embed`, verify in the target browser that the service permits embedding and its login method works. Keep services that cannot be embedded in `external` mode.

## Access control

`config.json` is read server-side only. Configured target URLs are returned through `web` plugin responses to signed-in players standing in the matching zone (there is no public tool list endpoint). Still, do not put tokens, passwords, project user IDs, admin roles, or private invitation credentials in URLs.

Entering a `web` area only controls when the entry is shown; it does not authorize access to the external service. The project does not pass account identity, proxy tool requests, or provide an iframe `postMessage` bridge. The external service and its reverse proxy are responsible for authenticating users and controlling content access. On a phone, `localhost` refers to the phone itself; Docker service names are usually not reachable by the browser either.

## Included examples

`Caddyfile` includes example proxy routes for WBO and Etherpad. Deploy the services separately, then put their browser-reachable URLs in `<WORLD_DIR>/plugins/web/config.json` and configure proxy access controls as needed.

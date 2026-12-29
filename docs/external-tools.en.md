# External Tool Entry Configuration

This document explains how a map `web` interaction's `resourceId` maps to a webpage. The project does not install or manage external services; see [interactions and external services](integrations.en.md) for deployment and permission boundaries.

## Configure entries

Create `<WORLD_DIR>/plugins/web/config.json` inside your world directory (no plugin source copy is needed; the file stays inside `WORLD_DIR` and is never served over HTTP). Each key must match a `resourceId` used by a map `web` interaction:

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

(A flat JSON object without the `"tools"` wrapper is also accepted.)

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `url` | HTTP(S) URL | Required | Target opened in the browser; must not contain a username or password |
| `mode` | `external` / `embed` | `external` | Open via a link card (new tab) or embed in the host `ToolWindow` |
| `manualExternalOpen` | boolean | `false` | In embed mode, also show a manual link to open a new tab |
| `allowSameOrigin` | boolean | `false` | Add `allow-same-origin` permission only for **cross-origin** self-hosted services |

Restart the backend after changing the configuration, or validate statically with `npm run validate:world -- --world <WORLD_DIR>`. At startup, the server parses it and checks that each entry matches at least one `web` area (and rejects `allowSameOrigin: true` for URLs sharing the Impartation host origin). To disable the official `web` plugin entirely, set `OFFICIAL_PLUGINS=""`.

## Opening behavior

- `external` shows a link card in a draggable window. Clicking the link opens the URL in a new tab with `noopener noreferrer`.
- `embed` creates a sandboxed iframe only after the player clicks the entry. The iframe is removed when the player leaves the area, disconnects, or closes the window. Default sandbox permissions are `allow-scripts allow-forms allow-popups`; the referrer policy is `no-referrer`.
- `manualExternalOpen: true` only provides an extra link. It does not detect iframe load failures or automatically switch to a new tab.
- `allowSameOrigin: true` applies only to `embed`. Enable it only for trusted self-hosted services; combined with scripts, it weakens iframe isolation.

Prefer `external` by default. Before enabling `embed`, verify in the target browser that the service permits embedding and its login method works. Use `external` for services that cannot be embedded.

## Access control

`GET /api/tools` publicly returns configured `resourceId`, URL, and display options so the browser can match entries to map areas. URLs are therefore visible to all visitors. Do not put tokens, passwords, project user IDs, admin roles, or private invitation credentials in them.

Entering a `web` area only controls when the entry is shown; it does not authorize access to the external service. The project does not pass account identity, proxy tool requests, or provide an iframe `postMessage` bridge. The external service and its reverse proxy are responsible for authenticating users and controlling content access. On a phone, `localhost` refers to the phone itself; Docker service names are usually not reachable by the browser either.

## Included examples

The Compose file contains commented optional services and proxy routes. After enabling external tools, configure their URLs in `<WORLD_DIR>/plugins/web/config.json` and set proxy access controls as needed. The Compose example does not guarantee that the services are running or have passed browser acceptance. Other collaborative drawing and synchronized viewing services must be deployed separately.

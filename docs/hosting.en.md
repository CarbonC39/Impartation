# Hosting Guide: Spaces and Maps

This guide covers the single-image quickstart, runtime limits, unified `WORLD_DIR` deployment, breaking changes, and update checks. See the [README](../README.md#configuration-and-deployment) for installation and production identity setup, [Tiled map authoring](tiled.en.md) for map creation, [plugins & extensions (zh-CN)](plugins.md) for external plugin authorization, and [external tool configuration](external-tools.en.md) for optional external services.

## Quickstart (single image)

The preferred startup path uses one application image with a read-only world mount and a writable data volume:

```sh
docker run -d --name impartation --restart unless-stopped \
  -p 127.0.0.1:2567:2567 \
  -v impartation-data:/app/data \
  --mount "type=bind,src=${PWD}/world,dst=/app/world,readonly" \
  --env-file .env.production \
  -e WORLD_DIR=/app/world \
  ghcr.io/carbonc39/virtualworkspace:latest
```

- `.env.production` only needs basic site and account settings: `IDENTITY_SECRET` (at least 32 chars), `IDENTITY_BASE_URL`, and `IDENTITY_TRUSTED_ORIGINS`.
- Official plugins (`web`, `random`, `jukebox`) are bundled and available without any toggle variable. Built-in `timer` and official `random` work with zero extra config; `jukebox` only needs your own audio files under `audio/jukebox/<collection>/`.
- No external service, API key, or sidecar container is required. Further reading: [Tiled map authoring](tiled.en.md) · [External plugins (`ENABLED_PLUGINS`, zh-CN)](plugins.md) · [Optional external services](external-tools.en.md).

## Runtime and persistent data

The current deployment uses one backend process and local SQLite. Each Space has at most one Colyseus room; additional backend replicas do not share rooms, queues, or interaction state.

| Data | Docker default location | Requirement |
| --- | --- | --- |
| SQLite database | `/app/data/world.sqlite` | Persist and regularly back up `/app/data` |
| World directory (registry, maps, covers, audio, emotes, plugins) | `/app/assets/maps/` (bundled default) | Use bundled assets or mount one read-only world directory and set `WORLD_DIR=/app/world` |
| Frontend files | `/app/apps/frontend/dist` | Included in the image; covers are served by the backend |
| Plugins | `/app/plugins/dist/{web,random,jukebox}` (bundled in image) | No official toggle needed. Mount external plugins under `<WORLD_DIR>/plugins/<id>/` and set `ENABLED_PLUGINS` |
| External tool content | Each tool's own storage | Maintain each service separately |

Board posts are stored by `(Space ID, resourceId)`. Keep Space IDs unchanged to retain existing posts; changing an ID creates a new data scope and does not migrate posts. Players, timers, random roll history, jukebox playback state, private areas, and furniture selection in a Space room are runtime state and are lost when the room is destroyed or the backend restarts.

## Configure Spaces and maps

`WORLD_DIR` points to the unified world directory containing `registry.json` (plus optional `maps/`, `covers/`, `audio/` including `audio/jukebox/<collection>/`, `emotes/`, `custom.css`, and `plugins/`). When unset, the backend uses the bundled default world. If `<WORLD_DIR>/custom.css` exists, the backend serves it at `/api/custom.css` as an unlayered stylesheet so self-hosted deployments can override theme tokens and UI classes without `!important` (see the [frontend maintenance guide](frontend.md)). The registry has `maps` and an ordered `spaces` array, and may include `project` pointing to a Tiled project file and `emotes` (`{ "includeDefault": true }`).

| Field | Description |
| --- | --- |
| `maps[].id` | Map ID, unique within the registry |
| `maps[].file` | Tiled JSON file path relative to the registry file |
| `maps[].defaultSpawn` | Name of an existing spawn in that map |
| `maps[].bgm` | Optional map BGM audio path relative to `WORLD_DIR` (served at `/api/maps/<id>/bgm`) |
| `maps[].bgmVolume` | Optional map BGM base volume scale (`0`–`1`, default `1`) |
| `spaces[].id` | Stable Space ID matching `/^[a-z0-9][a-z0-9_-]*$/` |
| `spaces[].name`, `description` | Name shown on the start page and optional description |
| `spaces[].cover` | Cover image path relative to `WORLD_DIR` (served at `/api/world/covers/<spaceId>`) |
| `spaces[].initialMap` | Initial map for the Space; must be listed in `maps` |
| `spaces[].maps` | Map IDs available in the Space |
| `spaces[].maxClients` | Optional per-Space concurrent client cap overriding `SPACE_MAX_CLIENTS` (default `32`) |

The order of `spaces` determines the start-page order. Multiple Spaces can reference one map, but their runtime state remains separate. Every Portal destination must be available in that Space's map list.

Common runtime and away-status environment variables (configured in `.env` or Compose `environment`):

| Variable | Description |
| --- | --- |
| `SPACE_MAX_CLIENTS` | Default per-Space client cap (overridden by `spaces[].maxClients`) |
| `RECONNECTION_SECONDS` | Seconds to hold a disconnected account's seat (`5`–`300`, default `20`) |
| `PRIVATE_AREA_IDLE_SECONDS` | Seconds to keep pending invitations after a private area empties (`10`–`3600`, default `60`) |
| `AWAY_BLUR_DELAY_MS` | Default delay before marking a user away after window blur (`0`–`60000` ms, default `1500`) |
| `AWAY_IDLE_SECONDS` | Default idle timeout before marking a user away (`0`–`3600` s, default `180`; `0` disables) |

When adding a map, deploy the `.tmj`, referenced tilesets, and images with their relative directory structure intact, then register the map and add it to the target Space. Also deploy referenced files for JSON Object Templates or `.tiled-project`. Restart the backend after changing the registry, map, or tileset.

Space and map IDs are stable identifiers; change display names without changing IDs.

## Compose example

Copy the Compose environment file and validate the configuration:

```sh
cp compose.env.example compose.env
# Set VW_ORIGIN, IDENTITY_SECRET, and the registration policy
docker compose --env-file compose.env -f compose.example.yml config --quiet
docker compose --env-file compose.env -f compose.example.yml up -d
```

By default, only Impartation starts and listens on host `127.0.0.1:2567`. Configure an HTTPS reverse proxy for remote access, or enable the commented Caddy service. `compose.env` supplies Compose variable interpolation; only values mapped under `environment` in `compose.example.yml` reach the container. Recreate containers after changing environment variables; a restart alone does not reload the environment file.

The Compose file also has an optional commented `coturn` relay service. To enable external web tools, configure browser-reachable URLs in `<WORLD_DIR>/plugins/web/config.json` and any required access controls; see [external tool configuration](external-tools.en.md). Proximity voice radii are configured in logical tiles via `VOICE_CONNECT_RADIUS_TILES` (default `20`) and `VOICE_DISCONNECT_RADIUS_TILES` (default `24`).

## Mount custom maps

The following example copies repository maps to a deployment directory. Replace the maps, registry, and cover for your deployment:

```sh
mkdir -p world/maps world/covers
cp assets/maps/lobby.tmj assets/maps/interaction-lab.tmj assets/maps/tiles.png world/maps/
cp assets/maps/tiles.png world/covers/main.png
```

Register the maps and Space in `world/registry.json`, for example:

```json
{
  "maps": [
    { "id": "lobby", "file": "maps/lobby.tmj", "defaultSpawn": "default" },
    { "id": "interaction-lab", "file": "maps/interaction-lab.tmj", "defaultSpawn": "arrival" }
  ],
  "spaces": [
    {
      "id": "main",
      "name": "Main Hall",
      "cover": "covers/main.png",
      "initialMap": "lobby",
      "maps": ["lobby", "interaction-lab"]
    }
  ]
}
```

Before deployment, use the static validator to check the registry, maps, assets, jukebox collections, and authorized plugin packages (does not execute plugin code; does not auto-discover external plugins when `--plugins` and `ENABLED_PLUGINS` are unset). From a source checkout, run `npm run validate:world -- --world ./world`. From an extracted Release archive, run `npm ci --omit=dev` to install the application dependencies, then run `node apps/backend/build/world-cli.js --world ./world`. Pass `--plugins <id1,id2>` for ad-hoc external plugin checks.

With the Docker image, run the compiled CLI in a temporary container using the same world mount and environment as the deployment.

```sh
docker run --rm \
  --mount "type=bind,src=${PWD}/world,dst=/app/world,readonly" \
  --env-file .env.production \
  ghcr.io/carbonc39/virtualworkspace:latest \
  node apps/backend/build/world-cli.js --world /app/world
```

Mount the world directory read-only and set `WORLD_DIR=/app/world` for the server.

```sh
docker run -d --name impartation --restart unless-stopped \
  -p 127.0.0.1:2567:2567 \
  -v impartation-data:/app/data \
  --mount "type=bind,src=${PWD}/world,dst=/app/world,readonly" \
  --env-file .env.production \
  -e WORLD_DIR=/app/world \
  ghcr.io/carbonc39/virtualworkspace:latest
```

`.env.production` must at least set `IDENTITY_SECRET`, `IDENTITY_BASE_URL`, and `IDENTITY_TRUSTED_ORIGINS`. The image's `node` user must be able to read mounted maps and covers; the database volume must be writable. Do not mount over the entire `dist` directory, or the frontend files will be hidden.

## Updates and acceptance

### Breaking changes and manual migration

No legacy compatibility layer, alias, or fallback is kept:

| Legacy usage | Manual change |
| --- | --- |
| `OFFICIAL_PLUGINS` | Remove the variable; all bundled official plugins are available automatically |
| Tiled type `pomodoro` | Change to `timer` and set `mode: "pomodoro"` as needed |
| External `jukebox` and track JSON | Remove `jukebox` from `ENABLED_PLUGINS`, move audio files to `<WORLD_DIR>/audio/jukebox/<collection>/`, and remove the old package (playback state is not migrated) |
| CLI external plugin auto-discovery | Use the same `ENABLED_PLUGINS` for validation and deployment, or pass `--plugins` explicitly |

### Migrating earlier maps

Give each active area its own decorative tile object and select it using the Tiled object property `visualObjectId`. Remove manual GID, position and size properties from attachment sources. Maps with missing bindings fail to load. See [map authoring](tiled.en.md).

For each `privateArea` that needs a lock and invitation panel, add a `privateAreaControl` on walkable ground inside the room. Set the object property `areaObjectId` to the room, or omit it if exactly one room overlaps. Rooms without controls cannot use invitations or locks. The server requires an active occupant standing in a matching control zone for each invitation, lock or unlock.

Review chair offsets and `facing`. Selecting a specific chair turns the character automatically when the server approves the sit. A generic sit still requires matching the authored direction to claim a seat. Use the validation command for your deployment above, restart the backend, and test access both inside and outside each control zone.

### Deployment checks

- Back up SQLite and the current registry/map files before upgrading. If a rollback follows a database format change, restore the database backup too.
- Maps and the registry load at startup; there is no hot reload. Restart the backend and refresh the browser after replacing maps. Map-only changes do not require rebuilding the frontend.
- Re-run `up -d` after changing the Compose environment or image version, and retain the existing database volume.

Check the service and example map resources after deployment:

```sh
docker logs --tail 100 impartation
curl -fsS http://127.0.0.1:2567/health
curl -fsS http://127.0.0.1:2567/api/world
curl -fsS http://127.0.0.1:2567/api/maps/lobby/map.json
```

Then use a browser to check the Space list, cover, spawn, collision, interactions, and Portal. `/health` checks only the database connection; a successful startup does not guarantee images or covers are reachable.

| Problem | Check |
| --- | --- |
| `ENOENT` or registry parse error | `WORLD_DIR`, mount paths, `validate:world`, and file permissions |
| Invalid Portal destination | Space map list, destination map ID, and spawn name |
| Map image 404 | Relative `.tmj`/`.tsj` paths, case sensitivity, and mounted files |
| Cover 404 | Whether the `spaces[].cover` relative path exists as a regular file inside `WORLD_DIR` (served at `/api/world/covers/<spaceId>`) |
| Old map still appears | Backend restart, browser refresh, and the actual map directory read by the backend |
| Old posts missing | Whether the Space ID changed; separate Spaces do not share posts |

# Impartation

[English](README.md) | [简体中文](README.zh-CN.md)

A 2D multiplayer space built with Phaser 4, Colyseus, and Tiled. Create a character, explore maps with others, chat, use built-in interactions, and open external collaboration tools. The server manages accounts, world state, and map access.

## Run locally

Requires Node.js 24 or later and npm.

```sh
cp .env.example .env
npm ci
npm run dev
```

Open <http://localhost:5173>. Registration is open by default; configure `REGISTRATION_MODE=code` with `REGISTRATION_CODE`, or use `REGISTRATION_MODE=admin` to disable public registration. See [account and permission guide](docs/account-system.en.md) for production identity setup.

## Common commands

| Command | Purpose |
| --- | --- |
| `npm run build:plugins` | Build official plugins (`web`, `random`, `jukebox`) to `plugins/dist/<id>` and the example plugin to `examples/plugins/dist/club-poll` |
| `npm run typecheck` | Build shared types and run strict type checks across workspaces, E2E, and `examples/plugins/tsconfig.json` |
| `npm run check:css` | Check frontend and plugin styles for CSS layers, tokens, selectors, gradients, and z-index rules |
| `npm run validate:world -- --world <dir>` | Build shared/plugins and statically validate a world directory, maps, BGM, jukebox collections, emotes, and authorized plugin packages without executing plugin code (does not auto-discover external plugins) |
| `npm run check` | Type checks, Node tests, and production builds |
| `npm run test:e2e` | Chromium browser tests |
| `npm run check:all` | Runs `check` and `test:e2e` |
| `npm run build` | Builds shared, plugins, backend, and frontend |
| `npm start` | Starts the built backend |

Install Chromium before the first browser test run with `npx playwright install chromium`. See [testing](docs/testing.en.md) for test coverage and environment details.

## Configuration and deployment

Copy `.env.example` for local development. For deployment, set a random `IDENTITY_SECRET` of at least 32 characters, `IDENTITY_BASE_URL`, and `IDENTITY_TRUSTED_ORIGINS`. The project currently uses one backend instance and SQLite; persist and back up `data/world.sqlite`.

The preferred deployment uses a single [Docker image](https://github.com/carbonc39/impartation/pkgs/container/virtualworkspace) with a read-only world mount and writable `/app/data`. All official plugins (`web`, `random`, `jukebox`) are bundled and available without any plugin toggle variable; built-in `timer`, `random`, and `jukebox` (with your own audio files) require no external services. External plugins under `<WORLD_DIR>/plugins/<id>/` still require explicit `ENABLED_PLUGINS`.

See the [hosting guide](docs/hosting.en.md) for the shortest startup path, Spaces, maps, Docker mounts, breaking changes, and rollback. The repository also includes a [Docker Compose example](compose.example.yml). Release archives include compiled apps, `plugins/dist/{web,random,jukebox}`, and the copy-ready `examples/plugins/dist/club-poll` example.

Tiled JSON defines map geometry and interactions. See [map authoring](docs/tiled.en.md), [interactions and external services](docs/integrations.en.md), [external tool configuration](docs/external-tools.en.md), [plugins & world extensions](docs/plugins.md) (zh-CN), and the [Plugin API v2 reference](docs/plugin-api-v2.md) (zh-CN).

## Documentation

| Document | Contents |
| --- | --- |
| [Hosting guide](docs/hosting.en.md) | Unified `WORLD_DIR`, Spaces, map BGM, Docker, updates, and troubleshooting |
| [Plugins & extensions (zh-CN)](docs/plugins.md) | Installing, building, and configuring Plugin API v2 packages, examples, BGM, and emotes |
| [Plugin API v2 reference (zh-CN)](docs/plugin-api-v2.md) | Manifest, descriptor, HTTP routes, lifecycle, SDK signatures, quotas, and TODOs |
| [Architecture](docs/architecture.en.md) | Modules, state ownership, and feature boundaries |
| [Frontend guide](docs/frontend.md) | Layered CSS tokens, external `custom.css` overrides, TV modals, HUD rules, and icons |
| [Accounts](docs/account-system.en.md) | Registration, sessions, saved outfits, and administrator actions |
| [Tiled maps](docs/tiled.en.md) | Map authoring and validation contract |
| [Integrations](docs/integrations.en.md) | Built-in interactions and external service boundaries |
| [External tools](docs/external-tools.en.md) | Official `web` plugin config and iframe sandbox rules |
| [Testing](docs/testing.en.md) | Commands, coverage, and known gaps |

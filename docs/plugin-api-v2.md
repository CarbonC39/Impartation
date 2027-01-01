# 插件 API v2 接口参考

本文为 Plugin API v2 的接口与契约参考，对应 [packages/shared/src/plugins.ts](../packages/shared/src/plugins.ts) 与前后端运行时实现。安装、构建与使用说明见[插件与世界扩展指南](plugins.md)。

## 边界与信任模型

- 宿主负责身份、位置、角色、私密区受众、窗口、订阅、配额与生命周期回收；插件负责 UI、命令校验与业务权限。
- 完整编辑器、无限白板协作与内容存储、媒体同步与分发由独立外部服务承担，见[互动说明](integrations.md)。
- 服务端模块拥有 Node 进程权限，客户端模块运行在页面上下文中。部署者对选择、信任与依赖负责；宿主不做代码扫描、运行时安装、容器编排或沙盒。
- SDK 不暴露 Express、原始 WebSocket、Colyseus `Room`、`SpaceState` Schema、SQLite 句柄、文件系统、任意路由注册或地图渲染器。

## 清单与包布局

```text
<id>/
├── manifest.json   # 必需，apiVersion: 2，id 须与目录名一致
├── client.js       # client 存在时必需，自包含 ESM 默认导出
├── server.js       # server: true 时必需，自包含 ESM 默认导出
├── style.css       # client.style: true 时必需
├── config.json     # 位于 <WORLD_DIR>/plugins/<id>/，仅 server: true 时读取
└── assets/         # 可选，白名单静态资源
```

官方插件从仓库 `plugins/<id>/` 构建至 `plugins/dist/<id>/`（当前包含 `web`、`random`、`jukebox`），随应用交付并默认全部可用，无 `OFFICIAL_PLUGINS` 开关；外置插件从 `<WORLD_DIR>/plugins/<id>/` 加载（`ENABLED_PLUGINS`，默认空）。两端至少声明 `client` 或 `server` 之一。

### `manifest.json` 字段

| 字段 | 约束 | 说明 |
| --- | --- | --- |
| `apiVersion` | 字面量 `2` | 必填 |
| `id` | `^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?:[.][a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)*$`，总长 ≤ 128，每段 1–63 字符 | 必填，须与目录名一致；每段以小写字母开头且不以连字符结尾；推荐反向域名或作者前缀，宿主不强制段数或归属校验 |
| `author` | trim 后 1–80 字符 | 必填，公开署名（纯文本，不作为信任证明） |
| `repository` | HTTPS URL，长 ≤ 2048，禁凭据、`?`、`#` | 可选，公开仓库地址（宿主不主动请求） |
| `name` | trim 后 1–64 字符 | 必填 |
| `version` | trim 后 1–32 字符 | 必填 |
| `zoneKinds` | 唯一字符串数组，1–16 项，匹配 `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$` | 必填，不可占用保留类型或与其他已启用插件冲突 |
| `server` | boolean，默认 `false` | 是否有 `server.js` 并读取服务端 `config.json` |
| `client` | `{ label: 1–64 字符, load: 'interaction' \| 'map', style?: boolean }` | 可选；`style` 默认 `false` |
| `description` | trim 后 ≤ 240 字符 | 可选 |

核心保留 `zoneKinds`：`board`、`timer`、`Portal`、`wardrobe`、`privateArea`、`privateAreaControl`、`attachment`、`action`、`variantSelector`。

### 文件限制与静态资源

| 项 | 限制 |
| --- | --- |
| `client.js` | ≤ 8 MiB，拒绝符号链接与越界路径 |
| `server.js` | ≤ 2 MiB，拒绝符号链接与越界路径 |
| `style.css` | ≤ 512 KiB |
| `manifest.json` / `config.json` | 各 ≤ 64 KiB |
| 单插件总包体积 | ≤ 32 MiB（含 `manifest.json`、`client.js`、`server.js`、`style.css` 与 `assets/`） |
| 全部已启用插件总体积 | ≤ 128 MiB |
| `assets/` 文件数 | 单插件 ≤ 200 个 |
| `assets/` 允许扩展名 | `.png` `.jpg` `.jpeg` `.webp` `.gif` `.avif` `.json` `.txt` `.mp3` `.ogg` `.wav` `.m4a` `.webm` `.woff2` |

`config.json` 必须为 JSON 对象，仅在 `manifest.server` 为 `true` 时读取；纯客户端插件不读取配置且不能发起服务端请求。静态文件解析禁止越界路径、符号链接与隐藏文件。

## HTTP 端点与公共描述

| 路由 | 返回与缓存 |
| --- | --- |
| `GET /api/plugins/manifest` | `{ plugins: ClientPluginDescriptor[] }`，`Cache-Control: no-store` |
| `GET /api/plugins/:id/client.js?v=<hash>` | `text/javascript; charset=utf-8`，哈希匹配时 `immutable` 缓存 |
| `GET /api/plugins/:id/style.css?v=<hash>` | `text/css; charset=utf-8`，哈希匹配时 `immutable` 缓存 |
| `GET /api/plugins/:id/assets/*` | 白名单静态资源，附 `X-Content-Type-Options: nosniff` |

所有其他 `/api/plugins/*` 请求返回 `404`。`server.js`、源码映射和 `config.json` 不提供 HTTP 下载。

### `ClientPluginDescriptor`

公共描述包含：`id`、`author`、`repository?`、`name`、`version`、`apiVersion`（`2`）、`zoneKinds`、`server: boolean`；有 `client.js` 时附加 `label`、`load`、`clientUrl`、`clientHash`；有 `style.css` 时附加 `styleUrl`、`styleHash`；有静态资源时附加 `assetsBaseUrl`。

## 样式加载与静态校验

- **客户端加载**：宿主直接用清单中的 `label` 注册互动提示。`load: 'interaction'` 的入口在首次激活时加载，`load: 'map'` 的入口在进入含匹配区域的地图时加载。并发请求共享模块加载结果，加载失败后可重试。离开后中止挂载，已加载的 ESM 模块可由浏览器缓存。
- **样式加载**：`apps/frontend/src/plugins/styles.ts` 的 `mountPluginStyle(root, href, signal)` 在 `ShadowRoot` 内插入原生 `<link rel="stylesheet" href="...">`（若存在宿主直接子级 `<style>`，插入到最后一个直接子级 `<style>` 之后，否则 `root.prepend(stylesheet)`，以保持宿主 `@layer reset`/`@layer layout` 在插件 `@layer components` 之前），在 `signal` 中止或加载失败时移除。CSS 中的相对路径（如 `./assets/...`）由浏览器直接按 `style.css` 的实际 URL 解析，不做内联 CSS 扫描或改写。Shadow DOM 用于隔离样式影响，不隔离脚本。
- **静态校验 CLI**：`validate:world` 复用官方清单、外置授权列表（未传 `--plugins` 且未设 `ENABLED_PLUGINS` 时不自动发现外置插件）及纯数据扫描校验函数（清单、声明文件、大小与数量上限、保留类型、重复 ID / `zoneKind`、私密区资源域冲突、官方插件 Tiled 属性校验、点唱机曲库扫描，以及 `web` 配置和跨源 `allowSameOrigin` 规则），**不执行插件代码，不调用 `prepare` 或 `validateZone`**。

## 通信协议与配额

房间协议使用 `plugin:request` 与 `plugin:event`：

| 消息 / 机制 | 限制 / 字段 |
| --- | --- |
| `plugin:request` | ≤ 2 KiB；字段：`pluginId`、`zoneId?`、`op`（`'open' \| 'command' \| 'close' \| 'resync' \| 'mapState'`）、`command?`、`operationId?`、`payload?`、`sinceRevision?` |
| `PluginResponse` | ≤ 64 KiB（`open`、`resync`、`command`、`mapState` 序列化后超限时返回 `PAYLOAD_TOO_LARGE`）；字段：`{ ok, message?, code?, mapId?, zoneId?, resourceId?, revision?, data? }` |
| `plugin:event` | ≤ 16 KiB；字段：`pluginId`、`mapId`、`zoneId`、`resourceId`、`revision`、`event`、`payload` |
| 请求限流与并发 | 非 `close` 操作（`open`、`resync`、`mapState`、`command`）每连接每秒最多 10 次请求且最多 4 个并发在途请求（超限返回 `RATE_LIMITED`）；`close` 始终豁免限流与并发限制 |
| 命令限流与幂等 | 每连接每秒最多 5 次命令；带 `operationId` 的命令按会话/作用域缓存 60 秒（最多 64 条） |

`op: 'mapState'` 不要求 `zoneId`，其 `kv` 为只读且仅限当前玩家可见的同地图区域资源。其余操作要求 `zoneId`，除 `close` 外服务端校验玩家当前处于对应区域及私密区。

### `PluginKvStore` 与配额

`kv` 按 `(spaceId, pluginId, resourceId)` 隔离，仅接受纯 JSON 数据。同一 Space 内同一插件的同一 `resourceId` 禁止跨公共区与私密区或跨不同私密区复用（静态校验与启动阶段均会拒绝）。

| 方法 / 限额 | 签名 / 值 |
| --- | --- |
| `get<T>(resourceId, key)` | `PluginKvEntry<T> \| undefined` |
| `set(resourceId, key, value)` | `{ revision: number; updatedAt: number }` |
| `delete(resourceId, key)` | `boolean` |
| `list(resourceId)` | `PluginKvEntry[]` |
| 错误码 (`PluginKvErrorCode`) | `INVALID_KEY`、`INVALID_VALUE`、`QUOTA_EXCEEDED`、`STALE_WRITE`、`READ_ONLY` |
| 容量配额 | 键长 / 资源 ID ≤ 128；单值 ≤ 16 KiB；每资源 ≤ 64 键且 ≤ 128 KiB；每插件每 Space ≤ 1 MiB |

## 服务端 SDK

默认导出 `ServerPluginModule`：

```ts
export interface ServerPluginModule {
  validateZone?(zone: Zone): void;
  prepare?(input: ServerPluginPrepareInput): Readonly<Record<string, unknown>>;
  create(ctx: ServerPluginInitContext): ServerPluginInstance;
}
```

| 类型 / 成员 | 契约 |
| --- | --- |
| `ServerPluginPrepareInput` | 只读 `{ config, hostOrigin, references }`；每次启动执行一次，返回普通对象作为规范化配置传入 `create`。失败仅报告插件 ID 与字段名（可通过错误对象的 `field` 属性提供），不输出配置值 |
| `ServerPluginInitContext` | `{ spaceId, pluginId, signal, kv, config, setTimeout, setInterval, publishResource }`；`signal` 在 Space 实例销毁时中止，定时器由宿主统一回收；单插件每 Space 最多 32 个活跃定时器，`setInterval` 最小周期 100 ms（越限抛错，触发/清理/销毁后回收槽位）。`publishResource(resourceId, event, payload)` 返回递增版本号，由宿主根据已校验的地图引用推导受众与私密区并按地图投递 |
| `ServerPluginInstance.onMapState?(ctx)` | 响应 `mapState`；`ctx` 含 `spaceId`、`pluginId`、`actor`、`mapId`、`zones`、只读 `kv` |
| `ServerPluginInstance.onOpen?(ctx)` | 返回 `{ revision, data }` |
| `ServerPluginInstance.onResync?(ctx, sinceRevision?)` | 返回 `{ revision, data }`；未实现时回退到 `onOpen` |
| `ServerPluginInstance.onCommand?(ctx, command, payload, operationId?)` | 返回 `{ ok, message?, code?, revision?, data? }` |
| `ServerPluginInstance.onClose?(ctx)` | 订阅关闭时触发（不含 `assertStillValid`） |
| `ServerPluginInstance.dispose?()` | 房间销毁时调用 |
| `PluginRequestContext` | `{ spaceId, pluginId, signal, actor, zone, mapId, resourceId, kv, participants(), assertStillValid(), broadcast(event, payload, revision), broadcastMap?(event, payload, revision), nextRevision(resourceId) }` |

`actor` 为 `{ sessionId, userId, name, role: 'member' | 'admin', mapId, privateAreaId }`。`signal` 在订阅失效（离区、切图、私密区变化、角色变化、断线或销毁）时中止；异步写入或广播前应调用 `await ctx.assertStillValid()`。

## 客户端 SDK

默认导出 `ClientPluginModule`：

```ts
export interface ClientPluginModule {
  mountMap?(ctx: ClientPluginMapContext): (() => void) | void;
  entry?(zone: Zone): ClientPluginEntryDescriptor;
  mount(body: HTMLElement, controls: ClientPluginModalControls, ctx: ClientPluginContext): (() => void) | void;
}
```

| 类型 / 成员 | 契约 |
| --- | --- |
| `ClientPluginEntryDescriptor` | `{ label?, icon?, title?, size?: 'sm' \| 'md' \| 'lg' }` |
| `ClientPluginModalControls` | `{ setTitle, setSubtitle, setStatus, close }` |
| `ClientPluginContext` | `{ pluginId, signal, zone, assetUrl, open, resync, command, closeSession, onEvent, serverNow, isConnected, audio?, stage?, openToolWindow? }` |
| `ClientPluginMapContext` | `{ pluginId, mapId, signal, tileSize, zones, zonePrivateAreaId, assetUrl, fetchMapState, onEvent, onPlayerState, serverNow, isConnected, audio? }` |
| `ClientPluginStageControls` | `{ show(participants), update(participants), hide() }` |
| `ClientPluginAudioControls` | `{ playSfx(name), isSfxAudible(), duckMusic(weight): () => void, setMusicTrack?(sourceId, track), onMusicStatus?(listener): () => void, retryPlayback?() }`；`duckMusic` 取值 `0`–`1`（多请求取最小值），返回幂等释放函数；`track` 为 `{ url, playbackId?, startedAt?, durationMs?, loop?, weight }`，`onMusicStatus` 推送 `'playing' \| 'blocked' \| 'error' \| 'idle'` |
| `ClientPluginToolWindowOptions` | `{ title, onClose?, layout?: 'normal' \| 'maximized', input?: 'game' \| 'tool' }` |
| `ClientPluginToolWindowHandle` | `{ root: ShadowRoot, signal: AbortSignal, screen, links, setTitle, setMaximized, close }` |

`ClientPluginMapContext` 面向 `load: 'map'` 插件，仅在进入含匹配区域的地图时挂载；`fetchMapState()` 在 `descriptor.server` 为 `false` 时直接返回 `{ ok: false, code: 'NO_SERVER' }`。`ToolWindow` 为宿主单一实例；`input: 'tool'` 时在工具焦点内隔离游戏快捷键并保留输入法与剪贴板行为，未消费的 `Escape` 交由宿主关闭窗口。

## 构建与分发产物

- 源码仓库运行 `npm run build:plugins`：官方插件（`web`、`random`、`jukebox`）输出到干净的 `plugins/dist/<id>`；示范外置插件输出到 `examples/plugins/dist/club-poll`。
- `release/impartation.tar.gz` 包含编译后的应用、`plugins/dist/{web,random,jukebox}` 与可直接复制的 `examples/plugins/dist/club-poll`。
- Docker 镜像内置官方 `plugins/dist/{web,random,jukebox}`，不包含 `examples/plugins/dist/`。

## 外部服务接入约定

- 完整外部网页通过官方 `web` 插件以链接卡片或跨源严格沙盒 iframe 打开（禁止对同源 URL 启用 `allowSameOrigin`）。
- 打包外部前端 SDK 的插件应在服务端 `prepare` 中校验允许的端点，在 `onOpen` / `onResync` 中仅返回公开的房间信息（禁止传递宿主凭据、角色或密钥）。部署者需按实际来源配置 CSP（`connect-src` / `media-src` / `frame-src`）。

## 待办

- **服务端资源级生命周期**：当前已提供 `publishResource(resourceId, event, payload)` 用于按已校验引用后台广播；`onResourceOpen(resource)`、`resource.signal`、`resource.participants()` 仍未实现，按实际需求评审追加。
- **更多分发形态**：额外 JS 分块、Worker 脚本、WASM 与原生二进制目前无专用分发与加载接口。

# 插件与世界扩展指南

本文说明如何在单一世界目录（`WORLD_DIR`）中安装、构建与配置 Plugin API v2 插件，以及配置地图背景音乐（BGM）和自定义表情包。部署基础见[托管指南](hosting.md)，核心与外部边界见[互动说明](integrations.md)，外部网页入口见[外部工具入口配置](external-tools.md)，完整接口与配额见[插件 API v2 接口参考](plugin-api-v2.md)。

## 插件安装与启用

官方与外置插件共用同一套 API v2 清单与自包含 JS ESM 发布格式（不提供 TS 转译或运行时依赖安装）：

- **官方内置插件**：位于仓库 `plugins/<id>/`（`web`、`random`、`jukebox`），构建产物输出到 `plugins/dist/<id>`，随应用默认全部可用，无 `OFFICIAL_PLUGINS` 开关。启动时仅对地图实际引用的官方插件加载运行时并在对应 Space 创建实例。
- **外置插件**：放到 `<WORLD_DIR>/plugins/<id>/`，由 `ENABLED_PLUGINS` 显式列出 ID（逗号分隔，例如 `ENABLED_PLUGINS=club-poll`），重启后端后生效。默认不自动加载任何外置插件；地图引用和目录存在均不构成授权。

外置插件属于部署者审查并显式启用的可信代码；宿主仅做清单、路径、文件大小与数量、重复注册和必要导出等基础检查，不扫描恶意代码，不提供沙盒或容器编排。

```text
<WORLD_DIR>/plugins/<id>/
├── manifest.json   # 必需：apiVersion: 2，id 须与目录名一致，author 必填
├── server.js       # 可选：server: true 时提供
├── client.js       # 可选：client 存在时提供
├── style.css       # 可选：client.style: true 时提供
├── config.json     # 可选：仅 server: true 时读取，绝不提供 HTTP 下载
└── assets/         # 可选：白名单静态资源（/api/plugins/<id>/assets/*）
```

详细字段约束、文件限制、公共描述（含 `descriptor.server`）与样式加载方式（`ShadowRoot` 原生 `<link rel="stylesheet">` 加载 CSS，相对路径 `./assets/...` 由浏览器直接按 `style.css` URL 解析，不做内联扫描）见[插件 API v2 接口参考](plugin-api-v2.md)。

### 静态校验

启动前可用 CLI 静态校验清单、声明文件、预算、保留类型、重复 ID、配置、官方插件 Tiled 属性（共用 `packages/shared` 纯数据校验）、点唱机曲库与地图区域引用（不执行插件代码，不调用 `prepare`）。在源码仓库中运行以下命令。

```sh
npm run validate:world -- --world ./world --plugins club-poll
```

使用 Release 归档时，在解压后的应用根目录执行 `npm ci --omit=dev` 安装应用依赖，再运行 `node apps/backend/build/world-cli.js --world ./world --plugins club-poll`。使用 Docker 时，在容器内运行编译版 CLI 并传入挂载路径，详见[托管指南](hosting.md#挂载自定义世界docker-run)。

CLI 与启动共用相同的官方清单和 `ENABLED_PLUGINS` 规则；**未传 `--plugins` 且未设 `ENABLED_PLUGINS` 时，CLI 不会自动发现 `<WORLD_DIR>/plugins/` 下的外置插件**。外置插件的 JS 钩子（`validateZone`/`prepare`）仅在服务端启动时执行。

## 源码仓库构建与分发产物

在源码仓库中可用的相关根脚本：

| 命令 | 作用 |
| --- | --- |
| `npm run build:plugins` | 通过 esbuild 将官方插件（`web`、`random`、`jukebox`）输出到干净的 `plugins/dist/<id>`，将示范插件输出到 `examples/plugins/dist/club-poll` |
| `npm run typecheck` | 构建 `@impartation/shared`，并对各 workspace、`tsconfig.e2e.json` 和 `examples/plugins/tsconfig.json` 执行类型检查 |
| `npm run validate:world -- --world <dir>` | 构建 `@impartation/shared` 与插件后运行静态世界校验 CLI |

### 官方插件

| 插件 | 源码目录 | 发布产物 | 地图类型 | 加载时机 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `web` | [plugins/web](../plugins/web) | `plugins/dist/web` | `web` | `interaction` | 外部网页入口（链接卡片与跨源严格沙盒 iframe，见[外部工具配置](external-tools.md)） |
| `random` | [plugins/random](../plugins/random) | `plugins/dist/random` | `random` | `interaction` | 共享骰子、硬币与整数区间抽取（默认 D6，无需额外配置） |
| `jukebox` | [plugins/jukebox](../plugins/jukebox) | `plugins/dist/jukebox` | `jukebox` | `map` | 空间范围共享点唱机，播放世界目录曲库并与地图 BGM 交叉淡让 |

#### `random` 简要约定

- 无需配置文件；使用 Node `crypto.randomInt` 生成结果，按 `(Space, mapId, resourceId, privateAreaId)` 隔离并保留最近 `20` 条内存记录（`RANDOM_MAX_HISTORY = 20`），房间销毁后清空。
- 通信：命令 `roll`、事件 `rolled`，客户端按服务端 `revision` 合并快照、响应与广播。Tiled 属性：`mode`（`dice` \| `coin` \| `integer`，默认 `dice`）、`count`（`1`–`10`，默认 `1`）、`sides`（`2`–`100`，默认 `6`）、`min`/`max`（整数 `-1000000`–`1000000`，默认 `1`–`100`，`min <= max`）。

#### `jukebox` 简要约定

- 曲库目录：`<WORLD_DIR>/audio/jukebox/<collection>/`（默认 `default`，`collection` 须为单个合法目录名，≤ 64 字符，不可为 `.`、`..`、隐藏名、保留名或含非法字符）。支持 `.mp3`、`.ogg`、`.wav`、`.m4a`、`.webm`；按文件名自然排序，去掉扩展名作为标题。
- 扫描限制：单曲库最多 `200` 首，全局最多 `1000` 首；跳过隐藏文件、软链接、子目录、不支持的扩展名、空/超限文件及无法读取时长的损坏文件（通过 `music-metadata` 读取时长，异常仅告警跳过不阻塞开服）。音频经 `/api/jukebox/<collection>/<trackId>?v=<contentHash>` 公开提供（支持 ETag/分段读取；**请勿将机密音频放入公开世界目录**）。
- Tiled 属性：必填 `resourceId` 与独占 `visualObjectId`；可选 `collection`（同 Space 同 `resourceId` 须一致）、`radiusTiles`（`0`–`64`，默认 `10`；`0` 仅区域内可听）。
- 同步与命令：状态仅存房间内存，按 `(Space, resourceId)` 共享一条时间线；单曲循环或共享一轮打乱的随机播放（多首避免首尾重复），单首曲库自动循环并禁用 `next`。服务端命令：`listTracks`（分页，默认 `20`，最大 `50`，单页 ≤ `32 KiB`）、`selectTrack`、`play`、`stop`、`next`、`setMode`（`shuffle` \| `loop`）；状态通过 `jukebox:state` 经 `publishResource` 发布，自动切歌由单最早到期定时器推进，不依赖点歌者留存。

### 示范外置插件

| 插件 | 源码目录（不可直接安装） | 可复制成品 | 地图类型 | 说明 |
| --- | --- | --- | --- | --- |
| `club-poll` | [examples/plugins/club-poll](../examples/plugins/club-poll) | `examples/plugins/dist/club-poll` | `clubPoll` | 活动室共享投票，含 `plugin_kv` 持久化、管理员发新投票与打包进客户端的 Zod Mini |

运行 `npm run build:plugins` 或从 Release 压缩包获取 `examples/plugins/dist/club-poll`。复制到 `<WORLD_DIR>/plugins/club-poll/` 并配置 `ENABLED_PLUGINS=club-poll` 即可启用。Docker 镜像内置官方 `plugins/dist/{web,random,jukebox}`，不包含示范外置插件。

编写自定义插件时，简单插件可直接手写标准 ESM 的 `client.js` / `server.js`；使用 TypeScript 或 npm 依赖时，在作者本地构建为单文件 ESM 入口。仓库中的 [examples/plugins/tsconfig.json](../examples/plugins/tsconfig.json) 仅作作者本地 TS 类型配置参考。

## 地图背景音乐（BGM）与交叉淡让

- 在 `<WORLD_DIR>/registry.json` 的 `maps[]` 项中添加可选字段 `bgm`（相对世界目录路径，如 `audio/lobby.ogg`，支持 `.mp3`/`.ogg`/`.wav`/`.m4a`/`.webm`）与可选 `bgmVolume`（`0`–`1`）。
- 地图 BGM 覆盖整张地图；玩家走近正在播放的 `jukebox` 时，宿主 `MusicController` 按点唱机空间衰减权重 $w \in [0, 1]$ 自动交叉淡让（点唱机音量 $= \text{Music} \times w$，地图 BGM 音量 $= \text{Music} \times \text{bgmVolume} \times (1 - w)$），离开范围或暂停后平滑淡回地图 BGM。
- 仓库不附带预置音乐或 AI 生成音频；音频文件均由服主自行合法提供。

## 自定义表情包与聊天混排

- 聊天栏自带内置中英关键词 Unicode Emoji，支持面板搜索与输入框 `:关键词` / `：关键词` 自动补全。
- 在 `<WORLD_DIR>/emotes/<pack>/` 下放入图片即可自动导入自定义表情包，可选 `<pack>/pack.json` 覆盖显示名称与像素风渲染：

```json
{
  "name": "活动室像素",
  "pixelArt": true
}
```

- 支持格式：静态 **PNG / JPEG / WebP**，动态 **GIF / WebP**（禁止 SVG 与 APNG）。
- 安全预算：单文件 ≤ 2 MiB、单边 ≤ 512px、≤ 120 帧、累计解码像素 ≤ 1600 万、单包 ≤ 200 张、总数 ≤ 1000 张；单文件异常仅记录告警并跳过，不阻塞启动。
- 自定义表情在聊天中通过 `:shortcode:` 与文字混排渲染；单发自定义表情时，聊天栏显示贴纸且同地图头顶弹出大图 DOM 气泡。

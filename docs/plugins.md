# 插件与世界扩展指南

本文说明如何在单一世界目录（`WORLD_DIR`）中安装、构建与配置 Plugin API v2 插件，以及配置地图背景音乐（BGM）和自定义表情包。部署基础见[托管指南](hosting.md)，核心与外部边界见[互动说明](integrations.md)，外部网页入口见[外部工具入口配置](external-tools.md)，完整接口与配额见[插件 API v2 接口参考](plugin-api-v2.md)。

## 插件安装与启用

官方与外置插件共用同一套 API v2 清单与自包含 JS ESM 发布格式（不提供 TS 转译或运行时依赖安装）：

- **官方内置插件**：位于仓库 `plugins/<id>/`，由 `OFFICIAL_PLUGINS` 控制（默认 `web`）。
- **外置插件**：放到 `<WORLD_DIR>/plugins/<id>/`，由 `ENABLED_PLUGINS` 显式列出 ID（逗号分隔，例如 `ENABLED_PLUGINS=club-poll,jukebox`），重启后端后生效。默认不自动加载任何外置插件。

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

启动前可用 CLI 静态校验清单、声明文件、预算、保留类型、重复 ID、配置与地图区域引用（不执行插件代码，不调用 `prepare`）。在源码仓库中运行以下命令。

```sh
npm run validate:world -- --world ./world --plugins club-poll,jukebox
```

使用 Release 归档时，在解压后的应用根目录执行 `npm ci --omit=dev` 安装应用依赖，再运行 `node apps/backend/build/world-cli.js --world ./world --plugins club-poll,jukebox`。使用 Docker 时，在容器内运行编译版 CLI 并传入挂载路径，详见[托管指南](hosting.md#挂载自定义世界docker-run)。

未传 `--plugins` 且未设 `ENABLED_PLUGINS` 时，CLI 会自动发现 `<WORLD_DIR>/plugins/` 下的插件做静态检查；运行时仍须显式设置 `ENABLED_PLUGINS`。

## 源码仓库构建与分发产物

在源码仓库中可用的相关根脚本：

| 命令 | 作用 |
| --- | --- |
| `npm run build:plugins` | 通过 esbuild 构建插件：官方 `web` 在 `plugins/web/` 原地生成 `client.js`、`server.js`；示范插件输出到 `examples/plugins/dist/{club-poll,jukebox}` |
| `npm run typecheck` | 构建 `@impartation/shared`，并对各 workspace、`tsconfig.e2e.json` 和 `examples/plugins/tsconfig.json` 执行类型检查 |
| `npm run validate:world -- --world <dir>` | 构建 `@impartation/shared` 与插件后运行静态世界校验 CLI |

### 示范插件与安装来源

| 插件 | 源码目录（不可直接安装） | 可复制成品 | 地图类型 | 说明 |
| --- | --- | --- | --- | --- |
| `club-poll` | [examples/plugins/club-poll](../examples/plugins/club-poll) | `examples/plugins/dist/club-poll` | `clubPoll` | 活动室共享投票，含 `plugin_kv` 持久化、管理员发新投票与打包进客户端的 Zod Mini |
| `jukebox` | [examples/plugins/jukebox](../examples/plugins/jukebox) | `examples/plugins/dist/jukebox` | `jukebox` | 空间范围共享点唱机（`assets/` 音频、`config.json`、`mountMap`/`onMapState`、与地图 BGM 交叉淡让） |

运行 `npm run build:plugins` 或从 Release 压缩包获取 `examples/plugins/dist/` 下的示范插件成品。将对应插件目录复制到 `<WORLD_DIR>/plugins/<id>/` 并配置 `ENABLED_PLUGINS`。Docker 镜像自带官方 `web` 插件，示范插件通过挂载的世界目录加载。

`jukebox` 配置示例（`<WORLD_DIR>/plugins/jukebox/config.json`，音频文件放入同目录 `assets/`）：

```json
{
  "tracks": [
    { "id": "afternoon", "title": "午后轻音乐", "file": "afternoon.ogg" },
    { "id": "rain", "title": "窗边雨声", "file": "rain.mp3" }
  ]
}
```

在 Tiled `interactions` 图层绘制 `jukebox` 区域并填写 `resourceId`，绑定独占的 `visualObjectId`，可选数值属性 `radiusTiles`（`0`–`64`，默认 `10` 逻辑格；`0` 表示仅区域内部可听）。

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

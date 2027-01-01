# 插件与世界扩展指南

本文说明如何在单一世界目录（`WORLD_DIR`）中安装或编写外置 TS 插件、配置地图背景音乐（BGM）以及导入自定义表情包。部署基础见[托管指南](hosting.md)，核心与外部边界见[互动说明](integrations.md)。

当前运行时使用 API v1。[API v2 扩展草案](plugin-api-v2.md)列出拟议接口和验收范围，尚未实现。

## 外置 TS 插件

### 目录结构与启用方式

将插件放在 `<WORLD_DIR>/plugins/<id>/`：

```text
<WORLD_DIR>/plugins/<id>/
├── manifest.json   # 必需：插件声明（id 须与目录名一致，apiVersion: 1）
├── server.ts       # 可选：单文件可擦除 TypeScript（无运行时外部导入）
├── client.ts       # 可选：单文件可擦除 TypeScript（无运行时外部导入）
├── config.json     # 可选：服务端配置（绝不对外暴露 HTTP 下载）
└── assets/         # 可选：静态素材（图片/音频等白名单扩展名，托管于 /api/plugins/<id>/assets/*）
```

外置插件属于服主审查后的可信代码，**默认不会自动加载**；必须在环境变量 `ENABLED_PLUGINS` 中显式列出插件 ID（逗号分隔，例如 `ENABLED_PLUGINS=club-poll,jukebox`），然后重启后端。官方内置插件位于仓库 `plugins/<id>/`，由 `OFFICIAL_PLUGINS` 控制（默认 `web`）。

启动前可用 CLI 静态校验 manifest、TS 源码、配置与地图区域引用（不执行插件代码）：

```sh
npm run validate:world -- --world ./world --plugins club-poll,jukebox
```

### 编写约束与 SDK

- 仅使用可擦除 TypeScript 语法（`erasableSyntaxOnly` + `verbatimModuleSyntax`），只允许 `import type { ... } from '@impartation/shared'`，禁止运行时外部模块导入。
- 禁止在模块顶层保存跨 Space 的共享状态；所有房间状态保存在 `create(init)` 闭包和按 `(space_id, plugin_id, resource_id)` 隔离的 `kv` 中。
- 客户端插件实现 `entry(zone)` 和 `mount(body, controls, ctx)`，可选实现 `mountMap(ctx)` 监听地图级事件、本地玩家位置与宿主空间音频（`ctx.audio.setMusicTrack`）。
- 服务端插件实现 `create(init)` 返回 `onOpen` / `onResync` / `onCommand` / `onClose` / `onMapState` / `dispose` 和可选 `validateZone(zone)`。
- 仓库提供 [examples/plugins/tsconfig.json](../examples/plugins/tsconfig.json) 供本地类型检查：`npx tsc -p examples/plugins/tsconfig.json --noEmit`。

插件的每个主动互动区域都须通过 object 属性 `visualObjectId` 绑定独占的装饰图块，详见[地图制作](tiled.md)。

### 仓库自带示范插件

| 插件 | 源码位置 | 地图类型 | 说明 |
| --- | --- | --- | --- |
| `club-poll` | [examples/plugins/club-poll](../examples/plugins/club-poll) | `clubPoll` | 活动室共享投票；演示物件锚定气泡、`plugin_kv` 持久化、多人同步与管理员发新投票 |
| `jukebox` | [examples/plugins/jukebox](../examples/plugins/jukebox) | `jukebox` | 空间范围共享点唱机；演示 `assets/` 音频、`config.json`、`mountMap` / `onMapState`、私密区声学隔离与地图 BGM 交叉淡让 |

`jukebox` 配置示例（`<WORLD_DIR>/plugins/jukebox/config.json`，音频文件放入同目录 `assets/`）：

```json
{
  "tracks": [
    { "id": "afternoon", "title": "午后轻音乐", "file": "afternoon.ogg" },
    { "id": "rain", "title": "窗边雨声", "file": "rain.mp3" }
  ]
}
```

在 Tiled `interactions` 图层绘制 `jukebox` 区域并填写 `resourceId`，可选数值属性 `radiusTiles`（`0`–`64`，默认 `10` 逻辑格；`0` 表示仅区域内部可听）。

## 地图背景音乐（BGM）与防掐架规则

- 在 `<WORLD_DIR>/registry.json` 的 `maps[]` 项中添加可选字段 `bgm`（相对世界目录路径，如 `audio/lobby.ogg`，支持 `.mp3`/`.ogg`/`.wav`/`.m4a`/`.webm`）与可选 `bgmVolume`（`0`–`1`）。
- 地图 BGM 覆盖整张地图；当玩家走近正在播放的 `jukebox` 时，宿主 `MusicController` 按点唱机空间衰减权重 $w \in [0, 1]$ 自动交叉淡让（点唱机音量 $= \text{Music} \times w$，地图 BGM 音量 $= \text{Music} \times \text{bgmVolume} \times (1 - w)$），离开范围或暂停后平滑淡回地图 BGM。
- 仓库不附带任何预置音乐或 AI 生成音频；音频文件均由服主自行合法提供。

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

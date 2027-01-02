# 托管指南：Space 与地图

本文面向站点托管者，说明单镜像最短开服路径、统一世界目录部署（`WORLD_DIR`）、运行限制、破坏性变更和更新检查。基础安装与生产身份配置见 [README](../README.zh-CN.md#配置与部署)，地图制作见[Tiled 地图说明](tiled.md)，外置插件授权见[插件与世界扩展](plugins.md)，可选外部工具见[外部工具入口配置](external-tools.md)。

## 最短开服路径（单镜像）

首选单个应用镜像，挂载只读世界目录和可写数据目录：

```sh
docker run -d --name impartation --restart unless-stopped \
  -p 127.0.0.1:2567:2567 \
  -v impartation-data:/app/data \
  --mount "type=bind,src=${PWD}/world,dst=/app/world,readonly" \
  --env-file .env.production \
  -e WORLD_DIR=/app/world \
  ghcr.io/carbonc39/virtualworkspace:latest
```

- `.env.production` 只需基本站点与账号配置：`IDENTITY_SECRET`（至少 32 字符）、`IDENTITY_BASE_URL`、`IDENTITY_TRUSTED_ORIGINS`。
- 随应用交付的官方插件（`web`、`random`、`jukebox`）全部默认可用，无需设置任何插件开关变量；内置计时器（`timer`）、骰子/随机工具（`random`）均零配置开箱即用，点唱机（`jukebox`）只需在世界目录放入自备音频。
- 不依赖任何外部服务、API Key 或额外容器。后续按需扩展：[Tiled 地图制作](tiled.md) · [外置插件授权（`ENABLED_PLUGINS`）](plugins.md) · [可选外部服务](external-tools.md)。

## 运行与持久数据

当前部署使用单个后端进程和本地 SQLite。每个 Space 最多一个 Colyseus room；增加后端副本不会共享房间、排队或互动状态。

| 内容 | Docker 默认位置 | 部署要求 |
| --- | --- | --- |
| SQLite 数据库 | `/app/data/world.sqlite` | 持久化并定期备份 `/app/data` |
| 世界目录（registry、地图、封面等） | `/app/assets/maps/`（内置默认） | 使用镜像内置世界，或只读挂载单一目录并设置 `WORLD_DIR=/app/world` |
| 前端文件 | `/app/apps/frontend/dist` | 镜像自带；无需额外挂载封面目录 |
| 插件 | `/app/plugins/dist/{web,random,jukebox}`（随镜像内置） | 无需官方开关。外置插件挂载至 `<WORLD_DIR>/plugins/<id>/` 并显式设置 `ENABLED_PLUGINS` |
| 外部工具内容 | 各工具自己的存储 | 按对应服务单独维护 |

留言按 `(Space ID, resourceId)` 保存。保持现有留言数据时不要更改 Space ID；改 ID 会建立新的数据范围，不会自动迁移留言。Space room 内的玩家、计时器、随机结果历史、点唱机播放状态、私密区域和家具选择属于运行状态，房间销毁或后端重启后不恢复。

## 统一世界目录与 Space 配置

使用单一世界目录（环境变量 `WORLD_DIR`）收口自定义内容，推荐目录结构：

```text
world/
├── registry.json     # 必需：地图、BGM 与 Space 注册表
├── maps/             # 地图（.tmj）、外部 tileset（.tsj）与图块素材
├── covers/           # Space 封面图片（由后端按白名单托管）
├── audio/            # 可选：地图 BGM 与点唱机曲库（audio/jukebox/<collection>/，.mp3/.ogg/.wav/.m4a/.webm）
├── emotes/           # 可选：自定义表情包目录（按子目录分包，支持可选 pack.json）
├── custom.css        # 可选：站点外部样式覆写（由后端在 /api/custom.css 提供）
└── plugins/          # 可选：外置插件（API v2 JS ESM 发布包）及配置（如 plugins/web/config.json）
```

> 所有对外资源均经启动期安全资源解析器校验：限定在世界目录根内、禁止越界软链接、仅允许普通文件，不通过静态目录整包暴露。

- `WORLD_DIR`：指向世界目录路径，后端会读取其中的 `registry.json`；未设置时使用镜像内置默认世界。
- `<WORLD_DIR>/custom.css`（可选）：放置自定义 CSS 后由后端在 `/api/custom.css` 提供，前端以未分层样式加载，可直接覆写 CSS 变量或组件类而无需 `!important`；未配置时返回空样式（`200`）。可用令牌与样式契约见 [前端维护规范](frontend.md)。

registry 包含 `maps` 和有序的 `spaces` 数组，可选 `project`（指向 Tiled 项目文件）和 `emotes`（如 `{ "includeDefault": true }`）。

| 字段 | 说明 |
| --- | --- |
| `maps[].id` | 地图 ID，在整个 registry 中唯一 |
| `maps[].file` | Tiled JSON 文件路径，相对 registry 文件所在目录 |
| `maps[].defaultSpawn` | 该地图中存在的出生点名称 |
| `maps[].bgm` | 可选：相对世界目录的地图背景音乐路径（如 `audio/clubroom.ogg`），由后端在 `/api/maps/<id>/bgm` 托管 |
| `maps[].bgmVolume` | 可选：`0`–`1` 之间的地图 BGM 基础音量系数（默认 `1`） |
| `spaces[].id` | 稳定 Space ID，匹配 `/^[a-z0-9][a-z0-9_-]*$/` |
| `spaces[].name`、`description` | 开始页显示名称和可选说明 |
| `spaces[].cover` | 相对世界目录的封面路径（如 `covers/main.png`），由后端在 `/api/world/covers/<spaceId>` 提供；也兼容旧式 `/` 开头的静态路径 |
| `spaces[].initialMap` | 该 Space 的初始地图，须包含在 `maps` 中 |
| `spaces[].maps` | 该 Space 可进入的地图 ID 列表 |
| `spaces[].maxClients` | 可选：该 Space 的同时在线人数上限，覆盖全局 `SPACE_MAX_CLIENTS`（默认 `32`） |

`spaces` 数组顺序决定开始页顺序。多个 Space 可以引用同一张地图，但运行状态互相隔离。每个 Space 内的 Portal 目标也必须在其地图列表中。

常用运行与暂离环境变量（可在 `.env` / Compose `environment` 中配置）：

| 变量 | 说明 |
| --- | --- |
| `SPACE_MAX_CLIENTS` | 全局单 Space 默认人数上限（可被 `spaces[].maxClients` 覆盖） |
| `RECONNECTION_SECONDS` | 断线后为账号保留席位的秒数（`5`–`300`，默认 `20`） |
| `PRIVATE_AREA_IDLE_SECONDS` | 私密区无人后保留未入场邀请的秒数（`10`–`3600`，默认 `60`） |
| `AWAY_BLUR_DELAY_MS` | 切走浏览器窗口后标为暂离的默认延迟毫秒数（`0`–`60000`，默认 `1500`） |
| `AWAY_IDLE_SECONDS` | 无操作自动标为暂离的默认秒数（`0`–`3600`，默认 `180`，`0` 表示关闭） |

新增地图时，将 `.tmj`、它引用的 tileset、图块图片和封面图片保持相对目录结构放在同一个世界目录内，然后在 `registry.json` 登记地图并加入目标 Space。使用 JSON Object Template 或 `.tiled-project` 时也要部署其引用文件。所有资源路径必须位于世界目录之内，不要使用绝对路径或越界软链接。更改 registry、地图、tileset 或封面后重启后端。

Space ID 与地图 ID 是稳定标识，避免用改 ID 的方式改显示名称。

## Compose 示例

复制 Compose 环境文件并校验配置：

```sh
cp compose.env.example compose.env
# 设置 VW_ORIGIN、IDENTITY_SECRET 和注册策略
docker compose --env-file compose.env -f compose.example.yml config --quiet
docker compose --env-file compose.env -f compose.example.yml up -d
```

默认只启动单容器 Impartation，监听宿主机 `127.0.0.1:2567`；远程访问需配置 HTTPS 反向代理，或启用 Compose 中注释的 `caddy`。`compose.env` 提供 Compose 变量插值，只有写在 `compose.example.yml` 的 `environment` 项才会传入容器。更新环境变量后需重新创建容器，单独重启不会重新加载环境文件。

`compose.example.yml` 中另外保留了可选的 `coturn` 注释服务（用于受限网络下的语音中继）。如需接入外部网页工具，请独立部署对应服务，再通过 `<WORLD_DIR>/plugins/web/config.json` 填入浏览器可访问的 URL，见[外部工具配置](external-tools.md)。语音距离通过 `VOICE_CONNECT_RADIUS_TILES`（默认 `20`）和 `VOICE_DISCONNECT_RADIUS_TILES`（默认 `24`）按逻辑格配置。

要使用自定义世界目录，在 `compose.example.yml` 中取消 `WORLD_DIR: /app/world` 和 `- ./world:/app/world:ro` 的注释，并重新执行 `up -d`。

## 挂载自定义世界（docker run）

下面以仓库地图为例建立目录；实际部署请替换地图、registry 和封面：

```sh
mkdir -p world/maps world/covers
cp assets/maps/lobby.tmj assets/maps/interaction-lab.tmj assets/maps/tiles.png world/maps/
cp assets/maps/tiles.png world/covers/main.png
```

在 `world/registry.json` 登记地图及 Space，封面使用相对路径：

```json
{
  "maps": [
    { "id": "lobby", "file": "maps/lobby.tmj", "defaultSpawn": "default" },
    { "id": "interaction-lab", "file": "maps/interaction-lab.tmj", "defaultSpawn": "arrival" }
  ],
  "spaces": [
    {
      "id": "main",
      "name": "大厅",
      "cover": "covers/main.png",
      "initialMap": "lobby",
      "maps": ["lobby", "interaction-lab"]
    }
  ]
}
```

部署前可用静态 CLI 检查 registry、地图、素材引用、点唱机曲库与已授权插件包（不执行插件代码；未指定 `--plugins` 或 `ENABLED_PLUGINS` 时不自动发现外置插件）。在源码仓库中运行 `npm run validate:world -- --world ./world`。使用 Release 归档时，在解压后的应用根目录执行 `npm ci --omit=dev` 安装应用依赖，再运行 `node apps/backend/build/world-cli.js --world ./world`。临时校验外置插件可传 `--plugins <id1,id2>`。

使用 Docker 镜像时，按部署时的方式挂载世界目录和传入环境变量，在临时容器中运行编译版 CLI。

```sh
docker run --rm \
  --mount "type=bind,src=${PWD}/world,dst=/app/world,readonly" \
  --env-file .env.production \
  ghcr.io/carbonc39/virtualworkspace:latest \
  node apps/backend/build/world-cli.js --world /app/world
```

将单一世界目录只读挂载到容器，并设置 `WORLD_DIR=/app/world`：

```sh
docker run -d --name impartation --restart unless-stopped \
  -p 127.0.0.1:2567:2567 \
  -v impartation-data:/app/data \
  --mount "type=bind,src=${PWD}/world,dst=/app/world,readonly" \
  --env-file .env.production \
  -e WORLD_DIR=/app/world \
  ghcr.io/carbonc39/virtualworkspace:latest
```

`.env.production` 至少配置 `IDENTITY_SECRET`、`IDENTITY_BASE_URL` 和 `IDENTITY_TRUSTED_ORIGINS`。世界目录挂载须允许镜像的 `node` 用户读取；数据库卷须可写。不再需要将封面单独挂载到 `/app/apps/frontend/dist/space-covers`。

## 更新与验收

### 破坏性变更与手动调整

新版直接采用统一官方插件与内置 `timer` 契约，不保留双轨加载、旧类型别名或配置回退：

| 旧用法 | 手动调整 |
| --- | --- |
| `OFFICIAL_PLUGINS` | 删除该环境变量；官方插件随应用交付并默认全部可用 |
| Tiled 类型 `pomodoro` | 改为 `timer`，按需设置 `mode: "pomodoro"` |
| 外置 `jukebox` 与旧曲目 JSON | 从 `ENABLED_PLUGINS` 移除 `jukebox`，将自备音频移至 `<WORLD_DIR>/audio/jukebox/<collection>/` 并移走旧插件包（旧播放状态不迁移） |
| CLI 自动发现外置包 | 校验与部署共用同一份 `ENABLED_PLUGINS`，临时检查可显式传 `--plugins` |

### 迁移更早版本地图

为每个主动互动区域设置 object 属性 `visualObjectId`，在 Tiled 中选中该区域独占的装饰图块。删除附件来源上的手工 GID、位置和尺寸属性。缺少绑定的地图无法加载，详见[地图制作](tiled.md)。

为需要邀请和门锁面板的每个 `privateArea` 在房内可行走处添加 `privateAreaControl`，用 object 属性 `areaObjectId` 指向房间。仅与一个房间重叠时可省略该属性。没有控制区的房间无法邀请或操作门锁。服务器只接受已入场成员在对应控制区内发出的邀请和门锁操作。

检查座位的 `facing` 和偏移量。选定具体座位后，服务器会在成功落座时自动转向。普通坐下仍需朝向匹配才能占用座位。用上文适用于当前部署方式的命令校验世界，重启后端，再分别从控制区内外测试权限。

### 部署检查

- 升级前备份 SQLite 数据和当前 `world/` 目录；回滚到旧程序时，若数据库格式已更新，也要恢复数据库备份。
- 世界目录和 `registry.json` 在启动时加载，没有热更新；换图或换封面后重启后端并刷新页面，无需重建前端。
- Compose 更改环境变量或镜像版本后重新运行 `up -d`；保留原数据库卷。

部署后检查服务、世界元数据、封面和示例地图资源：

```sh
docker logs --tail 100 impartation
curl -fsS http://127.0.0.1:2567/health
curl -fsS http://127.0.0.1:2567/api/world
curl -fsS -o /dev/null http://127.0.0.1:2567/api/world/covers/main
curl -fsS http://127.0.0.1:2567/api/maps/lobby/map.json
```

再用浏览器检查 Space 列表、封面、出生点、碰撞、互动区和 Portal。`/health` 只检查数据库连接；服务启动成功也不能证明所有图片和封面都能访问。

| 问题 | 检查项 |
| --- | --- |
| `ENOENT` 或 registry 解析失败 | `WORLD_DIR`、挂载路径、文件权限和 `validate:world` 输出 |
| 资源越界或软链接被拒绝 | `.tmj`/`.tsj`/封面路径是否使用相对路径且真实目标位于世界目录根内 |
| Portal 目标错误 | 每个 Space 的地图列表、目标地图 ID 和出生点名称 |
| 地图图片 404 | `.tmj`/`.tsj` 相对路径、文件大小写和挂载内容 |
| 封面 404 | `spaces[].cover` 相对路径是否存在、文件是否为普通文件，或旧式 `/...` 路径是否由前端静态站点提供 |
| 改图或换封面后仍显示旧内容 | 后端是否重启、浏览器是否刷新、是否修改了后端实际读取的世界目录 |
| Space 没有旧留言 | Space ID 是否改变；不同 Space 不共享留言 |

# Impartation 重构整体计划（活动室 v2）

本文档定义 Impartation 面向“小团体自托管（类 MC 服主体验）”与“社团活动室”第一场景的重构架构、硬性技术契约、分支协作流、分阶段目标与验收矩阵。

## 1. 定位、原则与边界

- **目标用户**：社群中有一定技术能力、希望自托管开服的个体（类似“QQ 群开 MC 服”），面向几十人规模的小团体。
- **第一验证场景**：**社团活动室（Clubroom）**——日常挂机陪伴、文字/语音聊天、表情互动、轻度共玩；架构同时可扩展至自习室、线上展会等场景。
- **核心设计原则**：
  1. **本体极轻、单容器开服**：核心只负责身份、世界与地图、角色移动/动作/状态、聊天与语音、游戏化交互宿主与外置插件运行时；多容器外部重服务不再作为主推方案。
  2. **单一世界目录（`world/`）**：地图、Space 封面、图块、自定义表情包、自备音频、外置插件统一放进一个只读挂载目录，数据持久化独立放在 `/app/data`。
  3. **外置可审 TS 插件，协议克制**：插件以可读 TypeScript 源码分发，服主审查后手动安装并启用，重启加载、客户端按需导入 ESM；不暴露 Colyseus `Room`、`SpaceState` Schema 或底层 SQLite 句柄。
  4. **游戏化交互**：交互从“顶部网页工具栏 + 零散可拖浮窗”升级为“世界内靠近轻提示 + 统一中心弹出游戏窗口 + 宿主托管的 `ToolStage`”；不刻意迁就旧快捷键设计，输入路由保持干净以便后续整体重排按键。
  5. **语义准确、视觉克制**：不做“头顶自动睡着（`Zzz`）”这种误判专注挂机的表达；不做“短备注文字签名”；状态图标统一放在**脚下名字旁边**（窗口失焦/挂机显示月亮图标，显式专注免打扰静音提示音），即时情绪与社群梗表达交给表情包 Picker。
  6. **音频伦理与素材来源规则**：
     - **严禁使用 AI 生成的音频或音乐**；本体默认不附带预置音乐或环境采样。
     - 内置提示/交互音效仅使用显式设计的 **Web Audio API 程序合成**（简单振荡器与包络，延续 [chatAlerts.ts](../apps/frontend/src/chatAlerts.ts) 做法）。
     - 若未来引入人类创作开源音频素材，必须同时记录作者、原始来源、许可版本、署名要求与修改记录（附 `LICENSE` / `SOURCE.txt`）；官方示范插件遵守同一政策。托管者自备音频的许可责任归托管者，项目不声称自动鉴别来源。

### 明确的非目标（Non-Goals）

- 不做多节点集群/跨进程房间调度（保持单进程 Node 24 + SQLite）。
- 不做视频通话、屏幕共享或自研复杂 CRDT 协作协议。
- 不做不可信多租户插件市场、客户端触发远程下载或运行时 VM 沙盒。
- v1 不做插件/世界热重载（启动时扫描加载，变更后重启）。

---

## 2. 开工前冻结的核心架构契约

以下契约在所有 Phase 中作为硬约束执行：

### 2.1 坐标与尺度契约

| 数据 | 权威单位 | 说明 |
|---|---|---|
| Tiled 对象、碰撞、出生点、多边形、`offsetX/Y`、`sortOffsetY` | 地图像素 | 保留现有像素坐标协议，最小化 Portal/碰撞/插值改动 |
| Colyseus `Player.x / y` | 当前地图像素 | 同一 Space 可混含不同 `tileSize` 的地图，禁止进程级全局 `tileSize` |
| 角色移速、脚底碰撞箱、对齐采样步长、语音距离 | 逻辑格（Tile） | 由纯函数 `physicsFor(tileSize)` 派生：`speed = tileSize * (150/16)`、`footprint = 0.75×0.5 tile`、`alignmentStep = 0.25 tile` |
| 角色精灵原始帧、脚底锚点、`actions.ts` / `ToolStage` 预览画布 | 原始素材像素（16×24） | 地图内角色显示乘以 `tileSize / baseTileSize`，同时缩放头顶/脚底状态锚点 |
| 昵称、气泡、表情、世界内交互提示 | 屏幕 CSS 像素 | 不随地图 `tileSize` 放大或缩成蚂蚁 |

首版重点支持并验收 `tileSize` 为 **8–64**（重点覆盖 8/16/24/32/48/64 及奇数尺寸），更大尺寸（128/256）在视口级遮罩与纹理性能验收后再开放。

### 2.2 世界目录与安全边界契约

```text
/app/
├── assets/          # 镜像内置公开素材（默认角色、内置默认世界/表情）
├── world/           # 服主挂载，只读（WORLD_DIR）
│   ├── registry.json
│   ├── maps/
│   ├── covers/
│   ├── plugins/
│   ├── emotes/
│   └── audio/
└── data/            # 独立可写持久化卷
    └── world.sqlite
```

- **绝不**将 `WORLD_DIR` 放入 Vite `publicDir` 或 `express.static`。所有对外资源均由启动期安全资源解析器校验（限定目录根 + `realpath` 禁止越界软链接 + 仅普通文件 + 大小/数量上限），仅通过白名单索引路由提供，并附 `X-Content-Type-Options: nosniff`。
- 禁止任何 HTTP 路由暴露插件 `server.ts`、服务端内部配置、SQLite 或环境文件。地图属性与客户端插件配置一律视为公开数据。
- `WORLD_DIR` 与旧 `MAP_REGISTRY_PATH` 同时显式设置时拒绝启动；均未设置时回退镜像默认世界。

### 2.3 受众与私密区隔离契约

- **唯一私密区在场成员约束**：任意玩家同一时刻最多在**一个**私密区中拥有在场成员记录（`true`）；修复当前共边多边形可同时登记两个私密区且依赖对象顺序的缺陷（共边时优先保持原区域，否则按稳定区域 ID 决定归属；准入碰撞仍独立校验所有涉及的锁定区域）。
- **明确受众矩阵**（不将跨地图公共聊天规则误用到表情与插件）：

| 发送方 → 接收方 | 公共/私密聊天 | 表情事件 | 附近语音 | 插件事件（默认） |
|---|---|---|---|---|
| 同地图公共 → 公共 | 允许 | 允许 | 按逻辑格距离 | 同区域有效订阅 |
| 不同地图公共 → 公共 | 保留现有同 Space 行为 | 禁止 | 禁止 | 禁止 |
| 同地图公共 → 私密 | 允许 | 允许 | 按距离（单向） | 依区域策略 |
| 私密 → 公共 | 禁止 | 禁止 | 禁止 | 禁止 |
| 同地图同私密区 | 允许 | 允许 | 按距离 | 同区域有效订阅 |
| 不同私密区 | 禁止 | 禁止 | 禁止 | 禁止 |

- 需隔离的插件状态、私密消息与短暂表情事件**不得**写入全 Space 广播的 `SpaceState` Schema。

### 2.4 外置 TS 插件信任、运行时与协议契约

- **信任模型**：外置插件属于**服主手动安装并显式启用的完全可信代码**（`server.ts` 拥有与后端同级权限，`client.ts` 拥有与前端同源 DOM 权限）。地图和表情包属于纯数据导入，安装新地图不得自动执行其中附带的插件。
- **v1 运行时形态**：
  - `world/plugins/<id>/` 包含 `manifest.json`（含 `id` 与目录名一致、`version`、`apiVersion: 1`、`zoneKinds`、`server`/`client` 布尔声明）、可选单文件 `server.ts`、可选单文件 `client.ts`、可选 `assets/`。
  - **语法与依赖**：单文件 ESM、可擦除 TS 语法（`erasableSyntaxOnly` + `verbatimModuleSyntax`，提供独立 SDK 类型声明与示例 `tsconfig`）、无运行时外部导入（第三方依赖由插件作者自行预打包）。禁止在模块顶层保存某个 Space 的共享状态。
  - **生产镜像客户端转译**：优先利用 Node 24 原生类型剥离（`node:module` `stripTypeScriptTypes`）统一处理单文件可擦除 TS 源码（零额外生产依赖、无跨架构二进制负担），如确需额外转译再显式升格为生产依赖，绝不依赖会被 `npm prune --omit=dev` 裁掉的开发依赖；客户端脚本 URL 携带内容哈希防缓存陈旧。
- **最小通信与存储协议**：
  - 核心仅在 `SpaceProtocol` 新增 2 条消息：`plugin:request`（通过 `room.request` 返回确认结果，业务参数错误返回失败响应而不触发连接断开）与 `plugin:event`（带 `mapId / zoneId / resourceId / revision / event / payload`）。
  - 请求操作至少明确 `open`（校验位置、建立订阅、返回权威快照与 `revision`）、`command`（带 `operationId` 支撑幂等）、`close`、`resync`。`resourceId` 与身份/权限一律由服务端解析，不信任客户端提交的 ID。
  - 受 `@colyseus/ws-transport` 默认 `maxPayload = 4 KiB` 限制，单次插件请求有效载荷首版限定 `≤ 2 KiB`；大资源走受控 HTTP 资源接口。
  - 通用持久化表 `plugin_kv(space_id, plugin_id, resource_id, key, value_json CHECK(json_valid), revision, updated_at, PRIMARY KEY(...))` 通过 `db.ts` 正式版本迁移建立，配套单键/单资源/单插件配额与写前代次/位置二次校验（防范异步过期写入）。
- **四层生命周期**：进程级（定义与转译缓存）→ SpaceRoom 级（运行态与 `this.clock` 定时器，`onDispose` 回收）→ 玩家订阅级（移动、动作对齐、Portal/快速旅行、重连落点修正、断线、顶号、踢出统一重算）→ 弹窗级（关窗或断线清理 DOM/监听/音频）。

---

## 3. 分支与协作流程

采用**长期集成分支 + 按阶段子分支合并 + 可回退标签**的工作流：

```mermaid
flowchart LR
    M["main"] --> L["长期集成分支（如 feat/v2-clubroom-refactor）"]
    L --> P0["phase-0: 契约冻结、私密区修复与生产TS原型"]
    P0 --> L
    L --> P1A["phase-1a: WORLD_DIR、安全资源解析与校验CLI"]
    P1A --> L
    L --> P1B["phase-1b: 任意方形tileSize、视口遮罩与语音归一化"]
    P1B --> L
    L --> P2A["phase-2a: Overlay/ModalHost、输入路由与前端拆层"]
    P2A --> L
    L --> P2B["phase-2b: 外置TS插件运行时、协议、KV与最小验证插件"]
    P2B --> L
    L --> P2C["phase-2c: web插件迁移与通用ToolStage"]
    P2C --> L
    L --> P3["phase-3: 进离房通知、三轨混音、专注状态与挂机模式"]
    P3 --> L
    L --> P4["phase-4: 表情目录、动图安全预算与Picker/DOM渲染"]
    P4 --> L
    L --> P5["phase-5: 活动室示范插件、默认世界包与文档收口"]
    P5 --> L
    L -->|"整体验收 + 长稳测试通过"| M
```

- 每个子阶段合回长期分支前必须通过 `npm run check` 及对应 E2E / 生产镜像专项检查，并在长期分支打阶段标签；涉及 SQLite schema 升级的阶段保留备份恢复说明。

---

## 4. 各阶段目标与交付范围

### Phase 0：契约冻结、现有缺陷修复与高风险原型验证

- **目标**：消除最易引发中期返工的底层隐患，在正式铺开重构前验证生产镜像外置 TS 加载可行性。
- **范围**：
  1. 修复私密区共边多边形同时归属两个区域的问题并补充回归测试。
  2. 修正 [SpaceRoom.ts](../apps/backend/src/rooms/SpaceRoom.ts) 中与 Colyseus `FAILED_TO_RECONNECT` 冲突的 `4003` 关闭码，改用独立应用关闭码。
  3. 拆解 [config.ts](../apps/backend/src/config.ts)、[db.ts](../apps/backend/src/db.ts)、[world.ts](../apps/backend/src/world.ts) 的模块顶层初始化副作用，为显式启动编排与无副作用校验 CLI 铺路。
  4. 跑通最小原型：在 `Dockerfile` 生产裁剪镜像（`npm prune --omit=dev`）下用 Node 24 加载单文件 `server.ts` 并向浏览器提供转译后的 `client.js`。

### Phase 1A：统一 `WORLD_DIR`、安全资源解析器与基础校验 CLI

- **目标**：收口所有服主自定义内容到单一目录，补齐路径安全边界与早期校验工具。
- **范围**：
  1. 实现统一安全资源解析器（目录限域、`realpath` 防越界软链、白名单静态索引路由），Space 封面由后端托管，脱离 `frontend/dist/space-covers`。
  2. 更新测试 fixture（[world-fixture.ts](../apps/backend/test/world-fixture.ts)、[e2e/world-fixture.ts](../apps/frontend/e2e/world-fixture.ts)）将素材复制到临时世界目录；完善 `.dockerignore` 与 `scripts/package-release.sh`。
  3. 精简 [compose.example.yml](../compose.example.yml) 默认单容器路径。
  4. 落地第一版世界校验 CLI（校验 registry、地图、尺寸、封面与资源引用，纯数据校验不执行外置插件代码）。

### Phase 1B：任意方形 `tileSize`、逻辑格物理与视口级私密区遮罩

- **目标**：解除 `16×16` 硬编码，同时彻底消除高分辨率地图的整图 CanvasTexture 内存爆炸风险。
- **范围**：
  1. [world.ts](../packages/shared/src/world.ts)、[attachments.ts](../packages/shared/src/attachments.ts)、[apps/backend/src/world.ts](../apps/backend/src/world.ts)、[privateArea/handler.ts](../apps/backend/src/interactions/privateArea/handler.ts)：全量切换至基于 `world.tileSize` 的 `physicsFor(tileSize)`，更新 `standsOnAction` 签名与附着物视觉数据结构（保留明确宽高或与 [worldObjectVisuals.ts](../apps/frontend/src/worldObjectVisuals.ts) 对齐）。
  2. [SpaceScene.ts](../apps/frontend/src/SpaceScene.ts)：将私密区遮罩由“整张地图像素大小 CanvasTexture”改为**视口/相机空间遮罩**；角色、附着物、跳跃与头顶/脚底锚点按 `tileSize / baseTileSize` 缩放；补齐幂等销毁（同时覆盖 `SHUTDOWN` 与 `DESTROY`）。
  3. [cameraZoom.ts](../apps/frontend/src/cameraZoom.ts)、[main.ts](../apps/frontend/src/main.ts)、[index.html](../apps/frontend/index.html)：支持非整数自动缩放（`48 / tileSize`）与相对倍率偏好迁移，验收像素接缝与清晰度。
  4. [voice.ts](../packages/shared/src/voice.ts)、[VoiceSignaling.ts](../apps/backend/src/rooms/VoiceSignaling.ts)、[apps/frontend/src/voice.ts](../apps/frontend/src/voice.ts)：语音半径按逻辑格统一换算（保留旧 px 环境变量按基准 16 兼容换算）。

### Phase 2A：游戏化交互宿主（`ModalHost` / `WorldOverlayHost`）、输入路由与前端拆层

- **目标**：先在现有内置互动上完成“靠近提示 + 中心弹窗”的游戏化交互升级，并趁早拆解 [main.ts](../apps/frontend/src/main.ts)（避免等到 Phase 5 积累耦合）。
- **范围**：
  1. 拆出纯 TypeScript 模块边界：`session/roomSession`、`game/sceneHost`、`overlay/worldOverlayHost`、`overlay/modalHost`、`overlay/inputRouter`。
  2. 实现 `WorldOverlayHost`：在 Phaser 相机 `preRender` / 最终变换矩阵后批量同步 DOM 浮层坐标（消除跟随延迟），结合 `getBoundingClientRect()` 适配缩放与窗口 resize，支持幂等清理。
  3. **实现统一中心弹窗宿主 `ModalHost` 与可扩展输入路由**：建立清晰输入优先级（`输入框/IME → Modal/Picker → 选中世界互动 → 动作`），无需向后迁就旧按键绑定，保留多区域重叠切换能力，接入断线/重连 `inert` 生命周期。
  4. 将现有 `board`、`pomodoro`、`wardrobe`、`privateArea`、`attachment`、`variantSelector` 迁入中心弹窗或游戏内提示，清理 [index.html](../apps/frontend/index.html) 中硬编码面板。

### Phase 2B：外置 TS 插件运行时、通用协议、`plugin_kv` 与最小验证插件

- **目标**：落地外置可审 TS 插件系统，并用真实共享插件在生产镜像中端到端跑通。
- **范围**：
  1. 重构后端启动顺序：`配置 → 扫描启用插件 manifest → 加载可信插件 → 组装 InteractionRegistry → 解析世界 → 初始化 DB → Room 实例化`。
  2. 实现 `plugin:request` / `plugin:event` 协议、统一订阅重算钩子（覆盖走动/动作对齐/切图/重连落点/顶号/离房）、异步写前二次校验、SQLite 迁移新增 `plugin_kv` 表及配额限制。
  3. 明确客户端客户端重连时序（等待新权威 `ROOM_STATE` 到达后再重算订阅，保持离线不排队消息）。
  4. 编写一个极简外置共享验证插件（如**活动投票 / 抽签**）与 SDK 类型包，扩展世界校验 CLI 覆盖插件 manifest，并新增**生产 Docker 镜像 + 裁剪 devDependencies** 下的双客户端同步与重启持久化验收脚本。

### Phase 2C：`web` 官方插件迁移与宿主级 `ToolStage`

- **目标**：把外部网页入口正式迁为官方外置插件，将 `ToolStage` 抽离为可复用且可干净销毁的宿主能力。
- **范围**：
  1. 抽离并修复 [stage.ts](../apps/frontend/src/interactions/web/stage.ts) 的监听器泄漏问题，由宿主维护单一 `ToolStage` 实例，服务端权威提供同区域（且遵守私密区隔离的）参与者列表，解耦对 `Player.webToolZone` 的硬绑定。
  2. 将 `web` 迁为官方插件（URL 优先由插件独立配置管理，默认链接卡片 + 可选严格 sandbox iframe，限制同源脚本放权；保留至少一个版本的 `EXTERNAL_TOOLS` 兼容读取与迁移提示）。
  3. 同步更新 [AGENTS.md](../AGENTS.md)、[external-tools.md](external-tools.md)、[integrations.md](integrations.md)、[tiled.md](tiled.md)。

### Phase 3：聊天栏进离房通知、三轨声音系统与专注免打扰

- **目标**：建立活动室的“活人在线感”和克制可控的听觉体验。
- **范围**：
  1. **独立在线身份状态机与进离房系统通知**：
     - 基于 `(spaceId, verifiedUserId)` 维护 `Absent / Online / Reconnecting / Replacing` 状态，正确覆盖 20s 断线恢复、重连超时、未满房顶号、满房 `static onAuth` 接管失败、踢出与换图（仅真正首次进入/最终离开推送通知，不刷屏）。
     - 新增独立 `presence` 服务端事件（不复用普通 `chat` 消息），在聊天栏展示轻量系统提示（不弹头顶气泡、默认不计入未读、不触发桌面通知、支持批量加入合并与音效冷却）。
  2. **统一三轨音频混音器（`audio/mixer.ts`）**：
     - 重构 [main.ts](../apps/frontend/src/main.ts)、[chatAlerts.ts](../apps/frontend/src/chatAlerts.ts)、[microphone.ts](../apps/frontend/src/microphone.ts)、[voice.ts](../apps/frontend/src/voice.ts) 现有分散音频路径为统一 `Master → Voice / Music&Ambience / SFX` 树。
     - 远端语音按 `master * voice * distanceAttenuation` 计算音量，完整保留私密区 `replaceTrack(null)` 发送侧隔离逻辑。
     - 提供 Web Audio API 程序合成的轻量提示/交互音（遵守音频伦理约束，处理浏览器自动播放解锁与后台防积压补播），向插件暴露 `ctx.audio`。
  3. **角色状态（名字旁图标）与极简挂机模式**：
     - **窗口失焦 / 挂机状态（月亮图标）**：当焦点离开窗口（`!document.hasFocus() || document.hidden`）或进入挂机状态时，经服务端同步，在**脚下名字旁边**显示柔和的月亮图标（清晰表示离开当前窗口/挂机中，不占头顶、不做 `Zzz` 睡觉表现、不做短备注签名）。
     - **显式专注 / 免打扰状态**：同样在名字旁展示独立像素图标，开启后自动静音社交/通知提示音（不影响麦克风/语音与私密区权限；与失焦月亮状态定义清晰优先级）。
     - 纯本地偏好的「极简挂机视角」（不进 Schema），收起冗余 UI，适配小视口常驻。

### Phase 4：表情 Picker 与托管者自定义表情包

- **目标**：提供原创默认像素套与安全、兼容任意文件名及动图的社群自定义表情包系统。
- **范围**：
  1. **表情目录、全局限定 ID 与严格安全预算**：
     - 仓库内置原创默认像素表情包；托管者在 `world/emotes/<pack>/` 放入目录即可导入（支持可选 `pack.json` 覆盖显示名与 `pixelArt`；“隐藏默认包”由全局世界配置控制，避免多包冲突）。
     - 协议采用全局限定 ID（如 `packId:emoteId`），严格分离内部 URL-safe ID（NFC 规范化 + 相对路径含扩展名短哈希防重名与大小写冲突）、展示 `label` 与白名单磁盘映射；忽略隐藏文件与越界软链，单文件异常记录告警并跳过，不阻塞启动。
     - 首版支持 **静态 PNG / JPEG / WebP** 与 **动态 GIF / WebP**（明确禁用 SVG；APNG / AVIF 经生产解码验证后开放；精灵表动画延期）。
     - 校验魔数、真实像素尺寸与**动图累计解码预算**（建议初始配额：单文件 ≤ 2 MiB、单边 ≤ 512px、≤ 120 帧、累计解码像素 ≤ 1600 万、单包 ≤ 200、总数 ≤ 1000，并限制扫描字节数与时间），扩展世界校验 CLI 覆盖表情包。
  2. **独立节流广播与 DOM 动图渲染**：
     - 新增 `emote` 消息（附 `mapId / eventId / sentAt`，独立冷却不与 500ms 互动冷却冲突），按“同地图 + 私密区隔离”受众广播，不入 Schema。
     - 前端分类 Picker（懒加载/静态缩略图 + 尊重减少动态效果偏好）+ `1~6` 快捷栏（不抢占输入框/IME）；头顶表情通过 `WorldOverlayHost` 以 DOM `<img>` 恒定屏幕尺寸渲染（限制屏幕同屏动图数），与聊天气泡/说话麦统一优先级协调，新表情替换旧表情，后台恢复丢弃过期事件。

### Phase 5：活动室示范插件、默认世界包与发布收口

- **目标**：交付真实可玩、开箱即用的“社团活动室 v2”，完成全量回归与文档收口后合回 `main`。
- **范围**：
  1. 落地 1–2 个贴合活动室边界的官方示范外置插件（遵循轻本体原则：如共享投票/抽签，以及限定范围的服主预置音频点唱机——不上传音频、不代理流媒体、不承诺毫秒级强同步）。
  2. 产出开箱即用的“社团活动室”默认世界包与插件开发模板文档。
  3. 同步更新 `README`、`README.zh-CN.md`、`docs/*`、`AGENTS.md` 与 Docker / Release 打包脚本。
  4. 执行完整验收矩阵与长稳压测（32 人模拟 + 至少 2 小时挂机稳定性与切图泄漏检查），验收通过后合并回 `main`。

---

## 5. 验收矩阵

各阶段完成及最终合并前需对照以下矩阵逐项验收（未运行项须如实标注为未验收）：

| 领域 | 必须验证的场景 |
|---|---|
| 地图尺度 | 8、16、24、32、48、64、至少一种奇数尺寸及非法非方形拒绝 |
| 跨地图 | 16 → 32 → 16 切图、Portal、快速旅行、动作对齐、重连落点 |
| 碰撞与私密区 | 薄墙/斜边/凹多边形、共边私密区归属唯一、邀请/锁门/重连、异地图同 ID |
| 渲染与 Overlay | Canvas/WebGL、非整数缩放接缝、跳跃、Y-sort、视口遮罩、移动跟随无滞后、resize、重复切图后无 DOM/监听残留 |
| 插件运行时与权限 | 开发环境、生产裁剪镜像（`--omit=dev`）、Release 压缩包、只读世界挂载、离区写入/异步过期/降级/顶号/跨 Space 隔离、`server.ts` 不可被 HTTP 访问 |
| 插件同步 | `open` 快照、`revision` 递增与 `resync`、并发更新、断线恢复、重启持久化 |
| 表情 | 中文/空格/括号/emoji 文件名、大小写与重名冲突、伪扩展名/截断文件/SVG/超限动图/越界软链、同屏多动图帧率、私密区隔离 |
| 进离房通知 | 正常进离、20s 重连恢复、超时离开、未满房/满房顶号（含接管失败）、管理员踢出、排队取消 |
| 音频与状态 | 浏览器未解锁自动播放、三轨音量不互覆、私密区单向发送隔离、专注免打扰不影响语音与权限 |
| 长稳性能 | 32 人模拟、密集区域、多插件与动图、连续切图及 ≥ 2 小时挂机内存/事件循环延迟/帧率检查 |

---

## 6. 已定案的实施决策

| 决策项 | 定案结论 | 说明 |
|---|---|---|
| 长期集成分支名 | `feat/v2-clubroom-refactor` | 每个阶段从该分支切出子分支，验收后合并并打阶段标签 |
| `board` / `pomodoro` 归属 | **保留核心实现**，仅迁入中心弹窗宿主 | `web` 迁为官方外置插件，避免首版插件 KV 被历史权限/事务细节拖重 |
| 角色状态 | **名字旁图标：窗口失焦/挂机（月亮）+ 显式专注免打扰** | 不做头顶 `Zzz`、不做短备注签名 |
| 按键方案 | 保持输入路由干净可扩展，不迁就旧按键 | 预留后续大规模重新安排快捷键的空间 |
| 前端技术栈 | **纯 TypeScript 模块化**（Phase 2A 提前拆层） | 暂不引入 React/Preact/Svelte 等前端框架 |
| 示范外置插件 | **极简、实用、可充分验证功能** | Phase 2B 先用极简共享插件验证协议与持久化，后续逐步打磨 |

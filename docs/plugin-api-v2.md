# 插件 API v2 扩展草案

本文供架构评审，所有新增字段、接口和预算均未实现。当前契约见[插件指南](plugins.md)和 [v1 类型](../packages/shared/src/plugins.ts)。

## 自包含的范围

插件作者可以把 UI、样式、静态素材、可打包的纯 JS 依赖和轻量服务端逻辑放在一个目录中交付。搭建者复制目录、显式启用、重启即可使用包内功能。依赖外部服务的插件必须列明服务、配置及不可用时的表现。核心继续使用单进程 Node 和 SQLite。

| 工作 | 归属 |
| --- | --- |
| 校验身份、位置、角色和受众，管理窗口、订阅、配额 | 宿主 |
| UI、命令校验、业务权限、调用已有 SDK、释放自身资源 | 可信插件 |
| 完整编辑器、无限白板的协作与内容存储、媒体同步与媒体分发 | 独立服务，沿用[现行集成边界](integrations.md) |
| 依赖安装、构建、测试、生成分发包和依赖清单 | 插件作者的开发环境 |

宿主不运行安装脚本，不下载依赖，不提供进程启动、端口分配、容器、健康检查编排、自动重启或流量代理。SDK 不暴露 Express、原始 WebSocket、Room、Schema、数据库句柄、文件系统、任意路由注册或地图渲染器。地图扩展维持现有 mountMap 能力。

## 统一分发和加载

官方和外置仅在安装根目录、启用列表和默认启用项上有区别。二者都可选择 v1 单文件 TS 或 v2 预构建包，使用同一校验器、运行时、授权和预算。保留 v1 的字段与限制。v2 采用独立的严格 manifest 分支，示例如下。

```json
{
  "apiVersion": 2,
  "id": "org.example.whiteboard",
  "author": "Example Studio",
  "repository": "https://code.example.org/studio/whiteboard",
  "name": "无限白板",
  "version": "1.0.0",
  "zoneKinds": ["whiteboard"],
  "client": { "label": "打开白板", "load": "interaction", "style": true },
  "server": true
}
```

### 标识与署名

- v2 必填 `author`，为个人或组织的公开署名，去除首尾空白后 1–80 个字符，按纯文本展示。可选 `repository` 为公开 HTTPS 仓库页面 URL，最多 2048 字符，禁止凭据、查询串和片段。无仓库时省略。二者随 v2 公开描述返回，宿主不主动请求仓库。署名及链接不作为信任证明。
- v2 必填反向域名式 `id`，例如 `org.example.whiteboard` 或 `io.github.alice.whiteboard`。使用自己控制的域名或代码托管平台账号作命名空间。至少三段，ASCII 总长 ≤128，每段 1–63 个字符，匹配 `^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`。拒绝空段、路径分隔符、大写、前后连字符，不自动修正。命名约定降低碰撞概率，无法验证归属。
- manifest 按版本严格校验。目录名、启用列表、CLI、请求和公开描述均使用完整 ID。扫描前和请求解析时接受两代格式的并集，加载时要求 ID 与目录完全一致，跨来源同 ID 或重复注册同一 zoneKind 仍拒绝启动。Tiled 类型独立于 ID。
- v1 保留原短 ID 和全部存档。修改署名或仓库不改 ID。由短 ID 升级到 v2 属于改名，默认新建数据命名空间，不按后缀猜测旧 ID。若需保留数据，停服备份并显式迁移配置目录、启用列表、plugin_kv 和 plugin_resource_revisions，目标冲突时中止。首批不自动迁移。

### 包与客户端描述

- client 可省略，存在时对应 client.js，style 为真时提供 style.css。load 取 interaction 或 map。server 为真时提供 server.js。至少有一端，代码每端各一个自包含 ESM 默认导出，沿用现有 assets/ 白名单。仅 server 为真时读取世界目录下同 ID 的 config.json。纯客户端插件不接收配置，也不能发起服务端操作。
- 开发时允许多文件、npm 依赖及任意 UI 框架。发布时打包依赖，禁止运行时模块导入、原生扩展、安装脚本和额外可执行文件。提供可追溯源码、锁文件和依赖许可清单供审查。首批不支持代码分割、动态 import、node:* 导入、Worker 或 WASM。构建工具仅在开发侧使用。静态检查能发现格式错误，不能证明包安全。
- 先用版本字段分派 manifest，再生成公开描述。v2 新增 label、load、styleUrl、styleHash，复用 clientUrl、clientHash、assetsBaseUrl。JS 和 CSS 仅从宿主生成的同源 API 路径按内容哈希加载。只公开声明的前端产物和资产，拒绝未知路径、符号链接、源码映射、服务端代码和配置下载。保留 GET /api/plugins/manifest 只返回 v1。新客户端请求 GET /api/plugins/manifest?apiVersion=2 获取混合清单，并兼容旧服务端返回的纯 v1。新增 GET /api/plugins/:id/style.css?v=<hash>，缓存策略与 client.js 一致。
- v2 interaction 由描述中的 label 注册提示，首次激活才加载 UI；map 仅在进入有匹配区域的地图时加载。相同哈希并发请求合并，卸载后忽略迟到结果。失败只影响该入口，允许用户重试。关闭窗口释放实例与样式，已导入的 ESM 模块可能留在缓存。
- 保留 validate:world 的静态模式，校验文件、预算、保留类型、重复 ID 和区域引用，不执行插件代码。插件自定义校验在启动时执行。现有 web 配置规范化仅对官方来源注入，迁移时先将 v1 兼容处理改为与来源无关，保留同源沙盒限制和 CLI 校验。CLI 与启动流程复用宿主已有的纯数据校验函数，不调用插件 prepare 来完成静态检查。旧 /api/tools 仅兼容公开网页目标，不推广为插件配置接口。

## 外部服务接入

- 完整外部网页沿用 web 链接或跨源沙盒。可信插件也可打包工具的前端组件，通过服务商已有的浏览器 SDK 直连独立服务。宿主不代发请求、不管理外部账号、不自行实现同步协议。
- 需要世界配置时，由服务端插件在 prepare 校验允许的 HTTPS 或 WSS 端点。onOpen 和 onResync 按服务端确认的 Space、地图、资源和私密区查找搭建者配置的房间映射，只在快照 data 中返回公开的 `{ endpoint, room }`。禁止传递宿主凭据、角色、密钥或私密邀请链接。映射缺失时提示未配置，禁止回退到公共房间。外部服务自行鉴权，公开房间名不能充当访问控制。
- 搭建者按实际来源配置 CSP 的 connect-src、media-src 或 frame-src 及服务端允许的浏览器来源。宿主不根据插件声明自动放宽站点策略。连接失败仅影响当前工具，signal 中止时断开 SDK、停止播放并释放音频。播放控制和进度同步仍由外部服务负责。

## 首批 API 增量

下表为拟议签名。未列出的 v1 互动与地图接口继续保留。插件作者无需重新实现鉴权、重连协议或窗口管理。

| 所属 | 新增或调整 | 语义 |
| --- | --- | --- |
| ServerPluginModule | prepare?(input) → Readonly<Record<string, unknown>> | 每次启动一次，输入为只读 config、hostOrigin、本插件的地图及区域引用。返回规范化配置，传入 create。失败指出插件及字段，日志不打印配置值 |
| ServerPluginInitContext | signal: AbortSignal | 每个 Space 的实例销毁时中止，已有 dispose 和宿主定时器继续生效 |
| PluginRequestContext | signal: AbortSignal | 当前订阅失效时中止。异步提交前仍需 assertStillValid()，玩家操作使用请求级 KV |
| ClientPluginContext、ClientPluginMapContext | signal: AbortSignal | 关闭互动、切图或断线时分别中止对应作用域，取消 fetch、监听和未完成挂载 |
| ClientPluginContext | openToolWindow({ title, onClose?, layout?: 'normal' 或 'maximized', input?: 'game' 或 'tool' }) | 复用单一 ToolWindow。工具焦点内隔离移动、聊天、快捷键，保留输入法、剪贴板与浏览器默认行为。宿主始终提供可点击的退出控件 |
| ClientPluginContext.audio | duckMusic(weight: number): () → void | 取值 0–1，表示保留的背景音乐比例，多请求取最小值。返回幂等释放函数，窗口或会话结束自动释放，保留用户音量设置 |
| ClientPluginToolWindowHandle | root: ShadowRoot、signal: AbortSignal、setMaximized(value: boolean): void | root 供工具 UI 和浮层挂载，宿主传递主题变量并装载局部 CSS。窗口关闭即中止，保留 screen、links、setTitle、close |
| ClientPluginModule | mount(body, controls, ctx) 和 mountMap(ctx) 沿用同步清理函数 | 异步工作监听 signal。关闭时先中止，再清理组件、订阅、窗口、桌台及音频。离区或撤权不能等待插件批准 |

v2 的 root 仅覆盖内容区，screen 和 links 是 root 内的宿主挂载点。第三方浮层应挂到 screen 内的专用容器，禁止默认挂到 document.body。标题栏和退出按钮留在宿主侧。焦点判断结合 composedPath() 与 root.activeElement。工具输入模式下先由工具处理 Esc，未消费时由宿主关闭，输入法组合期间跳过。工具失焦或窗口关闭时恢复宿主快捷键。v2 气泡的 body 同样在样式作用域内。Shadow DOM 用于控制样式影响，不能隔离脚本。公共布局与控件沿用[前端规范](frontend.md)。v1 DOM 行为保持兼容。

气泡和窗口各自挂载同一份样式表，按哈希复用下载。CSS 相对引用使用 `./assets/...`，以 style.css 的实际 URL 为基准，内联样式前须解析并校验路径。字体仅支持白名单中的 woff2，需自带字体时由插件通过 FontFace 注册带完整 ID 前缀的字体并在卸载时移除。测试应覆盖弹出菜单、字体、资源子路径和中文输入法。

## 服务端资源生命周期，按需求追加

首批不开放常驻后台服务。如果多个插件确实需要在发起者离开后继续向仍在场的成员发事件，可增加以下小接口。

| API | 契约 |
| --- | --- |
| ServerPluginInstance.onResourceOpen?(resource) → void 或清理函数 | 首个已授权订阅成功时创建。键由宿主从 Space、插件、地图、资源、私密区派生，并发打开只建一次 |
| resource.signal、resource.participants() | 最后一个订阅失效或房间销毁时中止，释放该资源的计时器、缓存及监听。再次打开获得新句柄 |
| resource.publish(event, payload) → 版本号或错误 | 宿主生成版本，逐次重算当前受众，检查事件体积与发送预算。失效句柄拒绝发布，不能指定收件人、其他资源或任意地图 |

此接口只服务活跃订阅，不继承发起者身份或写权限。后台发布不得执行需要玩家授权的操作。无人在场的倒计时优先存截止时间，下次打开时计算。现有 KV 键按 Space、插件、resourceId 隔离，不含地图和私密区。私密内容须使用独立资源 ID，v2 在同一 Space 同一插件内，若同一资源跨公共区和私密区或跨不同私密区复用，静态校验和启动都应拒绝。私密区以地图和区域 ID 联合识别。v1 保持兼容并告警。广播过滤不能保护共享存档。

## 资源与信任

- 启用插件意味着信任其服务端代码及所有打包依赖拥有 Node 进程权限，也意味着信任客户端代码在页面上下文运行。禁导入、哈希、接口白名单和超时都不构成沙盒。拒绝运行来源不可信的包。完整外部网页继续走跨源沙盒或外链，不转发账号凭据、角色或会话。
- 保留每请求 2 KiB、每事件 16 KiB、每连接每秒 5 次命令的现有边界。KV 继续限制为每值 16 KiB、每资源 64 键及 128 KiB、每插件每 Space 1 MiB。禁止把笔迹、文档增量、视频流拆成命令规避配额。
- v2 初始评测预算见下表，均为待压测的建议值。服务端部署配置统一设上限，manifest 无权提高。启动时打印各包体积与总量，运行时记录拒绝计数、耗时、活跃实例和队列长度，不记录正文或密钥。

| 约束 | 建议起点 | 超限处理 |
| --- | --- | --- |
| JS、CSS 与资源，按磁盘未压缩字节计 | 客户端 8 MiB、服务端 2 MiB、CSS 512 KiB、每包合计 32 MiB、全部启用的 v2 包合计 128 MiB | 预检拒绝并定位文件，资产不整包读入内存 |
| v2 所有请求，含 open、resync、mapState | 每连接每秒 10 次，最多 4 个在途，close 和宿主清理始终可用 | RATE_LIMITED，不排无限队列 |
| v2 快照及命令响应 | 每次 64 KiB | PAYLOAD_TOO_LARGE，要求按业务分页 |
| v2 宿主定时器 | 每插件每 Space 32 个，周期任务最短 100 ms | 拒绝新增，销毁时统一清理 |
| 可选资源广播 | 每插件每 Space 按接收人数累计 256 KiB/s，全服 2 MiB/s | 整次拒绝并提示重同步，禁止无界重试 |

以上只能约束经过宿主的调用。同步死循环会阻塞房间，内存泄漏可能拖垮进程。Worker 可用于日后的性能优化，无法承诺硬隔离，尤其是 [Node 24 的 Worker 内存限制](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html#new-workerfilename-options)不覆盖所有外部内存。需要独立故障域、持续计算或硬资源限额的服务由搭建者单独部署。

## 三个目标的验收边界

| 场景 | 用来验收的宿主能力 | 仍由外部服务承担 |
| --- | --- | --- |
| 多人文档 | 编辑器输入焦点、中文输入法、工具关闭与重新进入 | 文档合并、协作光标、版本及保存 |
| 无限白板 | 大包按需加载、缩放手势、尺寸变化、样式与浮层隔离 | 画布同步、素材存储及历史 |
| 一起看 | 窗口、桌台、离区停止播放、与地图音乐协调 | 播放队列与时间同步、媒体传输 |

工具服务的访问权限单独验收。离区关闭 UI 不代表外部链接失效。若要求复制插件即能离线完成多人协作，需要另行评审现有外部服务边界、库的嵌入接口、持久化与故障隔离，不能仅靠放宽消息上限实现。

## 落地顺序与验收

1. 用同一份 v2 测试包和同一份 v1 web 分别从两个根目录启用，验证配置、危险 URL 拒绝、区域校验、窗口和席位行为一致。补 v1/v2 混合清单与静态校验测试。
2. 加入预构建包和延迟加载。用包含真实 npm 依赖的测试包验证无运行时安装、首次打开只下载一次、切图中止挂载、缺失 CSS 可恢复、服务端文件不可下载。
3. 用双浏览器验证焦点、撤权、断线、反复开关及私密区切换。比较未启用、启用未打开、多人打开、全部关闭后的内存、事件循环延迟、网络流量和残留监听。以实测调整预算。
4. 先用现有 open、command、resync 和 broadcast 验证场景。只有实际出现独立广播需求，才引入资源生命周期并覆盖旧句柄、并发打开与最后一人离开的测试。

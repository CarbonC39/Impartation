# Impartation

[English](README.md) | [简体中文](README.zh-CN.md)

基于 Phaser 4、Colyseus 和 Tiled 的 2D 多人互动空间。创建角色，与他人探索地图、交流并使用内置互动，也可打开外部协作工具。账号、世界状态和地图访问由服务端管理。

## 本地运行

需要 Node.js 24 或更新版本及 npm。

```sh
cp .env.example .env
npm ci
npm run dev
```

打开 <http://localhost:5173>。注册默认开放；设置 `REGISTRATION_MODE=code` 并提供 `REGISTRATION_CODE` 可启用注册码，设置 `REGISTRATION_MODE=admin` 可关闭公开注册。生产身份配置见[账号与权限](docs/account-system.md)。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run build:plugins` | 将官方插件（`web`、`random`、`jukebox`）构建到 `plugins/dist/<id>`，并将示范插件构建到 `examples/plugins/dist/club-poll` |
| `npm run typecheck` | 构建 shared 后对各 workspace、E2E 与 `examples/plugins/tsconfig.json` 执行 strict 类型检查 |
| `npm run check:css` | 静态校验前端和插件的样式分层、令牌、选择器、渐变及 z-index 规则 |
| `npm run validate:world -- --world <目录>` | 构建 shared 与插件后，静态校验世界目录、地图、BGM、点唱机曲库、表情包与已授权插件包（不执行插件代码，未指定时不自动发现外置插件） |
| `npm run check` | 类型检查、Node 测试和生产构建 |
| `npm run test:e2e` | Chromium 浏览器测试 |
| `npm run check:all` | 执行 `check` 与 `test:e2e` |
| `npm run build` | 构建 shared、插件、后端与前端 |
| `npm start` | 启动已构建的后端 |

首次运行浏览器测试前，用 `npx playwright install chromium` 安装 Chromium。覆盖范围和环境说明见[测试文档](docs/testing.md)。

## 配置与部署

本地开发可从 `.env.example` 开始配置。部署时设置至少 32 字符的随机 `IDENTITY_SECRET`、`IDENTITY_BASE_URL` 和 `IDENTITY_TRUSTED_ORIGINS`。当前使用单后端实例和 SQLite；请持久化并备份 `data/world.sqlite`。

开服首选单一 [Docker 镜像](https://github.com/carbonc39/impartation/pkgs/container/virtualworkspace)，挂载只读世界目录和可写 `/app/data`。官方插件（`web`、`random`、`jukebox`）已随应用打包并默认全部可用，无需插件开关变量；内置计时器（`timer`）、骰子/随机工具（`random`）和点唱机（`jukebox`，放入自备音频即可）均不依赖外部服务。外置插件仍须放在 `<WORLD_DIR>/plugins/<id>/` 并用 `ENABLED_PLUGINS` 显式启用。

[托管指南](docs/hosting.md)首屏提供最短开服路径，并说明 Space、地图、破坏性变更、部署与回滚。仓库另提供 [Docker Compose 示例](compose.example.yml)。Release 压缩包附带构建产物、`plugins/dist/{web,random,jukebox}` 与可直接复制的 `examples/plugins/dist/club-poll` 示例。

地图几何与互动由 Tiled JSON 定义，见[地图制作](docs/tiled.md)、[互动说明](docs/integrations.md)、[外部工具入口配置](docs/external-tools.md)、[插件与世界扩展](docs/plugins.md)和[插件 API v2 接口参考](docs/plugin-api-v2.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [托管指南](docs/hosting.md) | 统一世界目录（`WORLD_DIR`）、Space、地图 BGM、Docker 与排查 |
| [插件与世界扩展](docs/plugins.md) | Plugin API v2 安装、构建、配置、示范插件、BGM 与自定义表情包 |
| [插件 API v2 接口参考](docs/plugin-api-v2.md) | 清单、描述、HTTP 路由、生命周期、SDK 签名、配额与待办 |
| [架构](docs/architecture.md) | 模块、状态归属和功能边界 |
| [前端维护规范（EN）](docs/frontend.md) | `@layer` 样式令牌、外部 `custom.css` 覆写、弹窗与 HUD 约定、图标规范 |
| [账号与权限](docs/account-system.md) | 注册、session、造型保存和管理员操作 |
| [地图制作](docs/tiled.md) | 制图与地图验证契约 |
| [集成说明](docs/integrations.md) | 内置互动与外部服务边界 |
| [外部工具入口配置](docs/external-tools.md) | 官方 `web` 插件 URL 与沙盒规则 |
| [测试](docs/testing.md) | 命令、覆盖范围和未覆盖项 |

# 外部工具入口配置

本文说明如何通过官方 `web` 插件（`plugins/web/`）把地图 `web` 互动的 `resourceId` 关联到外部网页。项目不安装或管理外部服务；部署与权限边界见[互动功能与外部服务](integrations.md)。

## 配置入口

在世界目录中创建 `<WORLD_DIR>/plugins/web/config.json`（无需复制插件源码；文件须位于 `WORLD_DIR` 内，仅服务端读取，不提供 HTTP 下载）。每个配置键必须对应某张 Space 地图中的 `web` 互动 `resourceId`：

```json
{
  "tools": {
    "shared-canvas": {
      "url": "https://board.example.com/boards/workspace"
    },
    "shared-document": {
      "url": "https://docs.example.com/p/workspace",
      "mode": "embed",
      "manualExternalOpen": true
    }
  }
}
```

也接受不包一层 `"tools"` 的扁平 JSON 对象。

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `url` | HTTP(S) URL | 必填 | 浏览器打开的目标地址；不能包含用户名或密码 |
| `mode` | `external` / `embed` | `external` | 链接卡片（新标签页打开），或在宿主窗口中嵌入 |
| `manualExternalOpen` | boolean | `false` | `embed` 打开后，在窗口顶栏额外显示手动新标签页链接 |
| `allowSameOrigin` | boolean | `false` | 仅为**跨源**自托管服务的 `embed` iframe 增加 `allow-same-origin` |

更改配置后重启后端，也可用 `npm run validate:world -- --world <WORLD_DIR>` 提前静态校验配置和区域引用。启动与静态校验都会检查每个配置项至少对应一个 `web` 区域；某个资源 ID 在地图中重复使用时，所有匹配区域都必须是 `web` 类型。官方 `web` 插件随应用交付且无需启用开关；不配置外部服务或 `config.json` 时仍可正常开服。

## 打开方式与安全边界

- `external`（默认）：玩家按 `E` 或点击互动提示后，打开链接卡片展示目标域名与隐私说明，由玩家点击在新标签页打开（设置 `noopener noreferrer`）。
- `embed`：玩家触发入口后，在宿主级可拖动/可缩放的 `ToolWindow` 中创建 sandbox iframe，并在 `ToolStage` 桌台显示同区域、同私密区受众的共同查看者（由服务端权威提供并隔离私密区）。离开区域、切图、断开连接或关闭窗口时会移除 iframe 并释放桌台席位。
- 默认沙盒权限为 `allow-scripts allow-forms allow-popups`，`referrerPolicy` 为 `no-referrer`。
- `manualExternalOpen: true` 只提供额外链接，不监测 iframe 是否加载失败，也不会自动切换到新标签页。
- **禁止同源放权**：`allowSameOrigin: true` 仅允许用于与 Impartation 站点（`IDENTITY_BASE_URL` / 当前页面 origin）**不同源**的可信自托管服务；服务端校验与前端沙盒构造均会拒绝为同源 URL 启用 `allow-same-origin`。

默认优先使用 `external`。启用 `embed` 前，在实际浏览器确认目标服务允许嵌入且登录方式可用；无法嵌入的服务保持 `external`。

## 访问控制

`config.json` 仅由服务端读取；配置的目标 URL 通过 `web` 插件响应返回给位于对应区域的已登录玩家（不提供公开列表接口）。仍不要在 URL 中放置 token、密码、项目 user ID、管理员角色或私密邀请凭据。

进入 `web` 区域只决定何时显示入口，不代表用户已获外部服务授权。项目不传递账号身份、不代理工具请求，也没有 iframe `postMessage` bridge。外部服务及其反向代理负责验证用户和控制内容访问。手机上的 `localhost` 指向手机本身；Docker 内部服务名通常也不能作为浏览器可访问地址。

## 已有示例

`Caddyfile` 提供 WBO 白板和 Etherpad 的代理路由示例。单独部署所需服务后，在 `<WORLD_DIR>/plugins/web/config.json` 中配置浏览器可访问的 URL，并按部署需要设置代理访问控制。

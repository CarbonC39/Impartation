# Tiled 地图制作

本文面向地图制作者，介绍本项目读取的地图图层和交互对象。Space、地图挂载与封面部署见[托管指南](hosting.md)。需要查阅 Tiled 原生对象字段时，可参考其[对象编辑说明](https://doc.mapeditor.org/en/stable/manual/objects/)和[JSON 地图格式](https://doc.mapeditor.org/en/stable/reference/json-map-format/)；本项目只支持其中列出的地图子集。

## 地图基本要求

地图使用有限、正交网格，支持整数正方形 tile（`8×8` 至 `64×64` 像素，`tilewidth === tileheight`），保存为 Tiled JSON（`.tmj`）。角色移动速度、脚底碰撞体积、角色渲染比例和附近语音距离均按逻辑 tile 自动缩放。地图 registry 为每张地图指定 ID、文件和默认出生点，并为每个 Space 指定初始地图及可用地图。地图 ID 与文件名可以不同。

每张地图需要以下三个语义对象图层，每种恰好一个。可将它们放在 Tiled group 中。

| 图层 | 内容 |
| --- | --- |
| `spawns` | 命名 point object，供进入地图和 Portal 落点使用 |
| `collisions` | 阻挡角色通行的矩形或简单多边形 |
| `interactions` | 动作锚点和互动区域 |

示例 registry：

```json
{
  "maps": [
    { "id": "lobby", "file": "lobby.tmj", "defaultSpawn": "default" }
  ],
  "spaces": [
    {
      "id": "main",
      "name": "大厅",
      "cover": "/covers/main.png",
      "initialMap": "lobby",
      "maps": ["lobby"]
    }
  ]
}
```

出生点名称在地图内唯一，并须与 registry 中的 `defaultSpawn` 相同。出生点需要位于可通行区域。地面图块不会自动产生碰撞，墙和障碍需要在 `collisions` 图层单独绘制。

本项目的语义对象只支持未旋转的 point、矩形和简单多边形。多边形至少有三个点，不可自交；私密区域之间不可重叠。装饰和家具请绘制在瓦片层，不要用语义对象代替地图画面。

## 交互对象

交互对象放在 `interactions` 图层，使用 Tiled `class` 指定类型；旧地图保存的 `type` 也可读取。所有交互对象都需要非空名称。`action`、`attachment`、`board`、`pomodoro`、`privateAreaControl`、`Portal` 和 `web` 以名称作为地图内 ID，名称须唯一；`variantSelector`、`privateArea` 和 `wardrobe` 使用 Tiled 分配的数字对象 ID。地图中的 Tiled 对象 ID 必须保持唯一。

| 类型 | 形状 | 必填属性 | 用途 |
| --- | --- | --- | --- |
| `action` | point | string `action`，当前为 `sit` | 角色动作锚点 |
| `variantSelector` | point | string `action`（目前为 `sit`）、数值 `targetObjectId`、逗号分隔的 string `variants` | 角色坐下时选择关联图块 |
| `privateArea` | 矩形或多边形 | 无 | 定义私密房的范围 |
| `privateAreaControl` | 矩形或多边形 | 可选 object `areaObjectId` | 打开所属私密房的成员与门锁面板 |
| `wardrobe` | 矩形或多边形 | 无 | 打开角色衣柜 |
| `board` | 矩形或多边形 | 非空 string `resourceId` | 共享留言板 |
| `pomodoro` | 矩形或多边形 | 非空 string `resourceId`（可选整数 `focusMinutes`、`breakMinutes`） | 共享番茄钟计时器 |
| `Portal` | 矩形或多边形 | string `targetMap`、string `targetSpawn` | 前往同一 Space 中的另一张地图 |
| `web` | 矩形或多边形 | 非空 string `resourceId` | 打开外部网页入口（官方 `web` 插件） |
| 插件自定义类型 | 矩形或多边形 | 非空 string `resourceId`（及插件可选属性） | 绑定到已启用外置插件声明的 `zoneKinds` |
| `attachment` | 矩形或多边形 | string `mode`、string `attachmentIds` | 取用角色附件 |

留言板、番茄钟、私密房控制和插件可通过 object 属性 `visualObjectId` 引用独占的装饰图块对象。互动气泡以该图块为锚点，未设置图块时使用区域包围盒。若包围盒的宽或高超过两格，气泡锚点缩为包围盒中心的一格，实际互动范围不变。坐下后显示的家具选择气泡以 `variantSelector` 的图块目标为锚点。

### 动作锚点与家具选择

动作锚点是 `action` point，当前支持 `sit`。可选 `facing` 设为 `up`、`down`、`left` 或 `right`。按提示或点击选定具体座位时，请求会携带 `anchorId`。服务器检查角色足迹与座位格相交、座位空闲且对齐路径可通行后，将角色转向指定的 `facing` 并落座。通过动作菜单坐下时不指定座位，若朝向与最近的座位不匹配，角色会原地坐下，不会占用座位。`offsetX`、`offsetY` 可微调坐姿位置，单位为地图像素。

```json
{
  "name": "window-seat",
  "class": "action",
  "x": 176,
  "y": 224,
  "point": true,
  "properties": [
    { "name": "action", "type": "string", "value": "sit" },
    { "name": "facing", "type": "string", "value": "down" }
  ]
}
```

需要选择家具图块时，使用 `variantSelector` point，并以 `targetObjectId` 引用 `interactions` 以外对象图层中的目标矩形或 tile object。目标对象必须有数值 ID、正数宽高和唯一 ID；不要求名称。每个选项用整数属性 `variant.<选项名>` 指定 atlas tileset 中从 0 开始的图块编号；`-1` 表示隐藏目标。`variants` 中的选项名与这些属性后缀对应。多 tileset 地图还需在目标对象上添加 string 属性 `variantTileset`，值为 tileset 名称。

每个选择点必须对应自己的目标对象。家具背景可保留在瓦片层，需要切换的图块不要同时画在静态层。可参考仓库地图中的座位示例。

### 私密区域、衣柜与 Portal

私密区域初始开放；已进入的成员可邀请在线玩家并锁定或解锁入口。成员走出区域会失去成员资格，锁定后重新进入需要再次受邀；未入场的邀请在区域无人后最多保留 60 秒。区域不替代墙体和碰撞。

在房内放置 `privateAreaControl` 作为门锁和成员操作入口。可用 object 属性 `areaObjectId` 选择同一地图的 `privateArea` 对象，控制区必须与该房间重叠。省略该属性时，控制区必须恰好与一个私密房重叠。解析后的 `resourceId` 为房间的数字对象 ID（字符串形式）。

升级旧地图时，请为需要门锁或邀请功能的每个房间补上控制区，确保房内有可站立的控制位置。服务器要求操作者已实际入场，并在操作时站在该房间任一控制区内。站在控制区伸出房间的部分、站在别的房间的控制区或仅收到邀请均不满足条件。没有控制区的房间保留旧版成员校验，客户端不显示操作入口。

`wardrobe` 区域打开角色造型界面。家具应另画在普通瓦片层。

`pomodoro` 区域提供共享番茄钟，可选整数属性 `focusMinutes` 和 `breakMinutes`（范围 `1`–`180`，默认分别为 `25` 和 `5`）。若同一 Space 中有多个区域共享相同的 `resourceId`，每个模式取按 Space 地图顺序、再按 Tiled 对象顺序最先出现的值。

Portal 的 `targetMap` 必须是当前 Space 可用地图的 ID，`targetSpawn` 必须是该地图已有的出生点名称。若多个 Space 共用一张地图，该地图上的 Portal 对每个 Space 都必须有效。

### 外部工具与插件区域

`web` 区域由官方 `web` 插件处理，通过 `resourceId` 关联 `<WORLD_DIR>/plugins/web/config.json` 中的网页地址。进入区域后，用户可点击互动提示或按 `E` 打开链接卡片或严格沙盒嵌入窗口。外部服务自行管理登录和权限；地图配置不授予工具访问权。配置方式见[外部工具入口配置](external-tools.md)。

外置插件可在其 `manifest.json` 的 `zoneKinds` 中声明新的 Tiled 区域类型（不可占用核心保留类型），地图对象同样放入 `interactions` 图层并设置非空 `resourceId`。运行 `npm run validate:world -- --world <WORLD_DIR>` 可在不执行插件代码的前提下静态校验插件 manifest、TS 源码与地图引用。

### 角色附件

`attachment` 区域使用名称作为来源 ID。`mode` 和 `attachmentIds` 的组合如下：

| `mode` | 附件 ID 数量 | 行为 |
| --- | --- | --- |
| `single-unlimited` | 一个 | 可重复取用 |
| `single-unique` | 一个 | 同一地图来源同时仅一人持有 |
| `multiple-unlimited-random` | 两个或更多 | 每次随机取用一个 |

附件需使用项目已登记的 ID。需要可取走的地图图块时，推荐使用 Tiled 原生图块对象：

1. 在普通对象层（例如 `attachment-visuals`）选择“插入图块”，选中图块并直接拖动到地图上的目标位置。
2. 在 `attachment` 来源区域上新增 **object 类型**属性 `visualObjectId`，用 Tiled 的对象选择器选中刚放置的图块对象。
3. 图块对象支持未旋转、未翻转的 atlas 图块，尺寸可与地图或 tileset 匹配（不限定 16×16），并须整体位于地图边界内；位置可以不对齐网格，支持对象层和 group 的偏移。每个图块对象只归一个来源所有，不可同时作为家具选择目标。

不需要另填 GID、X 或 Y，也不要把同一图块重复绘制到静态瓦片层。Tiled 保存图块对象的位置和全局 GID，项目会处理其左下角原点与渲染坐标的转换。`crown-east`、`crown-west` 使用这种方式；移动对应图块对象即可调整显示位置。

旧地图也可继续手动配置：若唯一来源的附件被取走时还要隐藏地图图块，在来源对象上配置整数属性 `visualGid`、`visualX`、`visualY`（可选 `visualWidth`、`visualHeight`，默认取地图 tile 尺寸），并将对应图块从静态瓦片层移除。X/Y 是地图像素坐标，需对齐地图 tile 网格；`visualGid`、`visualX`、`visualY` 须同时填写。坐标指目标图块左上角，从 `(0, 0)` 开始（例：16×16 地图的第 6 列、第 4 行是 `(80, 48)`）。`visualGid` 是地图中的全局 GID：`tileset.firstgid + Tiled 图块本地 ID`，不是本地 ID；多个 tileset 各自使用自己的 `firstgid`。

## 渲染与验收

瓦片层的可选布尔属性：

| 属性 | 效果 |
| --- | --- |
| 无 | 地面层，在人物后方；普通层之间遵循 Tiled 图层顺序 |
| `ySort = true` | 按世界坐标的水平条带底边 Y 与人物脚底 Y 排序；条带内按 Tiled 图层顺序叠放 |
| `abovePlayers = true` | 始终在人物前方；此层不要同时设置 `ySort` |

`ySort` 内容按世界坐标每 1 个地图 tile 高度的水平条带绘制。图块跨越条带边界时分别裁切绘制，每个条带内保留 Tiled 图层顺序，因此偏移后的墙饰不会被另一层相邻行盖掉半截。支持正负、小数、跨 tile 的 X/Y 偏移及嵌套 group 偏移，保留图块翻转、旋转、透明度与动画。瓦片层 `x`、`y` 使用 tile 单位；group 的 `x`、`y` 及所有 `offsetx`、`offsety` 使用像素单位。X 位置不参与 Y 深度计算。

`ySort` 层还可设置数值属性 `sortOffsetY`（int 或 float，默认 `0`，单位为地图像素），主动改变排序深度：排序 Y = 世界条带底边 Y + `sortOffsetY`。正值使内容更靠前，负值使其更靠后，并会改变与其他图层及人物的遮挡关系。普通图层和分组偏移无需设置反向补偿。多行物件仍按条带与人物交错排序，不作为一个整体按底部锚点排序。

`top`、`y-sort` 等图层名称没有特殊含义。排序按以上用途分组，不保证跨组遵循 Tiled 中的图层堆叠；`spawns` 的图层位置只影响编辑器显示，不定义人物层级。人物的身体、衣服、头发和附件作为同一深度绘制，图块不会插入其部件之间。

本项目支持 atlas tileset、普通瓦片层和分组瓦片层；外置 JSON tileset（`.tsj`）可与地图一起使用。XML tileset（`.tsx`）、image collection tileset、image layer 和通用 tile object 没有对应的地图渲染路径。请使用 atlas tileset，并在目标浏览器验收地图外观和资源路径。

服务端启动时会检查地图大小与方向、必需对象图层、出生点、交互字段和几何、家具目标及 Portal 目标。配置错误会阻止启动。地图文件修改后需重启后端；重启后还应检查出生点、碰撞、互动区与传送落点。

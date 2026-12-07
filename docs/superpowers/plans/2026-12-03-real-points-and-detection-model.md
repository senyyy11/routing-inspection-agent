# 真实点位配置、分层检测能力模型与全局任务协议升级实施计划

## 目标概述

将项目中的 8 个模拟假点位（转角咖啡、仓库、连廊等）、单区域字段、单条默认路线及旧检测能力（含已废弃的 `crowd` / `smoke`），全面升级为现场真实的 **14 个点位**、**多区域归属与自动去重**、**2 条默认路线**以及**分层检测能力模型（点位级 / 全局可选 / 全程默认 / 预留未开放）**。

本次改造覆盖：点位与能力目录配置（Demo 与 Live 同步）、PostgreSQL 表结构与自动平滑迁移、MQTT `create` 协议字段升级与接口文档更新、任务草稿与路由校验（未指定任务时反问引导、全局任务全程语义）、LLM 提示词与语义检索语料、语音热词与同音纠错模块、模拟器、前端确认卡片/定时任务表单，以及全量单元测试与集成测试。

---

## 已确认的核心设计方案

> [!NOTE]
> 以下 4 项设计已根据你的评审意见定稿：

### 1. 点位 `2-3` 的命名与卡片展示
- 将 `2-3` 标准名称定为 **`篮球场过道`**，编号保留 `2-3`，描述为 `篮球场与喷泉连接过道`，别名配置为 `["过道", "篮球场过道", "喷泉过道", "2-3", "2-3号点"]`。
- **前端卡片展示规范**：确认卡片（`RouteStops`）及定时任务路线列表**只显示点位文字名称，不显示编号**（如 `咖啡厅 → 篮球场过道`，不再显示 `（2-3）`）。

### 2. 两条默认路线的命名与选择交互
- 标准名称统一使用 **`默认路线1`** 与 **`默认路线2`**，彻底避免与区域名冲突：
  - `default_1`：`默认路线1`，别名 `["路线1", "1号路线", "一号路线", "105号楼路线"]`
  - `default_2`：`默认路线2`，别名 `["路线2", "2号路线", "二号路线"]`（不设“106号楼路线”别名）
- 当用户仅说“走默认路线”或点击页面“默认路线”快捷按钮（未指明 1 或 2）时，系统不盲猜，直接回复并弹出两个快捷按钮让用户选择：
  - `默认路线1（105号楼 6个点）`
  - `默认路线2（106号楼北侧 + 105号楼北侧 6个点）`

### 3. 火情能力（`fire`）在配置中的保留方式
- 彻底移除 `crowd`（人员聚集）与 `smoke`（烟雾）。
- 在检测能力元配置中保留 `fire`（标记为 `scope: 'always_on'`），但**不下发到 MQTT 报文**（不进 `points[].detections`，也不进 `global_detections`）：
  - 用户说“去东门查一下火情” → 正常按东门路线出确认卡片并提示「火情检测为机器狗全程默认开启项，无需单独下发，本次巡检将自动执行」。
  - 用户说“这次不要查火情” → 明确告知「火情检测为机器狗默认必开项，所有巡检任务都会执行，无法关闭」。
  - 能力查询与语音 ASR 热词均可准确识别“火情”。

### 4. MQTT 新增字段名、全局任务编码与“单点指定全局任务”交互
- **协议字段（不单独为车辆违停建字段，所有全局任务共用 `global_detections` 数组）**：
  - `create` 顶层新增 **`global_detections: string[]`**（开启落叶传 `["leaves"]`，不开启传 `[]`；不含默认 `fire`）。
  - 车辆违停与落叶共用同一个 `global_detections` 字段与完全一致的处理逻辑，其能力编码定为 **`illegal_parking`**（当前在配置中标记 `scope: 'global', enabled: false`；未来机器狗支持后只需改为 `enabled: true`，就会直接以 `global_detections: ["illegal_parking"]` 或 `["leaves", "illegal_parking"]` 下发，无需改协议或业务代码）。
  - `create` 中 `points[]` 每项格式为 **`{ pointId: string, detections: string[], lat?: number, lng?: number }`**（无点位级检测时传 `detections: []`；无坐标时不传 `lat`/`lng`，数据库与类型定义保留可选经纬度字段）。
- **单点指定全局任务（如“去咖啡厅查落叶”）交互**：
  - 保留用户指定的路线（咖啡厅），自动开启 `global_detections: ["leaves"]`（点位 `detections: []`），并在回复和确认卡片上醒目提示：**「落叶检测为全局任务，不支持仅在单个点位执行；本次任务全程沿途都会进行落叶检测。」**，由用户核对确认。

---

## 核心架构与数据流设计

```mermaid
flowchart TD
    U["用户文字 / 语音输入"] --> V["语音热词与同音纠错 (voice-terminology)"]
    V --> S["语义召回 (matcher + intent-seeds)"]
    S --> L["LLM 规划器 (route / query / loop prompts)"]
    L --> D["任务草稿槽位校验 (task-draft + workflow)"]
    D --> C1{"route 槽位是否已填?"}
    C1 -- 否 --> Q1["反问路线 (提供默认路线1/2、区域、点位选项)"]
    C1 -- 是 --> C2{"task_detections 槽位是否已明确?"}
    C2 -- 否 --> Q2["反问要执行的检测任务 (按路线能力动态生成选项)"]
    C2 -- 是 --> V2["能力校验: 过滤未开放项 / 校验点位级开关窗 / 升级全局落叶 / 说明默认火情"]
    V2 --> Card["生成确认卡片 (展示路线、点位级检测、全局任务、默认火情提示)"]
    Card --> M["MQTT create 下发: points[{pointId, detections}] + global_detections[]"]
```

---

## 详细改造方案（按模块分组）

---

### 模块 1：真实点位、多区域、多默认路线与分层检测目录配置

#### [MODIFY] [catalog.js](file:///e:/tjgd-agent/agent/backend/catalog.js)
1. **定义分层检测能力目录 `detectionCatalog`**（同时保留 `detections` 兼容映射 `{ window: '开关窗', leaves: '落叶', fire: '火情' }` 仅包含当前启用项，另提供完整定义供校验/拦截）：
   ```js
   export const detectionCatalog = Object.freeze({
     window: { code: 'window', name: '开关窗', scope: 'point', enabled: true, defaultOn: false },
     leaves: { code: 'leaves', name: '落叶', scope: 'global', enabled: true, defaultOn: false },
     fire: { code: 'fire', name: '火情', scope: 'always_on', enabled: true, defaultOn: true },
     illegal_parking: { code: 'illegal_parking', name: '车辆违停', scope: 'global', enabled: false, defaultOn: false }
   });
   ```
2. **定义 14 个真实点位 `pointSeeds`**（`coords` 默认为 `null`，`available_on` 默认为 `[]` 表示对全部已配置设备可用）：
   | `point_id` | `name` | `regions` | `capabilities`（点位级） | 常用别名 |
   | --- | --- | --- | --- | --- |
   | `1-1` | `105号楼南侧西` | `['105号楼']` | `['window']` | `['1-1', '1-1号点', '105南侧西', '105号楼南西', '105号楼西南面', '105号楼西南角', '105西南面']` |
   | `2-1` | `105号楼南侧中` | `['105号楼']` | `['window']` | `['2-1', '2-1号点', '105南侧中', '105号楼南中', '105号楼正南面', '105号楼南面中间', '105正南面']` |
   | `3-1` | `105号楼南侧东` | `['105号楼']` | `['window']` | `['3-1', '3-1号点', '105南侧东', '105号楼南东', '105号楼东南面', '105号楼东南角', '105东南面']` |
   | `4-1` | `105号楼北侧东` | `['105号楼']` | `['window']` | `['4-1', '4-1号点', '105北侧东', '105号楼北东', '105号楼东北面', '105号楼东北角', '105东北面']` |
   | `5-1` | `105号楼北侧中` | `['105号楼']` | `['window']` | `['5-1', '5-1号点', '105北侧中', '105号楼北中', '105号楼正北面', '105号楼北面中间', '105正北面']` |
   | `6-1` | `105号楼北侧西` | `['105号楼']` | `['window']` | `['6-1', '6-1号点', '105北侧西', '105号楼北西', '105号楼西北面', '105号楼西北角', '105西北面']` |
   | `1-2` | `106号楼北侧西` | `['106号楼']` | `['window']` | `['1-2', '1-2号点', '106北侧西', '106号楼北西', '106号楼西北面', '106号楼西北角', '106西北面']` |
   | `2-2` | `106号楼北侧中` | `['106号楼']` | `['window']` | `['2-2', '2-2号点', '106北侧中', '106号楼北中', '106号楼正北面', '106号楼北面中间', '106正北面']` |
   | `3-2` | `106号楼北侧东` | `['106号楼']` | `['window']` | `['3-2', '3-2号点', '106北侧东', '106号楼北东', '106号楼东北面', '106号楼东北角', '106东北面']` |
   | `1-3` | `咖啡厅` | `['咖啡厅', '篮球场']` | `[]` | `['1-3', '1-3号点', '咖啡店', '咖啡馆']` |
   | `2-3` | `篮球场过道` | `['喷泉', '篮球场']` | `[]` | `['2-3', '2-3号点', '过道', '喷泉过道', '篮球场喷泉过道']` |
   | `3-3` | `国旗杆` | `['喷泉']` | `[]` | `['3-3', '3-3号点', '旗杆']` |
   | `4-3` | `东门` | `['东门']` | `[]` | `['4-3', '4-3号点']` |
   | `5-3` | `北门` | `['北门']` | `[]` | `['5-3', '5-3号点']` |
3. **定义 2 条默认路线 `defaultRoutes`**：
   ```js
   export const defaultRoutes = [
     { id: 'default_1', name: '默认路线1', aliases: ['路线1', '1号路线', '一号路线', '105号楼路线'], points: ['1-1', '2-1', '3-1', '4-1', '5-1', '6-1'] },
     { id: 'default_2', name: '默认路线2', aliases: ['路线2', '2号路线', '二号路线'], points: ['1-2', '2-2', '3-2', '4-1', '5-1', '6-1'] }
   ];
   ```
   - 同时保留 `defaultRoute`（向后兼容旧只读调用方，指向 `defaultRoutes[0].points`）。
4. **`catalogPoint(point)` 辅助函数**：
   - 规范化 `regions`（确保非空字符串数组）、`region`/`area`（展示用 `regions.join('、')`）、`capabilities`（点位级能力数组，从 `capabilities` 或旧 `detection` 归一化）、可选 `lat`/`lng`（仅当 `coords` 含有效数值时映射）。
5. **Demo 与 Live 同步**：
   - `runtimeCatalog(env)` 不再清空 `points` 与 `defaultRoutes`，改为继承真实 `pointSeeds`、`defaultRoutes`、`detectionCatalog`，仅替换 `devices` 并标记 `environment: 'live'`。

#### [MODIFY] [server.js](file:///e:/tjgd-agent/agent/server.js)
- Line 29–31：`live` 模式不再把 `points: [], defaultRoute: []` 置空，改用 `runtimeCatalog` 同等的真实点位、默认路线与检测能力配置。

#### [MODIFY] [point-store.js](file:///e:/tjgd-agent/agent/backend/store/point-store.js)
1. **表结构平滑升级（不新增额外表，直接在 `inspection_points` 上扩展，Demo 与 Live 均执行）**：
   - `inspection_points` 表新增列：
     - `regions text[] NOT NULL DEFAULT '{}'`
     - `capabilities text[] NOT NULL DEFAULT '{}'`
   - 放宽约束：`coords jsonb` 允许 `NULL`；`detection text` 允许默认 `''`（兼容旧列）。
   - **默认路线不新建数据库表**：两条默认路线（`default_1` / `default_2`）直接定义在 `catalog.js` 配置中（因为 `4-1`、`5-1`、`6-1` 同时属于两条默认路线，原来的单列 `default_route_order` 无法表达多条重叠路线，而直接放配置文件既零侵入又最简洁）。
2. **数据迁移与同步策略**：
   - 检测是否存在旧假点位（`p1`～`p8` 且无新点位 `1-1`）：自动清除旧假点位 `p1`～`p8`，写入 14 个真实点位。
   - 若点位表为空（例如 live 新库）或新点位尚未入库：幂等插入 14 个真实点位（`ON CONFLICT (point_id) DO NOTHING`）。
   - 对于已存在但尚未填充 `regions`/`capabilities` 的记录，自动从 `region`/`detection` 回填，保证升级无损。
3. **`readPointCatalog(db, baseCatalog)`**：
   - 读取 `inspection_points` 后，直接基于 `baseCatalog.defaultRoutes` 过滤出存在于库中的有效点位，返回 `{ ...baseCatalog, points, defaultRoutes, defaultRoute }`。

---

### 模块 2：多区域解析、路线选择器与去重逻辑

#### [MODIFY] [location-resolver.js](file:///e:/tjgd-agent/agent/agent/semantic/location-resolver.js)
1. 新增辅助函数 `regionsOf(point)`（统一返回 `string[]`）和 `capabilitiesOf(point)`（统一返回点位级能力 `string[]`）。
2. **`availablePoints(points, { deviceId, region })`**：
   - 区域过滤改为 `regionsOf(point).includes(region)`。
   - 设备过滤改为 `!deviceId || !point.available_on?.length || point.available_on.includes(deviceId)`（空数组表示全设备可用）。
3. **`resolveLocation`**：
   - `scope_area` 过滤使用 `regionsOf(point).includes(scope_area)`，避免多区域点位（`1-3`、`2-3`）被漏掉。
   - 数字标准化兼容 `1-1`、`1-1号点`、`105号楼`、`106号楼`（确保 `digitsOf` 精准区分 `1-1` 与 `2-1`、`105` 与 `106`，不会误匹配）。
4. **`changedLocation(commandPoints, catalogPoints, deviceId)`**：
   - 适配新的 `detections: string[]`（点位中请求的每个点位级检测必须在 `capabilitiesOf(point)` 中存在）以及可选 `lat`/`lng` 比较（仅当双方任一存在坐标时比对坐标变化）。

#### [MODIFY] [route-selector.js](file:///e:/tjgd-agent/agent/agent/route/route-selector.js)
1. **多区域过滤与校验**：
   - `validateFilters` 的可选区域集合从 `catalog.points.flatMap(regionsOf)` 提取去重。
   - `filterPoints` 改为判断 `filters.area` 与 `regionsOf(point)` 是否有交集；`filters.detection` 匹配点位能力（点位级查 `capabilitiesOf(point)`，全局启用的如 `leaves`/`fire` 全点位可用，未开放的 `illegal_parking` 返回明确提示）。
   - 多区域合并（例如“篮球场和喷泉” → `1-3, 2-3` + `2-3, 3-3`）经由 `seen` Set 自动保序去重为 `1-3 → 2-3 → 3-3`。
2. **多条默认路线支持**：
   - `selector` 在 `mode === 'default_route'` 时支持可选 `route_id` / `route_name`（匹配 `catalog.defaultRoutes` 的 `id`、`name`、`aliases`）。
   - 若 `catalog.defaultRoutes.length > 1` 且 `selector` 未指定 `route_id`/`route_name`：返回类型化错误 `DEFAULT_ROUTE_AMBIGUOUS`，携带所有可选默认路线供前端/对话引导用户二选一。
3. **可选经纬度与点位级 `detections` 结构**：
   - `expandRoute` 中：仅当 `point.lat != null || point.lng != null` 时校验经纬度范围；无坐标不再报错。
   - `expandRoute` 产出的点位基础对象改为：`{ pointId: entry.id, ...(hasCoords && { lat: point.lat, lng: point.lng }), capabilities: capabilitiesOf(point) }`，再由 `prepareInspection` 根据本次任务确认的检测意图填充最终下发的 `detections: string[]`。
4. **`pointLabel`**：
   - 不再错误掩码真实编号（`1-1`～`5-3`），保持仅掩码旧内部占位符。

---

### 模块 3：分层检测任务槽位、反问引导与协议下发

#### [MODIFY] [inspection-skill.js](file:///e:/tjgd-agent/agent/agent/inspection-skill.js)
- 在 `required_slots` 中新增任务检测槽位 **`task_detections`**（或 `detections`）：
  ```js
  required_slots: ['target_device', 'skill', 'route', 'task_detections', 'execute_at', 'priority']
  ```
- 槽位值语义（结构化存储，区别于“未填写”）：
  - `state: 'empty'`：用户未说明要做什么检测任务 → **触发反问引导**。
  - `state: 'filled'`：`value = { point_detections: string[], global_detections: string[], mode: 'explicit' | 'routine_only', per_point?: Record<string, string[]>, fire_mentioned?: boolean }`
    - 例 1：仅查开关窗 → `{ point_detections: ['window'], global_detections: [], mode: 'explicit' }`
    - 例 2：仅查落叶 → `{ point_detections: [], global_detections: ['leaves'], mode: 'explicit' }`
    - 例 3：开关窗 + 落叶 → `{ point_detections: ['window'], global_detections: ['leaves'], mode: 'explicit' }`
    - 例 4：常规巡检 / 明确查火情 → `{ point_detections: [], global_detections: [], mode: 'routine_only', fire_mentioned: true }`

#### [MODIFY] [output-validator.js](file:///e:/tjgd-agent/agent/llm/output-validator.js)
1. `validRoute`：在 `default_route` selector 上允许可选字段 `route_id` / `route_name`（`safeText`）。
2. `validateOutput`：
   - 允许 `create` / `create_schedule` / `update_schedule` 接收新字段：
     - `detections`（字符串数组，如 `["window", "leaves"]` 或 `["routine"]`，兼容旧单值 `detection` 字符串）
     - `global_detections`（字符串数组，可选）
     - `disable_fire`（布尔值，可选，用于识别用户说“不要查火情”并由业务层明确提示无法关闭）
   - `slotFields` 新增 `task_detections: ['detections', 'detection', 'global_detections']`，支持修改检测任务槽位（如“改一下检测项”）。

#### [MODIFY] [task-draft.js](file:///e:/tjgd-agent/agent/agent/draft/task-draft.js) & [workflow.js](file:///e:/tjgd-agent/agent/agent/draft/workflow.js)
1. **解析与校验分层检测能力（集中封装统一解析函数 `resolveTaskDetections`）**：
   - **未开放能力拦截**：若请求包含 `illegal_parking`（车辆违停）或未知检测项 → 返回 `UNSUPPORTED_DETECTION` 错误，友好告知“车辆违停检测当前机器狗暂不支持，待设备侧开放后即可使用”。
   - **尝试关闭火情拦截**：若 `disable_fire === true` → 提示“火情检测是机器狗默认全程开启项，无法关闭”。
   - **点位级能力（`window`）校验**：
     - 检查目标路线中各点位是否支持 `window`（`capabilities.includes('window')`）。
     - 若部分或全部点位不支持（如咖啡厅、东门等）：返回 `POINT_DETECTION` 错配提示与快捷修正按钮（例如「改去支持开关窗的点位（105/106号楼）」或「仅在支持点位查窗/改为落叶或常规巡检」）。
     - 校验通过的对应点位下发 `detections: ["window"]`，不查窗的点位下发 `detections: []`。
   - **全局能力（`leaves`）处理**：
     - 无论用户是在顶层还是在某个点位上提到落叶检测，均归入 `global_detections: ["leaves"]`，**绝不放入**任何单个点位的 `points[i].detections` 中。
     - 当用户表述把落叶限定在单个点位/部分点位时（例如“在咖啡厅查落叶”或“1-1 查落叶，2-1 查窗户”），在确认卡片的 `notices` 与回复文案中添加明确提示：`GLOBAL_DETECTION_SCOPE` — 「落叶检测属于任务全程检测，不支持只在单个点位执行；本次巡检全程沿途都会执行落叶检测。」
   - **默认能力（`fire`）处理**：
     - 用户说“查火情” → 视为已明确任务（`mode: 'routine_only'`），不再反问；下发 `points[].detections = []`、`global_detections = []`；卡片附带 `FIRE_ALWAYS_ON` 提示「火情检测为机器狗默认全程开启项，本次巡检将自动执行」。
2. **未指定检测任务时的反问引导（`draftPrompt`）**：
   - 当 `route` 已填而 `task_detections` 缺失时，根据已展开路线的点位能力动态生成反问和快捷选项：
     - 路线含支持开关窗的点位 → 提供：`开关窗检测`、`落叶检测（全程）`、`开关窗 + 落叶检测`、`仅常规巡检（仅默认火情）`。
     - 路线不含支持开关窗的点位 → 提供：`落叶检测（全程）`、`仅常规巡检（仅默认火情）`。
   - 当 `route` 触发 `DEFAULT_ROUTE_AMBIGUOUS` 时，弹出 `默认路线1`、`默认路线2` 两个快捷选项。
3. **最终 `command` 报文构造（`prepareInspection`）**：
   ```js
   command = {
     points: locations.map(loc => ({
       pointId: loc.point_id,
       ...(loc.hasCoords && { lat: loc.lat, lng: loc.lng }),
       detections: loc.assignedDetections // e.g. ['window'] or []
     })),
     global_detections: globalDetections, // e.g. ['leaves'] or []
     startAt: start.toISOString(),
     count: draft.count ?? 1,
     priority: priority.priority
   };
   ```

#### [MODIFY] [turn-input.js](file:///e:/tjgd-agent/agent/harness/turn-input.js)
- 允许 `draft_slot` 的 `slot` 包含 `'task_detections'`。
- 允许 `default_route` action 可选携带 `route_id`；未携带时走默认路线选择澄清。

#### [MODIFY] [task-tools.js](file:///e:/tjgd-agent/agent/harness/task-tools.js) & [schedule-worker.js](file:///e:/tjgd-agent/agent/backend/schedule/schedule-worker.js) & [schedules.js](file:///e:/tjgd-agent/agent/backend/schedule/schedules.js)
- `submit` 与定时任务下发透传 `command` 中的 `points`（含 `pointId`、`detections: []`、可选 `lat`/`lng`）与 `global_detections`。
- `schedules.js` 中 `propose` 支持 `detections` / `global_detections` 参数，并在 `details` 中透传全局任务与每站检测项用于卡片展示。

#### [MODIFY] [simulator.js](file:///e:/tjgd-agent/agent/simulator.js)
- 兼容 `points[].detections` 数组及 `global_detections` 字段，模拟执行完成结果文本包含点位检测项与全程落叶/默认火情摘要。

---

### 模块 4：只读查询、LLM 提示词、语义检索与语音模块

#### [MODIFY] [query-readers.js](file:///e:/tjgd-agent/agent/agent/query/query-readers.js) & [readonly-query.js](file:///e:/tjgd-agent/agent/agent/query/readonly-query.js) & [builtin.js](file:///e:/tjgd-agent/agent/agent/tools/builtin.js)
1. **点位查询 (`point.list` / `point.detail` / `list_points`)**：
   - 展示多区域（如 `咖啡厅、篮球场`）与该点位支持的点位级能力（`开关窗` 或 `仅支持全局检测`），并补充说明全局可选能力（`落叶`）与全程默认开启能力（`火情`），不暴露未开放的 `车辆违停` 为可选能力。
2. **默认路线查询 (`route_config`)**：
   - 支持展示 2 条默认路线（默认路线1、默认路线2 各自的点位顺序与数量）。
3. **任务与草稿查询**：
   - 展示每站 `detections` 与任务级 `global_detections`。
4. **`safeQueryText`**：
   - 避免把合法点位编号（如 `1-1`～`5-3`）误替换为 `该对象`。

#### [MODIFY] [route.js](file:///e:/tjgd-agent/agent/llm/prompts/route.js) & [query.js](file:///e:/tjgd-agent/agent/llm/prompts/query.js) & [chat-client.js](file:///e:/tjgd-agent/agent/llm/chat-client.js)
1. 更新 `routeCorePrompt`：
   - 说明当前有 2 条默认路线（`默认路线1` / `默认路线2`，`default_route` 可带 `route_id` / `route_name`；用户未指明哪条时不猜）。
   - 说明检测任务字段 `detections`（数组，可选 `window`/`leaves`/`fire`/`illegal_parking`/`routine`）与 `disable_fire`，强调**用户未说明具体检测任务时省略 `detections`，由系统反问引导确认，不要自行默认**。
   - 更新所有示例为真实点位与区域（`105号楼`、`106号楼`、`咖啡厅`、`篮球场`、`喷泉`、`国旗杆`、`东门`、`北门`）。
2. 更新 `chat-client.js` 传给模型的 `modelCatalog`：
   - 传入 `detectionCatalog`（标明 `scope`、`enabled`、`defaultOn`）、`defaultRoutes`（名称与别名）和 `regions`（多区域去重列表）。

#### [MODIFY] [intent-seeds.js](file:///e:/tjgd-agent/agent/agent/semantic/intent-seeds.js) & [matcher.js](file:///e:/tjgd-agent/agent/agent/semantic/matcher.js)
1. 全面更新 `intentSeeds`、`detectionSeeds`、`routeGroupSeeds`：
   - 移除 `crowd`、`smoke`、`parking`（车位占用），替换为 `window`、`leaves`、`fire`、`illegal_parking`（车辆违停，标记 `supported: false`）。
   - 路线组种子替换为：`默认路线1`、`默认路线2`、`105号楼`、`106号楼`、`咖啡厅`、`篮球场`、`喷泉`、`东门`、`北门`。
   - 口语样例全部切换为真实点位（105号楼南侧西、106号楼北侧东、国旗杆、咖啡厅、篮球场、喷泉、东门、北门）。
2. `buildPointDocs` & `matcher.js`：
   - 适配多区域 `regions` 数组（过滤、`inScope` 判断及 `anchorTerms` 均支持多区域）和 `capabilities` 数组。

#### [MODIFY] [voice-terminology.js](file:///e:/tjgd-agent/agent/agent/semantic/voice-terminology.js)
1. **热词表 (`buildVoiceHotwordPrompt`)**：
   - 从 `catalog.points` 提取所有 14 个真实点位名、编号（`1-1`～`5-3`）和别名。
   - 从 `point.regions` 展开去重提取全部 7 个区域名（`105号楼`、`106号楼`、`咖啡厅`、`篮球场`、`喷泉`、`东门`、`北门`）。
   - 从 `catalog.defaultRoutes` 提取 `默认路线1`、`默认路线2` 及别名。
   - 从 `detectionCatalog` 提取检测术语（`开关窗`、`落叶`、`火情`、`车辆违停`、`开关窗检测`、`落叶检测`、`火情检测`、`车辆违停检测`），确保语音识别能准确转写（包括用户提到暂不支持的“车辆违停”也能被准确识别后再给出明确提示）。
2. **同音纠错 (`buildHomophoneIndex` & `correctVoiceTranscript`)**：
   - 修复数字+汉字词条（如 `105号楼`、`105号楼南侧西`、`106号楼北侧东`）在 `pinyin-pro` 中按多字符数字合并导致 `py.length !== codePoints.length` 被跳过的边界问题（对连续数字逐字符对齐或按 token 对齐），确保带楼栋号的真实点位名和 `国旗杆`、`篮球场`、`咖啡厅`、`默认路线一/二`、`车辆违停` 都能正确参与同音纠错。

---

### 模块 5：前端 UI 与协议文档同步

#### [MODIFY] [chat.jsx](file:///e:/tjgd-agent/agent/ui/chat.jsx)
- 区域选择器 `areas` 从 `catalog.points.flatMap(p => p.regions ?? [p.region ?? p.area])` 去重提取，正确列出全部 7 个区域。

#### [MODIFY] [route-stops.jsx](file:///e:/tjgd-agent/agent/ui/route-stops.jsx) & [proposal-card.jsx](file:///e:/tjgd-agent/agent/ui/proposal-card.jsx) & [schedule-panel.jsx](file:///e:/tjgd-agent/agent/ui/schedule-panel.jsx)
1. `RouteStops`：
   - 每站**仅显示点位文字名称**（移除原有 `（{point.number}）` 编号展示），以及本次该站执行的点位级检测（如 `开关窗`；无点位级检测时不显示错配标签）。
2. `ProposalCard` & `ScheduleSummary`：
   - 新增 **全局任务** 展示行：如 `落叶检测（全程） · 火情检测（默认全程开启）`（未选落叶时展示 `火情检测（默认全程开启）`）。
3. `ScheduleForm`：
   - 适配点位多能力显示（仅展示文字名称，如 `105号楼南侧西 · 支持开关窗` / `咖啡厅`），新增「点位开关窗检测」与「全局落叶检测（全程）」勾选控件，提交时一并传入 `params`。

#### [MODIFY] [device-interface-confirmation.md](file:///e:/tjgd-agent/docs/device-interface-confirmation.md)
- 升级接口文档至 **v1.3**，同步：
  - `create` 新增 `global_detections` 字段与 `points[].detections` 数组规范、`lat`/`lng` 改为可选；
  - 更新检测能力编码表（`window` / `leaves` / `fire` / 预留 `illegal_parking`）；
  - 更新第 7 节现场 14 个点位清单与 2 条默认路线。

---

### 模块 6：测试更新与新增用例

需要同步更新现有引用旧假点位/旧检测项的测试文件，并新增覆盖所有新规则的自动化测试：
- 更新测试夹具与断言：`voice-terminology.test.js`、`route-selector.test.js`、`location-resolver.test.js`、`route-editor.test.js`、`draft-slots.test.js`、`readonly-query.test.js`、`semantic-engine.test.js`、`semantic-eval.test.js`、`schedules.test.js`、`integration.test.js`、`harness.test.js`、`agent-loop.test.js`、`memory-core.test.js`、`memory-integration.test.js`、`pending-change.test.js`、`protocol-adapter.test.js`、`gateway-runtime.test.js`、`cot-streaming.test.js` 等。
- 新增核心场景测试：
  1. 多区域展开与去重（「篮球场和喷泉」→ `1-3 → 2-3 → 3-3`，无重复 `2-3`）。
  2. 多条默认路线（指定 `默认路线1` / `默认路线2` 直接展开；仅说“默认路线”触发二选一澄清）。
  3. 仅说巡检路线未说检测任务 → 反问引导确认任务（且选项根据路线是否支持开关窗动态变化）。
  4. 开关窗能力校验（105/106 号楼通过并下发 `detections: ["window"]`；咖啡厅/东门等拦截报错）。
  5. 全局落叶检测（下发 `global_detections: ["leaves"]` 且每站 `detections: []`；单点要求查落叶时升级为全局并附带明确提示）。
  6. 默认火情检测（不下发至 `global_detections` 或 `points[].detections`；说“查火情”直接出卡并说明默认开启；说“不查火情”提示无法关闭）。
  7. 车辆违停预留配置（不出现在可选项中；用户提及时拦截并提示暂不支持）。
  8. 经纬度可选（无 `lat`/`lng` 可正常展开、下发、定时任务重检不误报）。
  9. 语音热词与同音纠错（105/106 号楼、国旗杆、篮球场、咖啡厅、默认路线1/2、开关窗、落叶、火情、车辆违停）。
  10. 数据库迁移（旧假点位 `p1`～`p8` 平滑替换为 14 个真实点位 + Live 模式同步加载真实点位）。

---

## 验证计划

### 自动化测试
在 `e:\tjgd-agent\agent` 目录下执行全量测试套件：
```powershell
npm test
```
确认全部测试文件（含新增专项用例）100% 通过。

### 人工端到端验证（Demo 模式）
1. 启动本地 Demo 服务，打开前端页面，验证区域下拉框展示全部 7 个真实区域。
2. 测试对话链路：
   - “走默认路线” → 弹出「默认路线1 / 默认路线2」选项。
   - 选「默认路线1」→ 系统反问要执行的检测任务（含开关窗/落叶/组合/仅常规）。
   - “去篮球场和喷泉查落叶” → 路线自动去重为 `咖啡厅 → 篮球场过道 → 国旗杆`（卡片仅显示文字名称，不显示编号），确认卡片展示全局落叶检测 + 默认火情提示 + 全程生效提醒，下发报文符合 `points: [{pointId, detections:[]}]` + `global_detections: ["leaves"]`。
   - “去咖啡厅查开关窗” → 正确拦截并提示咖啡厅不支持开关窗。
   - “帮我查一下车辆违停” → 正确提示暂不支持。
   - “去东门巡检，不要查火情” → 明确提示火情默认开启无法关闭。
   - 语音输入测试（如已配 ASR）：说“去一百零五号楼南侧西查开关窗” / “去国旗杆查落叶”，验证转写与同音纠错准确。

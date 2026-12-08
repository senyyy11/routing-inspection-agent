# 巡检对话智能体 — 机器狗侧 MQTT 接口文档（v1.3）

- **文档版本**：v1.3
- **更新日期**：2026-12-03
- **适用对象**：机器狗 Ubuntu 网关 / 机载控制侧研发与联调工程师
- **通信协议**：MQTT 5.0 over TLS（UTF-8 JSON）
- **与 v1.2 的主要差异**：
  1. `create` 顶层新增 **`global_detections: string[]`**（全局任务检测数组，如 `["leaves"]` 或 `[]`；未来开放车辆违停后复用本字段传入 `"illegal_parking"`）；
  2. `create` 的 `points[]` 升级为 **`{ pointId, detections: string[], lat?, lng? }`**（点位级检测改为数组，无点位级检测时传 `[]`；`lat`/`lng` 改为可选，无坐标时不传）；
  3. 更新分层检测能力编码表：移除已废弃的 `crowd`、`smoke`；`fire` 标记为机器狗全程默认开启项（不下发）；预留未开放的 `illegal_parking`；
  4. 第 7 节更新为现场确认的 **14 个真实点位**（支持多区域归属与点位级能力）与 **2 条默认路线**（`默认路线1`、`默认路线2`）。
- **与 v1.1 的主要差异**：
  1. 全链路统一只使用 `taskId` 标识任务，**取消 `run_id`、`run_kind`、`cancel_pending` 动作与 `run-events` 主题**；
  2. 下发任务新增 `is_daily`（是否每日任务）与 `source_id`（任务来源）字段；
  3. `taskId` 由智能体平台生成并随 `create` 下发，机器狗原样使用；
  4. `status` 新增 `limit`（查询最近 N 次执行结果，默认 `1`）；
  5. `cancel` 新增 `cancel_scope` / `date`（区分“仅取消某一天这一次”与“彻底取消”）；
  6. 状态变化统一通过 `task-events` 主动上报。

---

## 1. 概述、职责边界与任务模型

本协议定义**巡检对话智能体平台**与**机器狗侧网关**之间的标准接入规范。双方通过平台部署的云端 EMQX Broker 进行异步消息通信：

```text
巡检对话智能体平台  <-- MQTT 5.0 over TLS (8883) -->  云端 EMQX Broker  <-- MQTT 5.0 over TLS (8883) -->  机器狗 Ubuntu 网关
```

**职责边界：**
- **智能体平台**：自然语言理解、多轮补参、点位名称映射、检测能力前置校验、人工二次确认、`taskId` 生成、指令下发、定时任务的下发时机控制、结果汇总与历史归档展示。
- **机器狗侧（网关及本体）**：订阅本设备指令主题、按约定格式回执与主动上报、自主导航、检测执行、本地任务排队与优先级调度，以及“每日任务”的每日自动执行。

> **需求等级说明**
> - **必选（MUST）**：一期联调与对应功能正常运行所必需；
> - **推荐（SHOULD）**：缺失时平台可降级展示，但体验或对账准确度下降；
> - **可选（MAY）**：按机器狗实际能力接入，缺失时平台如实提示“设备未提供”。

### 1.1 两类任务模型（核心约定）

平台下发给机器狗的任务按 `is_daily` 分为**两大类**。两类任务都只用 `taskId` 标识，都用同一个 `create` 动作下发。

| 类别 | `is_daily` | 典型场景 | 谁负责“重复” | 平台下发方式 | `taskId` |
| --- | --- | --- | --- | --- | --- |
| **第一类：每日任务** | `true` | “每天 08:00 巡检 A，直到我取消” | **机器狗**：保存该任务，每天到点自动执行 | 规则生效时**只下发一次**（若规则从未来某天起生效，则在生效日前一天下发一次），**不会每天提前下发** | 全生命周期**唯一且不变**，每天的执行都挂在这同一个 `taskId` 下 |
| **第二类：非每日任务** | `false` | ① 即时性任务：现在就巡检一次，或指定时间巡检一次/偶尔几次；② 非即时性任务：某段时间内的固定时间执行，例如“12 月每天晚上 8 点”“这一年每周工作日 9 点” | **平台**：机器狗只执行收到的这一次，**不下发就不执行** | ① 即时性：用户确认后立即下发；② 非即时性：平台在每次计划执行时间的**前一天**逐次下发 | **每次下发的 `taskId` 都不同**，每个 `taskId` 只对应一次执行 |

关键点：

- 机器狗**不需要理解“截止日期”“工作日规则”**。凡是带截止日期或非每天的周期规则，一律属于第二类，由平台每天下发一次、到期不再下发即自然结束。
- 机器狗**只需要实现一种“重复”能力**：对 `is_daily: true` 的任务，每天在 `execute_time` 指定的时刻（如 `"08:00"`）自动执行，直到收到彻底取消。
- 第二类任务中，平台会自行维护“这一年每次执行”的历史数据，机器狗只需按 `taskId` 回答单次任务的状态与结果即可。
- 多次巡检（`count > 1`）：机器狗**不需要**支持连续自动多遍巡检。平台会固定下发 `count: 1`，需要多次巡检时由平台分多次下发。

### 1.2 取消的两种范围

| 取消范围 | 含义 | 适用任务 | 对应 `cancel` 请求 |
| --- | --- | --- | --- |
| 仅取消“这一次” | 取消某一天的这一次执行，**明天及以后照常执行** | 第一类每日任务（需要设备配合）；第二类任务由平台控制（平台只对当天已下发的那个 `taskId` 发取消，并不再补发当天任务） | 每日任务：`cancel_scope: "once"` + `date`；第二类：普通 `cancel`（只含 `taskId`） |
| 彻底取消 | 以后都不再执行 | 第一类每日任务；第二类任务（平台对所有已提前下发、尚未执行的 `taskId` 逐个取消，并停止后续下发） | 每日任务：`cancel_scope: "all"`；第二类：普通 `cancel`（只含 `taskId`） |

---

## 2. 接入配置与传输安全

### 2.1 Broker 与认证信息

| 配置项 | 正式接入约定 |
| --- | --- |
| Broker 地址与端口 | `47.93.132.27`，TCP 端口 `8883` |
| 协议版本 | **MQTT 5.0 over TLS**（支持 TLS 1.3） |
| 服务端证书校验 | 使用平台随附的私有根证书 `tjgd-mqtt-ca.crt`；客户端须校验证书链并校验服务器证书中的 IP SAN（`47.93.132.27`） |
| 客户端认证 | 用户名 / 密码认证（无需客户端证书）。首台网关账号为 `gateway-01`，密码通过单独安全渠道交付 |
| Client ID | 首台网关固定使用 `robotdog-master`（断线重连沿用同一 ID）；其他网关须使用独立 Client ID |
| 设备 ID（`deviceId`） | 平台分配并与实体机器狗一对一绑定，仅含字母、数字、`_`、`-`。首台设备为 `dog-001` |
| 报文编码与限制 | UTF-8 JSON 对象；**所有主题一律 `retain = false`**；单条上行报文大小上限 **1 MiB**（1,048,576 字节） |

> 若网关出口受防火墙/安全组限制，请确保允许访问 `47.93.132.27:8883`（TCP 出站）。

### 2.2 Topic 与 QoS 规划（仅 3 个主题）

将下表 `{deviceId}` 替换为分配的设备 ID（如 `dog-001`）。网关账号仅拥有其名下设备的对应发布/订阅权限：

| Topic | 方向 | 网关操作 | QoS 约定 | 用途说明 |
| --- | --- | --- | --- | --- |
| `inspection/v1/{deviceId}/requests` | 平台 → 网关 | 订阅 | 网关以 **QoS 1** 订阅；平台读请求发 **QoS 1**，写请求（`create` / `cancel`）发 **QoS 0** | 状态查询、任务下发、取消、查告警/图片 |
| `inspection/v1/{deviceId}/replies` | 网关 → 平台 | 发布 | **QoS 1**，`retain = false` | 针对某条请求的同步业务回执 |
| `inspection/v1/{deviceId}/task-events` | 网关 → 平台 | 发布 | **QoS 1**，`retain = false` | 所有任务（两类）的状态变更与执行结果主动上报 |

> **说明 1：不再使用的内容。** v1.1 中的 `run-events` 主题、`cancel_pending` 动作、`run_id` / `run_kind` 字段在 v1.2 中**全部取消**，请勿订阅、发布或处理。
>
> **说明 2：为什么平台对写请求使用 QoS 0？**
> 平台关闭了客户端离线排队，避免网络闪断重连时由底层 MQTT 协议栈盲目重投 `create`/`cancel` 造成重复执行。写操作可靠性由**应用层业务回执 + 幂等键（`taskId`）+ 查询核对**保障；MQTT 的 `PUBACK` 不代表业务成功。

---

## 3. 公共报文与通用约定

### 3.1 公共信封字段

所有请求与回执均为扁平顶层 JSON 对象（**不额外包裹 `data` 层**）。

**下行请求公共字段（`requests`）：**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` | string (UUID) | 是 | 本次请求唯一标识，重试时会生成新 UUID |
| `action` | string | 是 | 操作类型：`device_status` / `create` / `status` / `cancel` / `device_alarms` / `alarms` / `images` |
| `expiresAt` | integer | 是 | **本条 MQTT 请求报文的过期时间戳（Unix 毫秒）**。用于防止网络延迟导致已超时的旧指令姗姗来迟后被误执行（通常为发出时刻 + 4 秒；**不是**任务的截止日期）。设备执行写操作前若当前时间已超过 `expiresAt`，应拒绝执行并返回 `status: "rejected"` |

**上行回执公共字段（`replies`）：**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` | string (UUID) | 是 | **原样回传**下行请求中的 `requestId`，平台按 `(deviceId, requestId)` 匹配 |
| `status` | string | 除 `device_status` 外必填 | 业务回执状态字符串（各接口具体枚举见第 4 节） |
| `reason` | string | 否 | 拒绝、失败或取消的可读说明，供前端展示与审计留痕 |

### 3.2 `taskId` 规范（MUST）

- **生成方**：由智能体平台生成，随 `create` 请求的 `taskId` 字段下发。机器狗**必须直接使用该值**作为任务标识，不得另行生成或改写。
- **格式**：`agt_` + 32 位小写十六进制字符（UUIDv4 去掉连字符），总长 36 个字符的字符串。示例：`agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718`。
- **命名空间隔离**：`agt_` 前缀固定属于智能体平台。系统平台下发的任务使用各自不同的 ID，两者不会重复。机器狗侧**不得**因前缀而特殊处理，仅需把 `taskId` 当作 1–256 字符的不透明字符串。
- **字段名**：请求与回执统一使用 `taskId`（驼峰）。平台解析回执与 `task-events` 时也兼容 `task_id`，但请优先使用 `taskId`。
- **全生命周期不变**：`create`、`status`、`cancel`、`alarms`、`images`、`device_status` 中的任务对象、`task-events` 均使用同一个 `taskId`。
- **幂等**：同一个 `taskId` 重复收到 `create`（平台因回执超时可能重发）时，**不得重复创建任务**，应返回该任务当前状态与原 `taskId`。网关重启后仍应去重。
- **第一类每日任务**：一个 `taskId` 对应一个长期存在的每日任务，其每天的执行记录都挂在这个 `taskId` 下（见 4.3、5.2）。
- **第二类任务**：一个 `taskId` 对应唯一一次执行。

### 3.3 任务来源 `source_id`（SHOULD）

- 智能体平台下发的任务固定携带 `source_id: "inspection-agent"`。
- 系统平台（或其他来源）下发的任务应使用各自不同的来源标识。
- 机器狗应保存任务的 `source_id`，并在 `device_status` 的任务对象中原样回传，用于平台区分“智能体任务 / 系统平台任务”；外部任务可省略该字段。

### 3.4 超时、时效校验与幂等要求

| 机制 | 平台侧行为 | 网关侧要求 |
| --- | --- | --- |
| **超时时间** | `device_status` 只读查询默认 **2000 ms**（超时重试 1 次，缓存 2000 ms）；下发前复查 `device_status` 与其余接口默认 **4000 ms** | 建议在 **1 秒内**返回状态回执；所有操作尽量在 `expiresAt` 之前响应 |
| **时效校验** | 每次下发均附带 `expiresAt`；对第二类“提前一天下发”的任务，`expiresAt` 不会晚于其 `startAt` | 执行写操作前校验 `Date.now() > expiresAt`；若已过期应拒绝执行并返回 `status: "rejected"` 及 `reason` |
| **`requestId` 去重** | 每次重试会换新 `requestId` | 收到相同 `requestId` 应返回缓存的原回执，不重复执行 |
| **`taskId` 持久幂等（MUST）** | 同一任务的重试复用同一 `taskId` | 同一 `taskId` 对应同一个任务，**网关重启后仍应去重** |
| **时间格式（MUST）** | 统一使用带时区的 ISO 8601 字符串（如 `2026-11-27T15:00:00+08:00` 或 UTC `...Z`） | 回传 `started_at`、`executed_at` 等时间字段须带时区偏移或 `Z`；建议网关启用 NTP 时钟同步 |
| **检测能力枚举（MUST）** | 见下表 | 与平台保持一致（如现场词表不同可由平台在适配层映射） |

**检测类型编码表（分层能力模型）：**

| 编码 | 含义 | 作用域（`scope`） | 下发方式 | 当前状态 |
| --- | --- | --- | --- | --- |
| `window` | 开关窗检测 | 点位级（`point`） | 写入对应支持点位的 `points[].detections`（如 `["window"]`）；不执行传 `[]` | 已启用（仅 105/106 号楼 9 个点位支持） |
| `leaves` | 落叶检测 | 全局可选（`global`） | 写入顶层 `global_detections`（如 `["leaves"]`），**不放入**单点 `points[].detections` | 已启用（任务全程沿途生效） |
| `fire` | 火情检测 | 全程默认（`always_on`） | **不下发**（不进 `points[].detections`，也不进 `global_detections`），机器狗默认全程开启且不可关闭 | 已启用（默认必开） |
| `illegal_parking` | 车辆违停检测 | 全局可选（`global`） | 后续设备侧开放后，与 `leaves` 共用顶层 `global_detections`（如 `["illegal_parking"]` 或 `["leaves", "illegal_parking"]`） | 预留未开放（`enabled: false`） |

> 原 v1.2 中的 `crowd`（人员聚集）与 `smoke`（烟雾）已废弃移除。

---

## 4. 同步请求-回执接口详述

### 4.1 `device_status` — 查询设备状态与任务快照（MUST · 首项验收）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（QoS 1） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **用途**：实时读取设备状态、电量、当前执行中任务及待执行队列。平台用于对话状态查询与下发前冲突判断。

**请求报文：**
```json
{
  "requestId": "d773c17b-b028-448c-8bf4-fbdecacaba64",
  "action": "device_status",
  "expiresAt": 1893456002000
}
```

**回执顶层字段（推荐标准 `snake_case`，平台同时兼容 `camelCase` 别名）：**

| 字段（兼容别名） | 类型 / 枚举 | 等级 | 说明与三态约定 |
| --- | --- | --- | --- |
| `requestId` | string | MUST | 原样回传请求 ID |
| `state` (`deviceState`) | `"idle"` \| `"busy"` \| `"returning"` \| `"charging"` | MUST | `idle` 空闲、`busy` 任务中、`returning` 返航中、`charging` 充电中。**缺失或非上述枚举时，平台将阻止移动巡检下发** |
| `battery` (`batteryPercent`) | number (`0`–`100`) | SHOULD | 当前电量百分比；获取不到时省略该字段 |
| `current_task` (`currentTask`) | object \| `null` \| 省略 | MUST | **严格三态**：对象 = 正在执行的任务；`null` = 明确无任务；省略 = 无法判断 |
| `pending_tasks` (`pendingTasks`) | object[] \| `[]` \| 省略 | SHOULD | **严格三态**：非空数组 = 按顺序排列的待执行队列；`[]`（或 `null`）= 队列明确为空；省略 = 无法获取。第一类每日任务在“今日尚未到点”时不应出现在该队列中，仅当其当日执行已进入排队/执行时才出现 |
| `position` | object | MAY | 当前位置，支持 `{"label":"东门"}` 或 `{"lat":39.102,"lng":117.102}` |

**任务对象字段（`current_task` 与 `pending_tasks[]` 共用）：**

| 字段（兼容别名） | 类型 / 枚举 | 等级 | 说明 |
| --- | --- | --- | --- |
| `device_task_id` (`taskId`) | string（1–256 字符） | MUST | 任务标识。对平台下发的任务，**即平台 `create` 时传入的 `taskId`**；外部任务为设备/系统自有 ID。全生命周期不变 |
| `source_id` (`sourceId`) | string | SHOULD | 任务来源；智能体任务为 `"inspection-agent"`，外部任务可省略 |
| `origin` | `"platform"` \| `"external"` \| `"schedule"` | MAY | 兼容字段：本平台单次 / 外部任务 / 本平台定时任务。有 `source_id` 时平台以 `source_id` 与 `taskId` 为准 |
| `name` (`taskName`) | string | SHOULD | 任务可读名称 |
| `priority` | `"low"` \| `"normal"` \| `"high"` | SHOULD | 优先级（`low < normal < high`）；用于下发前冲突决策 |
| `status` | `"queued"` \| `"running"` \| `"paused"` \| `"cancelling"` | SHOULD | 当前任务状态 |
| `progress` | number (`0`–`100`) | MAY | 当前执行进度百分比 |
| `started_at` (`startedAt`) | string (ISO 8601 + 时区) | MAY | 任务实际开始时间 |
| `route_points` (`routePoints`) | `Array<{name, detections? \| detection?}>` | MAY | 按执行顺序的点位列表，`name` 必填，`detections`（推荐数组）或 `detection`（兼容旧单值）可选 |

**回执样例（空闲且无任务）：**
```json
{
  "requestId": "d773c17b-b028-448c-8bf4-fbdecacaba64",
  "state": "idle",
  "battery": 86,
  "current_task": null,
  "pending_tasks": []
}
```

**回执样例（任务中，带当前任务与排队任务）：**
```json
{
  "requestId": "d773c17b-b028-448c-8bf4-fbdecacaba64",
  "state": "busy",
  "battery": 72,
  "current_task": {
    "device_task_id": "agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718",
    "source_id": "inspection-agent",
    "name": "105号楼巡检",
    "priority": "normal",
    "status": "running",
    "progress": 45,
    "started_at": "2026-12-03T09:10:00+08:00",
    "route_points": [
      { "name": "105号楼南侧西", "detections": ["window"] },
      { "name": "105号楼南侧中", "detections": ["window"] }
    ]
  },
  "pending_tasks": [
    {
      "device_task_id": "agt_0b6d2c7e5f1a4a98b3c4d5e6f7a80192",
      "source_id": "inspection-agent",
      "priority": "low",
      "status": "queued"
    }
  ]
}
```

---

### 4.2 `create` — 下发巡检任务（MUST）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（**QoS 0**） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **用途**：下发一个任务。第一类（每日任务）与第二类（非每日任务）使用同一个动作，由 `is_daily` 区分。

**请求字段：**

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` / `action` / `expiresAt` | 公共信封 | 是 | `action` 为 `"create"` |
| `taskId` | string（agt_ + 32 位十六进制） | 是 | **平台生成的任务标识**，机器狗必须原样使用，并作为幂等键（见 3.2） |
| `is_daily` | boolean | 是 | `true` = 第一类每日任务：设备保存该任务并**每天在 `execute_time` 指定的时刻自动执行**，直到被取消；`false` = 第二类任务：只执行**这一次**（执行时间即 `startAt`） |
| `execute_time` | string (`"HH:mm"`) | `is_daily: true` 时必填 | 仅第一类每日任务携带，24 小时制每日自动执行时刻（如 `"08:00"`、`"20:30"`，时区与 `startAt` 一致）；第二类任务不传此字段 |
| `source_id` | string | 是 | 任务来源，智能体平台固定为 `"inspection-agent"` |
| `points` | `Array<Point>`（非空有序） | 是 | 巡检点位有序列表，机器狗按数组顺序巡检：`point`（`[number, number]`，由平台点位编号 `"x-y"` 转换而成的数字数组，如 `[1, 1]`）、`detections`（string，该站执行的点位级检测编码，如 `"window"`，无点位级检测时传 `""`）、`lat`（number，**可选**，纬度 ±90，无坐标时不传）、`lng`（number，**可选**，经度 ±180，无坐标时不传） |
| `global_detections` | string | 是 | 全局任务检测编码，任务全程沿途生效（单次任务最多开启 1 项全局检测）。开启落叶检测传 `"leaves"`，不开启传 `""`；不含机器狗默认必开的 `fire`；未来开放车辆违停后复用本字段传入 `"illegal_parking"` |
| `startAt` | string (ISO 8601 + 时区) | 是 | 计划开始时间。`is_daily: false`：本次执行的开始时间（立即执行时为下发当前时刻，预约/提前下发时为未来时刻）；`is_daily: true`：**首次执行时间**（同时带站点时区偏移） |
| `count` | integer | 是 | 单次巡检遍数，平台固定传 `1`。机器狗无需支持连续多遍巡检；需要多次巡检时平台会分多次下发 |
| `priority` | `"low"` \| `"normal"` \| `"high"` | 是 | 任务优先级，默认 `"normal"` |

**请求样例 ①：第二类 · 即时性单次任务（`is_daily: false`，105号楼查开关窗 + 全程落叶）**
```json
{
  "requestId": "2b57790c-0047-4f26-a632-6de9112117da",
  "action": "create",
  "expiresAt": 1893456004000,
  "taskId": "agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718",
  "is_daily": false,
  "source_id": "inspection-agent",
  "points": [
    { "point": [1, 1], "detections": "window" },
    { "point": [2, 1], "detections": "window" }
  ],
  "global_detections": "leaves",
  "startAt": "2026-12-03T15:00:00+08:00",
  "count": 1,
  "priority": "normal"
}
```
> 说明：`lat`、`lng` 为可选字段，当前现场点位以 `point`（`[x, y]`）为准、未配置经纬度时不传；若后续补充了经纬度，平台将在对应点位对象中附带 `lat`、`lng`。

**请求样例 ②：第一类 · 每日任务（`is_daily: true`，每天 08:00 自动执行默认路线1 开关窗检测，只下发这一次）**
```json
{
  "requestId": "6a1f0c52-3b7e-4d2a-9c11-0f8e7d6c5b4a",
  "action": "create",
  "expiresAt": 1893456004000,
  "taskId": "agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617",
  "is_daily": true,
  "execute_time": "08:00",
  "source_id": "inspection-agent",
  "points": [
    { "point": [1, 1], "detections": "window" },
    { "point": [2, 1], "detections": "window" },
    { "point": [3, 1], "detections": "window" },
    { "point": [4, 1], "detections": "window" },
    { "point": [5, 1], "detections": "window" },
    { "point": [6, 1], "detections": "window" }
  ],
  "global_detections": "",
  "startAt": "2026-12-04T08:00:00+08:00",
  "count": 1,
  "priority": "normal"
}
```
> 含义：设备保存此任务，从 2026-12-04 起每天按 `execute_time`（`08:00`，时区以 `startAt` 偏移为准）自动执行，直到平台发送 `cancel_scope: "all"` 的取消。每日任务点位固定为下发时的点位，不会每天变化。

**请求样例 ③：第二类 · 非即时性任务（`is_daily: false`，平台提前一天下发的某一次，篮球场与喷泉全程落叶检测）**

例如用户设定“12 月每天晚上 8 点”，平台在 12 月 3 日下发 12 月 4 日的这一次，12 月 4 日再下发 12 月 5 日的这一次……每次的 `taskId` 都不同；12 月 31 日之后平台不再下发。
```json
{
  "requestId": "c0a9b8d7-6e5f-4a3b-8c2d-1e0f9a8b7c6d",
  "action": "create",
  "expiresAt": 1893456004000,
  "taskId": "agt_7c4b2a1d9e8f4a3b8c7d6e5f4a3b2c1d",
  "is_daily": false,
  "source_id": "inspection-agent",
  "points": [
    { "point": [1, 3], "detections": "" },
    { "point": [2, 3], "detections": "" },
    { "point": [3, 3], "detections": "" }
  ],
  "global_detections": "leaves",
  "startAt": "2026-12-04T20:00:00+08:00",
  "count": 1,
  "priority": "normal"
}
```
> 说明：该请求的 `expiresAt` 不会晚于 `startAt`；若设备在 `startAt` 之后才收到，应按 `expiresAt` 规则拒绝。

**回执字段：**

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` | string | 是 | 原样回传 |
| `status` | string | 是 | 接受：`accepted`（已接收，等待执行）/ `queued`（已排队）/ `running`（立即开始执行）；亦兼容直接回终态 `completed` / `canceled` / `failed`；拒绝：`rejected` |
| `taskId` | string（1–256 字符） | 接受时必填 | **原样回传请求中的 `taskId`**。缺失或与请求不一致时，平台会把该次下发标为“回执待核实” |
| `reason` | string | 拒绝时推荐 | 拒绝原因（如 `"点位不可达"`、`"命令已过期"`） |
| `results` | `string[]` | 否 | 若同步完成可附每站结果摘要 |

**回执样例：**
```json
// 接受并排队
{"requestId":"2b57790c-0047-4f26-a632-6de9112117da","taskId":"agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718","status":"queued"}

// 立即开始执行
{"requestId":"2b57790c-0047-4f26-a632-6de9112117da","taskId":"agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718","status":"running"}

// 每日任务已保存（尚未到点执行）
{"requestId":"6a1f0c52-3b7e-4d2a-9c11-0f8e7d6c5b4a","taskId":"agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617","status":"accepted"}

// 幂等重放：同一 taskId 重复下发，返回原任务当前状态，不重复创建
{"requestId":"9d2e1f30-aaaa-4bbb-8ccc-0123456789ab","taskId":"agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718","status":"running"}

// 业务拒绝
{"requestId":"2b57790c-0047-4f26-a632-6de9112117da","status":"rejected","reason":"目标点位不在当前地图范围内"}
```

---

### 4.3 `status` — 查询指定任务状态、进度与结果（MUST）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（QoS 1） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **用途**：按 `taskId` 查询任务实时状态/进度/结果。

**请求字段：**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| 公共信封 | — | 是 | `action` 为 `"status"` |
| `taskId` | string | 是 | 任务标识 |
| `limit` | integer（`1`–`50`） | 否（平台默认传 `1`） | **查询最近几次执行结果**。平台默认只查最近 `1` 次；仅当用户明确要求“查最近 N 次”时才传 `N`。对第二类任务（只执行一次）该字段无意义，传 `1` 即可 |

**请求样例（单次任务）：**
```json
{
  "requestId": "9f11a2c4-1122-4a9b-8f30-776543210001",
  "action": "status",
  "expiresAt": 1893456004000,
  "taskId": "agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718",
  "limit": 1
}
```

**回执字段（第二类任务 / 无需返回多次执行记录时，平铺返回）：**

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` | string | 是 | 原样回传 |
| `taskId` | string | 推荐 | 原样回传 |
| `status` | string | 是 | `queued` / `accepted` / `running` / `completed` / `canceled`（兼容 `cancelled`）/ `failed` / `skipped` / `unknown`（设备查无此任务） |
| `progress` | number (`0`–`100`) 或 string | 否 | 进度百分比或简短进度文本 |
| `results` | `string[]` | 否 | 已完成点位的检测结果文本列表（每站一条） |
| `alarms` | `string[]` | 否 | 本次执行产生的告警 |
| `reason` | string | 否 | 失败、取消或跳过的原因说明 |

```json
{
  "requestId": "9f11a2c4-1122-4a9b-8f30-776543210001",
  "taskId": "agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718",
  "status": "running",
  "progress": 50,
  "results": ["第 1 站 105号楼南侧西：窗户已关闭"]
}
```

**回执字段（第一类每日任务：返回最近 `limit` 次执行记录）：**

除上述字段外，对 `is_daily: true` 的任务，回执应额外包含 `executions` 数组，**按执行时间倒序**（最新的在最前），长度不超过 `limit`；设备保存的历史不足 `limit` 次时返回全部已有记录；尚未执行过则返回 `[]`。顶层 `status` 表示该每日任务本身的状态（如 `accepted` 表示已保存、等待下次执行；`running` 表示今天的执行正在进行；被彻底取消后为 `canceled`）。

`executions[]` 每项字段：

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| --- | --- | --- | --- |
| `executed_at` | string (ISO 8601 + 时区) | 是 | 该次执行的计划/开始时间，平台据此区分每天的执行记录 |
| `status` | `"running"` \| `"completed"` \| `"failed"` \| `"canceled"` \| `"skipped"` | 是 | 该次执行的状态 |
| `started_at` / `finished_at` | string (ISO 8601 + 时区) | 否 | 实际开始 / 结束时间 |
| `progress` | integer (`0`–`100`) | 否 | 进度 |
| `results` | `string[]` | 否 | 本次执行各点位检测结果 |
| `alarms` | `string[]` | 否 | 本次执行产生的告警 |
| `reason` | string | 否 | 失败、取消或跳过原因（如被“仅取消当天”跳过） |

**请求样例（每日任务，只查最后一次执行，`limit: 1`）：**
```json
{
  "requestId": "1a2b3c4d-0001-4000-8000-00000000a001",
  "action": "status",
  "expiresAt": 1893456004000,
  "taskId": "agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617",
  "limit": 1
}
```
**回执样例：**
```json
{
  "requestId": "1a2b3c4d-0001-4000-8000-00000000a001",
  "taskId": "agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617",
  "status": "accepted",
  "executions": [
    {
      "executed_at": "2026-12-03T08:00:00+08:00",
      "status": "completed",
      "started_at": "2026-12-03T08:00:05+08:00",
      "finished_at": "2026-12-03T08:12:40+08:00",
      "results": ["第 1 站 105号楼南侧西：窗户已关闭", "第 2 站 105号楼南侧中：窗户已关闭", "全程检测摘要：落叶正常、火情正常"],
      "alarms": []
    }
  ]
}
```

**请求样例（用户明确要求“查最近 3 次”，`limit: 3`）：**
```json
{
  "requestId": "1a2b3c4d-0002-4000-8000-00000000a002",
  "action": "status",
  "expiresAt": 1893456004000,
  "taskId": "agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617",
  "limit": 3
}
```
**回执样例（倒序，最新在前）：**
```json
{
  "requestId": "1a2b3c4d-0002-4000-8000-00000000a002",
  "taskId": "agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617",
  "status": "accepted",
  "executions": [
    { "executed_at": "2026-12-03T08:00:00+08:00", "status": "completed", "results": ["第 1 站 105号楼南侧西：窗户已关闭"], "alarms": [] },
    { "executed_at": "2026-12-02T08:00:00+08:00", "status": "skipped", "reason": "仅取消当天" },
    { "executed_at": "2026-12-01T08:00:00+08:00", "status": "completed", "results": ["第 1 站 105号楼南侧西：窗户已关闭"], "alarms": ["东门发现疑似明火（08:05）"] }
  ]
}
```

---

### 4.4 `cancel` — 取消任务（MUST）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（**QoS 0**） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **用途**：取消指定排队中/运行中/已保存待执行的任务；用户确认“打断当前任务并执行新任务”时，平台也先调用此接口停止旧任务。**允许取消非本平台发起的外部任务**（平台会先向用户二次确认）。

> 说明：当前设备侧只需支持 `cancel`，不需要实现独立的“中断/暂停/恢复”。

**请求字段：**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| 公共信封 | — | 是 | `action` 为 `"cancel"` |
| `taskId` | string | 是 | 要取消的任务标识 |
| `cancel_scope` | `"once"` \| `"all"` | 否 | **仅对第一类每日任务（`is_daily: true`）有意义**。`"once"`：仅取消 `date` 指定那一天的这一次执行，任务本身保留，**之后每天照常执行**；`"all"`：彻底取消，该每日任务永久移除、以后都不再执行。缺省按 `"all"` 处理。对第二类任务（只执行一次）该字段可忽略 |
| `date` | string `YYYY-MM-DD` | `cancel_scope: "once"` 时必填 | 要跳过的日期（以该任务 `startAt` 的时区为准）。若当天该次执行已在运行或已结束，请回 `already_started` / `completed`（见下表） |

**请求样例 ①：取消一次性/提前下发的任务（第二类，或取消当前运行的任务）**
```json
{
  "requestId": "300ad7a2-d53c-447f-90ad-7e0fbc53e744",
  "action": "cancel",
  "expiresAt": 1893456004000,
  "taskId": "agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718"
}
```

**请求样例 ②：每日任务 · 仅取消 2026-12-03 这一次，之后照常执行**
```json
{
  "requestId": "300ad7a2-d53c-447f-90ad-7e0fbc53e745",
  "action": "cancel",
  "expiresAt": 1893456004000,
  "taskId": "agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617",
  "cancel_scope": "once",
  "date": "2026-12-03"
}
```

**请求样例 ③：每日任务 · 彻底取消，以后都不执行**
```json
{
  "requestId": "300ad7a2-d53c-447f-90ad-7e0fbc53e746",
  "action": "cancel",
  "expiresAt": 1893456004000,
  "taskId": "agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617",
  "cancel_scope": "all"
}
```

**回执状态语义（请严格区分）：**

| `status` 取值 | 业务含义 | 平台后续行为 |
| --- | --- | --- |
| `canceled` / `cancelled` | **已确认停止/已取消**（`once` 时表示该日这一次已取消，任务本身保留） | 更新任务为已取消；若为打断流程，立即继续下发新任务；每日任务单次取消则规则保持启用 |
| `accepted` / `pending` / `canceling` / `cancelling` | 已接收取消请求，**尚未确认停止** | 标为“取消待确认”；若为打断流程，平台在 **8 秒内**轮询 `device_status` 直到 `state === "idle"` 才下发新任务，超时则中止新任务下发 |
| `already_started` | 仅 `once`：当天这一次已经开始执行，无法跳过 | 平台提示用户“本次已开始”，不再重复取消 |
| `completed` / `failed` | 任务（或该日这一次）已结束 | 更新任务终态；若为打断流程，视原任务未按打断确认停止并提示用户 |
| `running` / `queued` | 任务仍在运行或排队 | 保持非终态并提示用户 |
| `rejected` | 拒绝取消（如急停受限） | 提示拒绝及 `reason`，不继续下发 |
| `unknown` | 设备查无此任务或状态不明 | 标为“取消结果待核实”，不继续下发 |

```json
{"requestId":"300ad7a2-d53c-447f-90ad-7e0fbc53e745","taskId":"agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617","status":"canceled","cancel_scope":"once"}
```

---

### 4.5 `device_alarms` — 查询设备级告警（SHOULD）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（QoS 1） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **请求报文：** 仅公共信封，`action: "device_alarms"`。
- **回执字段：** `requestId`、`status`（如 `"ok"`）、`alarms`（`string[]`，无告警返回 `[]`；设备无法提供告警数据时可省略 `alarms` 或返回非数组，平台将如实提示“未提供可查询的告警数据”）。

```json
{"requestId":"a1b2c3d4-0001-4000-8000-000000000001","status":"ok","alarms":[]}
```

---

### 4.6 `alarms` — 查询指定任务告警（MAY）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（QoS 1） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **请求字段：** 公共信封 + `taskId`。对第一类每日任务，返回的是该任务**最近一次执行**的告警。
- **回执字段：** `requestId`、`status`（任务状态或 `"unknown"`）、`alarms`（`string[]`）。只有明确返回 `[]` 时平台才答复“暂无告警”。

```json
{"requestId":"a1b2c3d4-0002-4000-8000-000000000002","status":"completed","alarms":["国旗杆发现疑似明火（09:12）"]}
```

---

### 4.7 `images` — 获取指定任务抓拍图片（MAY）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（QoS 1） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **请求字段：** 公共信封 + `taskId` + `limit`（整数 `1`–`50`，用户未指定张数时平台默认传 `1`，期望返回**最近拍摄的 `limit` 张**，按时间倒序）。对第一类每日任务，指**最近一次执行**拍摄的图片。

```json
{
  "requestId": "a1b2c3d4-0003-4000-8000-000000000003",
  "action": "images",
  "expiresAt": 1893456004000,
  "taskId": "agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718",
  "limit": 3
}
```

**回执字段：**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` | string | 是 | 原样回传 |
| `status` | string | 是 | 任务状态或 `"unknown"` |
| `images` | `Array<{url, label?}>` | 是 | 图片数组；`url` 须为前端可访问的 `https://` 或 `http://` 地址（如带短时签名的对象存储 URL），`label` 为可选说明文字 |
| `total` | integer | 推荐 | 该任务截至目前已拍摄的总张数；当用户要求数量大于实际张数时，平台据此提示“当前共拍摄 N 张，已返回全部可用图片” |

```json
{
  "requestId": "a1b2c3d4-0003-4000-8000-000000000003",
  "status": "completed",
  "total": 2,
  "images": [
    { "url": "https://oss.example.com/patrol/agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718/2.jpg?sig=...", "label": "东门 09:15" },
    { "url": "https://oss.example.com/patrol/agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718/1.jpg?sig=...", "label": "105号楼南侧西 09:11" }
  ]
}
```

---

## 5. 异步主动上报事件（`task-events`）

所有任务的状态变化与执行结果，统一由网关向 `inspection/v1/{deviceId}/task-events` 单向发布（**QoS 1，`retain = false`**）。平台收到后实时更新任务状态与历史记录，因此平台**不依赖轮询**来获知状态；`status` 查询仅用于用户主动询问和对账。

### 5.1 事件字段

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| --- | --- | --- | --- |
| `taskId` | string（1–256 字符） | 是 | 与 `create` 一致的任务标识 |
| `status` | `"queued"` \| `"accepted"` \| `"running"` \| `"completed"` \| `"canceled"` \| `"cancelled"` \| `"failed"` \| `"skipped"` | 是 | 当前状态（平台具备状态单调保护，迟到的旧事件不会覆盖已终态任务） |
| `executed_at` | string (ISO 8601 + 时区) | 每日任务必填 | **仅第一类每日任务**：该次执行的计划/开始时间，平台据此区分每天的执行记录 |
| `started_at` / `finished_at` | string (ISO 8601 + 时区) | 否 | 实际开始 / 结束时间 |
| `progress` | integer (`0`–`100`) | 否 | 进度 |
| `results` | `string[]` | 完成时推荐 | 各点位检测结果文本数组 |
| `alarms` | `string[]` | 否 | 本次执行产生的告警 |
| `reason` | string | 否 | 失败、取消或跳过的原因 |

### 5.2 样例

**① 第二类任务（单次 / 提前一天下发的某一次）执行完成：**
```json
{
  "taskId": "agt_9f3c2b1a4e7d4c8aa1b2c3d4e5f60718",
  "status": "completed",
  "started_at": "2026-11-27T15:00:05+08:00",
  "finished_at": "2026-11-27T15:12:40+08:00",
  "results": [
    "第 1 站 105号楼南侧西：开关窗检测正常",
    "第 2 站 105号楼南侧中：开关窗检测正常",
    "全程检测摘要：发现少量落叶，火情正常"
  ]
}
```

**② 第一类每日任务：某一天的自动执行开始（`executed_at` 标识是哪一天的执行）：**
```json
{
  "taskId": "agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617",
  "status": "running",
  "executed_at": "2026-12-03T08:00:00+08:00",
  "started_at": "2026-12-03T08:00:05+08:00",
  "progress": 0
}
```

**③ 第一类每日任务：同一天的执行完成（`executed_at` 与上一条一致）：**
```json
{
  "taskId": "agt_3d8e1f4a7b2c4e60a9b1c2d3e4f50617",
  "status": "completed",
  "executed_at": "2026-12-03T08:00:00+08:00",
  "finished_at": "2026-12-03T08:12:40+08:00",
  "results": ["第 1 站 105号楼南侧西：窗户已关闭", "第 2 站 105号楼南侧中：窗户已关闭"],
  "alarms": []
}
```

**④ 某次执行被跳过或失败：**
```json
{
  "taskId": "agt_7c4b2a1d9e8f4a3b8c7d6e5f4a3b2c1d",
  "status": "skipped",
  "reason": "执行前电量不足"
}
```

> 每日任务每天的执行都应上报 `running` 与终态（`completed` / `failed` / `skipped` / `canceled`）事件，且同一天的各条事件 `executed_at` 保持一致。

---

## 6. 关键业务交互流程

### 6.1 单次任务下发与优先级打断（第二类 · 即时性任务）

1. 平台生成确认卡片前，先发一次 `device_status` 获取设备实时状态与当前任务优先级。
2. 用户点击确认后，平台**绕过缓存**再次发 `device_status` 复查；若设备状态、正在运行的任务或其 `priority` 发生变化，平台刷新卡片要求用户重新确认，不直接下发。
3. **直接下发**：平台生成 `taskId`，调用 `create`（`is_daily: false`），由机器狗按优先级排队或调度；若回执超时，平台进入“待核实”状态，不自动重发新任务（可用同一 `taskId` 查询核对）。
4. **用户显式选择打断**：
   - 平台先对旧任务调用 `cancel`；
   - 若回执 `canceled`/`cancelled`，立即调用 `create` 提交新任务；
   - 若回执 `accepted`/`pending`/`cancelling`，平台在 8 秒内轮询 `device_status`，确认 `state === "idle"` 后再调用 `create`；
   - 若取消被拒或 8 秒内未确认空闲，**终止本次新任务下发**并向用户反馈。
5. 任务执行过程中的状态变化与结果，机器狗通过 `task-events` 主动上报；用户询问进度时平台可直接读取已同步的任务状态，必要时再发 `status` 对账。

### 6.2 第一类每日任务（`is_daily: true`）

1. **创建**：用户确认“每天 HH:MM 执行，直到取消”后，平台只发**一次** `create`（`is_daily: true`，`startAt` 为首次执行时间）。
   - 规则从今天起生效：确认后立即下发；
   - 规则从未来某天起生效：在生效日前一天下发这一次，避免设备提前开跑。
2. **每日执行**：机器狗每天到点自动执行，并通过 `task-events` 上报每次执行的 `running` 与终态（携带 `executed_at`）。平台不会每天重新下发。
3. **查询**：用户询问执行情况时，平台发 `status`，`limit` 默认 `1`（只要最近一次）；用户明确要求“最近 N 次”时传 `N`。
4. **仅取消某一天**：平台发 `cancel`（`cancel_scope: "once"`，`date`）。设备保留任务，该日跳过，次日照常执行。
5. **彻底取消**（含用户删除/暂停规则）：平台发 `cancel`（`cancel_scope: "all"`）。设备永久移除该任务。
6. **修改规则**：平台先对旧 `taskId` 发 `cancel_scope: "all"`，收到确认后再用新 `taskId` 重新 `create`。

### 6.3 第二类非即时性任务（`is_daily: false`，平台提前一天逐次下发）

适用于“12 月每天晚上 8 点”“这一年每周工作日 9 点”等带截止日期或非每天的周期规则。

1. 平台按站点时区，在每次计划执行时间的**前一日同一时间**，生成新的 `taskId` 并调用 `create`（`is_daily: false`，`startAt` 为那一次的执行时间）。失败最多重试 5 次（间隔 5 分钟，**复用同一 `taskId`**）。
2. 规则到期（如 12 月 31 日那次下发完成后），平台**不再下发**，设备无需感知规则的截止日期。
3. 设备执行并通过 `task-events` 上报该 `taskId` 的状态与结果；平台把每次执行（`taskId`、计划时间、状态、结果、告警）归档到该规则对应的任务数据区，支持按规则回查全年记录，也支持按单个 `taskId` 查询。
4. **仅取消某一天**：若当天任务已下发，平台只对该日那个 `taskId` 发普通 `cancel`，并不再补发该日任务，规则本身继续生效；若尚未下发，平台直接跳过，不向设备发送任何指令。
5. **彻底取消 / 修改 / 暂停规则**：平台对所有已提前下发、尚未执行的 `taskId` 逐个发 `cancel`，之后不再生成新任务；修改规则时，只有旧任务确认取消后才下发替代任务；若旧任务已开始或已完成，则保留原执行结果、该日不再重复下发。
6. 计划时间到达后，平台以 `task-events` 为主；若超过 30 分钟仍无结果，则用 `status` 对账，仍无法确认则标记状态未知并告警。

---

## 7. 现场点位配置与默认路线清单

平台（Demo 与 Live 模式）已统一内置以下 **14 个现场真实点位** 与 **2 条默认路线**。所有点位当前对全部已配置设备开放（`available_on: []`），导航以 `pointId` 为准；`coords`（`lat`/`lng`）当前默认为 `null`（协议已支持可选经纬度，后续如设备侧需要可按点位补充）。

### 7.1 现场 14 个点位清单

| `point_id` | 标准名称 | 所属区域（多区域） | 点位级能力（`capabilities`） | 常用别名 | 描述 |
| --- | --- | --- | --- | --- | --- |
| `1-1` | 105号楼南侧西 | `105号楼` | `["window"]`（开关窗） | `1-1`、`1-1号点`、`105南侧西`、`105号楼南西`、`105号楼西南面`、`105号楼西南角`、`105西南面` | 105号楼南侧西巡检点 |
| `2-1` | 105号楼南侧中 | `105号楼` | `["window"]`（开关窗） | `2-1`、`2-1号点`、`105南侧中`、`105号楼南中`、`105号楼正南面`、`105号楼南面中间`、`105正南面` | 105号楼南侧中巡检点 |
| `3-1` | 105号楼南侧东 | `105号楼` | `["window"]`（开关窗） | `3-1`、`3-1号点`、`105南侧东`、`105号楼南东`、`105号楼东南面`、`105号楼东南角`、`105东南面` | 105号楼南侧东巡检点 |
| `4-1` | 105号楼北侧东 | `105号楼` | `["window"]`（开关窗） | `4-1`、`4-1号点`、`105北侧东`、`105号楼北东`、`105号楼东北面`、`105号楼东北角`、`105东北面` | 105号楼北侧东巡检点 |
| `5-1` | 105号楼北侧中 | `105号楼` | `["window"]`（开关窗） | `5-1`、`5-1号点`、`105北侧中`、`105号楼北中`、`105号楼正北面`、`105号楼北面中间`、`105正北面` | 105号楼北侧中巡检点 |
| `6-1` | 105号楼北侧西 | `105号楼` | `["window"]`（开关窗） | `6-1`、`6-1号点`、`105北侧西`、`105号楼北西`、`105号楼西北面`、`105号楼西北角`、`105西北面` | 105号楼北侧西巡检点 |
| `1-2` | 106号楼北侧西 | `106号楼` | `["window"]`（开关窗） | `1-2`、`1-2号点`、`106北侧西`、`106号楼北西`、`106号楼西北面`、`106号楼西北角`、`106西北面` | 106号楼北侧西巡检点 |
| `2-2` | 106号楼北侧中 | `106号楼` | `["window"]`（开关窗） | `2-2`、`2-2号点`、`106北侧中`、`106号楼北中`、`106号楼正北面`、`106号楼北面中间`、`106正北面` | 106号楼北侧中巡检点 |
| `3-2` | 106号楼北侧东 | `106号楼` | `["window"]`（开关窗） | `3-2`、`3-2号点`、`106北侧东`、`106号楼北东`、`106号楼东北面`、`106号楼东北角`、`106东北面` | 106号楼北侧东巡检点 |
| `1-3` | 咖啡厅 | `咖啡厅`、`篮球场` | `[]`（仅支持全局检测） | `1-3`、`1-3号点`、`咖啡店`、`咖啡馆` | 咖啡厅与篮球场周边巡检点 |
| `2-3` | 篮球场过道 | `喷泉`、`篮球场` | `[]`（仅支持全局检测） | `2-3`、`2-3号点`、`过道`、`篮球场过道`、`喷泉过道`、`篮球场喷泉过道` | 篮球场与喷泉连接过道 |
| `3-3` | 国旗杆 | `喷泉` | `[]`（仅支持全局检测） | `3-3`、`3-3号点`、`旗杆` | 喷泉区域国旗杆巡检点 |
| `4-3` | 东门 | `东门` | `[]`（仅支持全局检测） | `4-3`、`4-3号点` | 园区东门出入口巡检点 |
| `5-3` | 北门 | `北门` | `[]`（仅支持全局检测） | `5-3`、`5-3号点` | 园区北门出入口巡检点 |

> 说明：全部点位均支持全局可选检测 `leaves`（落叶，经由 `global_detections` 下发）与全程默认开启的 `fire`（火情，无需下发）。多区域组合展开（如“篮球场和喷泉”）由平台自动保序去重（`1-3 → 2-3 → 3-3`）。

### 7.2 两条默认巡检路线

| `route_id` | 标准名称 | 别名 | 点位顺序 |
| --- | --- | --- | --- |
| `default_1` | 默认路线1 | `路线1`、`1号路线`、`一号路线`、`105号楼路线` | `1-1` → `2-1` → `3-1` → `4-1` → `5-1` → `6-1`（105号楼南侧西 → 南侧中 → 南侧东 → 北侧东 → 北侧中 → 北侧西，共 6 个点） |
| `default_2` | 默认路线2 | `路线2`、`2号路线`、`二号路线` | `1-2` → `2-2` → `3-2` → `4-1` → `5-1` → `6-1`（106号楼北侧西 → 北侧中 → 北侧东 → 105号楼北侧东 → 北侧中 → 北侧西，共 6 个点） |

---

## 8. 分阶段联调验收步骤

1. **阶段一 · TLS 连接与权限核对**
   - 网关使用 `tjgd-mqtt-ca.crt` + `gateway-01` + `Client ID: robotdog-master` 连接 `47.93.132.27:8883`（MQTT 5.0），订阅 `inspection/v1/dog-001/requests`（QoS 1）。
   - 平台侧在 EMQX 确认客户端在线与订阅主题无误；网关向 `replies` / `task-events` 试发一条消息，平台确认可收到。
2. **阶段二 · 只读状态查询验收（`device_status`）**
   - 平台发起 `device_status`，网关在 `inspection/v1/dog-001/replies` 回传同 `requestId` 的真实状态、电量、当前任务与队列。
   - 双方核对收发原始 JSON、页面展示及实体机器狗真实状态。
3. **阶段三 · 第二类即时性任务全链路验收（`create` / `status` / `cancel` / `task-events`）**
   - 依次验证：空闲立即下发、多点顺序执行（每点不同检测项）、不支持能力拦截、忙碌优先级排队/打断、任务进度查询、取消任务（含取消外部任务）、`task-events` 终态上报、过期请求拒绝及同一 `taskId` 重试幂等。
4. **阶段四 · 定时任务验收**
   - **第二类非即时性任务**：平台提前一天下发多个不同 `taskId` 的任务，验证每次独立执行与上报、仅取消某一天的那一个 `taskId`、到期后不再下发。
   - **第一类每日任务**：一次 `create(is_daily: true)` 后设备每天自动执行并上报（携带 `executed_at`）；验证 `status` 的 `limit: 1` 与 `limit: 3` 返回 `executions`；验证 `cancel_scope: "once"` 仅跳过某一天、次日照常执行；验证 `cancel_scope: "all"` 彻底取消。
5. **阶段五 · 告警与图片验收（按实际开放能力）**
   - 依次验收 `device_alarms`、`alarms`、`images`（默认 1 张及超量返回 `total`）。

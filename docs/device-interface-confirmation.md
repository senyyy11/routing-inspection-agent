# 巡检对话智能体 — 机器狗侧 MQTT 接口文档（v1）

- **文档版本**：v1.1
- **更新日期**：2026-11-27
- **适用对象**：机器狗 Ubuntu 网关 / 机载控制侧研发与联调工程师
- **通信协议**：MQTT 5.0 over TLS（UTF-8 JSON）

---

## 1. 概述与通信架构

本协议定义**巡检对话智能体平台**与**机器狗侧网关**之间的标准接入规范。双方通过平台部署的云端 EMQX Broker 进行异步消息通信：

```text
巡检对话智能体平台  <-- MQTT 5.0 over TLS (8883) -->  云端 EMQX Broker  <-- MQTT 5.0 over TLS (8883) -->  机器狗 Ubuntu 网关
```

**职责边界：**
- **智能体平台**：负责自然语言理解、多轮补参、点位名称映射、检测能力前置校验、人工二次确认卡片、指令下发与结果汇总展示。
- **机器狗侧（网关及本体）**：负责订阅本设备指令主题、按约定格式回执与主动上报、自主导航、检测执行、本地任务排队与优先级调度。

> **需求等级说明**
> - **必选（MUST）**：一期联调与对应功能正常运行所必需；
> - **推荐（SHOULD）**：缺失时平台可降级展示，但体验或对账准确度下降；
> - **可选（MAY）**：按机器狗实际能力接入，缺失时平台如实提示“设备未提供”。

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

### 2.2 Topic 与 QoS 规划

将下表 `{deviceId}` 替换为分配的设备 ID（如 `dog-001`）。网关账号仅拥有其名下设备的对应发布/订阅权限：

| Topic | 方向 | 网关操作 | QoS 约定 | 用途说明 |
| --- | --- | --- | --- | --- |
| `inspection/v1/{deviceId}/requests` | 平台 → 网关 | 订阅 | 网关以 **QoS 1** 订阅；平台读请求发 **QoS 1**，写请求发 **QoS 0** | 状态查询、任务下发、取消、查告警/图片 |
| `inspection/v1/{deviceId}/replies` | 网关 → 平台 | 发布 | **QoS 1**，`retain = false` | 针对某条请求的同步业务回执 |
| `inspection/v1/{deviceId}/task-events` | 网关 → 平台 | 发布 | **QoS 1**，`retain = false` | 单次巡检任务的状态变更与结果主动上报 |
| `inspection/v1/{deviceId}/run-events` | 网关 → 平台 | 发布 | **QoS 1**，`retain = false` | 定时巡检单次运行（Run）的主动上报 |

> **为什么平台对写请求使用 QoS 0？**  
> 平台关闭了客户端离线排队，避免网络闪断重连时由底层 MQTT 协议栈盲目重投 `create`/`cancel` 造成重复执行。写操作可靠性由**应用层业务回执 + 幂等键（`run_id`）+ 查询核对**保障；MQTT 的 `PUBACK` 不代表业务成功。

---

## 3. 公共报文与通用约定

### 3.1 公共信封字段

所有请求与回执均为扁平顶层 JSON 对象（**不额外包裹 `data` 层**）：

**下行请求公共字段（`requests`）：**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` | string (UUID) | 是 | 本次请求唯一标识，重试时会生成新 UUID |
| `action` | string | 是 | 操作类型：`device_status` / `create` / `status` / `cancel` / `cancel_pending` / `device_alarms` / `alarms` / `images` |
| `expiresAt` | integer | 是 | 请求过期时间戳（Unix **毫秒**） |

**上行回执公共字段（`replies`）：**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` | string (UUID) | 是 | **原样回传**下行请求中的 `requestId`，平台按 `(deviceId, requestId)` 匹配 |
| `status` | string | 除 `device_status` 外必填 | 业务回执状态字符串（各接口具体枚举见第 4 节） |
| `reason` | string | 否 | 拒绝、失败或取消的可读说明，供前端展示与审计留痕 |

### 3.2 超时、时效校验与幂等要求

| 机制 | 平台侧行为 | 网关侧要求 |
| --- | --- | --- |
| **超时时间** | `device_status` 只读查询默认 **2000 ms**（超时重试 1 次，缓存 2000 ms）；下发前复查 `device_status` 与其余接口默认 **4000 ms**；打断等待停止上限 **8000 ms** | 建议在 **1 秒内**返回状态回执；所有操作尽量在 `expiresAt` 之前响应 |
| **时效校验** | 每次下发均附带 `expiresAt` | 执行写操作前校验 `Date.now() > expiresAt`；若已过期应拒绝执行并返回 `status: "rejected"` 及 `reason` |
| **`requestId` 去重** | 每次重试会换新 `requestId` | 收到相同 `requestId` 应返回缓存的原回执，不重复执行 |
| **`run_id` 持久幂等（MUST）** | 单次下发与定时下发均携带 `run_id`（UUID）；定时重试复用同一 `run_id` | 同一 `run_id` 对应同一次任务，**网关重启后仍应去重**，重复收到时返回该任务当前状态与原 `taskId` |
| **时间格式（MUST）** | 统一使用带时区的 ISO 8601 字符串（如 `2026-11-27T15:00:00+08:00` 或 UTC `...Z`） | 回传 `started_at` 等时间字段须带时区偏移或 `Z`；建议网关启用 NTP 时钟同步 |
| **检测能力枚举（MUST）** | 见下表 | 与平台保持一致（如现场词表不同可由平台在适配层映射） |

**检测类型编码表：**

| 编码 | 含义 |
| --- | --- |
| `window` | 开关窗检测 |
| `leaves` | 落叶检测 |
| `crowd` | 人员聚集检测 |
| `fire` | 火情检测 |
| `smoke` | 烟雾检测 / 烟雾报警 |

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
| `state` (`deviceState`) | `"idle"` \| `"busy"` \| `"returning"` \| `"charging"` | MUST | `idle` 空闲、`busy` 任务中、`returning` 返航中、`charging` 充电中。<br>**缺失或非上述枚举时，平台将阻止移动巡检下发** |
| `battery` (`batteryPercent`) | number (`0`–`100`) | SHOULD | 当前电量百分比；获取不到时省略该字段 |
| `current_task` (`currentTask`) | object \| `null` \| 省略 | MUST | **严格三态**：对象 = 正在执行的任务；`null` = 明确无任务；省略 = 无法判断 |
| `pending_tasks` (`pendingTasks`) | object[] \| `[]` \| 省略 | SHOULD | **严格三态**：非空数组 = 按顺序排列的待执行队列；`[]`（或 `null`）= 队列明确为空；省略 = 无法获取 |
| `position` | object | MAY | 当前位置，支持 `{"label":"东门"}` 或 `{"lat":39.102,"lng":117.102}` |

**任务对象字段（`current_task` 与 `pending_tasks[]` 共用）：**

| 字段（兼容别名） | 类型 / 枚举 | 等级 | 说明 |
| --- | --- | --- | --- |
| `device_task_id` (`taskId`) | string（1–256 字符） | MUST | 设备侧任务唯一标识，**全生命周期不变**，用于后续查询与取消 |
| `platform_run_id` (`runId`) | string（1–256 字符） | MUST | 平台下发时传入的 `run_id`，**原样回传**，用于平台精确对账；外部任务可省略 |
| `origin` | `"platform"` \| `"external"` \| `"schedule"` | SHOULD | 任务来源：本平台单次 / 其他系统外部任务 / 本平台定时任务 |
| `name` (`taskName`) | string | SHOULD | 任务可读名称 |
| `priority` | `"low"` \| `"normal"` \| `"high"` | SHOULD | 优先级（`low < normal < high`）；用于下发前冲突决策 |
| `status` | `"queued"` \| `"running"` \| `"paused"` \| `"cancelling"` | SHOULD | 当前任务状态 |
| `progress` | number (`0`–`100`) | MAY | 当前执行进度百分比 |
| `started_at` (`startedAt`) | string (ISO 8601 + 时区) | MAY | 任务实际开始时间 |
| `route_points` (`routePoints`) | `Array<{name, detection?}>` | MAY | 按执行顺序的点位列表，`name` 必填，`detection` 可选 |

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
    "device_task_id": "gw-task-101",
    "platform_run_id": "c12ecf70-6f2f-4d1c-a9ce-08cd7758a479",
    "origin": "platform",
    "name": "东区巡检",
    "priority": "normal",
    "status": "running",
    "progress": 45,
    "started_at": "2026-11-27T09:10:00+08:00",
    "route_points": [
      { "name": "转角咖啡", "detection": "window" },
      { "name": "东门", "detection": "leaves" }
    ]
  },
  "pending_tasks": [
    {
      "device_task_id": "gw-task-102",
      "platform_run_id": "8a4f1b2e-9c12-4e7a-a100-55d2f18a9012",
      "origin": "platform",
      "priority": "low",
      "status": "queued"
    }
  ]
}
```

---

### 4.2 `create` — 下发巡检任务（MUST）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（**QoS 0**） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **用途**：下发单次立即/预约任务，或定时巡检提前 1 天下发的某次 Run。

**请求字段：**

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` / `action` / `expiresAt` | 公共信封 | 是 | `action` 为 `"create"` |
| `run_id` | string (UUID) | 是 | 平台生成的运行级幂等与对账标识 |
| `run_kind` | `"one_off"` | 单次任务带 | 单次任务固定传 `"one_off"`；定时巡检任务省略此字段 |
| `points` | `Array<Point>`（非空有序） | 是 | 巡检点位有序列表，机器狗按数组顺序巡检：<br>`pointId`（string，平台点位编号）、`lat`（number，纬度 ±90）、`lng`（number，经度 ±180）、`detection`（string，该站检测编码） |
| `startAt` | string (ISO 8601 + 时区) | 是 | 计划开始时间。立即执行时为下发当前时刻；预约/定时任务为未来时刻 |
| `count` | integer (`1`–`20`) | 是 | 执行次数，默认 `1` |
| `priority` | `"low"` \| `"normal"` \| `"high"` | 是 | 任务优先级，默认 `"normal"` |

**请求样例（单次多点巡检）：**
```json
{
  "requestId": "2b57790c-0047-4f26-a632-6de9112117da",
  "action": "create",
  "expiresAt": 1893456004000,
  "run_id": "c12ecf70-6f2f-4d1c-a9ce-08cd7758a479",
  "run_kind": "one_off",
  "points": [
    { "pointId": "p1", "lat": 39.101, "lng": 117.101, "detection": "window" },
    { "pointId": "p2", "lat": 39.102, "lng": 117.102, "detection": "leaves" }
  ],
  "startAt": "2026-11-27T15:00:00+08:00",
  "count": 1,
  "priority": "normal"
}
```

**回执字段：**

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` | string | 是 | 原样回传 |
| `status` | string | 是 | 接受：`accepted` / `queued` / `running`（亦兼容直接回终态 `completed` / `canceled` / `failed`；定时还支持 `skipped` / `cancelled` / `conflict_cancelled`）；拒绝：`rejected` |
| `taskId` | string（1–256 字符） | 接受时必填 | 设备生成的稳定任务标识（单次任务缺失 `taskId` 将被平台标为“回执待核实”） |
| `run_id` | string (UUID) | 推荐（定时必填） | 原样回传请求中的 `run_id`（定时下发要求回传 `run_id` 与请求一致） |
| `reason` | string | 拒绝时推荐 | 拒绝原因（如 `"点位不可达"`、`"命令已过期"`） |
| `results` | `string[]` | 否 | 若同步完成可附每站结果摘要 |

**回执样例：**
```json
// 接受并排队
{"requestId":"2b57790c-0047-4f26-a632-6de9112117da","taskId":"gw-task-201","run_id":"c12ecf70-6f2f-4d1c-a9ce-08cd7758a479","status":"queued"}

// 立即开始执行
{"requestId":"2b57790c-0047-4f26-a632-6de9112117da","taskId":"gw-task-201","run_id":"c12ecf70-6f2f-4d1c-a9ce-08cd7758a479","status":"running"}

// 业务拒绝
{"requestId":"2b57790c-0047-4f26-a632-6de9112117da","status":"rejected","reason":"目标点位不在当前地图范围内"}
```

---

### 4.3 `status` — 查询指定任务状态与进度（MUST）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（QoS 1） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **用途**：按 `taskId` 查询非终态单次任务的实时状态/进度，或按 `run_id` 核对定时 Run 结果。

**请求字段：**
- 公共信封 + `taskId`（string，必填）；定时核对时同时携带 `run_id`（与 `taskId` 同值）。

```json
{
  "requestId": "9f11a2c4-1122-4a9b-8f30-776543210001",
  "action": "status",
  "expiresAt": 1893456004000,
  "taskId": "gw-task-201"
}
```

**回执字段：**

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` | string | 是 | 原样回传 |
| `status` | string | 是 | `queued` / `accepted` / `running` / `completed` / `canceled`（兼容 `cancelled`）/ `failed` / `skipped` / `unknown`（设备查无此任务） |
| `run_id` | string | 定时核对必填 | 原样回传对应 `run_id` |
| `progress` | number (`0`–`100`) 或 string | 否 | 进度百分比或简短进度文本 |
| `results` | `string[]` | 否 | 已完成点位的检测结果文本列表（每站一条） |
| `reason` | string | 否 | 失败、取消或跳过的原因说明 |

```json
{
  "requestId": "9f11a2c4-1122-4a9b-8f30-776543210001",
  "run_id": "c12ecf70-6f2f-4d1c-a9ce-08cd7758a479",
  "status": "running",
  "progress": 50,
  "results": ["第 1 站 转角咖啡：窗户已关闭"]
}
```

---

### 4.4 `cancel` — 取消 / 打断任务（MUST）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（**QoS 0**） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **用途**：取消指定排队中/运行中的任务；当用户确认“打断当前任务并执行新任务”时，平台也先调用此接口停止旧任务。

> 说明：`interrupt` 仅为预留动作名，当前正式确认打断链路统一调用 `cancel`。

**请求报文：**
```json
{
  "requestId": "300ad7a2-d53c-447f-90ad-7e0fbc53e744",
  "action": "cancel",
  "expiresAt": 1893456004000,
  "taskId": "gw-task-201"
}
```

**回执状态语义（请严格区分）：**

| `status` 取值 | 业务含义 | 平台后续行为 |
| --- | --- | --- |
| `canceled` / `cancelled` | **已确认停止** | 更新任务为已取消；若为打断流程，立即继续下发新任务 |
| `accepted` / `pending` / `canceling` / `cancelling` | 已接收取消请求，**尚未确认停止** | 标为“取消待确认”；若为打断流程，平台在 **8 秒内**轮询 `device_status` 直到 `state === "idle"` 才下发新任务，超时则中止新任务下发 |
| `completed` / `failed` | 任务已结束 | 更新任务终态；若为打断流程，视原任务未按打断确认停止并提示用户 |
| `running` / `queued` | 任务仍在运行或排队 | 保持非终态并提示用户 |
| `rejected` | 拒绝取消（如不允许取消外部任务或急停受限） | 提示拒绝及 `reason`，不继续下发 |
| `unknown` | 设备查无此任务或状态不明 | 标为“取消结果待核实”，不继续下发 |

```json
{"requestId":"300ad7a2-d53c-447f-90ad-7e0fbc53e744","status":"canceled"}
```

---

### 4.5 `cancel_pending` — 取消待执行定时 Run（启用定时协议时 MUST）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（**QoS 0**） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **用途**：用户修改、暂停或删除定时规则时，撤销已提前下发但尚未到点执行的定时任务。仅在平台开启 `SCHEDULE_DEVICE_PROTOCOL=run-id-v1` 后使用。

**请求报文：**
```json
{
  "requestId": "5a9e1120-8833-4a12-9012-abcdef123456",
  "action": "cancel_pending",
  "expiresAt": 1893456004000,
  "run_id": "f11506fd-8c90-4c95-b5d3-12667943c9f0"
}
```

**回执字段：**
- `requestId`（原样回传）、`run_id`（**原样回传**，必填）、`status`（`cancelled` / `canceled` 已撤销；`already_started` 已开始执行；`completed` 已完成；`rejected` 拒绝）、可选 `reason`。

```json
{"requestId":"5a9e1120-8833-4a12-9012-abcdef123456","run_id":"f11506fd-8c90-4c95-b5d3-12667943c9f0","status":"cancelled"}
```

---

### 4.6 `device_alarms` — 查询设备级告警（SHOULD）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（QoS 1） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **请求报文：** 仅公共信封，`action: "device_alarms"`。
- **回执字段：** `requestId`、`status`（如 `"ok"`）、`alarms`（`string[]`，无告警返回 `[]`；设备无法提供告警数据时可省略 `alarms` 或返回非数组，平台将如实提示“未提供可查询的告警数据”）。

```json
{"requestId":"a1b2c3d4-0001-4000-8000-000000000001","status":"ok","alarms":[]}
```

---

### 4.7 `alarms` — 查询指定任务告警（MAY）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（QoS 1） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **请求字段：** 公共信封 + `taskId`。
- **回执字段：** `requestId`、`status`（任务状态或 `"unknown"`）、`alarms`（`string[]`）。只有明确返回 `[]` 时平台才答复“暂无告警”。

```json
{"requestId":"a1b2c3d4-0002-4000-8000-000000000002","status":"completed","alarms":["仓库发现疑似明火（09:12）"]}
```

---

### 4.8 `images` — 获取指定任务抓拍图片（MAY）

- **Topic**：请求 `inspection/v1/{deviceId}/requests`（QoS 1） → 回执 `inspection/v1/{deviceId}/replies`（QoS 1）
- **请求字段：** 公共信封 + `taskId` + `limit`（整数 `1`–`50`，用户未指定张数时平台默认传 `1`，期望返回**最近拍摄的 `limit` 张**，按时间倒序）。

```json
{
  "requestId": "a1b2c3d4-0003-4000-8000-000000000003",
  "action": "images",
  "expiresAt": 1893456004000,
  "taskId": "gw-task-201",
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
    { "url": "https://oss.example.com/patrol/gw-task-201/2.jpg?sig=...", "label": "东门 09:15" },
    { "url": "https://oss.example.com/patrol/gw-task-201/1.jpg?sig=...", "label": "转角咖啡 09:11" }
  ]
}
```

---

## 5. 异步主动上报事件

主动事件为网关单向发布（**QoS 1，`retain = false`**），平台在启用对应开关后实时消费并推送前端：

### 5.1 单次任务事件（`inspection/v1/{deviceId}/task-events`）

平台通过 `TASK_DEVICE_PROTOCOL=task-id-v1` 开启。用于实时推送单次任务的执行中、完成、取消、失败及检测结果。

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| --- | --- | --- | --- |
| `taskId` | string（1–256 字符） | 是 | 与 `create` 回执一致的设备任务 ID |
| `status` | `"queued"` \| `"accepted"` \| `"running"` \| `"completed"` \| `"canceled"` \| `"cancelled"` \| `"failed"` | 是 | 当前状态（平台具备状态单调保护，迟到的旧事件不会覆盖已终态任务） |
| `run_id` | string (UUID) | 推荐 | 原样回传平台下发时的 `run_id`，用于扩展对账 |
| `reason` | string | 否 | 失败或被抢占/取消的原因 |
| `results` | `string[]` | 完成时推荐 | 各点位检测结果文本数组 |

```json
{
  "taskId": "gw-task-201",
  "run_id": "c12ecf70-6f2f-4d1c-a9ce-08cd7758a479",
  "status": "completed",
  "results": [
    "第 1 站 转角咖啡：开关窗检测正常",
    "第 2 站 东门：发现少量落叶"
  ]
}
```

### 5.2 定时运行事件（`inspection/v1/{deviceId}/run-events`）

平台通过 `SCHEDULE_DEVICE_PROTOCOL=run-id-v1` 开启。按 `run_id` 关联到具体的定时计划实例。

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| --- | --- | --- | --- |
| `run_id` | string (UUID) | 是 | 平台下发时分配的 UUID |
| `status` | `"running"` \| `"completed"` \| `"skipped"` \| `"failed"` \| `"canceled"` \| `"cancelled"` \| `"conflict_cancelled"` | 是 | 运行状态 |
| `reason` | string | 否 | 跳过、失败或冲突取消的原因（如 `"电量低于阈值"`、`"目标点不可达"`） |

```json
{
  "run_id": "f11506fd-8c90-4c95-b5d3-12667943c9f0",
  "status": "skipped",
  "reason": "执行前电量不足"
}
```

---

## 6. 关键业务交互流程

### 6.1 单次任务下发与优先级打断流程

1. 平台生成人工确认卡片前，先发一次 `device_status` 获取设备实时状态与当前任务优先级。
2. 用户点击确认按钮后，平台**绕过缓存**再次发 `device_status` 复查；若设备状态、正在运行的 `device_task_id` 或其 `priority` 发生变化，平台刷新卡片要求用户重新确认，不直接下发。
3. **直接下发**：调用 `create`（带 `run_id`、`run_kind: "one_off"`），由机器狗按优先级排队或调度；若回执超时，平台进入“待核实”状态，不自动重发。
4. **用户显式选择打断**：
   - 平台先对旧 `device_task_id` 调用 `cancel`；
   - 若回执 `canceled`/`cancelled`，立即调用 `create` 提交新任务；
   - 若回执 `accepted`/`pending`/`cancelling`，平台在 8 秒内轮询 `device_status`，确认 `state === "idle"` 后再调用 `create`；
   - 若取消被拒或 8 秒内未确认空闲，**终止本次新任务下发**并向用户反馈。

### 6.2 定时任务提前下发与改版流程（启用定时协议时）

1. 平台按站点时区，在计划执行日期**前一日同一时间**生成固定 `run_id` 并调用 `create`（不带 `run_kind`），失败最多重试 5 次（间隔 5 分钟，复用同一 `run_id`）。
2. 修改/暂停/删除定时规则时，平台对尚未到点的 Run 调用 `cancel_pending`；只有收到 `cancelled` 后才生成替代 Run，收到 `already_started`/`completed` 则保留原执行结果不重复下发。
3. 计划时间到达后，平台监听 `run-events` 并按 `status(taskId=run_id, run_id=run_id)` 核对终态，超时 30 分钟仍无法核对则标记状态未知并告警。

---

## 7. 现场点位资料清单（需机器狗侧提供）

现场正式库的点位表初始为空。在进行移动巡检联调前，请机器狗侧提供以下现场点位资料，以便导入平台配置并完成双方坐标/能力核对：

| 字段 | 说明 | 示例 |
| --- | --- | --- |
| 点位编号 / ID | 稳定唯一编号 | `p1` / `1号点` |
| 标准名称 | 业务展示名称 | `转角咖啡` |
| 常用别名 | 便于口语匹配（可选） | `咖啡店、咖啡厅、一号点` |
| 所属区域 | 区域分组名称 | `东区` |
| 坐标与坐标系 | 经纬度或局部地图坐标、**明确坐标系（WGS-84 / GCJ-02 / 局部建图坐标）、楼层及地图版本** | `lat: 39.101, lng: 117.101`（坐标系待确认） |
| 支持的检测能力 | 每个点位固定支持的检测编码 | `window`（开关窗） |
| 报警方式 | 该点位触发异常时的告警机制（可选） | 语音播报 / 平台推送 |
| 可达设备范围 | 哪些 `deviceId` 可执行该点位 | `["dog-001"]` |
| 默认巡检路线顺序 | 预设默认路线的点位排列顺序 | `p1 → p2 → ... → p8` |

---

## 8. 分阶段联调验收步骤

1. **阶段一 · TLS 连接与权限核对**
   - 网关使用 `tjgd-mqtt-ca.crt` + `gateway-01` + `Client ID: robotdog-master` 连接 `47.93.132.27:8883`（MQTT 5.0），订阅 `inspection/v1/dog-001/requests`（QoS 1）。
   - 平台侧在 EMQX 确认客户端在线与订阅主题无误。
2. **阶段二 · 只读状态查询验收（`device_status`）**
   - 平台发起 `device_status`，网关在 `inspection/v1/dog-001/replies` 回传同 `requestId` 的真实状态、电量、当前任务与队列。
   - 双方核对收发原始 JSON、页面展示及实体机器狗真实状态。
3. **阶段三 · 单次任务全链路验收（`create` / `status` / `cancel` / `task-events`）**
   - 完成第 7 节现场点位与坐标系核对后，依次验证：空闲立即下发、多点顺序执行、不支持能力拦截、忙碌优先级打断、任务进度查询、取消任务、`task-events` 终态上报、过期请求拒绝及 `run_id` 重试幂等。
4. **阶段四 · 告警、图片与定时任务验收（按实际开放能力）**
   - 依次验收 `device_alarms`、`alarms`、`images`（默认 1 张及超量返回 `total`）。
   - 确认支持提前预约、时钟同步、`run_id` 持久化幂等与 `cancel_pending`/`run-events` 后，平台开启 `SCHEDULE_DEVICE_PROTOCOL=run-id-v1` 联合验收。

---

## 9. 联调前待机器狗侧确认清单

请机器狗侧工程师在联调前填写下表并附实际报文样例（如有字段名或枚举差异，平台可在适配层兼容，请在答复中注明）：

| 编号 | 待确认事项 | 平台当前默认假设 | 机器狗侧答复 |
| --- | --- | --- | --- |
| Q-01 | `state` 四种状态（`idle`/`busy`/`returning`/`charging`）的判定边界，是否存在其他状态值？ | 仅识别 4 种；未知状态阻止移动下发 | |
| Q-02 | `device_status` 能否同时返回 `current_task` 与 `pending_tasks`，并按 `null` / `[]` / 省略区分三态？ | 严格按三态解析 | |
| Q-03 | `device_task_id` 是否全生命周期不变？平台传入的 `run_id` 能否在回执、快照、查询和事件中原样回传？ | 依赖 `device_task_id` 操作、依赖 `run_id` 精确对账 | |
| Q-04 | `create` 的 `run_id` 去重能否持久化（网关重启后仍防重复执行），保留时长多久？ | 要求持久幂等 | |
| Q-05 | 导航坐标采用何种坐标系（WGS-84 / GCJ-02 / 机载局部坐标）？是否需传楼层、地图版本，或改用内置点位编号？ | 当前按 `lat`/`lng` + `pointId` 下发 | |
| Q-06 | 是否支持 `create` 传多点位及逐点 `detection`？`count`（执行次数）与 `priority`（排队/抢占）实际支持到什么程度？ | 传有序 `points`、`count`、`priority` | |
| Q-07 | `cancel` 是否允许取消非本平台发起的外部任务？取消回执如何区分“已停 / 取消中 / 已结束 / 不存在 / 拒绝”？ | 按第 4.4 节枚举区分 | |
| Q-08 | `task-events` / `run-events` 主动上报是否支持？断线重连后是否会补报未送达事件？ | 支持事件则开启协议开关，否则以查询降级 | |
| Q-09 | 是否支持提前 1 天下发带时区 `startAt` 的定时任务及 `cancel_pending`？设备时钟是否走 NTP？ | 定时协议开启前须确认 | |
| Q-10 | `device_alarms` / `alarms` / `images` 哪些接口可开放？图片 URL 是否为公网或内网 HTTP(S) 可直接加载地址及鉴权方式？ | 缺失接口按“设备未提供”降级展示 | |

# 机器狗网关 MQTT 接口 v1

适用双方为巡检智能体平台和机器狗 Ubuntu 网关。本文定义正式接入协议，供网关侧实现和双方验收。公网 Broker 已通过两个客户端的 TLS 收发验证，设备动作、状态和报文仍须逐项通过真机验收。示例中的电量、任务和标识仅用于说明格式。

## 1. 接入信息

| 项目 | 约定 |
|---|---|
| Broker | `47.93.132.27`，端口 `8883`，MQTT 5.0 over TLS |
| 服务器身份 | 平台另附 `tjgd-mqtt-ca.crt`。网关信任该 CA，同时校验服务器证书中的 IP 地址。 |
| 客户端认证 | 平台为每个网关单独分配 MQTT 用户名和密码，通过单独渠道交付。 |
| Client ID | 设备侧已确认首台网关使用 `robotdog-master`，重连沿用。其他网关和平台侧模拟客户端各用独立的 Client ID。 |
| 设备 ID | 平台分配并与实际机器狗绑定，出现在 Topic 中。下文以 `dog-001` 为例，上线前确认其与实体设备的对应关系。 |
| 编码 | Payload 为 UTF-8 JSON 对象。各主题均关闭 Retain。单条上行报文须在 1 MiB 以内。 |

## 2. 主题与权限

将下表中的 `{deviceId}` 替换为平台分配的设备 ID。网关订阅和发布时使用完整主题。

| Topic | 网关操作 | 消息用途 | QoS |
|---|---|---|---|
| `inspection/v1/{deviceId}/requests` | 订阅 | 平台查询状态、下发或取消任务 | 网关以 1 订阅。平台查询以 1 发布，有副作用的操作以 0 发布 |
| `inspection/v1/{deviceId}/replies` | 发布 | 对一条具体请求的业务回执 | 1 |
| `inspection/v1/{deviceId}/task-events` | 发布 | 单次任务主动上报 | 1 |
| `inspection/v1/{deviceId}/run-events` | 发布 | 定时巡检某次运行的主动上报 | 1 |

网关账号只授予其负责设备的上述权限。平台账号权限方向相反，订阅过滤器使用 `inspection/v1/+/replies` 和相应的事件过滤器。事件功能由平台按设备侧能力启用。首次只读联调只需请求和回执两个主题。

## 3. 第一项验收：查询设备状态

平台向 `inspection/v1/dog-001/requests` 发布下列结构。实际请求会生成新的 UUID，`expiresAt` 为本次请求的到期时间，单位为 Unix 毫秒。请勿重放示例时间戳。

```json
{"requestId":"d773c17b-b028-448c-8bf4-fbdecacaba64","action":"device_status","expiresAt":1893456002000}
```

网关在 `inspection/v1/dog-001/replies` 返回同一个 `requestId`，把状态字段直接放在 JSON 顶层。

```json
{"requestId":"d773c17b-b028-448c-8bf4-fbdecacaba64","state":"idle","battery":76,"current_task":null,"pending_tasks":[]}
```

| 字段 | 约定 |
|---|---|
| `state` | 已定义 `idle` 空闲、`busy` 执行中、`returning` 返航、`charging` 充电。遇到无法映射的设备状态，反馈其原始含义。 |
| `battery` | 电量百分数，范围 0–100；取不到时省略。 |
| `current_task` | 有任务时返回对象，确认没有任务时返回 `null`，无法判断时省略。 |
| `pending_tasks` | 队列已知为空时返回 `[]`；有任务时按排队顺序返回对象数组，无法取得时省略。 |
| 任务对象 | 使用 `device_task_id` 标识该任务；平台提交的任务回传 `platform_run_id`。可附 `name`、`status`、`priority`、`progress`、`started_at`。 |

设备状态查询默认等待 2 秒，超时可重试一次。平台按照设备 Topic 和 `requestId` 共同匹配回执。对端没有回复时，界面应显示状态未取得。MQTT 的 PUBACK 仅代表协议投递确认。

## 4. 任务与查询操作

每条请求均包含 `requestId`、`action` 和 `expiresAt`。每条回执都原样带回对应的 `requestId`。以下字段均与公共字段处在同一层。

| action | 平台另外发送 | 网关回执 |
|---|---|---|
| `create` | `run_id`、有序 `points`、`startAt`、`priority`、`count`；单次任务另带 `run_kind: "one_off"` | 接受时返回 `taskId`、`run_id`、`status`；典型值为 `accepted`、`queued`、`running`。拒绝返回 `status: "rejected"` 和 `reason`。 |
| `status` | `taskId`，定时运行核对时还可能携带 `run_id` | `status`，有数据时返回 `progress`、`results`；有运行标识时回传。查不到时返回 `unknown`。 |
| `cancel` | `taskId` | `canceled` 表示已取消；`accepted`、`pending` 或 `cancelling` 表示取消尚待确认。拒绝时附 `reason`。 |
| `cancel_pending` | 待撤销的定时运行 `run_id` | 原样回传 `run_id`。成功撤销返回 `cancelled`，已启动返回 `already_started`，已完成返回 `completed`。 |
| `device_alarms` | 无业务参数 | `status` 和字符串数组 `alarms`。 |
| `alarms` | `taskId` | 任务的 `status` 和字符串数组 `alarms`。 |
| `images` | `taskId`、`limit`（1–50） | `status`、`images` 数组、可选 `total`。图片条目含 `url`、可选 `label`。 |

`interrupt` 为脚本中预留的独立打断动作。当前业务确认流程用 `cancel`，独立打断能力另行约定。

**执行约束。** 网关执行前校验请求时效，对过期写请求返回拒绝和原因。重复的 `requestId` 返回原回执；相同 `run_id` 的创建请求对应同一次任务，重连后仍须避免重复执行。同一台设备上 `taskId` 在任务全生命周期保持稳定。平台对普通写请求使用 QoS 0，回执超时会进入待核实流程。

**路线和时间。** `points` 按实际执行顺序传递，每项含 `pointId`、`lat`、`lng`、`detection`；`startAt` 带时区；`priority` 使用 `low`、`normal`、`high`。双方先核对现场地图、坐标系、点位对应、检测能力和设备时钟，再做移动任务验收。请设备侧反馈无法映射的字段、支持范围和替代方案。

## 5. 主动事件和验收顺序

单次任务通过 `task-events` 回传设备的 `taskId`、原始 `run_id` 和状态；定时任务通过 `run-events` 按平台分配的 `run_id` 关联。事件可附 `reason`，完成时可附字符串数组 `results`。下列为两个独立事件。

```json
{"taskId":"gw-task-301","run_id":"0e22a369-c0c8-42ac-9afd-c5b10d1bd9f8","status":"completed","results":["点位 A 检查完成"]}
```

```json
{"run_id":"f11506fd-8c90-4c95-b5d3-12667943c9f0","status":"failed","reason":"目标点不可达"}
```

1. 网关使用分配的身份连接，平台在 EMQX 中核对 Client ID 和订阅主题。
2. 平台发起一次 `device_status`，双方按 `requestId` 核对收发原文，并对照现场的真实电量和任务状态。
3. 按双方确认的现场点位验证单次创建、状态、完成事件、取消和重复请求。验收定时运行时再验证计划时间、运行事件和待执行取消。
4. 对有差异的接口，设备侧提供实际请求或回执样例、字段含义和可支持行为，由双方记录适配决定。

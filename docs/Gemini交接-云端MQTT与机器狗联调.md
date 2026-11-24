# 给 Gemini 的项目交接：巡检智能体、云端 MQTT 与机器狗网关

**截至 2026-11-24。** 平台方已在云服务器部署 EMQX，本地 Windows 智能体已具备正式 MQTT 接入入口。公网 TLS 收发已通过；手动模拟网关已收到正式状态查询并返回模拟值。最新网页截图显示本轮未取得回执，同时保留上次确认的充电状态。接下来要配对留存一次新查询的网页和网关记录，然后与 Ubuntu 真网关做首次只读联调。

## 1. 已落地的链路和分工

| 位置 | 实现与归属 |
|---|---|
| 阿里云 ECS | Ubuntu 20.04.6，Docker 容器 `tjgd-emqx`，镜像 `emqx/emqx-enterprise:6.3.3`。早期文档曾建议直接拉 5.8.6；实际部署采用 Windows 拉取 linux/amd64 镜像、导出上传、服务器导入的路径。 |
| 公网接入 | `mqtts://47.93.132.27:8883`，MQTT 5.0。使用私有 CA 签发带服务器 IP 身份的证书，客户端信任该 CA 并校验 IP。设备侧已确认支持。管理页 18083 和原 MQTT 1883 发布在服务器回环地址，管理页可经 SSH 转发访问。 |
| 智能体工作站 | 项目在 `E:\tjgd-agent`，智能体与网页运行在 Windows 本机。现场模式经 TLS 直连 ECS。云 Broker 的生命周期独立于本机 npm 进程和 SSH 窗口。 |
| 机器狗侧 | Ubuntu 网关作为 MQTT 客户端，由设备团队配置、启动并接入实际机器狗。平台提供 Broker、账号、权限、CA 证书和正式接口约定。设备团队据此实现；确有差异时用实际报文协商调整。 |

[部署入口](../deploy/mqtt-broker/deploy.py) 配合 [服务器 TLS 配置脚本](../deploy/mqtt-broker/enable_tls.py) 完成 TLS 切换。部署输出记录了切换时保留的旧容器 `tjgd-emqx-before-ip-tls`。工作站上的 `verify` 已报告证书链和 IP 校验通过、TLS 1.3、公网 MQTT 5.0 认证发布订阅通过。当时验证使用 `broker-test` 测试账号。日常联调使用下表中的业务身份。可交付设备侧的证书是[项目内 CA 公共证书](../deploy/mqtt-broker/tjgd-mqtt-ca.crt)。密码单独交付，私钥留在保管端。

## 2. 身份、设备与接口

| 角色 | MQTT 用户名 | Client ID 或设备标识 |
|---|---|---|
| 平台智能体 | `agent-local` | 平台使用自己的 MQTT 连接。 |
| Ubuntu 真网关 | `gateway-01` | 设备方确认 Client ID 为 `robotdog-master`。平台登记的设备 ID 为 `dog-001`，网页名称“现场一号狗”。 |
| Windows 手动模拟网关 | 同一个 `gateway-01` | Client ID 为 `tjgd-manual-gw-01`，模拟同一台 `dog-001`。仅在真网关离线时使用。 |

用户已在 EMQX 配置两个业务账号及权限。首次状态查询的消息方向如下。

| Topic | 发布方 → 订阅方 | 业务含义 |
|---|---|---|
| `inspection/v1/dog-001/requests` | 平台 → 网关 | 平台发 `action=device_status`，附本次 `requestId` 和 Unix 毫秒到期时间 `expiresAt`。 |
| `inspection/v1/dog-001/replies` | 网关 → 平台 | 顶层 JSON 回传同一 `requestId` 和设备字段。平台按目标设备的 Topic 与请求 ID 匹配。 |

查询和回执使用 QoS 1、Retain 关闭。平台订阅 `inspection/v1/+/replies`；网关订阅本设备的完整请求 Topic。单次任务和定时运行的主动上报分别使用 `task-events`、`run-events`。本机现场配置当前未启用两个事件协议开关。接口还定义了任务创建、状态、取消等操作，真机支持程度需逐项验收。设备团队以[机器狗网关 MQTT 接口 v1](./机器狗网关-MQTT接口-v1.md) 为准；[设备接口确认文档](./device-interface-confirmation.md)另保留了早期模拟器的历史对照。

## 3. 工程中已有的入口和隔离

| 用途 | 可核对的实现 |
|---|---|
| 现场平台 | [package.json](../agent/package.json) 的 `npm.cmd start` 读取本项目 `.env` 后进入 [server.js](../agent/server.js)。使用 MQTT 5.0、项目 CA 和终端输入的 `MQTT_PASSWORD`。本机当前网页端口为 8080。 |
| 数据隔离 | 本机容器 `tjgd-agent-dev-pg` 提供 PostgreSQL。内部 Demo 用 `tjgd_agent`，现场平台用 `tjgd_agent_live`。现场设备清单来自 `GATEWAY_DEVICES`，现场目录初始点位和默认路线为空。[设备目录](../agent/backend/catalog.js) · [数据库初始化](../agent/backend/store.js) |
| 消息处理 | [device.js](../agent/backend/device.js) 为现场模式选择 `inspection/v1`，为内部 Demo 选择 `inspection/demo`，并完成订阅授权检查和请求关联。[设备查询服务](../agent/backend/device-query-service.js) 负责超时、重试、短时缓存，以及失败时保留最后一次已知状态。 |
| 本机代替真网关 | [manual-gateway.js](../agent/scripts/manual-gateway.js) 使用云端 8883、项目 CA 和网关账号，等待一次未过期的 `device_status`。回充电、电量 73、无任务后退出。它用于验证正式通信路径。 |
| 内部功能回归 | [local.ps1](../agent/local.ps1) 启动 [demo.js](../agent/demo.js)，在本机开启临时 Broker 和两台模拟狗。保留独立的演示数据、点位与主题，供日后开发回归使用。两个模式共用 PostgreSQL 容器，停止 Demo 会停掉该容器。 |

## 4. 已有证据与下一次验收

1. **公网传输已验证。** ECS 服务端检查及 Windows 公网验证均成功，包括证书链、IP 身份和认证收发。
2. **模拟网关收发已观察到。** 终端打印收到 `inspection/v1/dog-001/requests`，随后在 `replies` 回同一请求 ID。模拟回执为 `state=charging`、`battery=73`、`current_task=null`、`pending_tasks=[]`。
3. **网页有上次已知状态，本轮缺少新回执。** 用户截图明确显示“本次未取得回执”和“最后一次确认于 16:12：正在充电”。该表现与单次模拟器已退出后再次查询相符。截图未携带 requestId，无法凭此把 16:12 的记录与某个具体报文绑定。复验时等模拟器显示“等待”后只触发一次查询，同时保存终端和网页结果。
4. **真机待验。** 停止模拟网关，由设备侧用 `robotdog-master` 上线并订阅。平台发一次只读状态查询，双方按同一 requestId 对照收发、网页和现场真实状态。之后核实点位、坐标、设备能力及事件协议，再验收任务下发、完成与取消。模拟电量 73% 仅用于识别测试数据。

日常重启、三个运行场景的 PowerShell 命令、成功判据和停止步骤见[巡检智能体启动与联调手册](./巡检智能体启动与联调手册.md)。

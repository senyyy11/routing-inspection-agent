# 巡检对话智能体 — 语音交互模块设计方案

- **日期**：2026-12-01
- **状态**：待审阅确认
- **适用范围**：Web 对话工作台语音输入（ASR）与语音播报（TTS）能力接入
- **关联文档**：
  - [项目现状与启动运行手册.md](../../项目现状与启动运行手册.md)
  - [智能体架构升级设计方案与实施计划.md](../../智能体架构升级设计方案与实施计划.md)

---

## 一、背景、目标与使用场景

### 1.1 背景与目标
巡检智能体后续将部署至云服务器（与现有云端 EMQX MQTT Broker 同机部署）。现场操作员使用运行 Ubuntu 系统的手持游戏手柄（自带麦克风与扬声器），通过浏览器访问云端 Web 工作台与智能体交互。

本模块目标是在 Web 工作台中补齐与 Gemini 网页端体验一致的语音闭环，支持操作员全程通过语音完成“查询、发起巡检、修改参数、确认/撤回任务卡片、取消任务”：
1. **点击即说、再点即发**：用户在输入框点击麦克风按钮开始说话，说完后再次点击结束录音；系统完成语音识别后**直接自动发送**，并将识别出的文字正常展示在用户消息气泡中（若达到 60 秒单次录音上限，则停止录音并将识别文字**填入输入框而不自动发送**，避免话没说完被强行下发）。
2. **只播报最终回复 + 语音确认任务卡片**：智能体照常在页面流式展示思考过程、最终回复及确认卡/任务卡片，同时将**最终回复正文**转为语音通过手柄扬声器播报；当弹出 60 秒任务/取消/定时确认卡时，播报简要核对提示，并支持操作员直接通过语音口令（如“确认下发”“取消本次下发”或直接说出修改内容）完成确认、修改或取消，无需伸手点击屏幕。
3. **轻云端、强隔离**：手柄端仅用浏览器负责麦克风采集与扬声器播放，不安装本地语音客户端；Node 后端统一代理调用外部商业语音 API，不占用云服务器 GPU/高额 CPU，不向前端暴露任何 API Key，并完整保留现有安全确认与设备互斥护栏。

### 1.2 目标、非目标与反目标

| 类别 | 明确界定 |
| --- | --- |
| **目标（Goals）** | 1. 接入外部商业 ASR/TTS API（主目标为**字节跳动火山引擎 / 豆包语音 `volcengine`**，架构同时兼容标准 OpenAI 音频接口 `openai-compat` 与本地开发联调 `mock`）。<br>2. 浏览器端无插件录制成 16kHz 单声道 WAV，后端与本机零 `ffmpeg` 依赖。<br>3. 巡检专有名词增强（自动注入当前点位库/设备名上下文 + 轻量拼音同音纠偏）。<br>4. 仅播报最终回复，严格跳过思考过程（`thinking_step` / `thinking_delta`）与中间阶段提示（`stage`）。<br>5. 支持对当前未过期的 60 秒任务确认卡通过语音/对话口令完成确认、撤回或修改。<br>6. 流式分句播报、防回声即时打断（点麦克风立即停播）、浏览器自动播放解锁、静音开关与单条重播。<br>7. 未配置语音环境变量或语音 API 异常时完全平滑降级，不影响现有纯文字与卡片操作。 |
| **非目标（Non-Goals，即本期明确不做）** | 1. **不做云端固定 IP 的 HTTPS 证书与反代部署方案**（已约定后续单独讨论；本模块前端仅做好非安全上下文检测与明确错误提示）。<br>2. **不做说话过程中输入框“实时逐字蹦字”的流式 ASR**（方案 B，留作后续平滑演进项）。<br>3. **不做语音唤醒词与声纹识别**（操作员直接按手柄页面上的麦克风按钮触发即可，不需要常驻后台听“你好小狗”）。<br>4. **不允许绕过 60 秒确认卡直接下发机器狗**（安全护栏不可绕过：必须先生成确认卡并播报核对摘要，再由操作员通过语音说“确认下发”或点击按钮完成二次确认，绝不允许一句“去巡检一号主变”不经确认直接下发）。<br>5. **不做历史音频存储**（录音与合成音频仅用于本次识别和播报，在请求结束后即丢弃，不保存音频文件、不入数据库；聊天记录照常只保存文字）。 |
| **反目标（Anti-Goals）** | 1. 即使技术上能出声，**朗读出思考过程、Markdown 语法符号或原始 JSON** 属于失败体验。<br>2. 扬声器播报未停就被麦克风重新录进去形成回声死循环，属于失败体验。<br>3. 语音 API 超时、欠费或断网导致**正常文字对话、确认卡点击或机器狗任务控制被阻塞**，属于严重缺陷。<br>4. 在云端引入重型本地语音模型或 `ffmpeg` 系统依赖，拖垮同机 EMQX / PostgreSQL。 |

---

## 二、约束与架构边界

1. **五层架构依赖边界（由 `agent/test/architecture.test.js` 强校验）**：
   - `llm/` 只能使用内置 `fetch` 与基础库，**禁止**导入 `agent/`、`harness/`、`backend/`、`ui/` 及基础设施包（`pg`/`mqtt`/`node:http` 等）。
   - `agent/` 允许导入 `llm/` 与 `pinyin-pro`，**禁止**导入 `harness/`、`backend/`、`ui/` 及基础设施包。
   - `backend/` 负责配置、HTTP 路由、服务装配，可导入 `llm/`、`agent/`、`harness/`，**禁止**导入 `ui/`。
   - `ui/` 允许导入 `agent/` 纯工具模块，**禁止**导入 `backend/`、`harness/` 及 Node 基础设施包。
2. **零外部二进制依赖**：保持当前纯 Node.js 24 ESM + React 19 + esbuild 技术栈，不新增 `ffmpeg`、不引入重型 SDK（所有外部商业语音 API 统一走 Node 原生 `fetch` / `FormData`）。
3. **密钥与网络安全**：
   - **API Key 仅留在服务端环境变量（`agent/.env`）**：无论本机开发还是云服务器部署，语音 API Key 都配在后端 `agent/.env` 中（与现有的 `MODEL_API_KEY` 配置方式完全一致），绝不打包进前端 JS 或通过接口返回给浏览器。
   - **TTS 音频统一由后端透传给浏览器**：无论上游语音平台是直接返回音频字节流、Base64 音频字段，还是返回临时音频下载链接，均由后端统一解析（若遇临时下载链接，先做协议与主机白名单 SSRF 校验并禁止重定向再由后端代取）后以二进制音频流返回给手柄浏览器。这样手柄全程只与自有服务器通信，既不要求手柄直连外部对象存储，也能避免后续页面上 HTTPS 后因拉取 `http://` 资源被浏览器拦截（混合内容拦截）。
4. **默认零侵入**：当后端 `.env` 未配置语音 API Key 时，`GET /api/voice/config` 返回 `{ enabled: false, asrEnabled: false, ttsEnabled: false }`，前端页面**自动隐藏麦克风和自动播报按钮**（避免页面上出现点了就报错的无效按钮），现有 147+ 测试及启动脚本零变化。

---

## 三、方案比选与选型结论

### 3.1 技术路线对比

| 维度 | **方案 A：HTTP 整段录音识别 + 流式分句 TTS（已选定）** | 方案 B：WebSocket 实时流式 ASR + 流式 TTS | 方案 C：端到端语音大模型（Omni / Realtime） |
| --- | --- | --- | --- |
| **交互体验** | 点麦克风录音 → 再点停止 → 约 0.5–1.5 秒识别后自动发出 → 回复首句生成即开始播报 | 说话时输入框实时蹦字，停止即发；回复边生成边播 | 类似实时打电话 |
| **与现有架构契合度** | **极高**：完全复用现有纯 HTTP + SSE 架构，不改对话主链路 | 中：需在 `http.js` 新增 WebSocket 服务与双向代理 | **极低**：绕开现有槽位草稿、点位匹配与 60 秒确认卡 |
| **弱网与现场稳定性** | **高**：单次短请求，失败可清晰提示重试 | 中：户外 Wi-Fi/4G 需复杂断线重连状态机 | 低：高并发长连接且安全不可控 |
| **供应商可替换性** | **极强**：几乎所有主流厂商均支持 HTTP ASR/TTS | 弱：各家流式 WebSocket 私有协议互不兼容 | 弱：强绑定单一闭源模型 |
| **决策结果** | **选定落地** | 留作后续平滑升级项（仅替换 ASR 通道即可） | **否决**（工业巡检控制风险不可控） |

### 3.2 商业语音 API 平台选型与可插拔适配设计

结合项目后续将主脑模型、Embedding 模型与语音模型统一收敛到**字节跳动（火山引擎 / 豆包体系）**的规划，后端采用可插拔 Provider 适配架构（所有上层业务仅依赖 `voiceClient.transcribe()` 与 `voiceClient.synthesize()` 两个统一方法）：

- **主目标适配：字节跳动火山引擎 / 豆包语音（`volcengine`）**
  - **接口形态**：火山引擎语音服务（`https://openspeech.bytedance.com`）采用基于应用凭据的鉴权体系（`AppID` / `Access Token` / `Resource ID` 或 `Cluster`），与主脑大模型（火山方舟 `ark.cn-beijing.volces.com`）的单个 Bearer API Key 不同，因此在配置层提前预留标准火山引擎凭据字段。
  - **模型选型建议（待选定具体模型后填入报文）**：
    - **ASR**：优先选用支持直接提交音频二进制/Base64 的 **HTTP 极速版 / 一句话识别**接口（无需额外购买对象存储 TOS 中转，延迟低），支持开启 `enable_itn`（数字规范化）与热词/上下文参数。
    - **TTS**：优先选用 **HTTP 一次性合成 / 单向流式接口**（返回 Base64 或音频二进制流，支持 `mp3` / `wav`），中文播报自然度高。
  - **解耦开发策略**：首轮开发直接搭建好 `volcengine` 适配插槽与完整凭据配置、错误码映射及统一接口；在最终字节模型 ID 与具体 HTTP 路径敲定前，可通过 `openai-compat` 或 `mock` 适配器先完成 90% 前后端工程的联调与验收，确定模型后仅需补齐 `volcengine` 适配器内的具体请求/响应解析代码，其他模块零改动。
- **内置标准适配：OpenAI 音频兼容接口（`openai-compat`）**
  - **ASR**：`POST {baseUrl}/audio/transcriptions`（`multipart/form-data`，传入 `file`、`model`、`language`、`prompt`）。
  - **TTS**：`POST {baseUrl}/audio/speech`（JSON body，返回音频字节流，支持 `mp3` / `wav`）。
- **内置本地联调适配：`mock`（仅开发/测试用途）**
  - 在未填入真实商业密钥时，支持通过 `VOICE_PROVIDER=mock` 启动本地端到端 UI 联调（ASR 返回固定/可配置测试文本，TTS 生成可播放的短静音或提示音 WAV），便于独立验证录音、60 秒填框、防回声与界面交互。
- **解耦方式**：ASR 与 TTS 各自独立配置 Provider（默认共用一套 `VOICE_*` 变量，必要时可独立覆盖 `VOICE_ASR_*` / `VOICE_TTS_*`），切换厂商只改 `.env`，零业务代码改动。

---

## 四、总体架构与端到端数据流

### 4.1 五层模块落位图

```mermaid
flowchart TB
    subgraph UI["ui/ 前端层 (浏览器)"]
        Chat["chat.jsx / message.jsx\n麦克风按钮 · 自动播报开关 · 停止/重播"]
        Rec["voice-recorder.js\n16kHz 单声道 WAV 录制"]
        Play["voice-player.js\n文本净化 · 按句切分 · 播报队列 · 打断防回声"]
    end

    subgraph Backend["backend/ 传输与装配层"]
        Http["http.js\nGET /api/voice/config\nPOST /api/voice/asr\nPOST /api/voice/tts"]
        VS["voice-service.js\n热词装配 · 纠偏编排 · 音频限流 · 指标埋点"]
        Cfg["config.js\nparseVoiceConfig()"]
        Srv["server.js\n装配并注入 voiceService"]
    end

    subgraph Agent["agent/ 领域语义层"]
        Term["semantic/voice-terminology.js\n热词构建 · 保守同音纠偏 · 活动卡片口令映射"]
    end

    subgraph LLM["llm/ 外部模型客户端层"]
        VC["voice-client.js\nVolcengine(字节) / OpenAI-Compat / Mock HTTP 适配器"]
    end

    subgraph Existing["现有核心对话与设备链路"]
        ChatSvc["chat-service → turn-orchestrator(新增活动卡口令映射) → pipeline → MQTT"]
    end

    Chat --> Rec
    Chat --> Play
    Rec -- "audio/wav" --> Http
    Play -- "{ text }" --> Http
    Chat -- "识别文本直接调用现有 send(text)" --> ChatSvc
    ChatSvc -- "SSE: answer_delta / delta / done\n(过滤 thinking_* / stage)" --> Play
    Http --> VS
    Srv --> Cfg
    Srv --> VS
    VS --> Term
    VS --> VC
```

### 4.2 端到端交互时序

```mermaid
sequenceDiagram
    participant U as 操作员(Ubuntu手柄)
    participant UI as 前端(chat.jsx + voice-*)
    participant BE as 云端后端(http.js + voice-service)
    participant API as 商业语音API(字节火山引擎/OpenAI兼容)
    participant AG as 现有智能体链路(/api/chats/:id)

    U->>UI: 1. 点击麦克风按钮
    UI->>UI: 解锁AudioContext + 立刻中止当前TTS播报(防回声)
    UI->>UI: 开始采集麦克风 PCM 并显示录音计时

    U->>UI: 2. 说完后再次点击按钮
    UI->>UI: 停止采集，前端编码为 16kHz 单声道 WAV
    UI->>BE: POST /api/voice/asr (audio/wav)
    BE->>BE: 从 pointCatalog 动态构建巡检热词上下文
    BE->>API: 调用 ASR 接口 (含热词 + WAV)
    API-->>BE: 返回原始转写文本
    BE->>BE: 保守同音纠偏 (pinyin-pro)
    BE-->>UI: 200 { text, rawText, corrected }

    UI->>AG: 3. 自动调用现有 send(text) (SSE)
    AG-->>UI: thinking_step / thinking_delta (前端仅展示, 不送TTS)
    AG-->>UI: answer_delta / delta (最终回复正文)
    UI->>UI: 净化Markdown并按句切分，入队TTS播放器
    loop 逐句顺序播报(预取下一句)
        UI->>BE: POST /api/voice/tts ({ text: 单句 })
        BE->>API: 调用 TTS 接口
        API-->>BE: 返回音频流/音频URL(后端代取)
        BE-->>UI: 200 audio/wav 或 audio/mpeg
        UI->>U: 手柄扬声器播放
    end
    AG-->>UI: done (含最终reply及可选card)
    UI->>UI: 刷出尾部残句；若含确认卡则追加简短确认语音提示
```

---

## 五、核心模块详细设计

### 5.1 配置设计（`agent/backend/config.js`）

新增 `parseVoiceConfig(env)`，挂载到 `loadConfig()` 返回对象的 `config.voice`：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `VOICE_ENABLED` | 自动推导 | 未设置时：若配齐有效 ASR 或 TTS 配置则自动启用；显式设为 `0`/`false` 时强制关闭。 |
| `VOICE_PROVIDER` | `volcengine` | 默认同时作为 ASR/TTS 供应商，可选 `volcengine` \| `openai-compat` \| `mock`。 |
| `VOICE_BASE_URL` | 按 provider 默认 | `volcengine` 默认 `https://openspeech.bytedance.com`；`openai-compat` 需配置；`mock` 无需配置。 |
| `VOICE_APP_ID` | 空（回退 `VOLC_SPEECH_APP_ID`） | 火山引擎应用 ID（`X-Api-App-Key` / `app.appid`），`volcengine` 必填。 |
| `VOICE_ACCESS_KEY` | 空（回退 `VOLC_SPEECH_ACCESS_KEY`） | 火山引擎访问令牌（`X-Api-Access-Key` / `token`），`volcengine` 必填。 |
| `VOICE_API_KEY` | 空 | `openai-compat` 模式的 Bearer 密钥（或用于火山新版单 Key 鉴权模式）。 |
| `VOICE_ASR_PROVIDER` / `VOICE_TTS_PROVIDER` | 继承 `VOICE_PROVIDER` | 允许 ASR 与 TTS 分别选用不同平台。 |
| `VOICE_ASR_BASE_URL` / `VOICE_TTS_BASE_URL` | 继承 `VOICE_BASE_URL` | 分别覆盖 ASR/TTS 基础地址。 |
| `VOICE_ASR_PATH` / `VOICE_TTS_PATH` | 按具体字节模型文档配置 | 火山引擎接口相对路径（如 `/api/v3/auc/bigmodel/recognize/flash`、`/api/v1/tts` 等），选定具体模型后无需改代码即可通过 `.env` 指定或按默认值对接。 |
| `VOICE_ASR_RESOURCE_ID` / `VOICE_TTS_RESOURCE_ID` | 空 | 火山引擎 `X-Api-Resource-Id`（如大模型 ASR/TTS 对应资源 ID）；旧版 TTS 可改配 `VOICE_TTS_CLUSTER`（如 `volcano_tts`）。 |
| `VOICE_ASR_API_KEY` / `VOICE_TTS_API_KEY` | 继承 `VOICE_API_KEY` | 分别覆盖 `openai-compat` 的 ASR/TTS 密钥。 |
| `VOICE_ASR_MODEL` | 空（按所选模型填写） | ASR 模型名（`openai-compat` 必填；`volcengine` 按所选模型填写，如 `bigmodel`）。 |
| `VOICE_TTS_MODEL` | 空（按所选模型填写） | TTS 模型名（`openai-compat` 必填；`volcengine` 按所选模型填写）。 |
| `VOICE_TTS_VOICE` | 按所选音色填写 | 播报音色 ID（如火山引擎 `voice_type` 或 `openai-compat` 音色名）。 |
| `VOICE_TTS_FORMAT` | `mp3` | 返回音频格式，支持 `mp3` / `wav`。 |
| `VOICE_ASR_TIMEOUT_MS` | `20000`（范围 2000–60000） | 单次 ASR 请求超时。 |
| `VOICE_TTS_TIMEOUT_MS` | `15000`（范围 2000–60000） | 单次单句 TTS 请求超时。 |
| `VOICE_ASR_MAX_BYTES` | `5242880`（5MB，范围 65536–20971520） | 单次上传音频上限（16kHz 16-bit 单声道 WAV 60 秒约 1.92MB，5MB 绰绰有余）。 |
| `VOICE_TTS_MAX_CHARS` | `400`（范围 50–1000） | 单次 TTS 请求最大字符数（防滥用或超长文本超时）。 |
| `VOICE_ASR_CONCURRENCY` | `2`（范围 1–20） | 进程内 ASR 最大同时在途请求数，超限立即返回 `429 VOICE_BUSY`（工程默认，按单台/少量手柄估算）。 |
| `VOICE_TTS_CONCURRENCY` | `4`（范围 1–40） | 进程内 TTS 最大同时在途请求数（满足单客户端“当前播报 + 预取下一句”并发并留余量），超限立即返回 `429 VOICE_BUSY`。 |

**关键校验约束**：
- 当 `VOICE_ENABLED` 未显式开启且未配置有效凭据（`VOICE_APP_ID`/`VOICE_ACCESS_KEY` 或 `VOICE_API_KEY`，且非 `mock`）时，**绝不抛错**，返回 `{ enabled: false, asr: { enabled: false, ... }, tts: { enabled: false, ... } }`，保证现有开发、测试、现场启动流程 100% 兼容。
- 仅当某项能力配置明显非法（如无效 URL、非法枚举、超时超界、或 `VOICE_ENABLED=true` 却缺少对应 Provider 必需凭据）时，在启动阶段给出明确中文报错。

---

### 5.2 语音模型客户端（`agent/llm/voice-client.js`）

纯 HTTP 客户端，采用与 `agent/llm/chat-client.js`、`embedding-client.js` 一致的工厂函数和依赖注入风格（可注入 `fetch` 与 `metrics`，便于 100% 离线单测）：

```js
createVoiceClient(voiceConfig, { fetch, metrics }) => {
  isAsrEnabled(): boolean,
  isTtsEnabled(): boolean,
  transcribe({ audioBuffer, mimeType, hotwordPrompt, signal }): Promise<{ text, latencyMs, provider, model }>,
  synthesize({ text, voice, format, signal }): Promise<{ audioBuffer, contentType, latencyMs, provider, model }>
}
```

#### 1. `volcengine` 适配器结构（字节火山引擎 / 豆包语音）
- **统一鉴权与请求头封装**：
  - 自动携带 `X-Api-App-Key`（`appId`）、`X-Api-Access-Key`（`accessKey`）、`X-Api-Resource-Id`（若配置）、`X-Api-Request-Id`（每次请求生成 UUID，便于火山控制台排障），并兼容 `Authorization: Bearer;{accessKey}`（用于 v1 TTS）。
  - 统一检查火山引擎状态码响应头 `X-Api-Status-Code`（如 `20000000` 为成功，鉴权/配额/参数错误映射为下方标准 `VoiceError`）。
- **ASR（预留极速版/一句话 HTTP 适配点）**：
  - 请求 `POST {asr.baseUrl}{asr.path}`，支持发送 Base64 编码的 16kHz WAV 音频，开启 `enable_itn: true`、`enable_punc: true` 并透传巡检热词/上下文参数（具体请求体字段在确定所选字节 ASR 模型版本后按对应官方文档补齐）。
- **TTS（预留 HTTP 合成适配点）**：
  - 请求 `POST {tts.baseUrl}{tts.path}`，支持解析：
    1. 响应 JSON 中的 Base64 音频字段（如 `data`），直接解码为 `Buffer`；
    2. 直接返回的音频二进制流（`audio/mpeg` / `audio/wav`）；
    3. 若所选字节接口返回临时音频 URL，先做 **SSRF 白名单校验**（仅允许 `http:`/`https:` 且主机名匹配 `tts.baseUrl` 同域或白名单域名、`redirect: 'error'`）再由后端代取透传。

#### 2. `openai-compat` 适配器细节（通用备选）
- **ASR**：使用 Node 原生 `FormData` + `Blob` 发送 `POST {asr.baseUrl}/audio/transcriptions`（字段：`file`、`model`、`language: 'zh'`、可选 `prompt: hotwordPrompt`），解析 `{ text }`。
- **TTS**：发送 `POST {tts.baseUrl}/audio/speech`（JSON：`{ model, input: text, voice, response_format: format }`），读取 `response.arrayBuffer()` 返回 `Buffer` 与对应 `contentType`（`mp3` → `audio/mpeg`，`wav` → `audio/wav`）。

#### 3. `mock` 适配器细节（本地开发/UI 联调）
- `transcribe()`：返回预设测试指令文本（支持通过环境变量覆盖，用于无外网密钥时验证整条录音→发送→确认卡链路）。
- `synthesize()`：生成一段标准可播放的轻量 16kHz 短提示音 WAV `Buffer`，用于验证浏览器自动播放解锁、流式分句队列与防回声打断。

#### 4. 错误分类（`VoiceError`）
统一映射上游状态码和超时，返回对用户友好的中文错误文案（不透传内部堆栈与密钥）：
- `VOICE_DISABLED`（503）：未启用语音功能
- `VOICE_BUSY`（429）：当前语音请求较多，请稍后重试（触发条件：我们后端本地同时正在处理的请求数达到 `VOICE_ASR_CONCURRENCY` / `VOICE_TTS_CONCURRENCY` 上限）
- `VOICE_AUDIO_TOO_LARGE`（413）：录音文件过大，请分段表述后重试
- `VOICE_INVALID_INPUT`（400）：音频格式不受支持或播报文本为空
- `VOICE_TIMEOUT`（504）：语音服务响应超时，请重试
- `VOICE_UPSTREAM_AUTH`（502）：语音服务鉴权失败，请检查后端密钥配置（触发条件：上游平台返回 `401/403` 或火山引擎鉴权错误码，通常是 `.env` 里的 AppID/Token/Key 填错、过期、余额不足或未开通该模型权限）
- `VOICE_UPSTREAM_RATE_LIMIT`（429）：语音服务请求频繁，请稍后重试（触发条件：上游平台自身返回 `429` 或限流错误码，表示超出了平台账号的每秒/每分钟调用配额）
- `VOICE_UPSTREAM_ERROR`（502）：语音服务暂不可用

---

### 5.3 巡检专有名词增强与活动卡片语音确认（`agent/agent/semantic/voice-terminology.js`）

#### A. 巡检专有名词增强（识别前注入 + 识别后同音纠偏）
采用**识别前上下文注入 + 识别后保守同音纠偏**双保险，直接复用现有 `pointCatalog` 与 `pinyin-pro` 依赖：

1. **识别前：`buildVoiceHotwordPrompt(catalog)`**
   - 动态汇总：
     - 当前已注册设备名（如 `现场一号狗`、`巡检一号狗`）
     - 当前站点全部区域名（去重）
     - 当前点位标准名与关键别名（去重，最多取前 60 个，总提示词控制在 800 字符以内防超限）
     - 高频巡检动作/检测术语（`巡检、默认路线、查看设备状态、返航、充电、取消任务、红外测温、表计读数、外观检查、告警、抓拍图片`）
   - 输出简洁指令，例如：
     `这是工业巡检场景的中文语音指令，请准确识别以下设备、区域、点位及术语：设备[现场一号狗]；区域[A区、B区]；点位[1号主变、配电室…]；术语[默认路线、红外测温…]。仅输出转写文本，不要解释。`
2. **识别后：`correctVoiceTranscript(text, catalog)`**
   - **针对什么场景**：工业巡检点位名常出现**同音错字**，例如点位表里标准名叫「一号主变」或「配电室」，语音识别 API 有时会听成同音字「一号助变」「一号驻变」或「配电式」。
   - **具体做法（示例）**：
     1. 提前把点位库里长度 `>= 3` 个汉字的实体名（如「一号主变」「配电室」「现场一号狗」）用 `pinyin-pro` 转成无声调拼音词典（`yi hao zhu bian` → `一号主变`）。
     2. 拿到 ASR 转写出的句子（例如“让一号狗去**一号助变**测温”），从左到右按词典词长逐段比对拼音：发现“**一号助变**”的拼音正好等于 `yi hao zhu bian`，且词典里唯一对应「一号主变」，就自动替换为「一号主变」，并记录 `corrections: [{ from: '一号助变', to: '一号主变' }]` 方便日志排查。
     3. **拼音冲突跳过规则**：如果站点里同时存在两个完全同音但字不同的实体（例如“东区一号闸”和“东区一号炸”），同一个拼音对应了 2 个实体，后端无法确定用户指哪一个，就**跳过不做自动替换**（绝不瞎猜），把原文交给后面现有的 `location-resolver` 弹出候选点位让用户选择。
   - **设计底线**：宁可漏纠，绝不误改；漏纠的情况仍会进入现有 `location-resolver`（含模糊拼音与编辑距离）与语义匹配兜底。

#### B. 活动确认卡的对话/语音确认映射（`matchPendingCardCommand(text, pending)`）
> **为什么要加这一段**：经核查现有代码，通过对话**发起修改草稿**和**发起取消请求**本身已支持，但**确认已弹出的 60 秒任务卡片**（真正下发、确认取消、确认定时规则）此前仅支持点击卡片按钮发送 `action: { type: 'confirm' }`。为满足手柄全程语音闭环，本模块补充确定性的对话确认映射。

- **触发前提**：仅当当前会话存在**未过期且处于 `proposed` 状态的活动确认卡**（`session.pending.state === 'proposed' && session.pending.expiresAt > Date.now()`），且用户本轮发的是纯文本（无论语音转文字还是打字）时触发。
- **确定性白名单匹配（绝不交给大模型猜测下发）**：去除首尾标点与空白后精确匹配：

| 卡片场景 | 匹配的语音/文字口令（白名单） | 映射成的原有确认操作 |
| --- | --- | --- |
| **普通下发确认卡**（`kind === 'submit'` 且非抢占） | `确认`、`确认下发`、`确认执行`、`好的确认`、`可以下发`、`下发吧` | `action: { type: 'confirm', choice: 'submit', ... }` |
| **抢占/打断运行中任务的下发卡**（`kind === 'submit'` 且 `mayPreempt`） | **必须明确说**：`确认打断`、`确认打断并下发`、`打断并下发`<br>*(若只说笼统的“确认/好的”，绝不自动打断，而是语音+文字提示“当前设备正在运行任务，如需打断请明确说‘确认打断并下发’”)* | `action: { type: 'confirm', choice: 'interrupt', ... }` |
| **取消任务确认卡**（`kind === 'cancel'`） | `确认`、`确认取消`、`确认取消任务`、`是的取消` | `action: { type: 'confirm', choice: 'cancel', ... }` |
| **定时规则确认卡**（`kind === 'schedule'`） | `确认`、`确认规则`、`确认定时`、`确认定时规则`、`确认下发` | `action: { type: 'confirm', choice: 'activate_schedule', ... }` |
| **设备暂不可用时的重检**（`device_state_at_confirm.state === 'unavailable'`） | `重新检查`、`重新检查设备状态`、`刷新状态` | `action: { type: 'confirm', choice: 'refresh', ... }` |
| **撤回/放弃当前卡片**（任意确认卡） | `取消本次下发`、`取消下发`、`不下了`、`不用了`、`撤回`、`取消提议`、`算了` | `action: { type: 'confirm', choice: 'dismiss', ... }` |
| **修改参数**（`kind === 'submit'` 且非抢占） | 1. 仅说 `修改参数`、`改一下参数`、`我要修改` → 映射为 `choice: 'edit'`；<br>2. **直接说出具体修改内容**（如“把第二站换成配电室”“改成下午三点”）→ 不命中白名单，照常进入现有对话流程自动修改草稿、失效旧卡并生成新的确认卡！ | `choice: 'edit'` 或现有草稿更新链路 |

- **安全等价性**：命中白名单后，由 [turn-orchestrator.js](file:///e:/tjgd-agent/agent/harness/turn-orchestrator.js) 在服务端直接转为与点击卡片按钮**完全一致**的 `confirm` 操作，100% 复用 `checkConfirmation()`、`deviceLock.tryAcquire()`、`store.claimConfirmation()`、`executeConfirmation()` 与审计表，**保留 60 秒有效期与全部安全护栏**。

---

### 5.4 后端语音服务与 HTTP 接口（`agent/backend/voice-service.js`、`http.js`、`server.js`）

#### 新增 3 个独立 HTTP 接口（在 `agent/backend/http.js` 中注册）

| 接口 | 方法 | 请求体 | 响应 | 特殊处理 |
| --- | --- | --- | --- | --- |
| `/api/voice/config` | `GET` | 无 | `200 JSON`: `{ enabled, asrEnabled, ttsEnabled, maxDurationSec: 60, maxTextChars }` | **绝不返回 API Key / 内部 URL** |
| `/api/voice/asr` | `POST` | 原始音频二进制（`Content-Type: audio/wav` 等） | `200 JSON`: `{ text, rawText, corrected, corrections }` | 使用独立 `readBinaryBody(req, maxBytes, timeoutMs)`，不改变现有 12KB JSON 限制 |
| `/api/voice/tts` | `POST` | JSON `{ text }`（走现有 `readBody`） | `200 audio/wav` 或 `audio/mpeg` 二进制流 | 带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` |

> **Node `requestTimeout` 与现有超时保护的兼容处理（工程方案）**：
> Node.js 的 `server.requestTimeout` 是服务级“接收完整请求体”超时上限（当前 `http.js` 为 `15000ms`），无法通过 `req.setTimeout` 单路由放宽；而现有 `res.setTimeout` 已为 `65000ms`（足以覆盖 ASR/TTS 推理）。为避免户外弱网上传 2–5MB WAV 超过 15 秒触发 `408`：
> - 仅当 `voice?.isEnabled()` 为 `true` 时，将 `createServer` 的 `requestTimeout` 放宽至 `45000ms`（未启用语音时维持 `15000ms` 不变）；
> - 同时在 `readBody()` 内部加上显式的 **15 秒请求体读取截止保护**，确保所有现有 JSON 接口保持与改造前等价的 15 秒慢速请求体保护。

#### `agent/backend/voice-service.js`
封装以下编排逻辑：
- `getPublicConfig()`：返回给前端的能力开关与上限参数。
- **轻量进程内并发门控**：分别为 ASR（`VOICE_ASR_CONCURRENCY`，默认 2）与 TTS（`VOICE_TTS_CONCURRENCY`，默认 4）维护活跃槽位计数器，满载时立即抛出 `429 VOICE_BUSY`（不排队堆积）；按 IP 频控与接入鉴权留待后续 Nginx 反代层统一配置。
- `transcribeAudio({ audioBuffer, mimeType, signal })`：申请 ASR 并发槽 → 校验音频非空与格式头（WAV RIFF/WAVE 或白名单 MIME）→ 调用 `loadCatalog()` 获取最新点位/设备 → 构建热词 → 调 `voiceClient.transcribe()` → 保守同音纠偏 → 释放槽位并返回结果。
- `synthesizeSpeech({ text, signal })`：申请 TTS 并发槽 → 校验文本非空与长度上限（超出则拒收 400）→ 后端二次清洗控制字符 → 调 `voiceClient.synthesize()` → 释放槽位并返回音频二进制流与 `contentType`。

#### `agent/harness/metrics.js`（轻量增量）
新增可选记录方法 `recordVoiceAsr({ latencyMs, ok, provider, errorCode })` 与 `recordVoiceTts({ latencyMs, ok, provider, chars, errorCode })`，在 `snapshot()` 中新增独立 `voice: { asr, tts }` 字段，**不改动任何已有指标字段名称与计算方式**。

---

### 5.5 前端录音模块（`agent/ui/voice-recorder.js`）

负责浏览器麦克风采集与轻量 WAV 编码，导出状态与纯工具函数（WAV 编码器与静音检测均为纯函数，可直接写 Node 单元测试）：

1. **为什么前端直出 16kHz 16-bit 单声道 WAV**：
   - 浏览器 `MediaRecorder` 的封装格式因平台/浏览器差异大（`webm/opus`、`ogg/opus`、`mp4/aac`），部分商业 ASR 不直接认 `webm`；
   - 通过 `AudioContext` 采集 PCM 并线性降采样到 16kHz 单声道写 44 字节 WAV 头，仅需约 60 行无依赖 JS；
   - 体积小（10 秒 ≈ 320 KB，60 秒 ≈ 1.92 MB），**后端与本机零 `ffmpeg` 依赖**，所有商业 ASR 100% 原生支持。
2. **关键边界防护**：
   - **安全上下文检查**：启动前检查 `window.isSecureContext && navigator.mediaDevices?.getUserMedia`。若不可用（如纯 `http://<固定IP>` 未配证书），给出明确提示：“当前页面未启用 HTTPS，浏览器禁止使用麦克风”，不抛出未捕获异常。
   - **权限拒绝提示**：捕获 `NotAllowedError` / `NotFoundError`，清晰提示检查麦克风权限或手柄音频输入设备。
   - **时长与静音保护**：
     - 录音时长 `< 400ms` 或全段 PCM RMS 能量低于静音阈值：提示“未检测到有效语音，请靠近麦克风重试”，不浪费 API 调用、不发空消息。
     - 倒计时剩余 10 秒时在按钮上温和提示（如 `剩 10s`）；**达到上限 60 秒时**：自动停止录音并完成语音转文字，但**不自动发送**！而是把识别出的文字**追加填入输入框**，同时提示“单次录音已达 60 秒上限，内容已填入输入框，可继续补充或确认后手动发送”（避免用户话没说完被强行下发不完整指令）。
   - **资源彻底释放**：停止、取消、报错或组件卸载/切换会话时，强制调用 `stream.getTracks().forEach(t => t.stop())` 与 `audioContext.close()`，避免手柄麦克风指示灯常亮或音频设备被锁死。

---

### 5.6 前端流式分句播报、防回声与自动播放解锁（`agent/ui/voice-player.js`）

1. **严格只读最终回复（绝不读思考过程）**：
   - 仅消费 [chat.jsx](file:///e:/tjgd-agent/agent/ui/chat.jsx#L198-L226) 中来自 `answer_delta` 和 `delta` 事件的文本片段；
   - **完全忽略** `stage`、`thinking_step`、`thinking_delta`、`model_reply` 事件；
   - 在 `done` 事件到达时，若本回合未流式增量送过任何文本（例如后端直接返回最终结果），则取 `data.reply.text` 一次性送入分句器；若已流式送过，则只 flush 剩余未满一句的尾部缓冲，**严格防止重复播报**。
   - 若 `data.reply.card` 存在（如 60 秒任务确认卡），在正文播报完毕后按卡片类型追加一句简短可操作语音提示（普通卡：“已生成巡检确认卡，请核对后说出‘确认下发’或‘取消本次下发’。”；抢占打断卡：“当前设备正在运行任务，请核对后说出‘确认打断并下发’或‘取消本次下发’。”；取消卡：“请核对后说出‘确认取消’或‘取消本次下发’。”），不朗读卡片底层字段，不绕过人工二次确认。
2. **播报文本净化（`sanitizeForSpeech(text)`）**：
   - 移除代码块（`` ```...``` ``）、行内代码反引号、Markdown 标题 `#`、加粗/斜体 `*`/`_`、链接语法 `[文字](url)` 仅保留 `文字`、裸 URL；
   - 合并多余换行与连续标点，保留自然的中文停顿。
3. **流式分句与预取队列（`splitSpeechSentences` + `VoicePlayer`）**：
   - 遇到强断句标点（`。！？；\n` 或英文 `.!?` 后跟空白）且当前句清洗后长度 `>= 8` 字时，切出一句送入队列；
   - 若连续无强标点超过 `80` 字，在最近逗号/顿号（`，、：`）处切分；超过 `120` 字硬切，确保长回复首句低延迟开口；
   - 队列采用 **单路顺序播放 + 1 句提前预取**：第 1 句播放时后台并发请求第 2 句的 `/api/voice/tts`，消除句间明显停顿；
   - 每段音频播放结束或被中断时立刻 `URL.revokeObjectURL()`，防止长时间运行手柄浏览器内存泄漏。
4. **防回声（即时打断）与自动播放解锁**：
   - `unlock()`：在用户点击麦克风、点击发送、点击“自动播报”开关或点击“重播”按钮的**同步点击事件栈内**，初始化/resume 共享的 `AudioContext` 或静音播放解锁，满足 Chromium/Ubuntu 浏览器自动播放策略。
   - `stop()`（即时打断）：以下任意事件发生时立刻触发 `stop()`，中止所有在途 `/api/voice/tts` `AbortController`、暂停并清空 `<audio>` 元素、清空待播队列：
     1. **用户再次点击麦克风开始说话（核心防回声）**；
     2. 用户点击“停止播报”按钮或关闭“自动播报”开关；
     3. 用户点击“停止生成”取消当前请求；
     4. 用户切换会话、切换设备或打开定时任务面板；
     5. 组件卸载。
   - **单条重播**：每条已完成的助手消息右下角提供轻量“重播”按钮（当 `ttsEnabled` 为 true 时显示），点击后先 `stop()` 当前播报，再将该条消息净化分句重播，适合现场噪声漏听时复听。

---

### 5.7 前端交互状态机与界面设计（`agent/ui/chat.jsx`、`message.jsx`、`chat.css`）

```text
[ idle ] ──点击麦克风──▶ [ recording (计时 00:xx, 红色脉冲; 剩10s提醒) ]
   ▲                           │
   │            ┌──────────────┴──────────────┐
   │      用户主动再次点击                达到 60s 上限自动停止
   │            ▼                             ▼
   │    [ transcribing ]              [ transcribing ]
   │       │         │                        │
   │  失败/静音      │ 成功且非空             │ 成功且非空
   │  (轻提示)       ▼                        ▼
   └─────────── 自动调用 send(text)     填入输入框(不自动发, 提示核对/补充)
```

- **并发防撞规则**：
  - 当前会话正在处理请求（`sending === true`）或已归档（`archived === true`）或页面禁用（`disabled === true`）时，麦克风按钮置灰禁用，防止与现有 `request.state` 单请求排队规则冲突。
  - 处于 `recording` 或 `transcribing` 状态时，禁用文字发送按钮，防止重复提交；录音过程中支持按 `Esc` 取消本次录音（不发送）。
- **界面控件位置**（保持现有视觉风格紧凑克制）：
  - 在 `composer-actions` 区域（发送按钮左侧）：
    - `[自动播报 开/关]` 轻量切换按钮（状态存 `localStorage['inspection-voice-tts']`，默认开启；仅在 `voiceConfig.ttsEnabled` 时展示）
    - `[停止播报]` 按钮（仅在 `speaking === true` 时出现）
    - `[🎤 语音]` 按钮（仅在 `voiceConfig.asrEnabled` 时展示；录音中变为 `[🔴 00:06 点击发送]`，识别中变为 `[识别中…]`）
  - 在 `Message` 组件助手消息尾部（仅非流式完成态且 `ttsEnabled` 时展示）：轻量 `[重播]` / `[停止]` 按钮。

---

## 六、对现有代码与业务逻辑的影响分析

> **核心结论**：本语音模块对智能体现有核心推理、草稿、点位匹配、设备下发护栏、数据库和 MQTT 协议**零破坏性改动**。
> - 语音识别只是输入前置通道（识别后复用现有 `send(text)`）；
> - 语音播报只是输出只读旁路（监听 SSE `answer_delta`/`delta` 播报）；
> - 为满足手柄全程语音确认任务卡片，仅在 `turn-orchestrator.js` 入口处增加**活动确认卡的确定性白名单口令映射**（命中后直接复用原有 `confirm` 确认执行链路，60 秒时效、版本锁、设备锁与审计表 100% 保持原样）。

### 6.1 完全不修改的核心模块清单（零触碰）

以下核心目录与文件**一行代码不改**：
- **智能体核心推理层**：`agent/agent/pipeline.js`、`loop.js`、`inspection-skill.js`、`fallback.js`、`device-scope.js`、`task-state.js`、`draft/*`、`route/*`、`query/*`、`memory/*`、`tools/*`、`semantic/matcher.js`、`semantic/location-resolver.js`
- **执行护栏与编排层（确认与锁核心不变）**：`agent/harness/confirmation-guard.js`、`dispatch-policy.js`、`device-lock.js`、`request-manager.js`、`task-tools.js`、`turn-input.js`、`turn-log.js`
- **大模型与向量客户端**：`agent/llm/chat-client.js`、`embedding-client.js`、`output-validator.js`、`prompts/*`
- **数据存储、定时与设备协议**：`agent/backend/store/*`（**无任何数据库 Schema 变更**）、`agent/backend/protocol/*`（MQTT 协议零变更）、`agent/backend/schedule/*`、`agent/backend/chat-service.js`、`agent/backend/sse.js`、`agent/backend/task-stream.js`、`agent/demo.js`、`agent/simulator.js`

### 6.2 需要增量修改的现有文件清单与影响评估

| 现有文件 | 具体修改位置与内容 | 对现有逻辑的影响 | 回归风险与隔离保障 |
| --- | --- | --- | --- |
| [agent/backend/config.js](file:///e:/tjgd-agent/agent/backend/config.js) | 新增 `parseVoiceConfig(env)` 并在 `loadConfig()` 中返回 `voice` 字段 | **无破坏性影响**：纯新增字段；未设置语音环境变量时默认 `enabled: false`，不报错 | 极低：现有 `config.test.js` 及所有不配语音变量的调用方零变化 |
| [agent/backend/http.js](file:///e:/tjgd-agent/agent/backend/http.js) | 1. `createHttpServer` 第 4 个可选参数新增 `voice`；<br>2. 新增 `/api/voice/config`、`/api/voice/asr`、`/api/voice/tts` 3 个路由分支与独立的 `readBinaryBody()`；<br>3. 仅在 `voice` 启用时将 `server.requestTimeout` 放宽至 45s，并在 `readBody()` 内显式保留 15s JSON 读取超时 | **不触碰任何现有路由逻辑与 12KB JSON 大小限制**：现有聊天、确认卡、定时任务、健康检查、SSE 逻辑零修改，原有 15s 慢速请求体保护等价保留 | 极低：不传 `voice` 时 `requestTimeout` 仍为 15s，3 个语音路由返回未启用/503，完全兼容现有测试 |
| [agent/server.js](file:///e:/tjgd-agent/agent/server.js) | 在 `start()` 中初始化 `voiceClient` 与 `voiceService`，并传入 `createHttpServer(..., { metrics, devRebuildUi, voice })` | **同步惠及生产与 Demo 模式**：`demo.js` 通过 `start()` 启动，无需改 `demo.js`；语音未配置时仅挂载空壳服务，不影响健康检查与优雅退出 | 极低：语音客户端无持久连接或后台定时器，不增加 `close()` 退出复杂度 |
| [agent/harness/turn-orchestrator.js](file:///e:/tjgd-agent/agent/harness/turn-orchestrator.js) | 在收到纯文本请求且存在未过期活动确认卡（`session.pending.state === 'proposed'`）时，调用 `matchPendingCardCommand(text, session.pending)`；仅当命中确定性白名单口令时，转为原有 `confirm` 确认执行分支（抢占卡只说模糊“确认”则直接提示需说“确认打断并下发”） | **只扩展确认触发入口，不改任何安全规则**：非活动卡片期间或未命中白名单（包括具体修改参数、查询等所有正常语句）100% 走原 `runTurn()` 链路；命中后走原 `checkConfirmation` / `executeConfirmation` / 设备互斥锁 / 审计表 | 低：需专门单测覆盖“普通卡确认”“抢占卡模糊确认拦截”“过期卡不误触发”“直接说修改参数仍走草稿更新” |
| [agent/harness/metrics.js](file:///e:/tjgd-agent/agent/harness/metrics.js) | 新增 `recordVoiceAsr`、`recordVoiceTts` 方法及 `snapshot().voice` 字段 | **纯增量字段**：不影响现有 `model`、`tokens`、`agent`、`semantic`、`memory` 指标 | 极低：现有 `metrics.test.js` 与 `architecture.test.js` 断言全通过 |
| [agent/ui/chat.jsx](file:///e:/tjgd-agent/agent/ui/chat.jsx) | 1. `App` 启动时拉取一次 `/api/voice/config`；<br>2. `Thread` 集成录音按钮状态与 `voicePlayer`；<br>3. 在现有 `send()` SSE 循环中将 `answer_delta` / `delta` / `done` 旁路喂给 `voicePlayer`（不改动现有消息更新逻辑）；<br>4. 在点击麦克风/切会话/取消请求时调用 `voicePlayer.stop()` | **核心聊天流零改动**：语音识别完成后复用的就是现有 `send(text)`（60 秒超时则填入输入框不自动发），与手动打字发送走完全一致的后端与状态流转；SSE 消息渲染与 `thinking-panel` 行为不变 | 低：需重点测试“语音识别中禁发”、“60 秒自动填入不强发”、“切会话/取消请求立刻停播”、“非流式回复不重复播报”四个前端边界 |
| [agent/ui/message.jsx](file:///e:/tjgd-agent/agent/ui/message.jsx) | 接收可选 `ttsEnabled` / `speakingMessageId` / `onReplay` 属性，在已完成的助手消息下方渲染轻量“重播/停止”按钮 | **仅增量渲染按钮**：未开启 TTS 或消息流式进行中时不渲染，不影响现有卡片、图片与调试信息展示 | 极低 |
| [agent/ui/chat.css](file:///e:/tjgd-agent/agent/ui/chat.css) | 新增语音按钮、录音脉冲态、停止播报按钮与重播按钮样式 | **仅新增 CSS 类名**：不修改已有布局与卡片样式规则 | 极低 |

### 6.3 纯新增文件清单

- `agent/llm/voice-client.js`（Volcengine 字节适配器 + OpenAI-Compat + Mock HTTP 适配器）
- `agent/agent/semantic/voice-terminology.js`（巡检热词构建 + 保守拼音同音纠偏）
- `agent/backend/voice-service.js`（语音编排服务）
- `agent/ui/voice-recorder.js`（浏览器 16kHz 单声道 WAV 录音器）
- `agent/ui/voice-player.js`（文本净化 + 流式分句器 + TTS 预取播报队列）
- 测试文件：`agent/test/voice-client.test.js`、`agent/test/voice-terminology.test.js`、`agent/test/voice-http.test.js`、`agent/test/voice-ui.test.js`

### 6.4 故障隔离与降级保证

| 异常场景 | 系统行为 | 对现有文字对话/设备控制的影响 |
| --- | --- | --- |
| 未配置任何语音环境变量 | 语音接口报告 disabled，前端隐藏语音按钮 | **零影响** |
| 商业 ASR API 超时 / 限流 / 断网 | `/api/voice/asr` 返回友好中文错误，前端 `notice` 栏提示，不发消息 | **零影响**（用户可直接打字或点击快捷按钮） |
| 商业 TTS API 超时 / 失败 | 当前句静默跳过或轻提示“语音播报暂不可用”，不影响文字显示 | **零影响**（回复文本与确认卡已完整显示） |
| 浏览器未启用 HTTPS 或拒授麦克风 | 点击麦克风弹出明确中文提示；若 TTS 正常仍可播报文字提问的回复 | **零影响** |
| TTS 播报期间点击确认卡或再次说话 | 点击麦克风立即停播防回声；点击确认卡正常执行确认请求 | **零影响** |

---

## 七、安全、隐私与性能要点

1. **音频大小与并发防滥用**：`/api/voice/asr` 强制流式累计字节检查（超 `VOICE_ASR_MAX_BYTES` 立即拒收 413 并断开）；`/api/voice/tts` 校验文本字符数上限（默认 400 字）；`voice-service.js` 内置轻量并发槽保护（默认 ASR=2 / TTS=4，超限直接返回 `429 VOICE_BUSY`），IP 级频控与鉴权后续由 Nginx 反代统一承接。
2. **SSRF 防护**：若上游 TTS 返回临时音频下载 URL，必须校验协议与域名白名单（仅允许白名单域或 `VOICE_TTS_BASE_URL` 同域），禁止跟随任意 3xx 重定向至内网地址（`redirect: 'error'`）。
3. **无敏感信息泄露**：语音 API Key 仅后端读取；日志与错误响应不打印 Key 或原始音频 Base64。
4. **播报延迟优化**：通过流式按句切分 + 1 句并发预取，目标在智能体输出第一句正文后的 **0.6–1.5 秒内**即可开始出声，无需等待长回复全部生成完毕。

---

## 八、测试与验收策略

1. **后端单元测试（全部离线 Mock `fetch`，纳入 `npm test`）**：
   - `config.test.js` 扩展 / `voice-client.test.js`：配置缺省关闭、非法配置拦截、`volcengine` 凭据头与状态码映射、`openai-compat` `FormData`/二进制响应解析、`mock` 本地联调模式、临时音频 URL SSRF 白名单拦截与错误码映射。
   - `voice-terminology.test.js`：从 `pointCatalog` 生成热词（含上限截断）、多字唯一同音纠偏命中、短词/歧义词不误改、活动确认卡白名单语音确认映射（含抢占卡拦截模糊“确认”、修改参数放行与过期卡不误触发）。
   - `voice-http.test.js`：`/api/voice/config` 不泄露密钥、`/api/voice/asr` 大包 413 拦截、空音频 400 拦截、`/api/voice/tts` 正常流返回与 disabled 503 降级。
2. **前端纯逻辑单元测试（Node 运行）**：
   - `voice-ui.test.js`：16kHz WAV 头部与采样编码正确性、静音/短时判断、`sanitizeForSpeech` 清洗 Markdown 与确认卡摘要、`splitSpeechSentences` 断句边界、仅消费 `answer_delta`/`delta` 而严格忽略 `thinking_step`/`thinking_delta`、以及 `stop()` 中止队列不重复播报。
3. **架构回归校验**：
   - 运行既有全套 `npm test`（含 `architecture.test.js` 五层依赖检查与 esbuild 打包验证），确保 0 失败、0 违规。
4. **真机 / 本机联调验收**：
   - 阶段一（选定字节模型前）：配置 `VOICE_PROVIDER=mock`，在 `http://127.0.0.1:8080`（Demo 模式）完成前端录音、60 秒填框、活动确认卡语音确认与防回声打断全链路验收；
   - 阶段二（选定字节模型后）：在 `agent/.env` 填入火山引擎 `VOICE_APP_ID` / `VOICE_ACCESS_KEY` / 资源 ID 与音色，实测完整真机语音闭环：“让一号狗去一号主变红外测温”→ 再点停止 → 识别准确并自动发送 → 只读最终回复不读思考过程 → 说“确认下发”触发确认卡下发 → 播报中途再点麦克风立刻中断无回声。

---

## 九、留给实现阶段决定的细节

以下实现细节无需在设计期锁死，由实施阶段按项目既有代码风格敲定：
- 麦克风、扬声器、停止图标的 SVG path 与具体 CSS 配色/脉冲动画细节（沿用 `chat.jsx` 现有 `icons` 与 `chat.css` 主题变量）。
- 录音采集在支持 `AudioWorklet` 的浏览器与旧版 `ScriptProcessorNode` 之间的兼容封装细节。
- 热词缓存策略（例如按 `pointCatalog` 点位数量/更新时间做轻量内存缓存，避免每次请求重复拼接）。

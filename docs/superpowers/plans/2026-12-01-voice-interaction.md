# 巡检对话智能体 — 语音交互模块实施计划

> **执行说明：** 采用**工程落地协作模式（推荐配合 `/teamwork` 按“后端 + 前端 + 规范与鲁棒性审查”协同推进）**：每个任务按“接口契约确认 → 规范化实现 → 补齐边界与异常单测 → 独立代码规范与鲁棒性检查”闭环交付。每个步骤使用复选框（`- [ ]`）跟踪进度。

**目标：** 为 Web 巡检工作台接入基于商业 HTTP 语音 API（主目标字节跳动火山引擎 / 豆包语音 `volcengine`，同时内置 `openai-compat` 与本地开发 `mock` 适配器）的语音输入（点击录音、巡检专有名词增强、活动 60 秒确认卡语音确认）与流式分句语音播报（严格跳过思考过程、防回声即时打断）。

**架构概览：** 浏览器端无插件录制 16kHz 16-bit 单声道 WAV（零 `ffmpeg` 依赖），上传至 `POST /api/voice/asr`；后端结合动态 `pointCatalog` 热词注入与 `pinyin-pro` 保守同音纠偏后返回识别文本，由前端复用现有 `send(text)` 发送（若达 60 秒录音上限则填入输入框不强发）。当存在未过期的 60 秒确认卡时，`turn-orchestrator.js` 对确定性白名单口令直接映射复用原有 `confirm` 执行与设备锁护栏；回复侧仅将 SSE 的 `answer_delta`/`delta` 送入前端分句播报队列调用 `POST /api/voice/tts`，再次点击麦克风立即中断播报防回声。

**技术栈：** Node.js 24+（ESM、原生 `fetch` / `FormData` / `Blob` / `node:test`）、React 19 + esbuild、`pinyin-pro`、浏览器 Web Audio API + `<audio>` 队列、字节火山引擎豆包语音 HTTP（`volcengine` 预留适配结构）与标准 OpenAI 音频兼容接口（`/audio/transcriptions`、`/audio/speech`）及本地联调 `mock`。

**对应设计文档：** `docs/superpowers/specs/2026-12-01-voice-interaction-design.md`

## 全局约束

- **运行环境与依赖**：Node.js 24+ ESM，不新增 npm 第三方依赖，零 `ffmpeg` 或本地二进制依赖。
- **五层架构依赖边界（由 `agent/test/architecture.test.js` 强校验）**：
  - `llm/` 禁止导入 `agent/`、`harness/`、`backend/`、`ui/` 及基础设施包（`pg`、`pg-boss`、`mqtt`、`aedes`、`node:http`、`node:https`、`node:net`、`esbuild`）。
  - `agent/` 禁止导入 `harness/`、`backend/`、`ui/` 及上述基础设施包。
  - `harness/` 禁止导入 `backend/`、`ui/` 及上述基础设施包。
  - `backend/` 禁止导入 `ui/`。
  - `ui/` 禁止导入 `backend/`、`harness/` 及上述基础设施包。
- **默认关闭与零回归**：未配置任何语音环境变量时，`config.voice.enabled` 为 `false`，服务正常启动不报错，`GET /api/voice/config` 返回 `{ enabled: false, asrEnabled: false, ttsEnabled: false, ... }`，前端自动隐藏语音按钮，既有 `npm test` 全量通过。
- **密钥与 SSRF 安全**：语音凭据（`VOICE_APP_ID` / `VOICE_ACCESS_KEY` / `VOICE_API_KEY`）仅保留在服务端环境变量（`agent/.env`），绝不下发前端或写入日志；若上游 TTS 返回临时音频下载链接，后端代取时必须校验协议（`http:`/`https:`）与主机白名单并强制 `redirect: 'error'`。
- **音频不落盘不入库**：录音与合成音频仅在单次请求内存中流转，用完即释放，不存文件、不入 PostgreSQL。
- **安全护栏不可绕过**：绝不允许跳过 60 秒确认卡直接下发机器狗；仅对当前未过期的活动 `session.pending` 卡片支持确定性白名单口令确认，且抢占打断卡（`mayPreempt`）严禁接受笼统的“确认”，必须明确说“确认打断”/“确认打断并下发”。
- **命令执行目录**：所有测试命令均在 `e:\tjgd-agent\agent` 目录下通过 `node --test ...` 或 `npm.cmd test` 执行。

## 重点评审风险清单（每项均已在对应任务中写死单测与审查项）

1. **语音确认口令的尾标点与抢占卡误触发防护**：ASR 转写短句常带句号/感叹号（如 `"确认下发。"`、`"确认打断并下发！"`），同时在 `mayPreempt` 抢占卡上说笼统的 `"确认"` 绝不能触发打断，必须给出明确提示（固化在 Task 3 与 Task 4 测试）。
2. **流式/非流式回复防重复播报与严格跳过思考过程**：回复可能按 `thinking_step` + `thinking_delta` + `answer_delta` + `done`、`stage` + `delta` + `done` 或仅 `done`（含 `reply.card`）下发；`voice-player.js` 必须忽略所有思考/阶段事件、绝不在 `done` 时重复播报已流式读过的句子，并在最后只追加一次卡片语音提示（固化在 Task 6 测试）。
3. **上游临时音频下载链接的 SSRF 与重定向拦截**：若上游 TTS 返回指向 `http://127.0.0.1/...`、`https://evil.example/a.wav` 的链接或 302 跳转至内网地址，`voice-client.js` 必须直接抛出 `VoiceError('VOICE_UPSTREAM_ERROR')`（固化在 Task 2 测试）。
4. **异常/超时/断连时的并发槽位释放**：ASR 或 TTS 上游抛错、超时或客户端中途断连时，`voice-service.js` 必须在 `finally` 中释放并发槽位，绝不能把服务永久卡死在 `429 VOICE_BUSY`（固化在 Task 5 测试）。
5. **60 秒上限不强发与防回声竞态**：录音达 60 秒上限时必须识别并填入输入框而**不调用 `send()`**；若上一次 TTS 请求尚在途中时用户点击麦克风，必须立即 `abort` 该请求并丢弃迟到返回，防止录音过程中突然出声（固化在 Task 6 与 Task 7 测试）。

---

### Task 1：语音配置解析与指标埋点

**涉及文件：**
- 修改：`agent/backend/config.js`（新增 `parseVoiceConfig`，并在 `loadConfig()` 中挂载 `voice`）
- 修改：`agent/harness/metrics.js`（新增 `recordVoiceAsr`、`recordVoiceTts` 及 `snapshot().voice`）
- 测试：`agent/test/config.test.js`（追加语音配置用例）
- 测试：`agent/test/metrics.test.js`（追加语音指标用例）

**接口契约：**
- 依赖：`agent/backend/config.js` 现有的 `parseIntEnv`、`parseUrlEnv`、`parseEnumEnv`、`parseBooleanFlagEnv`；`agent/harness/metrics.js` 现有的 `createLatencyTracker`、`incrementMap`、`mapToObject`。
- 产出：
  - `parseVoiceConfig(env = {})`，返回结构：
    ```js
    {
      enabled: boolean,
      maxDurationSec: 60,
      asr: { enabled, provider, baseUrl, path, appId, accessKey, resourceId, apiKey, model, timeoutMs, maxBytes, concurrency },
      tts: { enabled, provider, baseUrl, path, appId, accessKey, resourceId, cluster, apiKey, model, voice, format, timeoutMs, maxChars, concurrency }
    }
    ```
  - `loadConfig(env, opts).voice`
  - `metrics.recordVoiceAsr({ latencyMs, ok = true, provider, errorCode } = {})`
  - `metrics.recordVoiceTts({ latencyMs, ok = true, provider, chars = 0, errorCode } = {})`
  - `metrics.snapshot().voice`：`{ asr: { calls, success, errors, errorCodes, byProvider, latency }, tts: { calls, success, errors, chars, errorCodes, byProvider, latency } }`

- [ ] **Step 1：在 `agent/backend/config.js` 与 `agent/harness/metrics.js` 中规范实现配置解析与指标统计**

- 按设计文档 §5.1 实现并导出 `parseVoiceConfig(env = {})`：
  - 支持 `provider`：`volcengine`（默认）\| `openai-compat` \| `mock`。
  - `volcengine` 识别 `VOICE_APP_ID`（回退 `VOLC_SPEECH_APP_ID`）、`VOICE_ACCESS_KEY`（回退 `VOLC_SPEECH_ACCESS_KEY`）、`VOICE_ASR_RESOURCE_ID`、`VOICE_TTS_RESOURCE_ID`、`VOICE_TTS_CLUSTER`、`VOICE_ASR_PATH`、`VOICE_TTS_PATH`，默认 `baseUrl` 为 `https://openspeech.bytedance.com`。
  - 未显式开启且未配置有效凭据时，静默返回 `enabled: false` 不报错；显式 `VOICE_ENABLED=true` 却缺少对应 Provider 凭据、或超时/并发/格式超界时抛明确中文错误。
- 在 `agent/harness/metrics.js` 的 `initState()` 中初始化 `voice.asr` 与 `voice.tts`，暴露 `recordVoiceAsr` / `recordVoiceTts` 并在 `snapshot()` 返回 `voice`。

- [ ] **Step 2：在 `config.test.js` 与 `metrics.test.js` 中补齐正常流与异常边界单测**

覆盖：
- `minimalValidEnv` 下默认关闭且包含全部默认上限值（`maxDurationSec: 60`、`asr.maxBytes: 5242880`、`asr.concurrency: 2`、`tts.maxChars: 400`、`tts.concurrency: 4`）。
- 配置 `VOLC_SPEECH_APP_ID` + `VOLC_SPEECH_ACCESS_KEY` 时自动启用 `volcengine`（默认 `https://openspeech.bytedance.com`、`format: 'mp3'`）。
- 配置 `VOICE_PROVIDER: 'mock'` 时无需外部凭据即可启用本地联调模式；`VOICE_ENABLED: 'false'` 可强制关闭；`VOICE_ENABLED: 'true'` 缺凭据抛错。
- `VOICE_PROVIDER: 'openai-compat'` 校验 `baseUrl`、`apiKey`、`model`、`format`（`mp3`/`wav`）以及独立覆盖项与超界拦截。
- `metrics.test.js` 校验 `recordVoiceAsr`、`recordVoiceTts` 计数/延迟/错误码与 `reset()` 清零。

- [ ] **Step 3：运行测试与架构校验**

运行（`agent/` 目录）：`node --test test/config.test.js test/metrics.test.js test/architecture.test.js`
预期：全部通过（0 失败）。

- [ ] **Step 4：提交代码**

```powershell
git add agent/backend/config.js agent/harness/metrics.js agent/test/config.test.js agent/test/metrics.test.js
git commit -m "feat(voice): add voice configuration parser and metrics hooks"
```

---

### Task 2：商业语音模型客户端（Volcengine 字节适配器 + OpenAI 兼容 + Mock）

**涉及文件：**
- 新增：`agent/llm/voice-client.js`
- 测试：`agent/test/voice-client.test.js`

**接口契约：**
- 依赖：Task 1 的 `config.voice` 结构；可选的 `metrics.recordVoiceAsr` / `metrics.recordVoiceTts`。
- 产出：
  - `class VoiceError extends Error`，包含 `{ code, status, message }`（`VOICE_DISABLED`: 503、`VOICE_BUSY`: 429、`VOICE_AUDIO_TOO_LARGE`: 413、`VOICE_INVALID_INPUT`: 400、`VOICE_TIMEOUT`: 504、`VOICE_UPSTREAM_AUTH`: 502、`VOICE_UPSTREAM_RATE_LIMIT`: 429、`VOICE_UPSTREAM_ERROR`: 502）。
  - `isAllowedAudioDownloadUrl(rawUrl, allowedBaseUrl): boolean`
  - `createVoiceClient(voiceConfig, { fetch = globalThis.fetch, metrics } = {})`，返回：
    - `isAsrEnabled(): boolean`
    - `isTtsEnabled(): boolean`
    - `transcribe({ audioBuffer, mimeType = 'audio/wav', hotwordPrompt = '', signal }): Promise<{ text, latencyMs, provider, model }>`
    - `synthesize({ text, voice, format, signal }): Promise<{ audioBuffer, contentType, latencyMs, provider, model }>`

- [ ] **Step 1：在 `agent/llm/voice-client.js` 中规范实现三类适配器与统一错误处理**

- 严格遵守 `llm/` 依赖边界（不导入 `node:http`/`node:https`，仅用全局 `URL`、`Buffer`、`FormData`、`Blob`、`AbortSignal.timeout`、`AbortSignal.any`、`fetch`、`crypto.randomUUID`）。
- **`volcengine` 适配器**：
  - 统一封装火山引擎鉴权请求头（`X-Api-App-Key`、`X-Api-Access-Key`、`X-Api-Resource-Id`、`X-Api-Request-Id`）与响应状态头 `X-Api-Status-Code` 解析及标准错误映射；
  - 实现 HTTP Base64 ASR 提交/结果解析框架（携带 `enable_itn: true`、`enable_punc: true` 及热词上下文参数，请求路径由 `asr.path` 驱动，待最终字节模型敲定后可直接按对应文档微调字段）；
  - 实现 HTTP TTS 合成框架（支持 JSON Base64 解码、原始音频二进制流透传、以及带 SSRF 白名单校验与 `redirect: 'error'` 的临时链接代取）。
- **`openai-compat` 适配器**：完整实现 `/audio/transcriptions`（`FormData`）与 `/audio/speech`（二进制响应）。
- **`mock` 适配器**：`transcribe` 返回固定/环境变量可配测试文本，`synthesize` 生成标准 16kHz 轻量可播放 WAV `Buffer`（供无外部密钥时本地 UI 全链路联调）。
- 错误日志与异常消息绝不泄露 `appId`/`accessKey`/`apiKey` 或原始 Base64 音频。

- [ ] **Step 2：在 `agent/test/voice-client.test.js` 中补齐完整契约与安全测试**

全部使用注入的 Mock `fetch`，覆盖：
1. **`volcengine` 适配器**：验证鉴权头（`X-Api-App-Key`、`X-Api-Access-Key`、`X-Api-Resource-Id`、`X-Api-Request-Id`）、Base64 音频与热词透传、TTS Base64 与二进制流解析、`X-Api-Status-Code` 鉴权/限流错误映射。
2. **重点评审项 #3（SSRF 与重定向拦截）**：`isAllowedAudioDownloadUrl` 及临时音频拉取必须拒绝 `http://127.0.0.1/a.wav`、`https://evil.example/a.wav`、`file:///etc/passwd` 及 3xx 重定向，抛出 `VoiceError('VOICE_UPSTREAM_ERROR', ..., 502)`。
3. **`openai-compat` 适配器**：验证 `FormData` 上传与 `/audio/speech` 二进制解析（`mp3` → `audio/mpeg`、`wav` → `audio/wav`）。
4. **`mock` 适配器**：验证离线返回非空文本与合法 RIFF/WAVE 头字节。
5. **错误与指标映射**：上游 `401`/`403` → `VOICE_UPSTREAM_AUTH`（502）；`429` → `VOICE_UPSTREAM_RATE_LIMIT`（429）；超时 → `VOICE_TIMEOUT`（504）；未启用 → `VOICE_DISABLED`（503）；校验 `metrics.recordVoiceAsr` / `recordVoiceTts` 埋点。

- [ ] **Step 3：运行测试与架构校验**

运行（`agent/` 目录）：`node --test test/voice-client.test.js test/architecture.test.js`
预期：全部通过。

- [ ] **Step 4：提交代码**

```powershell
git add agent/llm/voice-client.js agent/test/voice-client.test.js
git commit -m "feat(voice): add Volcengine, OpenAI-compatible, and mock voice client adapters"
```

---

### Task 3：巡检专有名词增强与活动确认卡口令映射

**涉及文件：**
- 新增：`agent/agent/semantic/voice-terminology.js`
- 测试：`agent/test/voice-terminology.test.js`

**接口契约：**
- 依赖：`pinyin-pro`（`pinyin`）、`catalog`（`{ devices, points }`）、`session.pending` 卡片结构（`{ id, kind, state, expiresAt, draftId, draftVersion, mayPreempt, options, device_state_at_confirm }`）。
- 产出：
  - `buildVoiceHotwordPrompt(catalog, { maxPoints = 60, maxChars = 800 } = {}): string`
  - `correctVoiceTranscript(text, catalog): { text: string, rawText: string, corrected: boolean, corrections: Array<{ from: string, to: string }> }`
  - `matchPendingCardCommand(text, pending, { now = Date.now() } = {}): null | { kind: 'confirm', choice: string, label: string, action: { type: 'confirm', id: string, choice: string, draft_id: string | null, draft_version: number } } | { kind: 'clarify_preempt', reply: string }`

- [ ] **Step 1：在 `agent/test/voice-terminology.test.js` 中编写失败测试**

覆盖以下场景：
1. `buildVoiceHotwordPrompt(catalog)`：包含设备名、去重区域名、点位名/别名与巡检高频词（`默认路线`、`红外测温`、`返航` 等）；传入 150 个点位时仍严格控制在 `maxPoints` 与 `<= 800` 字符内。
2. `correctVoiceTranscript(text, catalog)`：
   - 替换唯一匹配的 `>= 3` 字同音错字（`"让一号狗去一号助变红外测温"` → `"让一号狗去一号主变红外测温"`，`corrected: true`，`corrections: [{ from: '一号助变', to: '一号主变' }]`）。
   - 已准确的文本保持不变（`corrected: false`、`corrections: []`）。
   - 跳过长度 `< 3` 的短词（不误改日常词）。
   - 存在拼音冲突时跳过（点位库同时含 `"东区一号闸"` 与 `"东区一号炸"` 时不做自动替换）。
3. `matchPendingCardCommand(text, pending)`（**重点评审项 #1**）：
   - `pending` 为空、`state !== 'proposed'` 或已过期（`expiresAt <= now`）时返回 `null`。
   - 去除首尾空白与中英文标点（`" 确认下发。 "`、`"确认取消！"`、`"取消本次下发，"`）。
   - 普通 `submit` 卡（`!mayPreempt`）：`"确认"` / `"确认下发。"` → `kind: 'confirm'`、`choice: 'submit'` 及完整 `action`（含 `draft_id` 与 `draft_version`）；`"修改参数"` → `choice: 'edit'`；`"把第二站换成配电室"` → `null`（交给原有草稿更新逻辑）。
   - 抢占 `submit` 卡（`mayPreempt: true`）：`"确认"` / `"好的确认。"` → `{ kind: 'clarify_preempt', reply: '当前设备正在运行任务，如需打断请明确说“确认打断并下发”，或说“取消本次下发”。' }`（**绝不返回 `choice: 'interrupt'`**）；`"确认打断并下发！"` → `choice: 'interrupt'`；`"取消本次下发"` → `choice: 'dismiss'`。
   - `cancel` 卡：`"确认取消。"` → `choice: 'cancel'`；`"不下了"` → `choice: 'dismiss'`。
   - `schedule` 卡：`"确认规则"` → `choice: 'activate_schedule'`；`"撤回"` → `choice: 'dismiss'`。
   - `unavailable` 设备卡：`"重新检查"` → `choice: 'refresh'`。

- [ ] **Step 2：运行测试确认失败**

运行（`agent/` 目录）：`node --test test/voice-terminology.test.js`
预期：失败（找不到 `../agent/semantic/voice-terminology.js`）。

- [ ] **Step 3：实现 `agent/agent/semantic/voice-terminology.js`**

- 使用 `pinyin(str, { toneType: 'none', type: 'array' })` 计算无声调拼音数组。
- `correctVoiceTranscript` 按词长从长到短在原始文本上滑动窗口匹配，过滤 `< 3` 字、拼音冲突项与纯停用词。
- `matchPendingCardCommand` 按设计文档 §5.3 B 的白名单表实现确定性匹配。

- [ ] **Step 4：运行测试确认通过**

运行（`agent/` 目录）：`node --test test/voice-terminology.test.js test/architecture.test.js`
预期：全部通过。

- [ ] **Step 5：提交代码**

```powershell
git add agent/agent/semantic/voice-terminology.js agent/test/voice-terminology.test.js
git commit -m "feat(voice): add inspection hotwords, homophone correction, and card voice command matcher"
```

---

### Task 4：活动确认卡语音确认接入 Turn Orchestrator

**涉及文件：**
- 修改：`agent/harness/turn-orchestrator.js`（当存在未过期活动确认卡且用户发纯文本时，先经 `matchPendingCardCommand` 判断）
- 测试：`agent/test/voice-confirmation.test.js`

**接口契约：**
- 依赖：Task 3 的 `matchPendingCardCommand`；现有 `checkConfirmation`、`executeConfirmation`、`deviceLock`、`store.claimConfirmation`。
- 产出：通过现有 `POST /api/chats/:id` `{ text }` 接口即可完成对活动确认卡的语音/文字确认、撤回与抢占防误触发，安全规则与点击卡片按钮完全等价。

- [ ] **Step 1：在 `agent/test/voice-confirmation.test.js` 中编写失败测试**

使用内存 `store` + Mock `device` + `createTurnOrchestrator`（参考 `agent/test/architecture.test.js` 写法），覆盖：
1. 存在未过期普通 `submit` 卡片时发送 `{ text: '确认下发。' }`：`runTurn` 不被调用、`device('dog-001', 'create', ...)` 被调用、`store.claimConfirmation` 被调用、`session.pending` 清空、回复确认下发成功。
2. 存在未过期 `mayPreempt: true` 抢占卡时发送 `{ text: '确认' }`：`runTurn` 与 `device` 均不被调用、`session.pending` 保持未关闭、回复提示需明确说 `"确认打断并下发"`；紧接着发送 `{ text: '确认打断并下发' }` 后执行打断并下发。
3. 存在活动 `submit` 卡片时发送 `{ text: '把第二站换成配电室' }`：不命中白名单，照常进入 `runTurn` 修改草稿。
4. `session.pending` 已过期（`expiresAt <= Date.now()`）时发送 `{ text: '确认下发' }`：不执行确认，照常进入 `runTurn`。
5. `cancel` 卡片发 `{ text: '确认取消' }`、`schedule` 卡片发 `{ text: '确认规则' }`、任意卡片发 `{ text: '取消本次下发' }` 均走原有确认/撤回分支，且受 `deviceLock` 互斥保护（设备加锁时返回 `409`）。

- [ ] **Step 2：运行测试确认失败**

运行（`agent/` 目录）：`node --test test/voice-confirmation.test.js`
预期：失败（纯文本 `"确认下发。"` 当前会进入 `runTurn` 而不触发确认执行）。

- [ ] **Step 3：在 `agent/harness/turn-orchestrator.js` 中接入 `matchPendingCardCommand`**

- 在 `performSend` 中，仅当 `!action && typeof text === 'string' && session.pending?.state === 'proposed'` 时调用 `matchPendingCardCommand(text, session.pending)`。
- 命中 `{ kind: 'clarify_preempt', reply }` 时：正常记录用户消息并直接回复 `{ text: reply }`，不改动 `session.pending`、不调用 `runTurn`。
- 命中 `{ kind: 'confirm', action: matchedAction }` 时：执行与点击卡片完全一致的 `checkConfirmation`、`knownDevice`、`deviceLock.tryAcquire` 校验并进入原有 `schedule` / `executeConfirmation` 分支，保持 `userMessageId` 与请求幂等重放一致。
- 无活动卡片、卡片已过期或未命中白名单时，行为与改造前 100% 一致。

- [ ] **Step 4：运行测试确认通过**

运行（`agent/` 目录）：`node --test test/voice-confirmation.test.js test/harness.test.js test/pending-change.test.js test/architecture.test.js`
预期：全部通过。

- [ ] **Step 5：提交代码**

```powershell
git add agent/harness/turn-orchestrator.js agent/test/voice-confirmation.test.js
git commit -m "feat(voice): support deterministic voice/text confirmation for active task cards"
```

---

### Task 5：后端语音编排服务、HTTP 路由与服务装配

**涉及文件：**
- 新增：`agent/backend/voice-service.js`
- 修改：`agent/backend/http.js`（可选 `{ voice }` 参数、`/api/voice/config` / `/api/voice/asr` / `/api/voice/tts` 路由、`readBinaryBody`、启用语音时放宽 `requestTimeout` 至 45s 并在 `readBody` 内显式保留 15s 读取截止）
- 修改：`agent/server.js`（装配 `createVoiceClient` + `createVoiceService` 并传给 `createHttpServer`）
- 测试：`agent/test/voice-http.test.js`

**接口契约：**
- 依赖：Task 1 `config.voice`、Task 2 `createVoiceClient` / `VoiceError`、Task 3 `buildVoiceHotwordPrompt` / `correctVoiceTranscript`、`loadCatalog`、`metrics`。
- 产出：
  - `createVoiceService({ config, voiceClient, loadCatalog, metrics })`，返回：
    - `isEnabled(): boolean`
    - `getPublicConfig(): { enabled, asrEnabled, ttsEnabled, maxDurationSec, maxTextChars }`
    - `transcribeAudio({ audioBuffer, mimeType, signal }): Promise<{ text, rawText, corrected, corrections }>`
    - `synthesizeSpeech({ text, signal }): Promise<{ audioBuffer, contentType }>`
  - `createHttpServer(conversations, isReady, schedules, { metrics, devRebuildUi, voice })` 暴露：
    - `GET /api/voice/config`
    - `POST /api/voice/asr`
    - `POST /api/voice/tts`

- [ ] **Step 1：在 `agent/test/voice-http.test.js` 中编写失败测试**

覆盖以下场景：
1. **未配置/禁用降级**：不传 `voice` 或 `voice.isEnabled() === false` 时，`GET /api/voice/config` 返回 `200 { enabled: false, asrEnabled: false, ttsEnabled: false, maxDurationSec: 60, maxTextChars: 400 }`（断言响应体绝不含 `apiKey` / `baseUrl`）；`POST /api/voice/asr` 与 `POST /api/voice/tts` 返回 `503`；`server.requestTimeout === 15000`。
2. **启用语音后的 HTTP 全流程**：
   - `GET /api/voice/config` 返回 `{ enabled: true, asrEnabled: true, ttsEnabled: true, maxDurationSec: 60, maxTextChars: 400 }`，且 `server.requestTimeout === 45000`。
   - `POST /api/voice/asr` 上传合法 RIFF/WAVE 数据时调用 `loadCatalog()`、传入热词给 `voiceClient.transcribe`、执行 `correctVoiceTranscript` 并返回 `200 { text, rawText, corrected, corrections }`。
   - `POST /api/voice/asr` 空请求体或非法 MIME 返回 `400`，超 `maxBytes` 返回 `413`。
   - `POST /api/voice/tts` 传 `{ text: '你好，巡检已就绪。' }` 返回 `200` 音频字节流及 `Content-Type: audio/wav`（或 `audio/mpeg`）、`Cache-Control: no-store`。
   - `POST /api/voice/tts` 空文本或超 `maxTextChars` 返回 `400`。
3. **并发门控与异常槽位释放（重点评审项 #4）**：
   - `asr.concurrency = 1` 时，两个并发 `POST /api/voice/asr` 中第 2 个立即返回 `429`（`VOICE_BUSY`）；第 1 个上游抛错失败后，第 3 个请求恢复 `200`（证明 `finally` 释放了槽位）。
   - TTS 同样验证 `tts.concurrency = 1` 的并发拒绝与异常释放。
4. **既有 JSON `readBody` 防护回归**：`POST /api/chats` 超过 12000 字节仍返回 `413`，并保留 15 秒读取超时保护。

- [ ] **Step 2：运行测试确认失败**

运行（`agent/` 目录）：`node --test test/voice-http.test.js`
预期：失败（找不到 `../backend/voice-service.js`）。

- [ ] **Step 3：实现 `voice-service.js`，更新 `http.js` 与 `server.js`**

- 在 `agent/backend/voice-service.js` 中：
  - 分别维护 `activeAsr`、`activeTts` 并发槽计数器，超限立即抛出 `new VoiceError('VOICE_BUSY', '当前语音请求较多，请稍后重试。', 429)`，在 `finally` 中必释放。
  - 校验非空音频与文件头（`audio/wav` 检查 `RIFF`/`WAVE`，其他音频按白名单 MIME 校验）。
  - 清洗 TTS 文本控制字符并校验 `text.length <= config.tts.maxChars`。
- 在 `agent/backend/http.js` 中：
  - 新增 `readBinaryBody(request, limit, timeoutMs)` 校验字节上限（超限 413 并加 `Connection: close`）与读取超时。
  - 在既有 `readBody(request)` 中显式增加 15 秒读取超时保护（保留原有 12KB 上限与报错文案）。
  - `createServer` 的 `requestTimeout` 按 `voice?.isEnabled?.() ? 45000 : 15000` 设置。
  - 注册 `/api/voice/config`、`/api/voice/asr`、`/api/voice/tts`，将 `VoiceError` 统一转为 `{ error, code }` JSON 响应。
- 在 `agent/server.js` 中：
  - 实例化 `createVoiceClient(config.voice, { metrics })` 与 `createVoiceService({ config: config.voice, voiceClient, loadCatalog, metrics })`，并传入 `createHttpServer(..., { metrics, devRebuildUi, voice: voiceService })`。

- [ ] **Step 4：运行测试确认通过**

运行（`agent/` 目录）：`node --test test/voice-http.test.js test/architecture.test.js test/stream.test.js`
预期：全部通过。

- [ ] **Step 5：提交代码**

```powershell
git add agent/backend/voice-service.js agent/backend/http.js agent/server.js agent/test/voice-http.test.js
git commit -m "feat(voice): add backend voice service, HTTP endpoints, and server wiring"
```

---

### Task 6：前端纯逻辑模块 — 16kHz WAV 录音器与流式分句播报器

**涉及文件：**
- 新增：`agent/ui/voice-recorder.js`
- 新增：`agent/ui/voice-player.js`
- 测试：`agent/test/voice-ui.test.js`

**接口契约：**
- 依赖：浏览器 Web Audio API / `<audio>` / `fetch`（均支持参数注入以便 Node 离线单测）。
- 产出：
  - `agent/ui/voice-recorder.js`：
    - `downsampleTo16k(float32Samples, inputSampleRate): Float32Array`
    - `encodeWav16kMono(float32Samples, inputSampleRate): Uint8Array`
    - `computeRms(float32Samples): number`
    - `isSilentPcm(float32Samples, { durationMs, minDurationMs = 400, rmsThreshold = 0.004 } = {}): boolean`
    - `createVoiceRecorder({ maxDurationSec = 60, warnRemainingSec = 10, onTick, onAutoStop, getMediaDevices, createAudioContext } = {})`，返回 `{ start(), stop(), cancel(), isRecording() }`；`stop()` 与 `onAutoStop` 产出 `{ wavBytes, durationMs, silent, reason: 'manual' | 'max_duration' }`，并彻底停止所有麦克风音轨与关闭 `AudioContext`。
  - `agent/ui/voice-player.js`：
    - `sanitizeForSpeech(text): string`
    - `buildCardSpeechPrompt(card): string`
    - `splitSpeechSentences(buffer, { flush = false, minChars = 8, softMaxChars = 80, hardMaxChars = 120 } = {}): { sentences: string[], remainder: string }`
    - `createVoicePlayer({ fetchAudio, createAudio, createObjectURL, revokeObjectURL, onStateChange } = {})`，返回 `{ unlock(), setEnabled(bool), isEnabled(), isSpeaking(), getSpeakingMessageId(), beginTurn(messageKey), onStreamEvent(type, data), onTurnDone(reply, messageKey), replayMessage(message), stop() }`。

- [ ] **Step 1：在 `agent/test/voice-ui.test.js` 中编写失败测试**

通过注入 Mock 在 Node 中离线运行，覆盖：
1. **16kHz WAV 编码与静音检测**：
   - 48kHz Float32 正弦波经 `encodeWav16kMono` 后生成合法 RIFF/WAVE 头（`RIFF`、`WAVE`、`fmt `、PCM=1、声道=1、采样率=16000、位深=16、`data`）且数据字节数精确匹配。
   - `isSilentPcm` 拦截 `< 400ms` 录音与极低能量静音，放行正常人声能量。
2. **`sanitizeForSpeech` 与 `buildCardSpeechPrompt`**：
   - 清洗代码块、反引号、Markdown 标题/加粗/链接（`[巡检报告](https://x)` → `巡检报告`）与裸 URL。
   - `buildCardSpeechPrompt` 按卡片类型输出正确口令提示：普通 `submit` 卡提 `确认下发`/`取消本次下发`，`mayPreempt` 卡提 `确认打断并下发`，`cancel` 卡提 `确认取消`，`schedule` 卡提 `确认规则`。
3. **`splitSpeechSentences`**：
   - 按 `。！？；\n` 断句（`>= 8` 字）；合并过短碎片（如 `"好的。现在开始巡检一号主变。"` 合为 1 句）；超过 80 字无强标点时在逗号处切分、超过 120 字硬切；`flush: true` 刷出尾句。
4. **严格跳过思考过程与防重复播报（重点评审项 #2）**：
   - 依次送入 `stage`、`thinking_step`、`thinking_delta`、`answer_delta` 与包含完整 `reply.text` + `card` 的 `done`：断言 `fetchAudio` 绝不收到思考/阶段内容，已流式播报过的句子在 `done` 时**不重复播报**，尾段正确刷出，且卡片语音提示只在末尾播报一次。
   - 未收 `answer_delta`/`delta` 而直接收 `done` 时，正常播报一次 `reply.text`。
   - 收到 `answer_delta` 后若再收到兼容 `delta`，自动忽略（与 `thinking-panel.jsx` 语义一致）。
5. **1 句预取与防回声打断竞态（重点评审项 #5）**：
   - 第 1 句播放时后台已预取第 2 句，第 3 句等待第 1 句播完再取。
   - 播放中途调用 `stop()`：立刻 `abort` 在途 `AbortController`、暂停音频、调用 `revokeObjectURL`，并且**即使被取消的 `fetchAudio` 稍后才 resolve，也绝不会开始播放过期音频**。
   - `replayMessage(message)` 先停播当前内容再按 `message.text`（及活动卡片提示）重播，并正确回调 `speakingMessageId`。

- [ ] **Step 2：运行测试确认失败**

运行（`agent/` 目录）：`node --test test/voice-ui.test.js`
预期：失败（找不到 `../ui/voice-recorder.js` / `../ui/voice-player.js`）。

- [ ] **Step 3：实现 `agent/ui/voice-recorder.js` 与 `agent/ui/voice-player.js`**

- 严格遵守 `ui/` 依赖边界（浏览器安全 ESM，可被 esbuild 直接打包）。
- `voice-recorder.js`：先检 `isSecureContext` 与 `navigator.mediaDevices?.getUserMedia` 并给出明确中文错误（`当前页面未启用 HTTPS，浏览器禁止使用麦克风` / `未获得麦克风权限或未检测到音频输入设备`）；`finally` 中释放全部资源；到达 `maxDurationSec` 时回调 `onAutoStop({ ..., reason: 'max_duration' })`。
- `voice-player.js`：使用单调递增的 `generation` 令牌保护所有异步回调，`stop()` 时递增令牌使所有旧请求与旧音频事件立即失效，所有 Blob URL 均在播完/出错/`stop()` 时 `revokeObjectURL`。

- [ ] **Step 4：运行测试确认通过**

运行（`agent/` 目录）：`node --test test/voice-ui.test.js test/architecture.test.js`
预期：全部通过。

- [ ] **Step 5：提交代码**

```powershell
git add agent/ui/voice-recorder.js agent/ui/voice-player.js agent/test/voice-ui.test.js
git commit -m "feat(voice): add browser 16kHz WAV recorder and streaming TTS player"
```

---

### Task 7：前端工作台界面集成与全量回归验证

**涉及文件：**
- 修改：`agent/ui/chat.jsx`（拉取 `/api/voice/config`、接入 `voiceRecorder` 与 `voicePlayer`、麦克风/自动播报/停止播报按钮、60 秒填入输入框不强发、多场景防回声停播）
- 修改：`agent/ui/message.jsx`（为已完成的助手消息增加轻量 `[重播]`/`[停止]` 按钮）
- 修改：`agent/ui/chat.css`（新增语音按钮、录音脉冲计时、停止播报、自动播报开关与消息重播样式）
- 验证：全套 `npm.cmd test`（含 `architecture.test.js` 五层检查与 esbuild `/chat.js` 打包验证）+ `npm.cmd run eval:task1:dry`

**接口契约：**
- 依赖：Task 5 的 `/api/voice/config`、`/api/voice/asr`、`/api/voice/tts`；Task 6 的 `createVoiceRecorder`、`createVoicePlayer`。
- 产出：Web 工作台完整语音闭环，通过 esbuild 干净打包为 `/chat.js`。

- [ ] **Step 1：在 `chat.jsx`、`message.jsx`、`chat.css` 中完成语音 UI 集成**

严格落实设计文档 §5.5–§5.7 与重点评审项 #5：
- `App` 启动时请求一次 `GET /api/voice/config`（失败兜底为 `{ enabled: false, asrEnabled: false, ttsEnabled: false, maxDurationSec: 60 }`，绝不影响页面启动）；维护 `autoTts` 状态并持久化到 `localStorage['inspection-voice-tts']`（默认开启）。
- `Thread` 内：
  - 在 `icons` 中新增 `mic`、`volume`、`volumeOff`、`stop` 图标。
  - 空闲态点击麦克风：在点击同步事件栈内立刻调用 `voicePlayer.unlock()` 与 `voicePlayer.stop()`（核心防回声），启动录音并显示 `00:xx` 计时；剩 10 秒时显示 `剩 10s` 提醒。
  - 录音中按 `Esc`：调用 `voiceRecorder.cancel()` 取消本次录音（不上传、不发送）。
  - 录音中用户再次点击停止（`reason: 'manual'`）：若静音或过短则提示 `"未检测到有效语音，请靠近麦克风重试"`；否则进入 `transcribing`，`POST /api/voice/asr`（`Content-Type: audio/wav`），拿到非空 `text` 后**直接调用 `send(text)`**。
  - 达 60 秒上限自动停止（`reason: 'max_duration'`）：识别完成后**把文字追加填入 `draft` 输入框而不调用 `send()`**，聚焦输入框，并提示 `"单次录音已达 60 秒上限，识别内容已填入输入框，可继续补充或核对后发送。"`。
  - 并发防撞：`disabled || sending || loading || archived` 时禁用麦克风；`voiceState !== 'idle'` 时禁用文字发送按钮。
  - 在 `send()` 中：调用 `voicePlayer.unlock()` 与 `voicePlayer.beginTurn(key)`；SSE 循环仅把 `answer_delta` 与 `delta` 旁路喂给 `voicePlayer.onStreamEvent(type, data)`（严格忽略 `stage`/`thinking_step`/`thinking_delta`）；`done` 时调用 `voicePlayer.onTurnDone(data.reply, data.assistantMessageId ?? key)`。
  - 在 `cancelRequest()`、切换会话/设备、打开定时任务面板与组件卸载时，强制调用 `voicePlayer.stop()` 与 `voiceRecorder.cancel()`。
  - `composer-actions` 中按开关渲染：`[自动播报 开/关]`（仅 `ttsEnabled`）、`[停止播报]`（仅 `speaking`）、`[🎤 语音]` / `[🔴 00:xx 点击发送]` / `[识别中…]`（仅 `asrEnabled`）。
- `message.jsx`：当 `!user && !message.streaming && message.text && ttsEnabled` 时渲染轻量 `[重播]` / `[停止]` 按钮。
- `chat.css`：沿用现有主题变量新增 `.voice-btn`、`.voice-btn--recording`、`.voice-btn--busy`、`.voice-toggle`、`.voice-stop`、`.message-replay` 样式，不改动已有布局样式。

- [ ] **Step 2：运行全量自动化测试与口语回归评测**

运行（`agent/` 目录）：
- `npm.cmd test`
- `npm.cmd run eval:task1:dry`
预期：
- 全部单元测试通过（0 失败），包括 `architecture.test.js`（五层依赖边界 + `/chat.js` esbuild 编译）及全部新增 `voice-*.test.js`。
- `eval:task1:dry` 48/48 全通过，无回归。

- [ ] **Step 3：提交代码**

```powershell
git add agent/ui/chat.jsx agent/ui/message.jsx agent/ui/chat.css
git commit -m "feat(voice): integrate mic recording, streaming TTS, and replay controls in web UI"
```

# 语音测试数据清理与音频模型配置指引实施计划

## 目标说明

1. **清理脱离项目实际假数据的编造测试脚本与夹具**：移除 Teamwork 额外生成的 4,680 行 `agent/scripts/voice-e2e-suite.js`（该脚本未在原设计文档与实施计划中要求，且编造了大量与项目无关的“变电站/主变高压侧/红外测温/化工厂甲醇储罐”数据），并将 `voice-terminology.test.js`、`voice-http.test.js`、`voice-ui.test.js` 中的主测试数据统一对齐到项目现有的 [catalog.js](file:///e:/tjgd-agent/agent/backend/catalog.js) 假数据（`一号狗 / 二号狗`、`转角咖啡 / 东门 / 广场 / 仓库 / 连廊 / 南门 / 停车区 / 北楼`、`开关窗 / 落叶 / 人员聚集 / 火情 / 烟雾`）。
2. **补齐音频模型 API 配置入口模板与文档**：新增 `agent/.env.example` 并在 [项目现状与启动运行手册.md](file:///e:/tjgd-agent/docs/项目现状与启动运行手册.md) 补充语音 API 配置小节，让开发者打开即知道在 `agent/.env` 填哪些字段即可接入字节火山引擎、`openai-compat` 或本地 `mock`。

---

## 需要您确认的决策点

> [!IMPORTANT]
> 请确认以下两项处理方式后再执行改动：
> 1. **`agent/scripts/voice-e2e-suite.js` 的去留**：建议**直接删除**（原设计方案与实施计划中本就不存在该脚本，核心功能与边界已完整覆盖在 `agent/test/voice-*.test.js` 的 61 项单测及全量 263 项 `npm.cmd test` 中，删除后仓库更干净、维护负担最低）。如果您仍希望保留一个独立 E2E 脚本，可改为基于 `catalog.js` 现有假数据的精简版（约 150 行）。
> 2. **动态不硬编码校验的夹具风格**：在 `voice-terminology.test.js` 中，90% 用例直接基于项目现有的 `catalog.js` 假数据测试；仅在“校验未硬编码”这 1 个专项用例中，传入 2–3 个中性占位项（例如 `备用设备A`、`测试点位甲`、`测试能力一`），不再编造变电站/化工厂等无关行业词。

---

## 拟执行改动清单

### 一、测试与脚本清理（仅动测试/脚本，不动已验证通过的正式业务代码）

> 核查结论：正式业务代码（`voice-terminology.js`、`voice-service.js`、`voice-client.js`、`voice-recorder.js`、`voice-player.js`、`config.js`、`http.js`、`server.js`、`turn-orchestrator.js`、`chat.jsx`）中**不存在**任何编造的“主变/红外测温/甲醇储罐”硬编码，运行 Demo 时已直接使用 `catalog.js`，后续导入正式数据后会自动生效。

---

#### [DELETE] `agent/scripts/voice-e2e-suite.js`
- 删除未在原计划内的 4,680 行编造场景脚本。

---

#### [MODIFY] `agent/test/voice-terminology.test.js`
- 引入 `../backend/catalog.js` 中的现有 `catalog` 作为默认测试数据（验证 `转角咖啡`、`停车区`、`东门`、`一号狗`、`开关窗`、`火情`、`烟雾` 等现有假数据的热词注入与同音纠偏，例如 `转脚咖啡` → `转角咖啡`、`停撤区` → `停车区`）。
- 保留 1 个极简中性自定义 `catalog` 用例（如 `测试设备A` / `测试点位甲` / `测试能力一`）与源码扫描断言，证明业务代码不硬编码任何点位、能力或路线。
- 彻底移除 `雪豹巡检犬`、`云雀机器狗`、`三号升压站`、`红外测温`、`电晕放电` 等无关编造词。

---

#### [MODIFY] `agent/test/voice-http.test.js`
- 默认 `createInMemoryStore()` 与 `/api/voice/asr` 测试改用项目现有 `catalog.js` 的 `catalog`（验证 `转角咖啡`、`一号狗`、`开关窗` 等热词透传与同音纠偏）；
- 仅在动态切换目录的 1 处测试中传入轻量中性占位目录，移除 `主变高压侧`、`红外测温`、`甲醇储罐区`、`防爆巡检车` 等编造词。

---

#### [MODIFY] `agent/test/voice-ui.test.js`
- 将测试示例句中的“一号主变/红外测温”等无关编造文本统一替换为项目现有 `catalog.js` 语境（如“让一号狗去转角咖啡和仓库巡检火情”）。

---

### 二、音频模型 API 配置模板与手册补充

---

#### [NEW] `agent/.env.example`
- 新增一份不含任何真实密钥的标准配置模板（可复制为 `agent/.env`），清晰分区列出：
  - 基础配置（`DATABASE_URL`、`MQTT_URL`、`GATEWAY_DEVICES`、`MODEL_*`、`EMBEDDING_*`）
  - 语音模块配置（`VOICE_PROVIDER=volcengine` 字节火山引擎完整变量、`VOICE_PROVIDER=mock` 本机零密钥体验、`VOICE_PROVIDER=openai-compat` 通用兼容模式、以及超时/并发/大小上限可选参数）。

---

#### [MODIFY] `docs/项目现状与启动运行手册.md`
- 新增“语音交互模块配置说明”小节，明确指出配置文件位置为 `agent/.env`，并给出字节火山引擎（`volcengine`）、本机无密钥联调（`mock`）与 `openai-compat` 三种配置示例及常见报错排查。

---

## 验证计划

### 自动化测试（在 `e:\tjgd-agent\agent` 执行）
1. 全局检索确认代码与测试中无残留无关编造词：
   ```powershell
   Select-String -Path agent\agent\semantic\voice-terminology.js,agent\test\voice-*.test.js -Pattern "主变|甲醇|红外测温|升压站|防爆|雪豹"
   ```
   预期：0 匹配。
2. 运行语音专项单测：
   ```powershell
   node --test test/config.test.js test/metrics.test.js test/voice-client.test.js test/voice-terminology.test.js test/voice-confirmation.test.js test/voice-http.test.js test/voice-ui.test.js
   ```
   预期：全部通过，0 失败。
3. 运行全量基线测试与口语回归：
   ```powershell
   npm.cmd test
   npm.cmd run eval:task1:dry
   ```
   预期：全量单元测试（含 `architecture.test.js` 五层依赖与 esbuild `/chat.js` 打包）与 48/48 `eval:task1:dry` 全部通过。
4. 保持工作区未提交状态（不做 `git commit`）。

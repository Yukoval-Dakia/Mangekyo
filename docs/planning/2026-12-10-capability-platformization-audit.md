# 能力平台化审计：并行/重复实现与合并批次

> 仅审计与提案：不改代码、不改门禁、不删文件。基线 `origin/main` `8ce30b7f`（本分支 rebase 后实测）。
> 关联：MAN-174（总账）· Owner 2026-12-09 22:25 新方向「架构治理 + 能力平台化优先，行数只做护栏」。
> 本票只回答一个问题：**同一平台能力是否被实现了两次以上，以及应该先合并哪一个。**

---

## 结论先行

**平台原语的主干是健康的，缺口集中在「边界处的第二条路」。** 九个能力域里，七个有明确的唯一入口且真的在用；真正的重复不是「两套平台」，而是「平台旁边又手搓了一条小路」——出站 HTTP、Python 执行、视觉作业、LLM 请求装配、证据检索各有一到三处旁路。

按「价值 ÷ 风险」排序，最该先做的不是检索融合（价值最高但风险也最高），而是 **connectors 出站 HTTP 收口**：3 处宿主/执行器裸 `fetch` 绕开 `boundedFetch`，各自维护超时/重定向/字节上限，其中 1 处没有任何响应体上限。修复面小、可加棘轮、无产品语义变化。

最不该做的是把 `memory-engine` 与 `modules/activity/workspace-search` 合成一个函数：两者语料、水位与用途不同，应融合「候选与排序」，而不是合并 corpus。

**一句话数字**：本审计确认 **10 组重复实现**（其中 5 组建议本季度合并、2 组需 ADR、3 组只做卫生清理），**0 组已由现有棘轮覆盖**——现有 11 项语义棘轮没有一项检查能力重复。

---

## 1. 审计口径

### 1.1 九项与 `ARCHITECTURE §5` 的映射（先说明一处口径差）

本票指定审计的 9 项按 `executors/*` 切分；`ARCHITECTURE.md §5` 的 9 行表按「平台层」切分，两者不是同一组九项：

| 本票审计项 | 对应 §5 行 | 说明 |
| :--- | :--- | :--- |
| LLM transport | 行 1 | 一致 |
| AgentPlatform | 行 2 | 一致 |
| Temporal | 行 3 | 一致（耐久作业/实时流） |
| connectors | 行 4 | 一致 |
| memory/retrieval | 行 5 | 一致（认知/记忆） |
| teaching | 行 8 | 一致（教学/教研） |
| code-sandbox / document-extraction | 行 9 | 行 9 是「学科判分与纸面闭环」，沙箱与文档抽取是其底座 |
| python-deriver | 行 5 | 计算引擎，与认知大脑同源 |

**本轮未覆盖**：§5 行 6（GenUI 3.7 呈现桥）、行 7（全站总线/UI 原语）。这两行的重复形态是「页面私造组件」，与本节的能力旁路不同，建议单开一轮，不要混进本票批次。

### 1.2 判定方法（找重复，不找行数）

对每个能力域，先定位「规范原语」，再枚举它的所有生产调用方，最后找三类信号：

1. **同一语义的第二入口**：完成同一件事的两个公开函数/两条协议；
2. **同一能力的第二 runner**：第二个调度器、第二个重试器、第二个状态机；
3. **同一协议的第二次装配**：同一 HTTP 报文的 header/body/解析在两个包里各写一遍。

**不把以下情况算作重复**（已在正文明示）：同一能力的不同交付形态（`SKILL.md` vs `StructuredSkillSpec`）、薄包装/重导出、同一投影函数被多处调用。

### 1.3 基线护栏（提交时实测，仅作参照，不作为本票目标）

| 指标 | 现值 |
| :--- | :--- |
| `runtimeHostLayerViolations` | 23（上限 23） |
| `moduleRootSubpathExports` | 0 |
| `webRawFetchCalls` | 0 |
| `hostDeepInternalImports`（modules/executors/kernel） | 747 / 139 / 250 |

---

## 2. 九原语表（结论速览）

| # | 能力 | 规范原语 | 是否只有一条生产路径 | 旁路证据 | 结论 |
| :-- | :--- | :--- | :-- | :--- | :--- |
| 1 | **LLM 传输** | `executors/llm-transport/` | 否（1 处旁路） | `document-extraction/vision-ocr.ts:197` 自建 `CompletionTransport`，重写 header/Anthropic body | 收口（低风险） |
| 2 | **AgentPlatform** | `executors/agent-platform/` | 基本是（循环唯一） | 循环唯一；但同一「同伴」表面存在两套回合决策协议（`intro-diagnostic-skill.ts:17,53` vs `companion-skill.ts:109`） | 收口协议，保留两种交付形态 |
| 3 | **memory/retrieval** | `memory-engine/retrieve.ts` + `kernel` 检索原语 | 否（2 套排序，语义只接一侧） | `modules/activity/workspace-search.ts:148` 无生产语义通道；`memory-gateway.ts:141` 走向量+PPR | 需 ADR（最高价值） |
| 4 | **connectors** | `connectors/bounded-http.ts:191 boundedFetch`、`mcp-transport.ts` | 否（3 处出站旁路） | `host/knowledge/routes.ts:53`、`teaching/agent-tools.ts:369`、`host/classroom-workbook/pdf-roundtrip.ts:557` | **收口（最先做）** |
| 5 | **teaching** | `executors/teaching/` + `skills-md/*/SKILL.md` | 是（技能单一来源） | 技能已从 SKILL.md 投影（`teaching-skills.ts:124-142`）；重复在工具执行侧（见 #7/#8）与回合协议（见 #2） | 保持技能模型，收口执行 |
| 6 | **Temporal** | `executors/temporal/` + `kernel/durable-jobs.ts` | 否（1 处进程内 runner） | `classroom-workbook/capture-papers.ts:85-136` 用 `Map<string,Promise>` 跑视觉作业 | 收口（中风险） |
| 7 | **python-deriver** | `python-deriver/cognition_v6.py` | 否（TS 侧 2 处复算） | `modules/plan/knowledge-graph-motif.ts:109-117`（含硬编码 21/7/3 天）、`host/companion/memory-overview.ts:429-433` | 收口（低风险，高价值） |
| 8 | **code-sandbox** | `code-sandbox/runner.ts:149 runCodeSandbox` | 否（3 条执行路径） | `teaching/agent-tools.ts:259-278`（`runDockerCommand` + 自有 envelope）、`teaching/python-ast-check.ts:271`（宿主 `python3`） | 收口（中风险） |
| 9 | **document-extraction** | `document-extraction/` 经 `host/core/intake.ts` 单一接缝 | 基本是 | PDF 栅格化已单一（`local.ts:68-77` → `pdf-return-extractor-raster.ts`）；重复仅在传输装配（同 #1） | 保持，随 #1 收口 |

**读法**：#1/#4/#5/#9 是「平台内健康、边界有旁路」；#2/#6/#7/#8 是「能力双跑」；#3 是唯一需要先做架构裁决的。

---

## 3. 逐条发现

### F1 · 出站 HTTP：3 处绕开 `boundedFetch`（connectors）

- **规范原语**：`executors/connectors/bounded-http.ts:191`（统一 `assertPublicUrl` → 逐跳 `redirect` 策略 → 超时 → 字节上限）。§5 行 4 要求「唯一 `BoundedHttp`」。
- **重复实现**：
  1. `runtime/host/knowledge/routes.ts:52-62`：`defaultLinkTransport.readPublicText` 手写 `fetch`，自己维护一套**等价但独立**的守卫（10s 超时、`redirect:'manual'` 全 3xx 拒绝、`readBoundedText` 上限、`credentials:'omit'`），并在 `:92` 单独 `assertPublicUrl`。
  2. `executors/teaching/agent-tools.ts:369-392`：`send()` 直接 `fetch`，自己维护 `AbortController`、64KB 上限与 `x-api-key` 头。
  3. `runtime/host/classroom-workbook/pdf-roundtrip.ts:557-559`：把裸 `fetch` 交给视觉读取器（有 effect 锁，但无 `requirePublic`、无响应体字节上限）。
- **风险**：三处守卫参数与拒绝语义各不相同（超时 10s / 8s / 仅调用方 signal；重定向 `manual` / `error` / 默认；字节上限有 / 有 / 无），**没有棘轮阻止新增旁路**；修一处不会覆盖另两处。`pdf-roundtrip` 路径的响应体由下游解析器兜底而非统一上限。
- **建议批次**：批次 1。统一改调 `boundedFetch({requirePublic, maxBytes,...})`（或给 `boundedFetch` 补 `maxBytes` 以满足 `readBoundedText` 组合），随后新增语义棘轮 `serverOutboundFetchCalls`（见 §6）。
- **MAN**：建议开票「平台原语收口 1：connectors 出站 HTTP 与服务端 fetch 棘轮」，父票 MAN-174。现有 MAN-175/178 只治理宿主深引与基线方向，不覆盖此项。

### F2 · 搜索：同一工具内两套 Exa 传输（connectors）

- **规范原语**：`connectors/mcp-transport.ts:353 callStatelessMcpTool`；`llm-transport/provider-settings.ts:176` 已把 `exa-search` 注册为标准 MCP 服务器。
- **重复实现**：`executors/teaching/agent-tools.ts:371-398` 在 `exaApiKey` 存在时改走 `https://api.exa.ai/search` REST（自建鉴权、结果渲染 `renderSearch`），无 key 时才走 MCP；两条路径的裁剪/错误码/限流处理不同（429 映射一致，但字节上限与超时是两份）。
- **风险**：配置了 key 的用户实际走的是非 MCP 通道，MCP 审计/限流/`find_tools` 发现全部失效；两套结果渲染迟早漂移。
- **建议批次**：批次 1 的附带项（同一 PR 可做，改动约 40 行）。
- **MAN**：并入 F1 票，不单开。

### F3 · LLM 请求装配：`document-extraction` 自建 transport（LLM transport）

- **规范原语**：`executors/llm-transport/provider.ts:159 providerEndpoint` + `:360-380 requestCompletion` 的 header 装配（`anthropic-version` 在 `anthropic-provider.ts:524`）；§4.1 明确「严禁在两包之外新增 LLM HTTP `fetch`」。
- **重复实现**：`executors/document-extraction/vision-ocr.ts:197-220 fetchToTransport` 重写：`content-type`/`accept`/`x-client-request-id`/Anthropic 版本头/`x-api-key` vs `Bearer`、`anthropicRequestBody` 转换、超时与错误映射。
- **风险**：协议细节（尤其 Anthropic 的 `thinking + signature` 回放、错误体解析）在第二处独立演进；llm-transport 修 bug 时这里不会跟着修。
- **建议批次**：批次 5。给 llm-transport 导出 `createCompletionTransport({fetchImpl})`（或允许 `streamProvider` 注入 fetch），`vision-ocr` 改为调用方。
- **MAN**：建议开票「平台原语收口 5：llm-transport 传输工厂与 vision-ocr 收口」。

### F4 · Python 执行：3 条路径、3 个镜像约定（code-sandbox）

- **规范原语**：`code-sandbox/runner.ts:149 runCodeSandbox`（容器/进程两模式、RSS 监视、进程组回收、统一报告）。
- **重复实现**：
  1. `executors/teaching/agent-tools.ts:259-278` 直接用低层 `runDockerCommand`，自带 `PythonEnvelope` 协议与镜像常量 `:14`（`mangekyo-calculation:1` / `python:3.12-alpine`）。
  2. `executors/teaching/python-ast-check.ts:271` 在宿主 `execFile('python3', …)`，`env:{}` + rlimit 脚本，但**没有**进程组回收、RSS 监视、输出上限对齐（16KB 上限是另一套）。
- **风险**：同一条「学习者代码」在三条路径上的隔离强度不同；宿主解释器与镜像解释器版本不一致会让验算通过/失败出现环境差异；`python:3.12-alpine` 是无版本锁的 legacy 镜像。
- **建议批次**：批次 3。先把 `runCodeSandbox` 扩出「自由执行 + 文件工作区」入口供 `agent-tools` 使用（保留 `PythonEnvelope` 语义），再把 `python-ast-check` 的表达式验算挂到同一进程限额实现；最后收敛镜像（`calculation.Dockerfile` 加 digest 锁）。
- **MAN**：建议开票「平台原语收口 3：Python 执行单一入口」。注意保留 `runCodeSandbox` 的判分报告契约（C2 冻结面），不要改动 `modules/activity`。

### F5 · 视觉作业：进程内 runner 与耐久作业双跑（Temporal）

- **规范原语**：`kernel/src/durable-jobs.ts` + `executors/temporal/`（车道 `vision-ocr-v1`），入队示例 `host/core/intake-vision.ts:81 enqueueIntakeWork`。
- **重复实现**：`runtime/host/classroom-workbook/capture-papers.ts:85-136` 用 `pendingVision: Map<string, Promise<void>>` + `visionState` 内存状态机跑「拍回卷视觉识别」，`:553` 处 fire-and-forget，`:600` 处才 `await`。
- **风险**：进程重启后作业丢失且**无任何记录**（无 durable_jobs 行、无 Temporal 事件），前端只会看到 `pending` 永远不落；重试语义与 `vision-ocr-v1` 车道不一致；并发无上限（`Map` 大小无界）。
- **建议批次**：批次 4。改为 `durableJobs` 任务 + 现有车道，UI 走既有的 `DurableJobProgressBar`；保留同步路径作为「已配置同步识别」的 fast path。
- **MAN**：建议开票「平台原语收口 4：拍回视觉作业耐久化」。与 MAN-126（10 秒回执）相邻但不同：本项是执行可靠性，不是回执体验。

### F6 · 检索：两套排序，语义通道只接了一侧（memory/retrieval）

- **规范原语**：`executors/memory-engine/retrieve.ts`（向量 + 词法 + PPR + 陈旧度）与 `modules/activity/workspace-search.ts`（`searchFactsLexical` 词法）。
- **重复实现**：
  - `runWorkspaceSearch` 已声明语义通道类型并在 `:170` 融合（RRF 自实现于 `:108-127`），但**生产调用方不传**：`runtime/host/research/workspace-read.ts:262`、`host/companion/workspace-access.ts:199` 均只传 3 个参数，唯二传入 `semantic` 的是测试（`host/companion/test/workspace-agent.pg.test.ts:291`）。
  - 另一侧 `memory-engine` 在 `host/companion/memory-gateway.ts:141` 走 `withOptionalQueryEmbedding(recallStudyCandidates)`，自带向量、PPR 与 RRF（`ranking.ts:115`）。
- **风险**：同一句「我上次那道题」经 `search_learning`（纯词法）与 `read_context`（语义）返回的证据集可能完全不同；`kernel/src/bus.ts` 已有 `rrfFuse`，但 workspace 侧另写了一份 RRF；语义能力在 agent 可调用的检索工具上是**不可达**的。
- **建议批次**：**批次 0（先裁决）**。这不是「合并两个函数」，而是确定「候选生产 → 统一融合 → 各自投影」的接缝；触及 C4 检索边界与 C5 上下文掩码，须 ADR（红灯，Owner 拍板）。
- **MAN**：建议开票「平台原语收口 0：检索候选与融合接缝（ADR）」。明确不做：不合并语料、不合并 `memoryHold` 语义、不让 workspace 直接写向量。

### F7 · TS 复算 Python 统计：FSRS 反演 + 硬编码间隔表（python-deriver）

- **规范原语**：`python-deriver/cognition_v6.py`（`stability_days` 等由 `derive()` 输出）。
- **重复实现**：
  1. `modules/plan/knowledge-graph-motif.ts:109-117`：`stabilityDays` 缺失时用 `-ln(threshold/R)` 反演，再 `??= steady?21 : fading?7 : 3` —— **硬编码间隔表**。
  2. `runtime/host/companion/memory-overview.ts:429-433`：同一反演公式的第二份（阈值固定 0.7）。
- **风险**：§5 行 5 明文「禁止独立 TS FSRS 或硬编码间隔表」。两处反演在 `crossingAt` 口径变化时会与 Python 分叉，直接体现在「考前衰减时间线」与「学情总览」上（学习者会看到错误的「考前会不会忘」）。两处实现还各自有一套阈值常量和取整策略。
- **建议批次**：批次 2。让 `cognition@6.1` 对 `prior_belief`/预测行显式返回 `stability_days`（或 `null`），TS 侧**只读不推**；确实缺失时降级 `unknown` 而不是用 21/7/3 兜底。
- **MAN**：建议开票「平台原语收口 2：python-deriver 计算边界（TS 复算清零）」。与 MAN-182（疲劳检测被 TS 正则压扁成布尔）同族，但不同能力，不合并票。

### F8 · `cosineSimilarity` 三份实现（memory/retrieval 卫生项）

- **规范原语**：目前**没有**唯一实现，这本身是问题。
- **重复实现**：`kernel/src/bus.ts:144`（缩放防溢出）、`executors/memory-engine/ranking.ts:41`（结果 clamp 到 [-1,1]）、`executors/agent-platform/sanitize-kit.ts:16`（不缩放、不 clamp）；另有类型化变体 `modules/content/views/entity-resolver.ts:133`。
- **风险**：同一对向量在三处可能得到 `0.9999999` / `1` / `1.0000001`；排序在边界（top-k 截断）上会出现跨表面不一致。数值实现差异是**真实的**（缩放 vs 非缩放），不是纯风格问题。
- **建议批次**：卫生批次 7，并入 F1 所在票或独立小 PR。
- **MAN**：不单开票，作为 F1/F6 的附带清理。

### F9 · 同伴回合：两套决策协议（teaching + AgentPlatform）

- **规范原语**：AgentPlatform 原生工具循环 `agent-platform/agent-runner.ts:833 runAgent` + `runStructuredSkill`。
- **重复实现**：`executors/teaching/skills/intro-diagnostic-skill.ts:17-53` 定义了一套 `{type:'read_evidence'}` JSON 协议与 `MAX_READS=3` 的**协议内读取循环**，配套独立 prompt `teaching-skills.ts:327 teachingPrompt`；主路径 `skills/companion-skill.ts:109 runCompanionAgent` 用原生工具循环读 `open_learning`/`read_context`。
- **风险**：证据读取上限、引用规则（`[[cite:]]`）、预算收口在两套协议里各写一遍；`runtime/host/companion/teach.ts:683` 仍在用旧协议出反馈，行为与主对话不同（同一表面两种「老师」）。注意：这不是第二套 Agent 循环，`runTeachingTurn` 仍调用 `runAgent`，所以风险是**协议分叉**而非执行分叉。
- **建议批次**：批次 6（可延后）。先统一证据读取与引用规则，再决定是否把 intro 诊断并入主工具集。
- **MAN**：建议开票「平台原语收口 6：同伴回合单一决策协议」。

### F10 · 前端 SSE：第二处 `EventSource`（潜在旁路，卫生项）

- **规范原语**：`surfaces/web/src/api.ts:86-89 sessionEvents`（唯一 `EventSource`，含 mount 查询串）。
- **重复实现**：`surfaces/web/src/ui/useLiveResource.ts:104-107` 直接 `new EventSource(ssePath)`。
- **现状**：生产代码无调用方传 `ssePath`（全仓 grep 仅命中定义自身），因此**当前不可达**；按纪律不删「有用但未接线」的代码。
- **风险**：一旦有人接上，就绕开 `api.ts` 的 mount 权限查询与错误处理，形成第二个全局 SSE；且与 §5 行 3「唯一 `EventSource`」冲突。
- **建议批次**：卫生批次 7（加注释/类型约束，或改为调用 `sessionEvents`）。
- **MAN**：不单开票。

---

## 4. Top 5 合并批次（按价值 ÷ 风险）

| 序 | 批次 | 合并内容 | 价值 | 风险 | 预估改动 | 验收 |
| :-- | :--- | :--- | :-- | :-- | :-- | :--- |
| 1 | **connectors 出站收口** | F1 三处 + F2 Exa 双传输 + F8（可选） | 高（安全/一致性） | 低 | 3 文件 ~80L 改写 + 1 棘轮 | 三处均经 `boundedFetch`；`serverOutboundFetchCalls` 基线落下；`pnpm test:boundary` 绿 |
| 2 | **python-deriver 计算边界** | F7 两处反演 + 硬编码 21/7/3 | 高（错误学情展示） | 低 | 2 文件 ~30L + Python 输出字段 | 删除 TS 反演；缺失即 `unknown`；memory-overview/examDecay 快照测试更新 |
| 3 | **code-sandbox 单一入口** | F4 三路径 → 一入口 + 镜像收敛 | 高（隔离一致性） | 中（工具语义要保） | 2 文件 ~150L 重构 | `agent-tools` 走 `runCodeSandbox`；`python-ast-check` 复用同一限额；判分契约不变 |
| 4 | **视觉作业耐久化** | F5 进程内 runner → `durable_jobs` | 高（重启丢作业） | 中（涉及 UI 状态） | 1 文件 ~120L + 路由 | 重启后作业可恢复；不再有 `Map` 状态机；走 `vision-ocr-v1` 车道 |
| 5 | **LLM 传输工厂** | F3 `fetchToTransport` 收口 | 中（协议漂移） | 低 | 2 文件 ~50L | llm-transport 导出 transport 工厂；`vision-ocr` 删除本地装配；Anthropic 回放测试覆盖 |

**为什么检索（F6）不在 Top 5**：它的价值最高，但它是唯一需要先做 ADR、再改 C4/C5 冻结面的项。按「价值 ÷ 风险」排序只能排在其后；建议**并行启动 ADR 起草**，但不要与上面 5 个批次抢同一个 PR 列车。

**批次依赖**：1 → 5 可独立并行；3 依赖 1 的 `readBoundedText`/`boundedFetch` 组合是否补齐（若 1 先落，3 可少一半守卫代码）；4 与 3 无依赖，但都触及 `host/classroom-workbook`，建议同一人串行以免冲突。

---

## 5. 不建议合并的边界（明确写死，防止下一轮「为合并而合并」）

1. **`memory-engine` 与 `workspace-search` 的 corpus 不合并**。前者服务「键点/图谱/记忆水位（`memoryHold`）」，后者服务「记录/原答/材料」；合并语料会破坏用途与撤权语义。只合并「候选 → 融合 → 投影」的接缝。
2. **`skills-md/*/SKILL.md` 与 `skills/*.ts` 不合并**。前者是 Agent 自主激活的渐进披露技能，后者是单轮 `StructuredSkillSpec` 抽取器；同名（如 `exam-spec-intel`）是「说明书 + 数据契约」的配对，不是两份实现。
3. **`connectors/notion/oauth.ts` 的裸 `fetch` 保留**。OAuth 端点固定、无用户输入 URL，`requirePublic` 无意义；它已在 connectors 包内，不构成旁路。
4. **`memory-engine/embedding-client.ts` 的 loopback `fetch` 保留为记录在案的例外**。fail-closed（非 loopback 直接返回 undefined）、4MB 上限、1.5s 超时均自带；迁入 llm-transport 是「可选优化」，不是「必须收口」。若要迁，先给 llm-transport 增加 embeddings 能力，不要反向把 loopback 特例塞进聊天传输层。
5. **`ops/release-updater/*` 的 `fetch`/`spawn` 不纳入**。发行器在应用运行时之外，探活 `127.0.0.1` 与 `launchctl` 是其职责。
6. **两个镜像（`code-sandbox/Dockerfile` 与 `calculation.Dockerfile`）暂不合并**。判分沙箱与计算工具的运行用户、入口、依赖集不同；先统一 runner 与镜像引用方式，再评估是否合并构建。
7. **两套视觉 prompt family（文本 OCR vs 卷面过程）保留**。输出契约不同（纯文本 vs `slots/stage/hotspots`），合并会把两种 JSON 模式塞进一个 spec。
8. **已确认在复用的「看起来像重复」的项，勿动**：`teaching/mcp-client.ts`（8 行重导出 connectors）、`stream-kit.ts:14 formatSseEvent`（委托 `kernel/sse-parser.ts`）、`tool-error.ts`（委托 `packages/contracts/tool-error.ts`）、`local.ts:68 rasterizeIntakePdf`（复用 `pdf-return-extractor-raster.ts`）。

---

## 6. 门禁建议（提案，不在本票实施）

现有 11 项语义棘轮没有一项检查能力重复；这三项能把本票的结论变成持续信号，且都是「二元结构不变式」，不靠数字优化取胜：

1. `serverOutboundFetchCalls`：`runtime/host` 与 `executors/*`（白名单：`connectors`、`llm-transport`、`python-deriver`、`release-updater`）中的裸 `fetch()`。目标 `0`，分期。
2. `foreignLlmWireCalls`：`executors/*` 中 `anthropic-version`、`x-api-key`、`/chat/completions` 字面量（排除 `llm-transport`）。目标 `0`。
3. `hostProcessSpawns`：`runtime/host` 与 `executors/*`（白名单 `code-sandbox`、`python-deriver`、`document-extraction`）的 `spawn/execFile`。目标 `0`。

**不建议**把上述任一项塞进现有 `webRawFetchCalls`：一个是前端传输，一个是服务端出站，混在一起会让归因变模糊。是否落地归 MAN-178（基线方向检查）与 Owner 决定。

---

## 7. 未做事项与已知局限

1. **仅静态审计**：所有结论来自源码与 grep，未跑运行时探针；F5 的「重启丢作业」由代码结构推得（`Map` + fire-and-forget），未做实际重启复现。
2. **未审 §5 行 6/7**（GenUI、全站总线/UI 原语），见 §1.1。
3. **未量化性能影响**：F6 的融合会改变候选集，但没有离线评测证明「语义接入后 search_learning 更好」；这属于 ADR 的评估内容。
4. **未开票**：本票只给建议编号与父票，不创建 Linear 票；待 Owner/主协调确认归属后再开，避免与 MAN-174 子票重复。
5. **未改任何门禁与基线**：`scripts/ratchet-baselines.json` 零改动。

---

## 附录 · 证据复现命令

```bash
# F1 出站旁路
rg -n "fetch\(" runtime/host/knowledge/routes.ts runtime/host/classroom-workbook/pdf-roundtrip.ts executors/teaching/agent-tools.ts
rg -n "boundedFetch" executors/connectors/bounded-http.ts

# F3 传输装配
rg -n "function fetchToTransport" -A 24 executors/document-extraction/vision-ocr.ts
rg -n "x-client-request-id|anthropic-version" executors/llm-transport/provider.ts

# F4 执行路径
rg -n "runCodeSandbox\(|runDockerCommand\(|runExecFile\('python3'" --glob '!**/*.test.ts' -g '*.ts'

# F5 进程内 runner
rg -n "pendingVision|visionState|scheduleVisionJob" runtime/host/classroom-workbook/capture-papers.ts

# F6 语义通道是否接线
rg -n "workspaceQuery\(" runtime/host modules | grep -v test

# F7 TS 复算
rg -n "stabilityDays \?\?=|denom = -Math.log" modules runtime/host
```

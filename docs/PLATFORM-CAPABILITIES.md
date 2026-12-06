# Mangekyō 平台能力与架构地图（Platform Capabilities Map）

> **用途**：在动手写任何新功能、新 Agent、新接口或新 UI 之前，先扫一遍本表。**已有平台原语一律直接复用或在其上扩展，严禁在各业务目录重复造轮子。**
> 每次新增、扩展或退役平台级能力，必须在同一提交中同步更新本文档。

---

## 一、单向无环架构拓扑（Strict Acyclic DAG）

```
surfaces/{shared,web}           ← M3E 前端与双引擎 GenUI（只走 /api/*，零 DB/Node 泄漏）
        │ HTTP / SSE
        ▼
runtime/companion               ← Tier 4: 服务总装、伴学/记忆/语音/设置路由（≤6,000L）
runtime/classroom-workbook      ← Tier 3: 课堂 2.0、练习卷、作业批改路由（≤6,000L）
runtime/research                ← Tier 2: 后台常驻维护、透明账本与调度路由（≤6,000L）
runtime/knowledge               ← Tier 1: 教材、图谱、题库、战略对齐、精修、总线路由（≤6,000L）
runtime/host-core               ← Tier 0: HTTP 壳、命令钩子、身份/授权、摄入生命周期（≤6,000L）
        │
        ▼
modules/{capture,content,activity,learner,plan,companion}  ← 纯领域五构件（零 DB/网络/SDK）
executors/{llm-transport,agent-platform,connectors,teaching,temporal,python-deriver,memory-engine,code-sandbox,document-extraction,release-updater}
        │
        ▼
kernel/src                      ← 唯一事实/推导/生效/耐久作业/SSE/外源守卫/PG18 迁移内核
```

> 门禁守卫：`pnpm check:structure`（含 AST 级 `no-orphan-wiring` 可达性审计）与 `pnpm check:contracts`（21 份冻结跨包契约 `.swarm-contracts/FROZEN.sha256`）。

---

## 二、9 大平台原语清单（复用权威入口 · 禁造轮子红线）

| 平台层 | 唯一权威入口 | 核心能力（直接复用） | 严禁重复造（Anti-Duplication） |
| :--- | :--- | :--- | :--- |
| **1. LLM 传输与容错** | `executors/llm-transport/`<br>（`stream-watchdog.ts`, `provider.ts`, `anthropic-provider.ts`, `settings.ts`, `routing-policy.ts`, `speech-synthesis.ts`, `speech-transcription.ts`） | 每轮 TTFT(90s) + 流空闲(60s) 看门狗、5 次指数退避重试、401/402/403 计费鉴权快失败、SSE 帧解析与模型验证、MAN-30 五档任务路由、显式降级与 Prompt Cache usage 账本、**MAN-45 / RD-10 统一云端语音（OpenAI + 小米 `mimo-v2.5-tts` 整段与 PCM16 24kHz 真流式小帧协议、`mimo-v2.5-asr` 转写、AudioWorklet 瞬时打断与通勤整集 ≤8 MiB 离线预取）**（复用 `connectors/http` SSRF/有界读取与统一 Vault）。 | 禁止写硬墙钟超时、禁止手写 `fetch` 调 OpenAI/Anthropic/TTS/ASR、禁止引入浏览器 `speechSynthesis` 或常开麦克风监听、禁止转写后自动发送、禁止把 `turn_only` 音频落盘缓存或绕过 `carePause`。 |
| **2. 通用 Agent 平台** | `executors/agent-platform/`<br>（`agent-runner.ts`, `prompt-composer.ts`, `structured-runner.ts`, `tool-registry.ts`, `tool-search.ts`） | 统一工具循环、中段 `steer`/`followUp`、C5 静态/动态分层 `composePromptLayers`、10 常驻窄工具与冻结顶层 `call_discovered_tool`、混合 BM25/语义 `find_tools`、结构化薄技能自愈。 | 禁止新建单体 Agent 循环或私有 `onboarding-agent` 式烟囱；新智能体一律写成 `<=300L` 薄 Skill 挂到平台。 |
| **3. 耐久作业与实时流** | `kernel/src/durable-jobs.ts`<br>`kernel/src/sse-parser.ts`<br>`executors/temporal/`<br>`surfaces/web/src/offline/client-store.ts` | 纯事件投影 `durable_jobs`、PG `LISTEN/NOTIFY`、Temporal 三车道（单份共享预打包 `workflowBundle`，消除多 worker 启动并行打包内存尖峰）、断流续传（`Disconnect ≠ Cancel`）、前端唯一 IndexedDB `mangekyo-client-v1` + 唯一 `EventSource(?includeMounts=1)`；容器内自更新复用 `executors/release-updater/` 的零 `docker.sock` PID 1 监管器 + Ed25519 签名不可变发行包。 | 禁止再建独立 `indexedDB.open`、禁止新开第 2 条全局 `EventSource`、禁止手写 SSE 分帧解析器、禁止前端 `abort` 直接取消后台作业、禁止在 `openStudio` 启动时动态注入全局 PG DDL trigger。 |
| **4. 外源连接器与摄入** | `executors/connectors/`<br>`kernel/src/external-source-guard.ts`<br>`modules/capture/` | AES-256-GCM 凭证库、IPv4/IPv6 SSRF 守卫 `BoundedHttp`、唯一 `McpTransport`、自动全量挂载已启用 MCP、内核撤权零泄漏 `ExternalSourceGuard`、统一 `capture.source` 摄入管线、`enableIntakeLearningCommand` 同事务升级 `save_only` 原件为学习用途并幂等排识别、离线队列按记录用途重放。 | 禁止在 `kernel/modules/runtime` 写入特定外部厂商名（如 `notion` 必须为 0）、禁止各页面单独做手工 MCP 勾选器或私有下载器、禁止前端本地假改用途或把 `ephemeral_24h` 落入持久离线队列。 |
| **5. 认知大脑与记忆引擎** | `executors/python-deriver/cognition_v6.py`<br>`executors/memory-engine/`<br>`runtime/knowledge/learner-context.ts`<br>`modules/learner/model-competition.ts` | 单一认知大脑 `cognition@6.1`（双向非对称 FIRe + FSRS-6 学科衰减 + 最优停时）、PG18 `pgvector halfvec(512)` Filtered HNSW + 15 步认知 PPR + Staleness-Aware、**C5 唯一上下文装配器 `LearnerContextAssembler`**（`B0–B5` + `memoryHold` 0 泄漏）、被动竞争心智模型 `learner/model-competition@1`。 | 禁止引入独立 TS FSRS / 硬编码间隔表；禁止各表面私拼系统上下文绕过 C5；禁止未验证结论直写核心画像；禁止在单次失误时弹窗追问。 |
| **6. 统一 GenUI 2.0 呈现桥** | `surfaces/shared/presentation/{compiler,skeletons}.ts`<br>`surfaces/web/src/presentation/`（`<ArtifactView />`） | 双引擎统一容器（Native Kit 声明式组件 + 受控 `sandbox="allow-scripts"` M3E 沙箱微画布）、`MICRO_CANVAS_CSP`、10 套浙江六科微骨架、`MangekyoBridge`（展示保态 + 题目防剧透服务端判分）、自动降级与 `visualMode` 简洁开关。 | 禁止在同伴/课堂/教材/题库各自造一套互动组件或图表协议；禁止绕过 `ArtifactView` 直接 `dangerouslySetInnerHTML` 或暴露答案给前端。 |
| **7. 全站总线、UI 原语与动效** | `runtime/knowledge/bus-surface.ts`<br>`surfaces/web/src/shell/{CommandPalette,ReferenceWorkslot}.tsx`<br>`surfaces/web/src/ui/{UnifiedCaptureSheet,StudyObjectPicker,DialogHost,useLiveResource,DurableJobProgressBar,StateBlock,DeepWorkKit,highlighter,ErrorBoundary,UndoToast,ime}.tsx`<br>`surfaces/web/src/styles/motion.css`<br>`surfaces/web/src/textbook/ReadingOrbitRail.tsx` | **统一前端原语**（`UnifiedCaptureSheet` 首屏直达「交入并识别 / 仅保存」与默认用途管理、60s 课后倾倒与考后封箱、**`StudyObjectPicker` 全站学习项选择器（错因/错题/知识点/题目/材料/笔记统一多选或单选，支撑课堂、同伴、伴学抽屉与手工出卷）**、`DialogHost`、`useLiveResource`、`DurableJobProgressBar`、`UndoToast`、`CalmEmptyCard`）+ M3E 连续物理动效；`/api/bus/query`（`Cmd+K` 与 `kinds`/`actions=0` 过滤，含 `activity.workspaceEntry` 笔记投影）、`/api/bus/resolve`（本人私有锚点/批注按 `storage` 与删除生命周期独立可读，模型教学引文严格验 `teaching`/`turn_only` 单轮绑定）、**RD-10 `/api/bus/reading-aids` 只读双段固定版本对读（仅可行动冲突/范围差异）与一跳先修补读证据门（`observed` + `weak/shaky`，≤2 条）+ `ReferenceWorkslot` 并排对照与精确一键返位（零掌握度写入）**、**划选浮层标注与四色荧光笔（`highlighter.ts` + `SelectionAskBar` + `MarkLayer` 选区菜单）**、`TriageFlow`（角标 `≤1`）、`ReadingTocRail`、`isImeComposing`、块级冻结 `math-text.tsx` + `remend`；严格单层 `Esc` 出栈与 `Cmd+/` 速查、模型设置同处访问管理与交卷单卡决策。 | 禁止各页私造采集弹窗/抽屉壳/第二个出处侧栏/轮询 hook/进度条/空态卡；**禁止各页面手写 `<select>` 或私有学习项/错因/知识点/材料选择器（一律复用 `StudyObjectPicker`）**；禁止在做题页放置常驻「标句」按钮（一律走划选菜单 + `highlighter.ts`）；禁止在键盘监听里漏掉 `isImeComposing` 或 `Esc` 一次连关多层；禁止用教学开关绑架本人私有批注或绕过服务端复验把私有摘录塞入模型；禁止阅读/补读/对读写入掌握度。 |
| **8. 教学、校园共驾与常驻维护原语** | `modules/content/{textbook-elastic,textbook-classroom-patch,monster-shell-strip,exam-spec,packet-triage,source-reconciler,reading-preflight,studio-critique}.ts`<br>`modules/plan/{today-c5-signals,school-copilot,offline-deliverables,maintenance-policy,campaign-arc,triage-policy,capacity-ledger,school-pulse,strategic-alignment,control-policy}.ts`<br>`modules/learner/{mastery-mirror,curiosity-isolation,autonomy-fading,playbook}.ts`<br>`runtime/research/{faculty-orchestrator,faculty-artifacts,playbook-lift-runner,standing-mandate,dreaming}.ts`<br>`executors/teaching/teaching-skills.ts` | 弹性活教材与 L1/L2 蒸馏补丁（尊重 `facts.sticky`）、非破坏性母题剥壳、地区考纲与公版原文逐字核验、40 页大包划题、5 期战略与零燃尽图总账、防全文代写（`≤25%` 且 `≤1` 段）作品精修、好奇心旷野与脱拐；**「今天」C5 0-token 直读 + 降压折叠备选继续 + 考后同卷原件与同卷订正 + A4 三折口袋卡 / 5 分钟零 LaTeX 口语串讲**；**MAN-23 Playbook/Lift 真实闭环**（Python 单源统计、`anti_verified`/`demoted` 统一契约、learner-pinned 即时召回为「你的偏好」）、**MAN-24 教研团编排**（Now/Watch/Dismiss 真实提交结案、盲审原证核对与异常保留可读草稿、长期嘱托按匹配 ID 优先执行、`basisDigest` 三击熔断与 `<200ms` 前台抢占）。 | 禁止造“变式题工厂”、久别强制摸底或 3 分钟通勤盲测；禁止新建 `living-mine*`/`scout-snapshot`/`research-triage-cards` 旧壳或固定驳回状态机；禁止在 TS 边界复算 Python 统计引擎；禁止盲审异常直接丢弃合法草稿；禁止多头像群聊或在战略/作品表面制造分数焦虑。 |
| **9. 学科判分、纸面闭环与考前节律** | `modules/activity/{assessment-values,code-sandbox-assessment,workbook-assessment-values}.ts`<br>`modules/companion/sentence-break-assessment.ts`<br>`modules/capture/{paper-process-assessment,exam-postmortem,anchored-pdf,blind-drop,paper-pdf-content}.ts`<br>`executors/document-extraction/pdf-return-extractor*.ts`<br>`surfaces/web/src/workbook-v2/{ReadingWorkspace,ClassroomPdfPrint,paper-overlay,paper-overlay-review}.tsx`<br>`surfaces/web/src/today-v2/{ExamTaperCard,ExamTaperToday,WorryDumpPad}.tsx` | **学科底层判分原语（`MAN-29`）**：有效数字分轨 + `×10^`、单/多解断句与 `maxBreaks`、`code-test-suite` 插槽注入 + `traceFrames[]`、拓扑/电路等价、思政 `moduleScope/requiredActor`；**纸面视觉与 iPad 锚点回传（`MAN-13 / 17 / 25 / 28`）**：锚定 PDF roundtrip、复合阅读题组题库、双通道模板差分（`inkMaskRef + compositeOverlayRef`）、校外纸卷 1-Tap 盲投（`/api/papers/blind-drop`）、过程笔迹复盘与考后归因；**考前 72h 减负 + D06 瞬时杂念卸载笺**。 | 禁止在各题型目录复制数值/断句/代码判分器；禁止绕过锚定快照或授权基线直接解析回传 PDF；禁止在考前表面制造倒计时、排名或分数焦虑。 |

---

## 三、跨包冻结契约（严禁擅改）

以下核心跨包协议由 `.swarm-contracts/FROZEN.sha256`（21 份文件）锁定，变更前须走正式契约评审与重签：
- **C1 认知边界**：`cognition@6.1` 输入/输出契约与三态信念（`observed | prior_belief | unknown`）
- **C2 呈现与判分桥**：`InteractiveArtifact` / GenUI 2.0 与 `MangekyoBridge` 载荷
- **C3 推测式预热清单**：`speculative-manifest.ts`
- **C4 记忆检索与画像边界**：4 路检索、水位隔离与 `memoryHold` 守卫
- **C5 唯一上下文装配器**：`LearnerContextAssembler`（`B0–B5` 表面预算掩码）
- **教研团与飞轮握手契约**：`kernel/src/faculty-flywheel-contracts.ts`（`MAN-23` / `MAN-24` 双向解耦接口）

---

## 四、已转正原语的验收边界

MAN-23、MAN-24 和 MAN-30 的实现入口已归入第 1、2、8 项平台能力。三项能力必须继续遵守冻结握手契约、既有耐久作业宿主、C5 上下文装配器与测试预算门禁。

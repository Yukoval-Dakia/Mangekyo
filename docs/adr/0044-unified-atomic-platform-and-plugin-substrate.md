# ADR-0044：9 动作原子 × 6 领域模型原子、插件系统基底与 Delete-First 反 Slop 铁律

2026-12-13 ｜ 已采用（Owner 2026-12-13 批准 Q1=A / Q2=A / Q3=A / Q4=A、两条实操边界补充、6 大一等领域模型原子与 Delete-First 根除 Slop 铁律；承接 [ADR-0013](0013-module-five-primitives-and-host-assembly.md)、[ADR-0016](0016-presentation-runtime-and-contracts-slim.md)、[ADR-0018](0018-host-deep-import-boundary.md)、[ADR-0037](0037-dangerous-html-ratchet.md)、[ADR-0039](0039-private-construct-implementations.md)、[ADR-0040](0040-advisory-package-line-budgets.md)、[ADR-0041](0041-genui-4-streaming-mkx.md)、[ADR-0042](0042-genui-4-composable-assessment.md) 与 [ADR-0043](0043-tighten-single-file-caps.md)；全仓实码审计基线 `origin/main@48b8d810`）

---

## 1. 背景与全仓实码清账

在单写命令内核、三态 `cognition@6.1`、GenUI 4.0 `mkx`、ADR-0042 两层判分、三色自治与单文件防巨石硬顶（[ADR-0043](0043-tighten-single-file-caps.md)）落地之后，对全仓 **206,688 行生产代码** 的地毯式审计揭示了当前架构的两大结构性病灶：

1. **上层「写死微管道 + 伪 Skill + 脆弱正则」的 Slop 堆叠**：
   - **`executors/teaching/`（`10.8kL`）与 `agent-platform/`**：24 个 `skills/*.ts` 生产文件中仅 **1 个**（`companion-skill.ts`）是真正的工具型多轮 Agent；**14 个**是单轮硬编码 `structured` JSON 管道；**8 个**是放错目录的护栏/工具/死代码（其中 `exam-spec-intel.ts` `169L` 与 `grounded-corpus.ts` `177L` 零运行时调用者）。30 份 `skills-md/` 中 17 份标为 `runtime: structured` 永不进入 `read_skill`；`companion-skill.ts` 未接线 `spec.skills`；`call_discovered_tool` 绕过内部工具的 `beforeToolCall` 钩子。全层扫出 **30 处**脆弱中文正则、回复前缀状态机与字数断头台（如 `companion-restraint.ts:54` 的 `[a-z]+_[a-z]+` 误杀 `v_max`/`sin_x`、`companion-restraint.ts:68,73` 靠 `^对[，,]`/`^先看` 猜探针结果、`teaching-skills.ts:82` 将「为什么热量不会自发传热」砍成 80 字、`companion-tools.ts:165` 的片段重叠直接拒搜学生刚问的名词）。4 套工具注册表分裂为 **12 种不兼容返回信封**，且 `AgentPlatform` 缺失一等工具挂起/恢复原语（`tool_suspend`）。
   - **`runtime/host/`（`46,733L`，155 文件，~282 条路由）**：不可缩减的薄宿主权威仅占 **~27–31%（12.5k–14.5kL）**；其余 **~69–73%** 堆叠了 **3 套并存后台 AI 引擎（`4,083L`）**、**3 套视觉 OCR 管道（`650L`）**、**3 套上下文装配器（`1,566L`）**、**3 套 `assessWithAgent` 包装**、**5 套 ad-hoc 撤销子系统**、**3 套练习/回忆状态机**，以及 3 处偷藏在宿主的内联 Prompt、`effect_ledger` 影子库与 8 处跨进程易失内存态。
   - **`surfaces/web/`（`59,725L`）与 `presentation-runtime/`**：30+ 个定制 React 卡片重复实现单选/填空/排序/批注/自评表单；旧 GenUI 3.x V1/V2 兼容壳（`6,066L`）仍是新 GenUI 4.0 `mkx`（`1,823L`）的 **3.3 倍**。
2. **核心领域模型被多处场景碎片撕裂（以「错因」为典型反例）**：
   - 实码核验发现，学习中最核心的 **「错因」** 在当前系统里并无唯一一等真源，而是被撕裂成 **6 处互不通气的碎片**：
     1. 评阅结果里的散装字符串 `errorStage` + `misconceptionTag`（`modules/activity/views/assessment-values.ts:51,62,69`、`assessment-diagnostics.ts:11,23`）；
     2. 伴学沉淀的错因结晶 `companion.mistakeCrystal`（`modules/companion/facts/mistake-crystal.ts`）；
     3. 记忆断言 `companion.memoryAssertion`（`kind: 'misconception'`）；
     4. 认知竞争模型 `competing_models` 与 SPRT `relapse_state`（`modules/learner/views/model-competition.ts`、`derivers/model-competition/scoring.ts`）；
     5. 活教材边注的 `inlineMeta.faultInhibitionAnchor`（`modules/content/views/textbook-elastic.ts:27,125,146`）；
     6. 题目、笔记与订正记录里的散装文字。
   - 此外，`modules/*` 中还混入了 8 类场景写污染（硬编码骑行事实、`[micro-drill:v1]` 魔术串、课堂伪造 `workbookAttempt`、6 变体 `plan.rule` 等）。

**核心战略**：确立 Mangekyō 的统一平台元素周期表——**「9 大正交动作原子 × 6 大一等领域模型原子 + 纯声明式插件基底（`mangekyo-pack/v1`）」**，并以 **Delete-First 反 Slop 铁律**强制每落地一个新原子就物理删除其取代的旧管道，绝不允许新旧叠床架屋。

---

## 2. 平台元素周期表：9 动作原子 × 6 领域模型原子

### 2.1 六大一等领域模型原子（Domain Model Atoms — 归位现有 6 模块，Phase 0–2 零冻结契约震荡）

| # | 领域模型原子 | 权威归属与统一实体语义 | 解决的碎片与污染 |
|---:|---|---|---|
| **M1** | **`misconception`** *(一等错因与错误模型原子)* | 唯一一等错因实体：`{ id, conceptIds, errorStage, oldIntuitionModel, triggerCue, status: 'suspected' \| 'active' \| 'suppressed_low_load' \| 'resolved' \| 'relapsed', evidenceRefs[], inhibitionAnchor? }`。批改、即时探针 `ask_learner`、笔记交入、同伴对话与 SPRT 观测全部向**唯一错因真源**追加证据并驱动状态跃迁；出题、活教材防雷锚、考前口袋卡、同伴回忆与 `model-competition` 统一只读消费它。 | 终结当前 6 处错因碎片（`misconceptionTag` / `mistakeCrystal` / `memoryAssertion` / `competing_models` / `faultInhibitionAnchor` / 散装文字）互不通气与无生命周期演化的问题。 |
| **M2** | **`knowledge_graph`** *(知识图谱原子)* | 概念实体、学科作用域边界、前置/易混/同构/迁移有向边及可追溯来源见证（`modules/content`）。 | 消除各表面重复拼接概念关系与散落边界笔记。 |
| **M3** | **`living_artifact`** *(活工件块级容器原子)* | 活教材、课堂讲义、工作区笔记与题库题面共享的统一块级容器（`text / formula / table / image / mkx`）、出处反链、弹性折叠与 `sticky` 原创锚定（`modules/content`）。 | 统一教材/讲义/题目/精修台四套异构块模型，消灭 `studio-critique` 的 `effect_ledger` 影子库。 |
| **M4** | **`cognitive_state`** *(认知状态原子)* | `cognition@6.1` 诚实三态（`observed \| prior_belief \| unknown`）、FSRS-6 双轨稳定度、FIRe 压缩、严格证据分层（`independent \| assisted \| self_report`）与可撤回认知反驳（`modules/learner`）。 | 守死诚实数学边界，杜绝 `assisted` 与 `ungradable` 维度反向污染独立掌握度。 |
| **M5** | **`learning_horizon`** *(学习视界与节律原子)* | 学习目标、考期里程碑、负荷与休息日约束、关怀静音、考前减负与周期状态机（`modules/plan`）。 | 收编 `plan.rule` 6 个硬编码场景变体与 4 个空壳对象事实，统一「今天」排程与考期配速。 |
| **M6** | **`pedagogy_memory & lift`** *(教研记忆与实证增益原子)* | 长期嘱托、学习偏好、`memoryHold` 隔离账本与 `SKILL.md` / Playbook 72h–14d 实证迁移 Lift 闭环（`modules/companion` + `modules/learner`）。 | 替代手写硬编码策略规则，以实证增益驱动教学法演进。 |

> **与现有 6 模块与冻结契约的兼容性**：6 大领域模型原子严格遵循 [ADR-0013](0013-module-five-primitives-and-host-assembly.md) 模块五构件与事实所有权边界，通过 JSONB 新事实与兼容投影渐进收敛（Phase 0–2 零 SQL 破坏性迁移、零触碰 29 份冻结契约；待 Phase 3 与 `MAN-260` 同窗一次性集中收口）。

---

### 2.2 九大正交执行/交互原子（Action & Execution Atoms — 含显式 `media_io`）

> 脚手架深度、零剧透、换视角/换频道等教学调节策略，**不再**通过业务层正则或字数断头台硬编码实现，而统一归位为由 **`SKILL.md` + `cognitive_state` + `misconception` 驱动的 Agent 策略原语**。

| # | 动作原子 | 唯一权威职责 | 复用既有底座 | 核心硬护栏 |
|---:|---|---|---|---|
| **A1** | **`ask_learner`** *(标杆即时交互提问)* | 非题库结构化微互动：工具发起耐久挂起、前端复用 `<MkxBlock mode="prompt">` 捕获作答、可选 0ms 核验、落轻量 `activity.interactiveCheck` 并唤醒原回合续跑 | `AgentPlatform (tool_suspend)`, `mkx` + ADR-0042 5 捕获原语, `activity.interactiveCheck` | 绝不污染 `content.asset` 题库；默认 `assisted`；转话题/关页自动 `abandoned` 不锁框；单回合限次且默认可跳过 |
| **A2** | **`render_interactive`** *(统一呈现与直操)* | 三模式（`presentation` / `prompt` / `assessment`）声明式图解、公式、SVG 直操、隔离 `<Sim>` 与三向符号联动 | `packages/presentation-runtime/mkx/`, `surfaces/web/src/presentation/mkx/`, `page-doc-state.ts` | `dangerousHtml=0`、`htmlSinkWrites=0`、`<=16 KiB`、零外链/零 `eval`、`visualMode=simple` 无损降级 |
| **A3** | **`assess_formal`** *(正式评估与两层阅卷)* | 正式题库防泄题发卷、ADR-0042 第一层离散直判 + 第二层 Fast-Pass 无感升格 + 带隔离 Python 的名师阅卷引擎，向 `M1 misconception` 写入结构化证据 | `modules/{content,activity}/views/`, `workbook-assessment*`, `assessment-skill`, `code-sandbox` | 服务端防泄题闸门；`ungradable` 零泄漏进 `cognition@6.1`；结构化 `checks[]` 全透传 |
| **A4** | **`propose_revision`** *(块级修订与三色自治)* | 对 `M3 living_artifact`、`M2 knowledge_graph`、`M1 misconception`、`M6 pedagogy_memory` 执行统一块级 Patch/Diff、三色落盘与唯一撤销网关 | `kernel` `mutateSafe` / `undoCommand` / `sticky`, 统一 `/api/proposals/:id` 与 `/api/commands/:id/undo` | 命令唯一写入口；`sticky`/原创禁静默覆盖；红灯强制显式确认 |
| **A5** | **`recall_context`** *(统一检索与 C5 装配)* | 跨 6 模块事实、向量、图谱与外源做撤权复验后的检索、引文溯源与 C5 `B0–B9` 上下文装配（合并 `first-turn-jit` 与 `memory-gateway`） | `LearnerContextAssembler`, `recallStudy`, `retrieval-{index,learning}.ts`, `source-read.ts`, `bus-surface.ts` | `memoryHold` 零泄漏；用途交集校验；`turn-only` 零泄漏；同快照一致读 |
| **A6** | **`run_sandbox`** *(统一隔离计算与代码沙箱)* | 有界 Python 符号/数值验算、代码测试集与过程轨迹追踪（合并 `python` 与 `run_calculation`） | `executors/code-sandbox/{process,runner,container}.ts`, `activity.recordCalcArtifact` | 强制 `runBoundedProcess` POSIX rlimit + 无网容器 + 生产禁 unsafe |
| **A7** | **`ingest_source`** *(统一内容摄入与连接器)* | 文本/文档/外部连接器内容摄入与来源生命周期管理 | `core/{intake-lifecycle,external-source-host}.ts`, `executors/connectors/`, `BoundedHttp` | 默认 `{storage}`；SSRF 守卫；AES-256-GCM 凭证库；`ExternalSourceGuard` 撤权级联擦除 |
| **A8** | **`media_io`** *(统一语音、版面 OCR 锚定与纸面往返)* | 显式收口云端语音 ASR/TTS、3 套视觉版面 OCR（合并 `intake-vision`/`paper-return-vision`/`pdf-roundtrip`）与锚定 PDF 纸质双层墨水往返，与 `A7 ingest_source` 协同 | `executors/llm-transport/speech-*.ts`, `executors/document-extraction/`, `core/{intake-voice,intake-vision}.ts`, `knowledge/tts-route.ts` | 严禁同步 HTTP 600s 墙钟循环（一律走耐久作业）；`carePause` 期间静音停预取；`turn_only` 音频禁落盘 |
| **A9** | **`schedule_agent_job`** *(统一耐久后台 Agent 调度与事件钩子)* | 将全部多步后台教研、编书、园艺与复盘统一收敛至 Temporal 三车道上的通用 `AgentPlatform` + `SKILL.md` + 声明式 `Event Hooks`（3 套后台 AI 引擎合 1） | `kernel/src/durable-jobs.ts`, `executors/temporal/`, `executors/agent-platform/` | `<200ms` 交互抢占；`basisDigest` 三击熔断；预算硬顶；源擦除自动取消在途作业 |

---

## 3. 四大不可逆架构裁决（Owner 2026-12-13 批准 Q1–Q4=A + 补充边界）

### 裁决 1（Q1=A）：`AgentPlatform` 一等 `tool_suspend`/`resume` + `ask_learner` 体验底线
1. **耐久挂起与续跑**：`executors/agent-platform/agent-runner.ts` 支持受控工具返回 `{ kind: 'suspended', interaction, checkpoint }`，将挂起检查点（`tool_call_id`、上下文与预算状态）持久化至 PostgreSQL（天然兼容 `web`/`worker` 分离与进程重启）；前端通过现有 SSE 接收 `interaction_prompt`，用 `<MkxBlock mode="prompt">` 渲染，提交后通过 `resumeAgent(checkpoint, tool_result)` 将结构化作答与可选校验回执直接注入原 `tool_call_id` 续跑。
2. **两条体验底线（强制硬约束）**：
   - **优雅解挂不锁死**：挂起态绝不锁死对话/课堂输入框；当用户直接发送新话题、切换会话或关闭页面时，挂起中的检查点自动标记为 `abandoned` 并立即解挂，新消息无阻塞推进。
   - **单回合防轰炸硬顶**：每个 Agent 回合对 `ask_learner` 强制实施次数上限（默认最多 `2` 次/回合），且默认 `skippable: true`（一键跳过返回 `{ skipped: true }`）。
3. **零污染轻量落库**：`ask_learner` 严禁写入 `content.asset` 正式题库或伪造 `activity.workbookAttempt`，而是通过 `activity.recordInteractiveCheck` 写入 `activity.interactiveCheck`（尊重 `turn-only` 与 `purpose`）；默认 `evidenceTier: 'assisted'`，经既有 `EvidenceEventV2`（`help_level: 'hinted'`、`method: 'interactive_check'`、`attribution_status: 'single_kc_fallback'`）进入 `cognition@6.1` 的 `assisted_by_kc`（零膨胀独立掌握度）；自评标 `self_report`；仅服务端核验零提示曝光的冷测可标 `independent_witnessed`；暴露出的具体错误直觉同步向 `M1 misconception` 追加证据。
4. **一次性吞并的 10 条写死微管道**：反问探针（`MAN-145` / `companion-restraint.ts` / `SkipProbe`）、费曼 4 轮硬状态机、概念手术 10s 微探针、活教材 `micro_check`、课堂假 `workbookAttempt`、同伴 `StudyKit` Recall、盲选起手式、对抗纠错、首日摸底伪工具循环、精修压力测试与原卷歧义澄清。

### 裁决 2（Q2=A）：教学与多步教研一律走「真 Agent + 真 `SKILL.md`」，仅高频纯格式抽取保留轻量单轮调用器
1. **主路径唯一化**：一切教学交互、反问诊断、多步教研、编书共创、命题/园艺与策略编排，一律收敛至 **「真 Agent + 真 Markdown `SKILL.md`（按需 `read_skill`）+ 9 动作原子 + 统一 `schedule_agent_job`」**；同步接线 `spec.skills`、修复 `call_discovered_tool` 钩子绕过、统一工具返回信封（消灭 12 种分裂信封）、将宿主内 3 处内联 Prompt 迁回 `skills-md/`。
2. **高频纯格式抽取成本边界（强制补充边界）**：极少数**高频、确定性、无多步教学决策的纯格式抽取小活**（如对话自动起标题、单页 OCR/视觉结构化转写）允许保留轻量单轮调用器以控制成本，但其提示词仍须集中托管于 `executors/teaching/skills-md/`，且严禁新增任何单轮 JSON 教学/教研假 Skill。

### 裁决 3（Q3=A）：插件系统基底（`mangekyo-pack/v1`）与 8 条安全/反 Slop 红线
1. **六大一等平台扩展点**：
   - `Skills & Rubrics`（`SKILL.md` + 学段/考纲红线如 `calculatorAllowed: false` + `@check`/`@unknown` 量规）；
   - `mkx & <Sim> Presets`（纯声明式编译为标准 `mkx` AST，零自定义前端代码）；
   - `Fast-Pass 预设 & 白名单沙箱运行时`（基于 ADR-0042 既有纯函数判定器参数预设 + 管理员白名单固定 SHA256 无网镜像）；
   - 声明式内核 `Event Hooks`（订阅标准内核事件，受冷却、关怀静音、考前降噪与三击熔断兜底，只准触发只读投影、入队 `schedule_agent_job` 或产出黄灯提议）；
   - `Ingest & Connectors`（经 `BoundedHttp` + `ExternalSourceGuard` 接入）；
   - `MCP Tools & 后台教研配方`（受红灯外发授权与 PII 脱敏约束）。
2. **纯声明式安全边界**：`apiVersion: mangekyo.pack/v1` 严格限定为**纯声明式安全包，零用户宿主自定义 JS/TS 执行**；一切新学科/考纲/教学流派（「浙江高二物化生」「雅思口语」「ACM 算法」「论文精读」「病例问诊」）均通过声明包组合 9 动作原子 × 6 领域模型原子实现，严禁再往 `executors/teaching/skills/*.ts` 硬编码学科特例。
3. **八条插件安全与反 Slop 硬红线**：① 单写命令与模块所有权不可突破；② 题面与 `ask_learner` 强制过 `validateMkxSource` 与 `spoiler-policy.ts`；③ 默认 `{storage}`、`turn-only`、`memoryHold` 与级联擦除不可绕过；④ 三色自治与 `sticky` 不可降级；⑤ `dangerousHtml=0`、`htmlSinkWrites=0`、无网 rlimit 白名单沙箱不可放松；⑥ 全局预算、`<200ms` 抢占与关怀静音强制兜底；⑦ `cognition@6.1` 证据分层与 `ungradable` 隔离不可伪造；⑧ 教学策略须受 Playbook/Lift 实证与 Anti-Goodhart 门禁检验。

### 裁决 4（Q4=A）+ Delete-First 彻底根除 Slop 铁律
1. **禁绝业务层脆弱正则与单轮假 Skill**：
   - 自本 ADR 生效起，**严禁在业务层新增中文关键词子串、LLM 回复前缀正则或硬字数截断来充当意图分类、探针判定或教学状态机**；**严禁在 `executors/teaching/skills/` 新增单轮 JSON 伪 Skill**；通用层 `executors/agent-platform/` 严禁夹带中文或教学领域硬编码。
   - 唯一允许保留的确定性正则仅限高信度格式安全防线（邮箱/手机号 PII、显式 UI 协议令牌如 `[需要帮助]`、语法安全白名单如 `MKX_SYM_KEY_RE` 与 URL/SSRF 校验）。
2. **Delete-First 验收铁律（严禁新旧共存腐烂）**：
   - **每上线 1 个新平台原子，必须在同 PR 或同 Phase 物理删清其取代的旧微管道、伪 Skill、脆弱正则、重复宿主路由与重复前端卡片**，不得仅以 feature flag 掩埋死代码。
   - 在 `scripts/check-structure.mjs` 落地可机检的结构守卫（Phase 0–1 接入）：① 阻断 `executors/agent-platform/` 内新增中文/教学域硬编码；② 阻断 `executors/teaching/skills/` 新增无工具单轮 `StructuredSkillSpec` 假 Skill（仅允许显式登记的极少数纯格式抽取白名单）；③ 阻断业务层新增被淘汰的回复前缀/字数断头台模式，并在 Phase 1 清零全仓 30 处存量正则。

---

## 4. 四期低风险渐进瘦身路线与 Delete-First 物理删除清单

**2026-12-14 修订（MAN-371）**：移除概念记录与笔记中按关键词生成的三套场景及专用展示链路，保留材料原始交互、通用 MKX 与 Artifact 呈现。今天页移除三套未使用的学科配方，优先使用个人配置，未配置时采用四轨均衡预算。本次修订保留 9 动作原子 × 6 领域模型原子、通用 Agent 与 `ask_learner`。

**2026-12-14 修订（MAN-370）**　撤回裁决 3 与 Phase 3B 的 `mangekyo.pack/v1` 机制。下文相关规划仅作历史记录。移除内置学科包、管理员装配、预设、专用任务与教研台摘要。保留 9 动作原子 × 6 领域模型原子。通用 Agent 依据学习者目标与授权材料组合教学，沿用 `ask_learner`、结构化作答、通用事件与权限边界。

全程与 `MAN-276`、`MAN-283`、`MAN-284`、`MAN-259`/`260`、`MAN-263`/`264`/`265`、`MAN-293`–`296` 无缝衔接；**Phase 0–2 零触碰 29 份冻结契约**，Phase 3 与 `MAN-260` 同窗一次性集中评审重签：

| 阶段 | 新建/统一的核心原子能力 | **Delete-First 必须物理删除的旧 Slop 清单（同 Phase 验收硬门禁）** | 冻结契约影响 | 预计净删规模 |
|---|---|---|---|---:|
| **Phase 0：底座止血、去重与守卫就位** | ① `AgentPlatform` 耐久 `tool_suspend`/`resume` + `spec.skills` 接线 + 修复 `call_discovered_tool` 钩子 + 统一工具返回信封；② 合并 `A6 run_sandbox`（统一 `python`/`run_calculation`）、`A8 media_io`（3 套 OCR 合 1）、`A5 recall_context`（3 套上下文合 1）、`A4` 统一撤销网关；③ 接入 Delete-First 结构守卫。 | 物理删除：`executors/teaching/skills/{exam-spec-intel,grounded-corpus}.ts`（零调用死代码）、`living-asset-expander/SKILL.md`、宿主 3 处内联 Prompt 迁移清空、重复 OCR 与上下文/撤销包装（`first-turn-jit.ts` / `textbook-undo.ts` 等）、`agent-platform/` 中文同义词与域泄漏、8 处跨进程易失 `Map`（修 `web`/`worker` 分离断链）。 | **0 冻结改动** | **净删 ~4,500–6,000L**（18–25 文件） |
| **Phase 1：`ask_learner` + `mkx` 捕获 + `M1 misconception` 真源** | ① 落地 `<MkxBlock mode="prompt"\|"assessment">` + ADR-0042 5 捕获原语；② 新增 `activity.interactiveCheck`（默认 `assisted`）+ 优雅 `abandoned` 解挂 + 单回合限次；③ 落地 `M1 misconception` 一等错因真源与状态跃迁（兼容聚合既有 `mistakeCrystal`/`competing_models`），接入 `ask_learner` 与 `assess_formal`。 | 物理删除：`companion-restraint.ts` 全量脆弱正则、`teaching-skills.ts` 意图/费曼硬状态机与全仓 **30 处**存量正则、`phatic-message.ts` 封闭词表、`intro-diagnostic-skill.ts`、`adversarial-skill.ts`、`companion/recall.ts` & `recall-cards.tsx`、`interleaved-discrimination.ts` & `BlindStrategyCard.tsx`、`adversarial-practice.tsx`、`DignityPivotBar` 微探针、`buildClassroomAttemptFact` 假试卷与 `SkipProbe` 硬字符串。 | **0 冻结改动** | **净删 ~6,500–8,500L**（25–35 文件，~45 条微端点） |
| **Phase 2：后台合 1 + `M3/M5` 收敛 + 模块去污染** | ① 3 套后台 AI 引擎与单轮假 Skill 收敛为唯一 `A9 schedule_agent_job`（Temporal 三车道 + `SKILL.md` + 声明式 `Event Hooks`，保留高频纯格式抽取白名单）；② 统一 `A4 propose_revision` 块级修订面与 `M3 living_artifact` / `M5 learning_horizon`。 | 物理删除：多余 2 套后台循环骨架（`research-maintenance.ts` / `research.ts` 冗余编排与重复 `living_mine`/编书接线）、10+ 单轮 JSON 假 Skill 壳、`studio-critique` 的 `effect_ledger` 影子库、硬编码骑行事实与命令（`practice/riding.ts` 等）、`[micro-drill:v1]` 魔术串、归位 `sentence-break-assessment.ts`、合并前端双 Backtrace/双 Reference/重复 Disclosure 与重复 SSE 消费器。 | **0 冻结改动** | **净删 ~8,000–11,000L**（30–45 文件，~60 条微端点） |
| **Phase 3：退役 GenUI 3.x + 冻结 `mangekyo-pack/v1`** | ① 与 `MAN-260` 一次性集中评审重签冻结契约，正式冻结 `mangekyo-pack/v1` 与声明式 `Event Hooks`；② 交付首批 2 个内置声明式学科/教学法包验证零改内核可扩展性。 | 物理删除：全套 GenUI 3.x V1/V2 兼容壳（`micro-canvas-kit.ts`、`streaming.ts`、`interleave.ts`、`NativeKit.tsx`、`ArtifactView.tsx`、`MicroCanvasFrame.tsx`、`compiler.ts` 等 ~6,066L），`htmlSinkWrites` 白名单彻底清零，清理遗留 V1 兼容路由与孤立错因旧字段。 | **一次性集中重签（并入 `MAN-260`）** | **净删 ~8,000–12,000L**（35–45 文件） |
| **四期合计** | **9 动作原子 × 6 领域模型原子 × 纯声明式插件基底** | **Delete-First 硬验收：每期合入后代码净减、路由净减、Slop 项物理归零** | 前三期零震荡，终期一次性重签 | **累计净删 ~27,000–37,500L**，宿主路由压降 40–50% |

---

## 5. 回退与演进边界

- 每期落地遵循「新原子接通并过黄金回归 → 同 Phase 立即物理删旧（Delete-First）」节奏；单期 PR 粒度受控，若单笔重构 PR 出现回归可直接 `git revert` 对应提交，不破坏既有已落盘 PostgreSQL 事实历史。
- 未来若在 `mangekyo-pack/v1` 之上探索受控 WASM/自定义验证器扩展，须另立新 ADR 经安全评审后放行，绝不突破本裁决的纯声明式 V1 信任边界。

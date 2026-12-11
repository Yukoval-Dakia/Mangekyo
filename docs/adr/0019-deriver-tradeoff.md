# ADR-0019：推导器取舍——稳定状态物化，请求形状读时投影

2026-12-09｜**已接受（Accepted，选 C：按领域分区，默认读时）**｜2026-12-10 生效｜关联 `MAN-177`、`MAN-174`

> 本 ADR 只做取舍与第一批清单，不改代码、不改门禁、不改 `AGENTS.md`。接受后仍不得据本文直接新增槽位：A 的稳定子集（A2 `learner.conceptMastery`）必须先完成第一批第 1 项的 p50/p95 测量；C 的读时投影与死声明清理可直接按小 PR 落地。
>
> **2026-12-10 数字勘误（结论不变，仍待 Owner 拍板）**：原表的「11 推导器 / 18 槽位」用非泛型正则计数，漏掉了 `defineDeriver<...>(` 与 `defineSlot<...>(`；按 `defineDeriver[<(]` / `defineSlot[<(]` 重测为 **15 推导器 / 19 槽位**。同一原因，`defineFact<...>(` 也漏计 3 个，事实数为 **73**（原 70）；`defineCommand` 无泛型写法，当前 main 为 **140**（原 137，含 `MAN-189` 新增命令）。本勘误只修正计数并补一张槽位读者/写者矩阵，不改变 A/B/C 取舍与「待 Owner 拍板」状态。
>
> **2026-12-11 数字勘误**：命令实测 **141**（票面 140 为旧值），推导器/槽位当时复核为 **15/19**；同日 `MAN-177` 删除 `content.sourceGapCut` 后为 **14/18**，见下条。
>
> **2026-12-11 状态勘误（MAN-177 / MAN-174）**：`content.sourceGapCut` 槽位与 `content/source-gap-cut` deriver 包装已于本日删除（见文末「2026-12-11 第一批死声明清理」），现行实测为 **14 推导器 / 18 槽位**。下文 2026-12-10 快照中的 **15/19** 及 A4 / `sourceGapCut` 相关表述保留为历史记录，不再代表当前状态。A4 随之失效：该槽位已不存在，宿主改走既有的 `projectFirstCut` 纯视图，不再以 `createSettledDerivation` 读通。

## 背景

### 盘点口径

截至 2026-12-10，`origin/main` = `d84d0356`（本文原基线 `246d4a6d`，任务书基线 `1a65b35d`）。按 `modules/*` 内的 `defineCommand[<(]` / `defineFact[<(]` / `defineDeriver[<(]` / `defineSlot[<(]` 计数（不含 `kernel/` 测试夹具），实测如下：

| 原语 | 任务单估值 | 实测（2026-12-10） | 差异说明 |
| --- | ---: | ---: | --- |
| 命令 | 137 | **140** | 较原基线 +3；`defineCommand` 无泛型写法，计数可靠 |
| 事实类型 | 70 | **73** | 原 70 漏计 3 个 `defineFact<...>(`（activity 2、plan 1） |
| 推导器 | 10 | **14** | 原 11 漏计 4 个泛型 `defineDeriver<...>(`（capture 2、learner 2）得 15；`MAN-177` 删除 `content/source-gap-cut` 包装后为 14 |
| 槽位 | 17 | **18** | 原 18 漏计 `content/question-verification` 的 `defineSlot<...>(` 得 19；`MAN-177` 删除 `content.sourceGapCut` 后为 18 |
| `modules/companion` 推导器/槽位 | 0 / 0 | **0 / 0** | 一致；伴学状态全部是事实的读时投影 |

分模块实测：

| 模块 | 命令 | 事实 | 推导器 | 槽位 |
| --- | ---: | ---: | ---: | ---: |
| `activity` | 26 | 21 | 1 | 5 |
| `capture` | 29 | 6 | 4 | 4 |
| `companion` | 21 | 14 | 0 | 0 |
| `content` | 35 | 14 | 2 | 2 |
| `learner` | 21 | 11 | 6 | 6 |
| `plan` | 8 | 7 | 1 | 1 |
| **合计** | **140** | **73** | **14** | **18** |

### 槽位读者/写者矩阵（2026-12-10，待 Owner 拍板）

口径：**写者**指产生该槽位值的 deriver，或宿主里以 `CandidatePolicy` / `publish` / `createSettledDerivation` 落地的生产者；**读者**指 `read.slot` / `readSlotStatus` / `readEffectiveDerivation` / `querySlotDerivations` / `readCurrentValueDerivations` / `listSlotStates` / record-flow 索引等真实读取路径。仅声明、无读取路径的槽位记为**死槽位**；有读取、无 `defineSlot`/生产者的类型记为**有读无产**。

| 槽位 | 写者（生产） | 读者 | 判定 |
| --- | --- | --- | --- |
| `activity.artifactFormalAssessment` | host `presentation-store.ts` 的 `artifactAssessmentPolicy` + `server.ts` executor | `presentation-store.ts` `readFormalAssessment` / `readSlotStatus` | 正常 |
| `activity.capturedPaperGrade` | `activity/captured-paper-grade` deriver；`core/intake.ts:120` `createSettledDerivation` | 同 `createSettledDerivation` 读路径 | 正常 |
| `activity.teachingFeedback` | host/executors 教学回合 work slot（`executors/temporal/src/lanes.ts:157` `INTERACTIVE_SLOTS`） | record-flow `indexTeachingFeedback`；`research-maintenance.ts:156` `listWorkRows`；`source-read.ts:695` `listSlotStates` | 正常 |
| `activity.workbookFormalAssessment` | host workbook-assessment `publish` | `concept-evidence.ts:183` `querySlotDerivations`；record-flow；`workbook-appeal.ts` | 正常 |
| `activity.workbookRubricAssessment` | host `workbook-operations.ts:563` `buildWorkbookRubricPublication` | `concept-evidence.ts:238`；`learning-attempt-read.ts`；record-flow | 正常 |
| `capture.externalBlock` | `capture/external-block` deriver + host `external-source-host.ts` policy | `external-source-host.ts` `loadLiveDerivsAndWork` / `blockPolicy` | 正常 |
| `capture.extraction` | `capture/extraction` deriver（**宿主未注册**） | **无** | **死槽位** |
| `capture.layeredExtraction` | `capture/layered-extraction` deriver | `capture/extraction.ts:344` `read.slot`；`paper.ts`；`capture-papers.ts:149` | 正常 |
| `capture.publicLink` | `capture/public-link` deriver | `capture/public-link.ts:112` `read.slot` | 正常 |
| `overlay.question_meta` | `content/question-meta` deriver | **无**（`openQuestionMetaDraft` 读 `content.questionMetaDraft` fact，不读本槽位） | **死槽位** |
| `content.questionVerification` | `content/question-verification` deriver | `iqdb-selection.ts:104` `read.slot`；`iqdb.ts`；`research-maintenance.ts:353`；`capture-papers.ts:159` | 正常 |
| `content.sourceGapCut` | **已删除（2026-12-11，MAN-177）**：原 `content/source-gap-cut` deriver；宿主 `organizer.ts:389` 曾直接 `derive()`，不写槽位 | **无** | **死槽位 → 已删除**；宿主改调 `projectFirstCut` 纯视图 |
| `predict.forecast` | `learner/retention-forecast` deriver | `learner-radar-support`、`retention.ts`、record-flow 等多处 | 正常 |
| `learner.interventionLift` | `learner/intervention-lift` deriver | `playbook.ts:291` `read.slot`；`learner-context.ts:399`；`playbook-lift-runner.ts` | 正常 |
| `learner.modelCompetition` | `learner/model-competition` deriver | `model-competition-engine.ts:271`；`teach.ts:210`；`faculty-signals.ts`；`routes.ts:265` | 正常 |
| `predict.reconciliation` | `learner/retention-reconciliation` deriver | `learner-radar-support.ts`；`intervention-lift-evidence.ts:32`；`retention.ts` | 正常 |
| `learner.understandingStatus` | `learner/understanding-status` deriver | `playbook.ts:387` `read.slot` | 正常 |
| `learner.vocab_cue` | `learner/vocab-cue` deriver | `library.ts:77/111` `readSlotStatus` / `readEffectiveDerivation` | 正常 |
| `plan.today` | `plan/today` deriver；宿主 `organizer.ts:513` 直接 `derive()`，不写槽位 | **无** | **死槽位** |

**汇总（与任务单一致）**：

- **4 个死槽位（2026-12-10 快照；其中 `content.sourceGapCut` 已于 2026-12-11 删除，现为 3 个）**：`capture.extraction`、`overlay.question_meta`、`content.sourceGapCut`、`plan.today`。其中 `plan.today` 与当时未删的 `content.sourceGapCut` 由宿主直接 `derive()`，槽位本身既不写也不读；`capture.extraction` 的 deriver 未在宿主注册；`overlay.question_meta` 有 deriver 但无读者。
- **1 个有读无产**：`learner.cognition`（不是 18 个 `defineSlot` 之一，故不在上表）——无 `defineSlot`、无 deriver，只有测试种子写入。
- **`learner.cognition` 的 4 处幽灵读取**：`runtime/host/knowledge/learner-context.ts:503`、`runtime/host/knowledge/strategic-alignment.ts:268`、`kernel/src/retrieval-store.ts:216`、`modules/learner/views/record-flow.ts:135`（`:667` 为同一索引分支）。
- 以上均为**待 Owner 拍板**的观察，不在本 ADR 实施；本 ADR 仍不新增槽位、不改内核传播。

两处需要单独点名：

- **`plan.today` 槽位没有读者。** 槽位声明于 `modules/plan/slots/today.ts:6`，但 `/api/today` 在 `runtime/host/knowledge/organizer.ts:513` 直接调用 `planTodayDeriver.derive(input)`，全仓没有任何 `plan.today` 的读取。它目前是一条“声明了 lazy、却从未被 lazy 读取”的槽位。
- **`learner.cognition` 没有生产者。** `modules/learner/slots/` 下只有 `forecast`、`reconciliation`、`understanding-status`、`model-competition`、`intervention-lift`、`vocab-cue` 六个槽位，没有 `learner.cognition` 的 `defineSlot`。生产写入路径只有 `predict.forecast`（`modules/learner/slots/forecast.ts:4`，由 `runtime/host/research/retention.ts:99` 排程）；`runtime/host/knowledge/learner-context.ts:503`、`runtime/host/knowledge/strategic-alignment.ts:268` 等处的 `learner.cognition` 读取分支在真实数据上长期为空，只有测试种子会写入。这是“推导器没有用足”的一种反向形态：**有读取方，没有生产者**。

### 复杂度与热点

`node scripts/hotspot-report.mjs --top 120`（30 天窗口）得到 1,566 次提交、1,122 个源文件、22,426 个函数；own-cyclomatic-complexity 分布为 `<=5: 18,969 / 6-10: 1,923 / 11-19: 994 / 20-29: 297 / 30+: 243`。与本 ADR 直接相关的函数：

| 函数 | 位置 | own cc | 30 天变更 | 备注 |
| --- | --- | ---: | ---: | --- |
| `indexRecordFlowSnapshot` | `modules/learner/views/record-flow.ts:488` | **165** | 4 | 纯函数，遍历全部流动事实与推导 |
| `collectRecall` | `runtime/host/companion/memory-gateway.ts:49` | **142** | — | 伴学每回合的记忆装配 |
| `TodaySurface` | `surfaces/web/src/today-v2/TodaySurface.tsx:112` | **141** | 48 | 前端今日页主组件，交叉确认 |
| `readConceptAttemptEvidence` | `modules/activity/views/concept-evidence.ts:59` | **109** | — | 掌握度证据扫描，最多 256 份提交 + 256 份订正 |
| `buildKbGardeningPlan` | `modules/companion/views/kb-gardening.ts:349` | **106** | — | `companion` 模块内较高的复杂推导式逻辑，但不是槽位 |
| `readMemoryOverview` | `runtime/host/companion/memory-overview.ts:481` | **99** | 7 | 记忆页主装配 |
| `readGlassBoxOverview` | `runtime/host/companion/memory-overview.ts:257` | **86** | 7 | 记忆页第二段装配 |
| `organizer.today` gather 回调 | `runtime/host/knowledge/organizer.ts:267` | **86** | — | 今日计划的宿主装配匿名函数 |
| `workbookItemHistory` | `modules/activity/views/evidence-read.ts:260` | **62** | — | 逐题历史，被掌握度证据链复用 |
| `planToday`（历史） | `modules/plan/views/today.ts:735` | **234 → 13** | 36 | `1a65b35d` 时为 234；`16984704`（MAN-167）已拆到 13，`6d6a5036` 迁入 `views/today.ts` |

**`planToday` 的现状需要单独说明**：任务单的 `cc=234` 是 `1a65b35d` 基线；当前 main 已由 `16984704`（`MAN-167`）拆分为 `deriveBudgetPlan`（38）、`isRankable`（32）、`deriveConstraintContext`（25）、`scoreModality`（24）等子函数，`planToday` 本体只剩 13。也就是说，**计划的“单函数复杂度过高”这一条在本次 rebase 前已经被上游修掉**；本 ADR 对计划的判断改成“重复执行仍存在，但复杂度不再是理由”。

热点报告只是“重构收益最大处”的线索，不是缺陷判决；本文只用它来界定“复杂度在哪里、延迟是否真的在那里”。

### 关键结论：复杂度高 ≠ 运行慢

对当前 `planToday`（`modules/plan/views/today.ts:735`）做本地微基准（Node 26.10 / Darwin / 合成候选，`includeBuiltinPacks: false`）：

| 候选数 | p50 | 单次最大 |
| ---: | ---: | ---: |
| 40 | 0.26 ms | 1.06 ms |
| 80 | 0.32 ms | 0.41 ms |
| 120 | 0.37 ms | 0.46 ms |
| 200 | 0.55 ms | 0.84 ms |
| 400 | 1.10 ms | 1.42 ms |

**p50 在亚毫秒到 1 毫秒级**，本轮没有出现此前 234 cc 版本那样的 GC 长尾。`planToday` 的复杂度已经由 `MAN-167` 拆分，当前不再是 CPU 热点，也不是本 ADR 支持物化的理由。真正可能贵的是**读路径上的重复 I/O**：`indexRecordFlowSnapshot` 对 560 条事实 / 340 条推导的纯索引为数毫秒（本机 p50 约 1–4 ms，不含任何 SQL）；`loadAuthorizedRecordFlowSnapshot` 还要在它之前对每条有效推导逐一 `revalidateManifest`（`runtime/host/core/record-flow.ts:148`），每条推导至少两次 SQL 往返（learner clock + 输入复核）。推导数随工作簿逐题评分增长到数百时，这里才是数量级问题。

## 证据：重复计算、跨请求重算与耗时

### 计划（今天）

| # | 位置 | 重复/重算内容 | 证据 |
| --- | --- | --- | --- |
| P1 | `/api/today` | 常规请求调用 `planToday` **两次**：一次是 `planTodayDeriver.derive(input)`；另一次是 `resolveTomorrowWarmupPreview` → `planTomorrowWarmup` → `planToday`（`paused`/`taper` 时第二次短路） | `runtime/host/knowledge/organizer.ts:513`、`runtime/host/knowledge/organizer.ts:532`、`modules/plan/views/today-extras.ts:232`、`modules/plan/views/tomorrow-warmup.ts:49` |
| P2 | `/api/today/exam-taper` | 为了拿 `examTaper.reviews`，再次执行完整的 `organizer.today(url)` | `runtime/host/knowledge/routes.ts:291` |
| P3 | `/api/today/pocket-cheatsheet` | `loadOfflineContext` 先自己做一次 C5 + `loadRecordFlowSnapshot`；非 exam_day 时又递归调用 `organizerApi.today(params)` 取 taper 主题 | `runtime/host/knowledge/organizer.ts:183`–`203`（递归在 `:197`） |
| P4 | `/api/today/commute-audio` | 复用 `loadOfflineContext`，同样触发完整 today 计划 | `runtime/host/knowledge/organizer.ts:653`、`runtime/host/knowledge/routes.ts:316` |
| P5 | 前端 | 页面可见性恢复、网络恢复、删除水印变化都会重发 `/today`；没有 ETag/304，只有 IndexedDB 离线缓存 | `surfaces/web/src/today-v2/today-plan.ts:179`–`180`、`:200`–`247` |
| P6 | `plan.today` 槽位 | 声明为 `lazy`，但 gather 只通过 `ctx.read` 记录了 `readFactCollection` 迭代到的事实；集合本身没有 `range` watermark，新增候选事实不会让旧候选变 `behind`；`loadRecordFlowSnapshot`、`allAssessments`、C5、检索与 Python 认知都直接读 `tx`，不在 manifest 内；`now`/`mode`/`duration` 这类请求上下文更无法进入 manifest | `modules/plan/slots/today.ts:9`、`runtime/host/knowledge/organizer.ts:282`、`:341`、`:364`–`:370`、`:464`、`kernel/src/derivations/gather.ts:56`–`70`、`kernel/src/derivations/manifest.ts:19`–`24` |

P1 的代价不是 `planToday` 的 CPU（当前亚毫秒到 1 毫秒级），而是**每次 `/api/today` 都把同一份计划执行两遍**，并且让“明天热身”这个可选信息成为主请求的同步依赖；上游刚把 `planToday` 拆薄，但宿主仍重复调用它。P3/P4 的代价更直接：用户打开口袋卡或通勤音频，服务端会重新组装一遍今天的完整计划，只为了拿几个 taper 主题。

### 掌握度与图谱

| # | 位置 | 重复/重算内容 | 证据 |
| --- | --- | --- | --- |
| M1 | `readMasterySnapshot` | 先调用一次 `readConceptAttemptEvidence`；随后 `projectGraphMastery` 在内部**再调用一次**同样的证据扫描 | `runtime/host/research/transparency.ts:449`、`:452`–`:467`、`modules/activity/views/graph-mastery-evidence.ts:134` |
| M2 | `/api/memory/overview` | `readMasterySnapshot` + `readMemoryOverview` + 又一次 `loadAuthorizedRecordFlowSnapshot`，同一请求内三套扫描叠加 | `runtime/host/research/transparency.ts:575`–`586` |
| M3 | `/api/knowledge/graph` | `readMasterySnapshot` 之后再单独扫描最多 512 条 asset/knowledgeEdge/intakeDocument/workbookPaper 来重建快照 | `runtime/host/research/transparency.ts:503`、`:550`–`:557` |
| M4 | `readConceptAttemptEvidence` | 每次从最多 256 份提交 + 256 份订正逐条 `openFact`，并按题目逐条展开；没有跨请求缓存，也没有按 `asOf` 复用 | `modules/activity/views/concept-evidence.ts:70`–`:88` 起 |
| M5 | 三个端点 | `/api/knowledge/graph`、`/api/memory/overview`、`/api/plan/exam-forecast` 各自完整重算一遍掌握度证据 | `runtime/host/research/routes.ts:25`–`27`、`runtime/host/research/transparency.ts:490`、`:503`、`:576` |

掌握度的持久信号主要来自 `predict.forecast` 槽位；但**展示层**仍在每次请求从原始作答重建证据行。`readConceptAttemptEvidence` 的 109 cc 和大循环说明，这里同时存在“重复计算”和“单函数过重”两个问题，不能只靠加缓存掩盖。

### Companion 记忆

| # | 位置 | 重复/重算内容 | 证据 |
| --- | --- | --- | --- |
| C1 | `/api/memory/overview` | `readMemoryOverview` 对最多 50 条 claim 逐条做 command birth、fact open、claim origin 展开；下限约 50×3 + 50 条偏好 + 64 条断言 ≈ 264 次点查，未计 provenance 再展开 | `runtime/host/companion/memory-overview.ts:500`–`522` |
| C2 | `readGlassBoxOverview` | `listLiveFactRows` 取回 5 类事实后，**逐行**再 `openFactWith`；随后对最多 64 条 forecast 逐条 `revalidateManifest` 并再开 fact 输入 | `runtime/host/companion/memory-overview.ts:257`–`340`、`:727` |
| C3 | 伴学回合 | 学习记忆固定一次 `memoryGateway`；`read_context`/`expand`/`retrieve` 按工具调用再触发，同一回合可出现 1–4 次，每次重新跑 `collectRecall` 的 region 装配与 `recallPacket` 哈希 | `runtime/host/companion/teach.ts:543`、`:596`、`:635`、`:663`、`runtime/host/companion/memory-gateway.ts:49`、`:410` |
| C4 | C5 装配 | `LearnerContextAssembler` 每次拉取 160 行上下文、对 B6 的每条 cognition/forecast 重新 `revalidateManifest` 并重开 fact 输入；today、伴学回合、学习工具、后台维护各调用一次 | `runtime/host/knowledge/learner-context.ts:195`–`200`、`:502`–`:538`；调用点 `runtime/host/knowledge/organizer.ts:464`、`runtime/host/companion/teach.ts:552`、`runtime/host/companion/learning-tools.ts:130`、`runtime/host/research/research-maintenance.ts:471` |
| C5 | `modules/companion` | 0 推导器 / 0 槽位；`kb-gardening` 的 106 cc 是纯函数式计划，不写槽位 | `modules/companion/views/kb-gardening.ts:349`；模块统计见上表 |

`companion` 0 推导器不是缺陷：它的状态全部来自事实（claim、assertion、preference、turn），读时装配是合理的。问题在于装配实现是 N+1 点查，而不是它“缺少推导器”。

### 跨请求重算

`loadAuthorizedRecordFlowSnapshot` 是全仓最典型的跨请求重算点：

- 每次调用先做 3 条批量查询（`listLiveFactRows`、`readSlotDerivations`、`listRevisionProvenance`）；
- 然后对**每条**有效推导执行 `revalidateManifest`（`runtime/host/core/record-flow.ts:148`）；它至少两次 SQL 往返（先读 `learners.clock`，再复核输入），单 fact 输入走 `checkFactManifest`，slot 输入还要递归 `checkDerivation` 再 `manifestFactInputs`（`kernel/src/derivations/revalidate.ts:37`–`106`）；
- 之后才做 `indexRecordFlowSnapshot`。

因此它的 SQL 次数是 `O(N)`，N = 该学习者当前有效推导数。工作簿逐题评分、逐题反馈、逐题 formal assessment 都会增加 N；N 到数百时，一次 `/api/today` 或 `/api/memory/overview` 就可能包含数百次往返。对比之下，纯索引本身只要几毫秒。

同样，C5 的 `LearnerContextAssembler` 对 B6 的每条 cognition/forecast 都重新验证 manifest 并重开 fact（`runtime/host/knowledge/learner-context.ts:526`–`538`）；伴学回合通常一次，today 每次一次。这里没有跨请求缓存，也不存在“快照版本”复用。

## 选项 A：用足推导器 + 槽位

### 迁移清单

| 迁移 | 做法 | 预期收益 | 过时传播成本 |
| --- | --- | --- | --- |
| A1 `plan.today` | 修 gather：把 `loadRecordFlowSnapshot`、`allAssessments`、C5、检索、Python 认知全部改为 `ctx.read`；用 `range` 记录候选集合 watermark；把 `now`/`mode`/`duration` 编进 key；补 `todayFactTypes` 全部 triggers；host 改为读槽位 | 同一分钟、同一模式下命中可复用；可被 today / exam-taper / pocket / commute 共享 | 请求上下文每分钟变化 → key 爆炸或旧值错误；候选事实每次写入都要传播；`plan.today` 触发面从 3 类扩到 10+ 类，写入路径每次都要 catalog/失效；收益上限只有 1 毫秒级 |
| A2 `learner.conceptMastery` | 新增按 concept 的槽位，从 `predict.forecast` + 选定作答证据派生；`present(value, at)` 在读取时算保持率；triggers 覆盖 attempt/correction/posttest | 可能消除 `readConceptAttemptEvidence` 的 256+256 次点查；graph/memory 直接 range 读 | 每次作答写触发该概念及前置概念的失效；需要完整的 purpose/access/证据 manifest；错误传播会放大到图谱 |
| A3 `companion.memoryBrief` | 按 learner 物化 claim/assertion 当前态 | 省掉 overview 的 50×3 点查 | key 只能到 learner；但 recall 依赖 intent/query/scope，仍要读时装配；收益有限 |
| A4 `content.sourceGapCut`（**已失效**，2026-12-11 删除槽位；原为仅此一项） | 原方案：用既有 `createSettledDerivation`（`kernel/src/derivations/settled-value.ts:49`）把 lazy 槽位真正读通，替代 host 直接 `derive`（**已失效**）；槽位与 deriver 包装已删除，宿主改用 `projectFirstCut` 纯视图 | 无（方案已失效） | 无（不再有该槽位） |
| A5 C5 上下文 | 按 surface/query/privacy 物化 | 省 160 行装配 | surface/query/privacy 都是请求形状，key 不可稳定；不可行 |

### 预期收益与代价

- **A 真正有收益的只有 A2 与 A4**：前者针对数百次点查的掌握度证据，后者原针对稳定的材料级缓存；A4 已随 `content.sourceGapCut` 槽位删除而失效（2026-12-11），现仅 A2 仍成立。
- **A1 是负收益**：`planToday` 当前 p50 只有亚毫秒到 1 毫秒级，且已被 `MAN-167` 拆薄；物化后每次请求还要写一条 derivation + 更新 `slot_state` + 推进 tick，并让候选事实的每次写入触发失效。`now`/`mode`/`duration` 不是 fact/slot/range，无法诚实地进入 manifest（`kernel/src/derivations/manifest.ts:19`–`24`），只能编进 key；key 越细，命中率越低。
- **A3 收益低**：记忆页的主要成本是逐条 provenance 展开，不是 claim 本身；物化 claim 当前态不能省掉 recall 的 intent/query 装配。
- **过时传播的真实成本**：`createPropagationHooks` 在每次事实变更时沿 manifest 依赖边扫描、标 stale、必要时 `requestWork`、唤醒等待（`kernel/src/derivations/propagation.ts:145`–`226`）。槽位越多、triggers 越宽，这条路径的写放大越明显；而读时投影本来没有这条成本。
- **结论**：A 不应该作为默认策略；只能作为“稳定、昂贵、可复用、需要证据”的子集策略。

## 选项 B：承认读时计算为主，简化内核过时传播

### 可删/可收窄的复杂度

| 项 | 能否删 | 说明 |
| --- | --- | --- |
| `plan.today` 槽位 + `planTodayDeriver` 包装 | **可以**（约 29 行） | 槽位无读者；host 直接调用 `planToday` 即可。保留 `planToday` 纯函数与测试 |
| `learner.cognition` 幽灵读取分支 | **可以**（数十行） | C5 B6、strategic-alignment、record-flow、retrieval 的 raw cognition 分支在真实数据上没有生产者；要么补生产者，要么删读取 |
| 读路径逐推导 `revalidateManifest` | **可收窄，不建议直接删** | 外部来源/用途收窄仍需复核；应改成批量或只验证实际使用的推导，而不是每条都验 |
| `createSettledDerivation` | **保留** | captured paper grade 已在用（`runtime/host/core/intake.ts:120`），是“稳定 key + 同步物化”的正确原语 |
| 内核 propagation / waits / accept | **不能删** | `predict.forecast`、formal assessment、extraction、question verification 等持久槽位仍依赖它；ARCHITECTURE §2.6 的 15 条不变量也依赖它 |

### 收益与风险

- **收益**：不新增槽位、不新增 triggers、不引入 key 爆炸；把复杂度留在纯视图里，读路径只需解决 N+1 与重复计算。对 `plan.today` 这类请求形状输出，B 是唯一诚实的选择。
- **风险**：读时结果不可回放、不可审计为“某次生效值”；但计划、记忆概览、图谱展示都不是证据写入，不承担 `accept` 的举证责任。真正需要证据的掌握度由 `predict.forecast` 槽位承担。
- **B 单独不够**：它不解决 `loadAuthorizedRecordFlowSnapshot` 的 O(N) 复验、`readMemoryOverview` 的 N+1、`readConceptAttemptEvidence` 的重复扫描。B 必须和读路径批量化一起做，否则只是“承认慢，但没有变快”。

## 选项 C：按领域分区（推荐）

### 准入规则

一个计算只有在同时满足以下四条时，才值得进入推导器/槽位；否则留在 `views/*` 或宿主读时投影：

1. **稳定 key**：key 不包含 `now`、请求模式、查询词、隐私档位等请求上下文；读取时只用 `present(value, at)` 处理时间。
2. **输入可记录**：全部输入都能经 `ctx.read.fact/slot/range` 进入 manifest；没有“宿主直接读 tx”或“请求参数”这类不可见输入。
3. **昂贵或跨面复用**：Python/LLM 推导、大范围证据扫描，或至少两个表面/多个端点复用；毫秒级纯函数不满足。
4. **证据责任**：结果需要作为证据被引用、被撤销、被用途收窄或参与 `accept`；纯展示不满足。

### 分区结果

| 领域 | 现状 | 建议 | 理由 |
| --- | --- | --- | --- |
| `plan.today` / 今天计划 | 直接 `derive`，槽位无读者 | **读时视图**；删槽位，保留纯函数 | 输入含 now/mode/duration/C5/检索顺序；manifest 不可记录；CPU 毫秒级 |
| 掌握度展示（图谱/记忆页） | 每次从原始作答重建 | **读时视图 + 每请求 memo**；先做 M1/M2 去重 | `predict.forecast` 已是权威；展示层不需要第二份持久状态 |
| 概念级掌握证据 | 无槽位，`learner.cognition` 是幽灵读取 | **候选 A2，先测量**；若 graph/memory p95 被证据扫描主导，再新增 `learner.conceptMastery` | 满足稳定 key、可记录、昂贵、证据责任四条；但需新 ADR/迁移评审 |
| Companion 记忆概览/recall | 读时装配，N+1 | **读时投影**；批量化 fact open，保持 0 槽位 | intent/query/scope 是请求形状；claim 数量小；物化收益低 |
| 正式评估/抽题/校验/抽取 | 已有槽位 | **保持物化** | 稳定 key、昂贵、证据责任明确；是内核传播机制的正当用武之地 |
| `content.sourceGapCut`（`learner.vocabCue` 不在此列） | **已删除（2026-12-11，MAN-177）**：原为 lazy 槽位，host 直接 derive；`learner.vocabCue` 已正常读槽 | **A4 已失效**；槽位与 deriver 包装已删除，宿主改调 `projectFirstCut` 纯视图 | 槽位不存在后无需物化；纯视图无 manifest 与传播成本 |
| C5 上下文 | 每次装配 | **读时投影**；按请求 memo | surface/query/privacy 不可稳定 |

### 与 `ARCHITECTURE.md` 的一致性

- **五构件**：`views/*` 就是第五构件“只读视图”（ARCHITECTURE §1.2），职责是“纯函数只读投影，供 UI 与 AI 同伴共用”。C 让请求形状输出回到视图，不把视图硬改成推导器。
- **内核语义**：`gather → derive → accept` 与 manifest 只记录 `fact` / `slot` / `range`（ARCHITECTURE §2.4；`kernel/src/derivations/manifest.ts:19`–`24`）。请求上下文不可记录，因此不能诚实地成为可失效的生效值；C 不伪装这一点。
- **§5 原语地图**：第 5 行“认知大脑与记忆引擎”已把 `LearnerContextAssembler`、`modules/learner/views/authoring-basis.ts` 等列为唯一权威读原语；第 8 行已把 `today-extras`、`transfer-bridge` 等列为教学/计划读投影。A1/A3 会与这些原语重复造轮子；C 直接复用。
- **Anti-Goodhart**：C 不新增表、不新增 `*Ports/*Deps`、不新增第二套缓存注册表；只允许宿主内每请求 memo，且必须先有测量。

## 推荐与代价

**推荐 C：按领域分区，默认读时（B），只对满足四条准入规则的稳定子集使用推导器（A 的子集）。**

代价与约束：

- **一次性清理**：删除 `plan.today` 槽位；处理 `learner.cognition` 幽灵读取（补生产者或删分支）；`sourceGapCut` 已于 2026-12-11 直接删除槽位与 deriver 包装（未采用 `createSettledDerivation` 读通，原 A4 失效）。预计 < 200 行，需独立小 PR。
- **读路径改造**：`loadAuthorizedRecordFlowSnapshot` 改批量复验或按需复验；`readMemoryOverview`/`readGlassBoxOverview` 批量化 fact open；`readMasterySnapshot` 去掉 M1 的双重 `readConceptAttemptEvidence`。这些是真正的延迟收益来源。
- **测量门槛**：没有生产 p50/p95 之前，不批准 A2 新槽位。先用第一批第 1 项建立基线。
- **不承诺**：`planToday` 的复杂度已由 `MAN-167` 从 234 拆到 13；本 ADR 不再把“计划复杂度”作为物化理由。计划侧剩下的是宿主重复执行（P1–P4），由第一批第 2 项处理。

## 第一批落地清单（3–5 项）

以下均为建议独立小 PR，非本 ADR 实施；顺序按“先测量、再去重、再清理”：

1. **读路径基线（测量）**：给 `/api/today`、`/api/memory/overview`、`/api/knowledge/graph` 与一次伴学回合加只读计数（SQL 次数、p50/p95、`loadAuthorizedRecordFlowSnapshot` 的推导数 N）。验收：同一 commit 上记录四项基线；不改变响应。
2. **今天计划单飞**：`/api/today` 只执行一次 `planToday`；`tomorrowWarmup` 改为独立端点或复用主计划结果；`loadOfflineContext` 不再递归 `organizerApi.today`；`exam-taper` 复用已算好的 taper。验收：每次 `/api/today` 恰好一次 `planToday`；pocket/commute/exam-taper 不再触发完整 today。
3. **掌握度证据去重**：把 `readMasterySnapshot` 已读的 `attempts` 传入 `projectGraphMastery`，消除 M1；对 `/api/memory/overview` 与 `/api/knowledge/graph` 加每请求 memo，确保 `readConceptAttemptEvidence` 每请求最多一次。验收：同一请求只扫描一次证据；现有掌握度测试不改语义。
4. **死声明/幽灵读取清理**：删除 `plan.today` 槽位（保留 `planToday` 纯函数与 deriver 测试），或明确改为读槽位；对 `learner.cognition` 选择“补生产者”或“删读取分支”，二者必须选一。验收：每个 `defineSlot` 都有读者与写入路径；`no-orphan-wiring` 仍绿。
5. **批量复验**：为 `loadAuthorizedRecordFlowSnapshot` 增加批量 manifest 复验（一次 jsonb 查询覆盖多条推导），或只复验投影实际使用的推导；目标把 O(N) SQL 降到 O(1–2)。验收：同一 N 下 SQL 计数不随推导数线性增长；`pnpm test:pg` 通过。

## 后果与未决

- **正面**：给出可执行的准入规则，避免“为了用推导器而造槽位”；把注意力从“给计划造槽位”移到真正贵的读路径 N+1；计划的 234 cc 已由 `MAN-167` 拆解，不再是本 ADR 的论据。不新增门禁、不新增表、不破坏现有 §5 原语。
- **负面/风险**：读时结果不可回放；必须在纯函数内保持确定性（只经 `present(value, at)` 读时间）。如果未来需要跨设备/离线共享“同一份计划生效值”，需要重新评估 A1。
- **未决**：生产 p50/p95 尚未测量；A2 `learner.conceptMastery` 是否值得新建，取决于第一批第 1 项的基线。`AGENTS.md` 的 ADR 计数已由文档对齐批次统一维护（2026-12-11 复核为 32 份现行 ADR，不含 `superseded/`），不再由本 ADR 维护。
- **状态**：2026-12-10 已接受，选 C；A2 仍受“先测量”门槛约束。

## 2026-12-10 裁决记录与勘误

Owner 授权主协调按“架构优先、不惧风险”直接裁决，不再逐项选择题；本节记录生效口径与复审修正。

### 裁决

- **选 C（按领域分区，默认读时，稳定子集才物化）**，ADR 状态由 Proposed 改为 Accepted。
- **立即执行（不改内核、不加槽位）**：第一批第 1–5 项按小 PR 顺序落地；`plan.today` 槽位优先删除，保留 `planToday` 纯函数与 deriver 测试；`learner.cognition` 先核历史存量，再删四处读取分支并改用 `predict.forecast`。
- **需要单独批准**：C5 B0–B9 同回合单装配与契约重签，按 ADR-0024 R3 单独走；本 ADR 不覆盖。
- **暂不批准**：A2 `learner.conceptMastery` 与新槽位，须先有 `/api/today`、`/api/memory/overview`、`/api/knowledge/graph`、伴学回合的 SQL 次数与 p50/p95 实测。

### 勘误（复审证据）

- **A4 仅适用 `content.sourceGapCut`（该 A4 已于 2026-12-11 失效，槽位删除）**：`learner.vocab_cue` 已有 `readSlotStatus` + `readEffectiveDerivation`（`runtime/host/classroom-workbook/library.ts:77-93`）并经 `createSettledDerivation` 落值，属正常槽位；原文把两者并列是误记。
- **四个死槽位结论维持（2026-12-10 判定；其中 `content.sourceGapCut` 已于 2026-12-11 删除）**：`capture.extraction`（deriver 随模块加载但无生产触发，OCR 另有 worker 路径）、`overlay.question_meta`（草稿读 fact，不读槽位）、`content.sourceGapCut`（当日判定为零读写；后于 2026-12-11 直接删除槽位与 deriver 包装）与 `plan.today`（宿主在 Today 直接 `derive()`，槽位零读写）。
- **`planToday` 复杂度不再是物化理由**：`cc=234` 是旧基线，当前 `cc=13`（`modules/plan/views/today.ts`）；计划侧的重复在宿主编排（`/api/today` 两次 `planToday`、`exam-taper` 再跑完整 today），按第一批第 2 项处理。
- **宿主变薄基线**：ADR-0031 的 `39,763 → 39,601` 为历史基线；`#527` 合并前后同口径为 `40,068 → 39,669`（−399L），层违规 8→0。

## 2026-12-11 第一批死声明清理（MAN-177）

- **已删除 `content.sourceGapCut` 槽位与 `content/source-gap-cut` deriver 包装**：`runtime/host/knowledge/organizer.ts` 改为直接调用 `projectFirstCut(sourceGapCutInputForMaterial(...))`。原 deriver 的 gather 是恒等传递、derive 仅包一层 `{ kind: 'value', value }`，因此宿主分支与原 `outcome.value` 语义等价。`modules/content` 现为 2 个 deriver / 2 个槽位。
- **`plan.today` 暂不删除**：内核加载器要求每个 deriver 的 `slot` 必须在本模块声明（`kernel/src/loader.ts:52-53`），而宿主仍直接调用 `planTodayDeriver.gather/derive`。删除槽位或 deriver 会让 `modules/plan` 加载失败；本批只把“零读者、不写槽位”的事实写入 `modules/plan/INTEGRATION.md` 与槽位声明注释。计划侧重复执行仍按第一批第 2 项处理。
- **未动** `learner.understandingStatus`、`overlay.question_meta`、`capture.extraction`（S14 标为中风险/需裁决）。
- **计数**：本批后 `defineDeriver` / `defineSlot` 为 **14 / 18**（仅 `modules/content` 各减 1）。
- **Manifest / statusId 影响**：两个 deriver 从未经内核 `gather → derive → accept` 持久化；宿主都直接调用 `derive()`，不写 `derivations` / `slot_state`。因此没有历史 manifest、derivation 或 statusId 需要迁移或失效；删除声明只影响模块加载时的声明集合。
- **验证**：`modules/content/source-gap-cut.test.ts` 覆盖新旧宿主分支等价；`runtime/host/knowledge/test/today-first-cut.test.ts` 用真实 `/api/today` 装配比对 `projectFirstCut` 的切片 id、估时与标题。本批不上调任何 ratchet 基线。

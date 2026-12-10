# ADR-0024：记忆检索收敛为单一门面、embedding 参数化，同回合只装配一次

2026-12-10｜**提案（Proposed，待 Owner 拍板）**｜关联 `MAN-197`、`MAN-174`；触及 [ADR-0013](0013-module-five-primitives-and-host-assembly.md) 的宿主装配边界、[ADR-0018](0018-host-deep-import-boundary.md) 的接缝口径，以及 `docs/ARCHITECTURE.md` §3.2 通道 3 与 §5 的 C4/C5 冻结契约。

> **范围**：本 ADR 只记录裁决、证据与迁移计划，**不改代码、不改门禁、不改 `scripts/ratchet-baselines.json`**。C4/C5 的契约重签（`.swarm-contracts/FROZEN.sha256`）与 `docs/ARCHITECTURE.md` 措辞修改由 R3 单独提交，且必须先获得 Owner 对本文的批准。

## 背景

记忆链路是当前唯一「同一份事实、同一次回合、被两条独立管线各装配一遍」的地方。它不是风格问题，而是四类可观测缺陷：

1. **同一回合两次装配、两份预算互相抢字节。** companion 回合里 `loadLearningMemory` 与 `assembleContext` 都被调用，产出的两份文本都被塞进同一条 prompt。
2. **同一事实以不同措辞、不同 pedagogy 权重重复出现。** `companion.memoryAssertion` 与 `companion.mistakeCrystal` 在软点通道里是两条独立候选；`claims` / `preferences` / `keypoints` 又是三个独立 region，硬点里同一份偏好还会再出现一次。
3. **三套预算、三套去重、三个 RRF 常数、四份 cosine。** 换一个入口（tutoring / dialectic / today）同一查询的排序结果不同，无法用一句话解释「为什么这条记忆被选中」。
4. **embedding 是调用方的可选参数，漏传即静默降级。** 没有任何回执字段记录「这次没有向量、走的是 n-gram 兜底」，而 workspace 语义频道从来没被接线过。

### 证据（`origin/main` = `7ee1f097`，file:line）

| 事实 | 证据 |
| --- | --- |
| companion 同回合双装配：先取网关 packet，再独立组装 B 块上下文 | `runtime/host/companion/teach.ts:537`（`loadLearningMemory`）、`:541`（`memoryGateway`）、`:548`（`assembleContext`） |
| 两份结果同回合都被消费 | `executors/teaching/skills/companion-skill.ts:440-441`（`learningMemory` 与 `assembledContext` 同时 await） |
| 两份记忆文本分别注入同一条 prompt | `executors/teaching/companion-tools.ts:612-613`（`PromptComposer.fromAssembledContext`）与 `:623-624`（``learningMemory（获准的学习参考资料）``） |
| 网关 packet 预算 8192B，内部 keypoints 只分到 2130B | `runtime/host/companion/teach.ts:542`；`runtime/host/companion/memory-gateway.ts:139-143` |
| packet 外层再压到 ≤3200B | `runtime/host/companion/memory-gateway.ts:425`（`Math.min(3200, maxBytes)`） |
| region 预算区间 1–16 KiB，与上面两个数互不知情 | `modules/companion/recall-packet.ts:32` |
| 第二条预算线：`retrieveStudyContext` 自己的 `maxBytes`（默认 3200）与整体 JSON 试算 | `modules/companion/study-context.ts:28`、`:55-57` |
| 第三条预算线：`assembleKeypointBrief` 的 `byteBudget` + 硬点 30% 份额 + 4/80、6/60 双上限 | `modules/companion/memory-keypoints.ts:75-76`、`:100`、`:8-14` |
| 第四条预算线：B 块 `mask.totalTokenBudget` 与逐块 `blockBudgets` | `modules/companion/learner-context-assembler.ts:143`、`:157` |
| 装配器先按 `changed_desc` 截断到 160 行，与检索排序互不知情 | `runtime/host/knowledge/learner-context.ts:183`（`authorized.slice(0, 160)`） |
| `memoryAssertion` 与 `mistakeCrystal` 各写一条软点，去重只按压缩文本 | `runtime/host/companion/studio-retrieval.ts:145`、`:166`；两者同属 `consolidatedTypes`（`executors/memory-engine/retrieve.ts:37`） |
| 同一批事实还走 `claims` / `preferences` / `keypoints` 三个 region | `modules/companion/recall-packet.ts:6`；`runtime/host/companion/memory-gateway.ts:126`、`:163`、`:204`、`:267` |
| RRF k=12（记忆检索） | `executors/memory-engine/ranking.ts:74`（`RRF_K = 12`）、`:134` |
| RRF k=60（workspace 手写） | `modules/activity/workspace-search.ts:114`（`1 / (60 + index)`） |
| RRF k=60（工具发现） | `executors/agent-platform/tool-registry.ts:197`（`rrfK = 60`） |
| RRF k=60（内核总线，唯一带默认值的一份） | `kernel/src/bus.ts:163`（`rrfFuse(..., k = 60)`）、`:416` |
| cosine 四份实现 | `kernel/src/bus.ts:144`、`executors/memory-engine/ranking.ts:41`、`executors/agent-platform/sanitize-kit.ts:16`、`modules/content/views/entity-resolver.ts:133` |
| 入口一：tutoring 经 `withOptionalQueryEmbedding`（task 默认 `tutoring`） | `runtime/host/companion/memory-gateway.ts:142`；`executors/memory-engine/embedding-client.ts:158-170` |
| 入口二：dialectic 自己再取一次向量（task `dialectic`），且外层 studio 检索结果被丢弃 | `executors/memory-engine/dialectic.ts:173`；`runtime/host/companion/learning-tools.ts:219-228` |
| 入口三：organizer 完全未包装，永远拿不到向量、静默走 n-gram 兜底 | `runtime/host/knowledge/organizer.ts:494-496`（直接传 `recallStudyCandidates`，无 `withOptionalQueryEmbedding`） |
| 写路径第四处取向量（task `dedup`） | `runtime/host/companion/memory-management.ts:366` |
| workspace 语义频道是死接缝：`semantic` 参数在所有生产调用点都不传，只有测试传 | `modules/activity/workspace-search.ts:108`、`:153`；`runtime/host/knowledge/workspace-read.ts:81`、`:94`、`:216`、`:225`；`runtime/host/knowledge/workspace-access.ts:199`、`modules/activity/learner-radar-support.ts:241` 均只传 3 个参数（唯一的 4 参数调用在 `runtime/host/companion/test/workspace-agent.pg.test.ts:291`） |
| 实体解析读 `d.embedding`，但没有任何生产写入路径填充该字段（`asset-contract.ts` 只做校验与透传，真正落库的是 `retrieval_embeddings` 表） | `runtime/host/knowledge/iqdb.ts:318-319`；`modules/content/views/asset-contract.ts:407`、`:415`；`executors/memory-engine/embedding-backfill.ts:61`、`:93` |
| `scene` 只进利用率遥测，不影响检索；organizer 的 `today_plan` 与 `classroom_prep` 行为完全相同 | `executors/memory-engine/utilization.ts:10`、`:16`；`executors/memory-engine/retrieve.ts:223`（签名里没有 `scene`） |
| `enforceSoftQuotas` / `tokenBudget` 在生产路径从未被打开，对应分支是死代码 | `executors/memory-engine/ranking.ts:123`、`:167`；`executors/memory-engine/retrieve.ts:353-354`（唯一传值处也不传） |
| 与 `docs/ARCHITECTURE.md` §5「C5 唯一上下文装配器」直接冲突 | `docs/ARCHITECTURE.md:195`、`:210` |

**结论**：这不是「两套实现各有用途」，而是两套实现各自相信自己是权威。只要它们并存，任何一次「记忆里明明有却没用上」或「同一句话说了两遍」都无法定位到单一责任人。

## 决定

### D1：单一检索门面 `memory.recall@1`，所有入口只允许调它

新增冻结契约 `packages/contracts/recall.ts`（零依赖，只放类型），唯一实现 `executors/memory-engine/facade.ts`：

```ts
recall(request: RecallRequest, ports: RecallPorts): Promise<RecallPacket>

type RecallRequest = {
  scene: RecallScene;                 // companion_turn | classroom_prep | classroom_adjust
                                      // | today_plan | workspace_search | dedup | dialectic
  query: string;
  anchors: readonly FactId[];
  budget: { bytes: number; tokens: number };   // 单一预算，字节与 token 同源
  recipient: WorkspaceSourceRecipient | 'learner';
  profile: EmbeddingProfileName;              // 必填；不传 = 类型错误
};

type RecallPacket = {
  regions: Partial<Record<RecallRegion, readonly RecallItem[]>>;
  degraded: readonly RecallDegradation[];     // 见 D2
  omissions: readonly RecallOmission[];
  receipt: { version: 'recall@1'; digest: string; embedding: EmbeddingTrace };
};
```

门面**只做四件事**：region 路由、预算分配、embedded 取向量与降级记账、回执。lane 实现（`lane-semantic.ts` / `lane-lexical.ts` / `lane-graph.ts` / `lane-temporal.ts`）留在 `executors/memory-engine/`，不得内联进门面；结构检查对 `facade.ts` 加单文件上限（建议 400L），防止「统一」退化成第二个 1500 行上帝文件。

### D2：embedding 参数化——由门面持有，缺向量必须显式记账

- `EmbeddingProfile` 注册表是唯一真源（`executors/memory-engine/embedding-profiles.ts`）：`model / dim / task / instruction`，现有三套 instruction 文本原样搬入，但**只有一个选择点**（scene → profile）。
- 取向量收进门面内部；调用方不再持有 `withOptionalQueryEmbedding`，该函数随 R2 删除。
- 无配置 / 超时 / 维度不符 / 空向量 → `degraded: [{ cause: 'embedding_unconfigured' | 'embedding_timeout' | 'embedding_dim_mismatch' }]`，并写入回执与省略账本。**禁止静默走 n-gram**：降级是合法的，隐形的降级不是。
- `dedup`（写路径 `MEMORY` 去重）仍走独立 profile，但同样经注册表取得，不允许各调用点自拼。

### D3：一套预算、一套去重、一套排序、一份 cosine

- **预算**：`recall-packet` 的区域字节预算（1–16 KiB）是唯一外层预算；lane 配额（hard 4 / soft 6、每桶 ≤2）是唯一内层配额。删除 `study-context.ts:55-57` 的整包 JSON 试算、`memory-keypoints.ts:75-76,100` 的第二个 `byteBudget`、`memory-gateway.ts:425` 的二次压缩。`assembleKeypointBrief` 降级为**压缩/投影函数**（保留 4/80、6/60 呈现约束），不再持有预算。
- **去重**：唯一键 `factRef(id, rev, epoch)`，其次按压缩文本 digest。`dedupeWitnesses` 收进内核向量/见证原语，删除 `study-context.ts` 的第三份 `seen` 逻辑。`memoryAssertion` 与 `mistakeCrystal` 冲突时按证据强度裁决，而不是按 pedagogy 数值：`studio-retrieval.ts:180` 的 crystal（≥3 次已授权失分作答）压过 `:164` 的单条 assertion（pedagogy 1.0 vs 0.98 是噪声级差异，不足以排序），crystal 存在时 assertion 降为该点的 basis、不再单独成点，并在省略账本记 `superseded_by_crystal`。
- **排序**：唯一 RRF `k = 60`，对齐 `kernel/src/bus.ts:163` 的 `rrfFuse` 默认值；`RRF_K = 12` 删除。权重表（anchored / 非 anchored）保留，因为它编码的是 lane 可信度，不是另一套算法。
- **cosine**：只保留内核一份（`kernel/src/bus.ts:144`），并补一个带 `model` 一致性守卫的 `cosineEmbedding` 变体承接 `entity-resolver.ts:133` 的语义；删除 `ranking.ts:41`、`sanitize-kit.ts:16`、`entity-resolver.ts:133` 三份实现。
- **死分支**：`enforceSoftQuotas` / `tokenBudget` 要么被门面真实使用（作为内层配额输入），要么删除；不允许保留「有参数、无调用者」的第三套预算想象力。

### D4：同一回合只装配一次（C5 收口）

- 一回合一 packet：`memoryGateway` 降级为 **C5 的 region provider**，把 `keypoints` / `claims` / `memory` 灌进 `LearnerContextAssembler` 的 B 块，不再向 prompt 单独注入 `learningMemory` 文本（删除 `companion-tools.ts:623-624`）。
- 在一次回合内，第二份「记忆文本」只允许是同一 packet 的 `expand`（同一 `receipt.digest`），否则视为违约，由结构检查的 `recallFacadeBypass = 0` 棘轮拦住。
- `scene` 改名 `utilizationScene` 并明确只服务遥测；禁止它影响预算或排序（现在它什么也不影响，却让人误以为有场景策略）。

### D5：workspace 语义频道二选一——接线，或删除

`WorkspaceCandidateChannel` 现在已经完整实现却无人接线。裁决：**接线**（`search_workspace` 走 facade 的 `workspace_search` scene），因为 workspace 搜索是学习者的第一等检索面；`fuseWorkspaceCandidates` 的自写 `1/(60+index)` 改为调用内核 `rrfFuse`。若 R4 结束仍无人接线，则删除该参数与对应测试分支——**不允许长期悬挂**。

### D6：三个入口收敛为同一调用点

- tutoring：`memory-gateway.ts:139-143`。
- dialectic：`query_learner_model` 不再自己 `embedTextLocal`，也不再把外层 studio 检索结果丢弃；`depth` 只影响 lane 配额与是否二次 PPR。
- today：`organizer.ts:494-496` 去掉 `maxHard: 0` 这种「用参数关掉半个管线」的用法，改为门面的 `regions: ['learner_model','inventory']` 显式请求。

### D7：门禁与可观测性（本 ADR 批准后由 R0/R1 落地）

- 新语义棘轮 `recallFacadeBypass = 0`：除 `executors/memory-engine/facade.ts` 与测试外，禁止 import `recallStudyCandidates` / `assembleKeypointBrief` / `withOptionalQueryEmbedding` / `rankRetrieval`。
- 新语义棘轮 `duplicateCosineImpls = 1`、`rrfConstants = 1`（允许内核默认值与门面显式常量共存的最大数量）。
- `degraded` 必须在回执与「我」页可见；`embedding_unconfigured` 长期非零视为部署缺陷而不是正常运行态。

## 选项与取舍

### 选项 A（推荐，采纳）：单一检索门面 + 参数化 embedding

一份契约、一份预算、一份排序、一个取向量点。代价是一次真实的重构与一次 C4/C5 冻结契约重签；收益是「为什么这条记忆被选中」从此只有一个答案，且 B 块与 packet 不再互相抢字节。

### 选项 B（备选，否决）：保留双路，只统一预算与排序

这能解决字节互抢，但解决不了根因：同一事实仍会以「软点」和「B 块」两种措辞、两套 pedagogy 权重进入 prompt；embedding 仍由调用方决定是否提供，organizer 仍会静默降级。**否决理由**：它把缺陷从「两份预算」降级为「两份措辞」，验收时依然说不清是谁的错。

### 选项 C（备选，部分否决）：按调用方分区——companion 归网关、画像归装配器、引擎共享

分区标准是「谁在调用」而不是「哪类记忆权威」，与 [ADR-0013](0013-module-five-primitives-and-host-assembly.md) 的事实所有权直接冲突，并会把预算/排序的分裂制度化。**否决**。但它有一个合理内核**被采纳**：region 的归属仍按 §3.1 六类记忆权威划分，由 D1 的 `Region → 权威` 映射表承载，而不是按调用方划分。

### 推荐

采纳 **A**。B 只在 A 不可行时作为过渡（例如 Owner 要求 R0–R2 一次合入而拒绝破契约），C 不采纳。

## 迁移批次

每一批都是可独立合入、可独立回滚的 PR；批次之间不共享未合并的中间态。行数预期只降不升（`executors.memory-engine` 基线 1747、`modules.companion` 6023、`runtimeTotal` 40248）。

| 批次 | 交付 | 验收 | 代价 |
| --- | --- | --- | --- |
| **R0 契约 + 薄壳**（不改行为） | `packages/contracts/recall.ts`；`facade.ts` 薄壳 = 现有 `retrieveStudioContext` + `recallStudyCandidates` 的组合；仅 `memory-gateway` 改道；新棘轮先以 `report-only` 观察 | 录制 20 个回合的 prompt fixture 逐字节 diff = 0；organizer 路径出现 1 条 `embedding_unconfigured`；`pnpm check:contracts` 重签 2 条；`check:structure` / `typecheck` 全绿 | contracts +~120L；`FROZEN.sha256` 2 条重签；无行为风险 |
| **R1 单预算/单排序/单 cosine** | 删 `study-context` 字节试算、`assembleKeypointBrief` 预算分支、`memory-gateway` 二次压缩；`RRF_K 12→60`；四份 cosine 并入内核一份；删死分支或接线 `enforceSoftQuotas`/`tokenBudget` | 每 scene 20 条查询的排序 fixture 差异逐条写入 PR；`pnpm test:boundary && pnpm test`；预期净减 250–400L | 排序会变（这是目的）；需要一次意图明确的变更记录 |
| **R2 embedding 参数化 + 降级账本** | `embedding-profiles.ts` 注册表；删除 `withOptionalQueryEmbedding`；organizer / dialectic 获得向量；`degraded` 入回执与省略账本 | 未配置 embedding：packet 必带 `degraded=[embedding_unconfigured]`，organizer 不再静默；已配置：HNSW 命中率不低于今日基线 | 新环境变量语义（`MANGEKYO_EMBEDDING_*` 不变）；组织内需一次「无向量=缺陷」的对齐 |
| **R3 C5 单装配**（破契约，需 Owner 批准） | `keypoints` 并入 B 块；删 `learningMemory` prompt 注入；改写 `docs/ARCHITECTURE.md` §3.2 通道 3 与 §5 C4/C5；`FROZEN.sha256` 重签 | 同一回合 prompt 内只有一份记忆文本；回合总记忆 token 下降（现状 8192+2130 两份 → 单份 ≤8192） | 冻结契约重签；宿主 `teach.ts` / `companion-skill.ts` / `companion-tools.ts` 三处联动；`pnpm test:pg` 必跑 |
| **R4 workspace 语义接线或删除** | `search_workspace` / `workspaceQuery` 接线并改用 `rrfFuse`；`iqdb.ts:318` 死 `d.embedding` 补齐写入或删除 | 语义频道被真实调用（有 pg 测试覆盖非测试代码路径）；或代码中不再存在 `WorkspaceCandidateChannel` | 低风险；若选择删除则净减 |

第一批建议按 R0 → R1 → R2 → R3 → R4 串行；R3 是唯一需要 Owner 二次批准与契约重签的批次，不得夹带在 R2 里。

## 风险与代价

- **排序不连续**：R1 后同一查询的历史命中会变。必须在回执里打 `version: 'recall@1'`，让「记忆利用率」指标可分段，否则指标会假性下跌。
- **门面变成上帝文件**：现状 `memory-gateway.ts` 448L + `learner-context.ts` 638L + `retrieve.ts` 370L，简单合并会超过 1.4kL。本 ADR 用「门面 ≤400L + lane 分文件 + `recallFacadeBypass` 棘轮」三条约束封住，不允许用 `*Ports`/`*Deps` 回调袋绕过。
- **契约重签的连带效应**：C4/C5 重签会触发 `check:contracts` 与下游 `packages/contracts` 消费方；R3 必须单独一个 PR，且先合契约、再合宿主。
- **不可回滚点**：R3 删除 `learningMemory` prompt 注入后，回滚需要同时回滚契约与宿主编排，因此 R3 必须先有 R0–R2 的观测能力（`degraded` + `recall@1` 回执）作为对照。

## MAN 票建议

| 建议票 | 主题 | 依赖 |
| --- | --- | --- |
| 新建（父票 `MAN-197`） | R0 `memory.recall@1` 契约与门面薄壳 | 本 ADR 批准 |
| 新建（父票 `MAN-197`） | R1 单预算 / 单排序 / 单 cosine 收敛 | R0 |
| 新建（父票 `MAN-197`） | R2 embedding profile 与降级账本 | R0 |
| 新建（父票 `MAN-197`、关联 `MAN-174`） | R3 C5 单装配与 C4/C5 契约重签 | R1、R2 + Owner 批准 |
| 新建（父票 `MAN-197`） | R4 workspace 语义频道接线或删除 | R1 |

不新建「清理死代码」类空票：`enforceSoftQuotas` / `tokenBudget` / `scene` / `d.embedding` 四处的处置写进 R1、R2、R4 的验收，避免又拆出一张无人认领的票。

## 未做事项

- 本 PR **只改 `docs/*` 与 `AGENTS.md` 的 ADR 计数**；不改任何 `.ts`、`scripts/check-structure.mjs`、`package.json`、`.github/workflows/`、`scripts/ratchet-baselines.json`、`.swarm-contracts/FROZEN.sha256`。
- 本 ADR **不**声称选项 A 已获批；状态为「待 Owner 拍板」，R0 起才需要 Owner 对 A 的明确同意。
- 本 ADR **不**修改 `docs/ARCHITECTURE.md`：C4/C5 与通道 3 的措辞改动属于 R3，必须与契约重签同提交。
- 本 ADR **不**重新定义六类记忆权威（§3.1）与三色自治；它只决定这些权威如何被装配一次。

## 后果

- **正面**：记忆检索从「两条管线各自合理」变成「一条管线一个责任人」；预算可解释、降级可见、排序可复现；`RRF` 与 `cosine` 各只剩一份，`check:structure` 多两个可判定的语义棘轮。
- **约束**：以后新增检索面（新 scene、新 region）必须先在 `Region → 六类权威` 映射里定位，再经门面暴露；不允许再出现「调用方自己拼预算」的实现。
- **风险**：R1 的排序变化会让既有「记忆命中率」指标出现一次台阶；R3 会短暂存在契约与实现不同步的窗口（已用「先契约、后宿主」的单 PR 顺序约束）。
- **可回滚**：R0–R2 回滚即恢复旧调用点，不涉及契约变更之外的状态；R3 回滚需要同时回滚 `packages/contracts/recall.ts` 与 `FROZEN.sha256` 两条指纹。

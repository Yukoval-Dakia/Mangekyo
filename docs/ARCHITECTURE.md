# Mangekyō 架构与工程边界规范

> 本文档是仓库内**唯一的架构、内核协议、平台原语复用与工程门禁规范**，取代并合并早先分散的 `kernel-design.md`、`implementation-contract.md`、`PLATFORM-CAPABILITIES.md` 及 `spec/00–08`。产品愿景、5 大主表面与推翻条件见 [PRD.md](PRD.md)；术语定义见 [GLOSSARY.md](../GLOSSARY.md)；不可逆裁决见 [adr/](adr/)（含顶层平台收敛与插件基底规范 [ADR-0044](adr/0044-unified-atomic-platform-and-plugin-substrate.md)）。

---

## 1. 单向无环架构拓扑与模块五构件

### 1.1 真实包拓扑（Strict Acyclic DAG）

```
surfaces/{shared,web}           ← M3E 响应式 Web（5 顶级地方：今天/课堂/同伴/材料/我 + 随处交入）与 GenUI 4.0；只走 /api/*，零 DB/Node 泄漏
        │ HTTP / SSE
        ▼
runtime/host (@mangekyo/runtime-host) ← 统一薄宿主装配包（入口 server.ts；按 5 子目录清晰分层）
  ├── companion/          ← 伴学会话、记忆管理、工作区访问与 HTTP/SSE 路由
  ├── classroom-workbook/ ← 课堂、练习卷、作业批改、背词与拍卷路由
  ├── research/           ← 后台常驻维护、教研团编排、透明账本与调度路由
  ├── knowledge/          ← 教材、图谱、题库、战略对齐、园艺、总线与 TTS 路由
  └── core/               ← HTTP 壳、命令钩子、身份/授权、摄入与发行自更新路由
        │
        ▼
modules/{capture,content,activity,learner,plan,companion}  ← 6 个按事实所有权划分的纯领域模块（五构件，零 DB/网络/SDK/env）
executors/{llm-transport,agent-platform,connectors,teaching,temporal,python-deriver,code-sandbox,document-extraction,memory-engine}
        │                                       │
        ▼                                       ▼
kernel/src                      packages/presentation-runtime (@mangekyo/presentation-runtime)
  ← 领域无关内核（事实、推导、       ← 零外部依赖的纯 ES2024 跨端呈现运行时与微画布套件
    生效、统一总线、耐久作业、       （mkx 流式解析、校验、纯文本降级、Sim 隔离与历史图解读取）
    外源守卫、PG18 迁移）                       │
        │                                       │
        └───────────────────┬───────────────────┘
                            ▼
packages/contracts              ← @mangekyo/contracts：零外部依赖的跨包纯类型、守卫与 schema 常量契约
```

- **离线校准边界**：本仓库**不存在** `research/gpu-lab/` 目录。GPU 群体先验校准与离线标杆对照在仓库外独立进行，线上只读加载经人工评审、版本固定入仓的紧凑 JSON 先验包（`executors/python-deriver/priors/`），`executors/python-deriver/` 永久保持纯 Python stdlib、零 GPU/网络/PyTorch/numpy/scipy 依赖（[ADR-0011](adr/0011-dynamic-learning-environment-and-cognition-v4.md)）。
- **依赖方向硬规则**（由 `scripts/check-structure.mjs` 与 `kernel/test/package-boundary/check.mjs` 强制校验）：
  - `packages/contracts/` 零外部依赖，仅允许包内相对导入（严禁依赖 `packages/presentation-runtime`）。
  - `packages/presentation-runtime/`（[ADR-0016](adr/0016-presentation-runtime-and-contracts-slim.md)、[ADR-0041](adr/0041-genui-4-streaming-mkx.md)、[ADR-0042](adr/0042-genui-4-composable-assessment.md)）零第三方外部依赖、零 Node/网络/存储访问，仅允许包内相对导入与 `@mangekyo/contracts`。
  - `kernel/` 不依赖任何 `packages/presentation-runtime`、`modules/*`、`executors/*`、`runtime/*` 或 `surfaces/*`（仅可引用 `@mangekyo/contracts`）。
  - `modules/*` 仅允许依赖 `@mangekyo/kernel`（包根）、`@mangekyo/contracts`、`@mangekyo/presentation-runtime` 及其他模块真实公开的 `./facts/*`、`./slots/*`、`./views/*` 导出；严禁触达 `Db`、SQL、网络、`process.env`、模型 SDK、Agent SDK 或跨模块内部路径。
  - `executors/*` 仅允许依赖 `@mangekyo/kernel`、`@mangekyo/contracts`、`@mangekyo/presentation-runtime` 与自身外部适配依赖，不得依赖 `modules/*`、`runtime/*` 或 `surfaces/*`。
  - `runtime/host/`（`@mangekyo/runtime-host`）组合生产包与 `surfaces/shared`，内部按 `core → knowledge → research / classroom-workbook → companion` 清晰分层装配，严禁反向依赖 `surfaces/web`；相对导入与 `@mangekyo/runtime-host/<layer>/*` 自包子路径导入按同一 DAG 判定，外部 `@mangekyo/runtime-*` 包不受此层规则约束。
  - `surfaces/shared/` 仅可依赖自身、`kernel` 与 `packages/{contracts,presentation-runtime}`（零 `modules/*` 反向豁免）；`surfaces/web/` 只通过 HTTP/SSE `/api/*` 与服务端通信。

### 1.2 模块五构件（ADR-0013）与单一写入权威

每个领域模块（`modules/<name>/`）严格按事实所有权划分，**仅可声明五种构件**（四写算画 + 一只读投影）：

| 构件 | 目录约定 | 约束 |
| --- | --- | --- |
| **事实类型（Fact）** | `facts/*.ts`（`defineFact`） | 仅定义本模块拥有的事实 schema 与可更正字段 |
| **命令（Command）** | `commands/*.ts`（`defineCommand`） | `destructive: boolean` 必填；写入事实的唯一合法声明 |
| **推导器与槽位（Deriver & Slot）** | `slots/*.ts`、`derivers/*.ts`（`defineSlot` / `defineDeriver`） | 槽位属推导器构件；`gather`（受控记录读）与 `derive`（纯函数）硬分离（[ADR-0006](adr/0006-gather-derive-split.md)） |
| **只读视图（View）** | `views/*.ts` | 纯函数只读投影，仅消费公开 `./facts/*`、`./slots/*`、`./views/*`；零 DB、零网络、零副作用，供 UI 与 AI 同伴共用 |
| **块（Block，可选）** | `blocks/*` | 渲染某类槽位内容的界面片段契约。按需实现，生产入口必须能通过值引用到达实现。仅转发、类型导入或测试引用均不计入。 |

- 宿主从内核 `loadModuleDirectory` 装载模块。共享装配入口为 `runtime/host/core/identity.ts` 的 `studioModule`、`loadedDeriver` 与 `loadedCommandSchema`。推导器按模块、名称、版本与槽位核验，命令通过模块命令表执行。禁止在宿主拼装 `LoadedModule` 或直引命令和推导器文件。
- [ADR-0039](adr/0039-private-construct-implementations.md) 规定 facts、commands、derivers 和 slots 的装载声明保留第一层。允许同模块在对应目录下按主题设一级私有实现，禁止嵌套声明、默认导出、跨包访问与转发。命令私有实现只供命令使用。原 content 四组写入实现仍须每个导出函数可追溯至至少两个独立命令入口。
- 领域值与不变量归事实，写资格、状态迁移与事实写入计划归命令，受控读取与派生算法归推导器，结果契约与采纳条件归槽位。即时查询可复用同域的纯算法。视图只读，禁止发起写命令、接收写回调、处理 HTTP 请求、持有命令或推导上下文。包导出逐项列出公开入口。
- **每类状态唯一写入者**：
  - **领域事实**：仅由命令经内核事务写入（修订、用途、提议、撤销统一由内核执行）。
  - **推导与槽位状态**：仅由内核 `accept` 事务写入；推导器只产出候选，不得自认生效、传播或采纳。
  - **耐久执行与恢复**：仅由 **Temporal** 独占（[ADR-0007](adr/0007-temporal-durable-execution.md)）；PG 同事务 `work_outbox` + 幂等 relay 交接，严禁叠用 `pg-boss` 或自建第二套执行游标/租约循环。
  - **多步外部副作用编排**：归属 `runtime/host/{core,knowledge,research,classroom-workbook,companion}/` 统一薄宿主装配层，严禁以 `*-host*.ts` / `studio-*.ts` 倒灌进 `modules/*` 或 `kernel/src/`。
  - **界面**：只发命令、读视图/槽位、渲染块；不重算判分、掌握度、安排或证据权重。
- **代码与类型纪律**：TypeScript（Node ≥ 22.12，pnpm 10），不写 TS `enum` 或参数属性，相对导入带 `.ts` 后缀；所有数据库访问收口于 `kernel/src/db/`、`kernel/src/bus.ts` 与 `kernel/src/retrieval-*.ts` 的手写 SQL `Db` 接口（生产 `pg` / 测试 `@electric-sql/pglite`），不用 ORM；状态与错误一律用判别联合表达，`unknown`（合法值）≠ `pending` ≠ `stale` ≠ `behind` ≠ `error`；所有 ID 用 ULID，边界用 `zod` 校验，每次内核读写显式携带 `learner_id`。

---

## 2. 内核数据模型、统一总线与生效协议

[ADR-0051](adr/0051-unified-compute-storage-platform.md) 确立统一计算与存储平台 **Kagami（镜心）**，以单一事实账本和八张可重建物理投影支持长期档案。
P0 仅建基准，P1 起经契约评审分阶段迁移。现行读写、授权与生效协议继续有效。

### 2.1 学习者串行时钟与核心表

- 所有状态写入在 PG 事务内先 `SELECT ... FOR UPDATE` 学习者行，实现同一学习者写入串行化（[ADR-0005](adr/0005-serialized-writes-learner-clock.md)）。仅当实际改变领域状态时推进逻辑时钟 `clock = clock + 1`（`tick`）；幂等重放、失败校验、纯读取和 `waiting` 登记不推进刻度。写事务内严禁运行模型或等待外部网络。
- 核心内核表（均强制携带 `learner_id` 作用域）：`learners(id, clock)`、`facts(id, learner_id, type, current_rev, access_epoch, purpose, sticky, retracted_rev, ...)`、`fact_revs(fact_id, learner_id, rev, data, purpose, sticky, source_derivation_id, kind, author, command_id, tick, corrects_rev)`、`commands`、`proposals`、`derivations(id, ..., lifecycle, freshness, gather_tick, effective_tick, invalidated_tick, manifest, is_shadow)`、`slot_state(current_id, last_id, pending, changed_tick, scope_keys, evidence_eligible)`、`work`、`work_outbox`、`work_waits`、`effects(owner_kind, owner_id, step_key, label, input_digest, provider_effect_id, state, result)`。
- `shadow` 候选以 `is_shadow=true` 持久化，不写 `slot_state`、不传播、不采纳、不触发下游工作。

### 2.2 统一物理核心与三总线原语

在内核物理存储之上，领域资产收口为 **4 族统一载体**，消除多表孤岛与重复鉴权：

1. **`Asset`（统一 `ContentUnit + Block[]`）**：拍卷切片、共享材料、Notion 只读页面/块（就地推进 `capture.source` 新修订并做块级 diff，不建旁路副本）、题库题（挂 `response_schema + assessment_contract`）、活教材页（挂 `base_rev`）、规范实体（Concept/Method/Archetype，内置 `aliases + embedding + merged_into` 透明重定向）与学科语境。
2. **`Activity`**：单题、练习卷、独立后测、回忆卡、课堂、聊天检查、作文、代码项目、教同伴统一为带 `modality` 的单一模型，共享冻结 `items[]`、带 `base_rev` 草稿、不可变提交、`Process`（有效用时/帮助曝光/跨题污染/信心/跳过）与统一 `Evaluation`。
3. **`Edge`**：`(from_ref, to_ref, kind, basis[], author, confidence, sticky)` 贯通知识图谱、变式/母题族谱、教材映射、题-页/Notion 双向反链，以及记忆主张间的 `supports / contradicts / supersedes / related_to`。
4. **`Turn` + 内核 `work`**：前台会话回合与后台耐久工作单（统一取代历史双轨 `working_todos`，含 `family / trigger / fire_at / event_match / priority / dedup_key`）承载 `@res_* / @calc_*` 句柄。

Web、Agent 工具、Memory Gateway、前哨与 Python 计算共用 **3 个内核总线原语**（单点 `guardAccess()` + `BlobRef` 外置加密正文 + 无正文独立防复活墓碑）：

1. **`bus.query(scope, filter, actor)`**：单点强执 `learner_id + purpose + access_epoch + tombstones + 防剧透`，并行融合 PG FTS / `pg_trgm` / 向量 RRF 并收集 `witnesses[]`。
2. **`bus.resolve(refs[], preset)`**：1–8 批量直读 + 1–2 跳 `Edge` 展开 + `overlay` 活槽位聚合 + 超 2 KiB 自动物化 `@res_*` 句柄 + 冷对象读时惰性刷新。
3. **`bus.mutate(command)`**：统一校验 `expected_rev / sticky / 三色自治`，返回 `undo_token | proposal_id` 或唯一 7 码一枪自愈 `ToolError`。

Web 总线的资产注册表按六个模块的事实所有权分组。查询省略 `kinds` 时沿用既有资产集合，
显式 `kinds` 可混用展示类型与完整事实类型。注册表接受以下历史类型与规范类型作为等价筛选条件，
保留原始事实、修订与响应中的见证类型：

| 所属模块 | 历史类型 | 规范筛选类型 |
| :--- | :--- | :--- |
| capture | `activity.intakeDocument` | `capture.intakeDocument` |
| content | `activity.textMaterial` | `content.textMaterial` |
| plan | `activity.studyGoal` | `plan.goal` |
| plan | `activity.organizerTask` | `plan.organizerTask` |

检索与引用解析在同一读取快照内复核用途、留存边界、`memoryHold` 与当前事实可见性。
内核防剧透策略统一裁剪答案字段与私有块分支，题目与冻结试卷只投影公开字段。

**冷历史 × 活外衣**：冻结题面、原答、原图、有效用时与曝光永存 `fact_revs`（`pinned` 历史不篡改）；题目的活元信息（`overlay.question_meta`）与作答的活诊断（`overlay.submission_diagnosis`）统一声明 `policy: 'lazy'`，避免级联重算风暴；本人修改标 `sticky=true`，读层合成 `merge(overlay, sticky_overrides)`，重算遇 `sticky` 自动转黄灯 `proposals`。

### 2.3 命令执行、采纳、提议与撤销

- **幂等**：同 `(learner_id, command_id)` 且规范化 JSON 输入一致时返回原回执；同 ID 不同输入拒绝；先锁外查再学习者锁内复查防并发双写。
- **破坏性与粘性**：AI 发出 `destructive: true` 命令或采纳命中 `sticky=true` 事实时，仅创建 `proposals`（`pending`）不写事实；学习者确认提议时重新校验当前修订、来源与授权，变更冲突则返回 `conflict`。
- **原子撤销**：`undo(command_id)` 是普通命令，仅当原命令写入的全部事实仍处于该命令写下的 `current_rev` 且期间无用途变化或 `sticky` 修改时，原子追加逆向新修订（原修订保留）；任一项已有后续修订则整条 `conflict`。`undo` 不级联删除外部效果，不可用于撤销永久删除。

### 2.4 `gather → derive → accept`、过时传播与时间

- **三种受控读取**（均自动记入 `manifest` 并在 `REPEATABLE READ` 快照内取得 `gather_tick`）：
  - `fact(id, 'pinned' | 'following')`：`pinned` 锁定版本不受普通更正影响，`following` 须仍为 `current_rev`；**撤回、用途收窄或永久删除使两者全部失效**（用途收窄/撤回/重授均推进 `access_epoch`，重授也不得复用旧候选）。
  - `slot(slot_type, slot_key, 'pinned' | 'following' | 'asof')`：`pinned`/`asof` 遇 `stale`/`rejected` 失效，正常 `superseded` 使 `following` 变 `stale`、`asof` 变 `behind`。
  - `range(slot_type, scope, watermark)`：记录 `watermark`（gather 时的 `clock`）及实际成员集合；watermark 内成员失效或移出 scope 均使候选失效；watermark 后新增合格成员使 `freshness='behind'`；具备证据资格但 `current` 为空的成员须返回 `Waiting`，严禁静默丢项或把 `unknown` 当零分。
- **事务生效与传播**：worker 提交候选时，内核锁学习者、核对 `work.generation` / 删除与用途代次 / `manifest` 全部输入与 `slot.accept`，通过则推进 `tick`、旧 `current → superseded`、新候选 → `effective`、同事务执行 `adopt` 并传播过时。`stale` 沿依赖边传递并清空 `slot_state.current_id`（保留 `last_id` 供历史可读）；`behind` 不沿依赖边传播。
- **等待与唤醒**：缺失依赖时在学习者写事务中复核，未满足则记 `work_waits.observed_change_tick = slot_state.changed_tick`（不推进 tick）；目标槽位变化时同事务唤醒，目标永久失败/禁用/撤回则转为明确终态，绝不永久挂起。
- **时间语义**：现实发生时刻（`occurred_at`，RFC 3339 UTC `timestamptz`）、服务端接收时刻（`recorded_at`）与因果逻辑时钟（`tick`）严格分离。`derive` 与 `present(value, at)` 不读系统时钟；记忆强度在读取时由 `present(value, at)` 按显式 `at` 确定性计算，不按日重刷。

### 2.5 效果账本、数据用途与永久删除（ADR-0008）

- **效果账本**：付费外部调用前须在独立短事务以 `(owner_kind, owner_id, step_key, label)` 登记 `started` 与 `input_digest`；`done` 且同摘要直接复用，`started`/`unknown` 必须按提供方能力核对，严禁盲目重复扣费；多阶段付费工作首笔出站前同事务预占硬上限，未知费用保留占用。
- **用途与留存分离**：未确认默认偏好时 `facts.purpose` 必须为 `'{storage}'`（禁止默认 `all`）。四档预设：`仅保存`、`学习使用`、`仅本轮使用（本人可回看但禁入后续上下文/检索/摘要/画像/备课）`、`不留存临时（独立加密载荷与临时密钥，恢复窗口 ≤24h 到期销毁，不进长期历史）`。
- **永久删除优先于不可变历史**：经本人明确确认且不可 `undo`；先在学习者事务推进删除/访问代次、阻断新读/外发/旧候选生效，再异步清除全部修订、S3 历史版本、派生载荷、索引、命令/回执正文与执行历史载荷，仅保留**无正文、无指纹**的防复活凭据（独立于 ≤30 天业务快照）；恢复无法证明凭据完整覆盖区间时保持隔离。

### 2.6 内核 15 条必测不变量

并发与锁不变量必须在真实 PostgreSQL 验证（`pnpm test:pg`）：
1. 更正-生效竞态无空隙；2. 传递过时（旧值受删除约束仍可读）；3. `asof` 正常替代变 `behind`、失效变 `stale`；4. 命令幂等与同 ID 异参拒绝；5. 采纳带来源、命中 `sticky` 转提议；6. `range` watermark 内成员失效拒绝候选；7. 等待-唤醒无丢失且终态明确；8. 效果账本 `done` 复用、`started/unknown` 不盲重付；9. 用途边界拒绝越权读并沿来源传播收窄；10. `undo` 原子还原或整条冲突；11. `pinned` 不受普通更正失效、`following` 失效；12. 失效推导清空 `current` 不可支撑新生效；13. 永久删除防复活（阻断旧命令/候选/设备/备份复活，不可 `undo`）；14. `turn_only` 与 `ephemeral` 零泄漏隔离；15. PG `work_outbox` 可靠交接与 Temporal 单一恢复权威。

---

## 3. 六类逻辑记忆权威、认知引擎与三色自治

### 3.1 六类逻辑记忆权威（零多余数据库）

**六类认知状态是严格的逻辑权威边界，物理上统一承载于内核 PG 存储**：

| 逻辑权威层 | 物理承接 | 不可妥协的语义深度 |
| --- | --- | --- |
| **1. Chronicle（一手原始经历）** | `Asset` + `Activity` + `Turn` | 不可篡改原始证据流，带 `occurred_at / recorded_at / span / contentHash` |
| **2. Belief Store（严格二分 `Directive` / `Hypothesis`）** | 内核 `facts` + `Edge` | **`Directive`**（学习者意志：偏好/拒绝/短期 TTL，硬执行于排期与防打扰，`refusal` 必带 `goal + intent_key + reopen_condition`，稳定偏好不按 30 天淘汰）；**`Hypothesis`**（实证认知假设：错因/元认知/观察，受 `supports/contradicts/disputed/improving/retired/relapsed` 证伪演化，冲突并存不覆盖）。坚持双时间、5 级信任梯度（用户原话 > 工具观测 > 独立验证 > 推论 > 摘要），派生摘要禁回流当提取源 |
| **3. Learner Model（多维认知状态）** | `modules/learner` + `executors/python-deriver` | **严禁 LLM 自由改写**；由确定性 Python 推导器维护掌握度、读时保持 `R(t)`、事前冻结预测与对账校准 |
| **4. Experience Ledger（执行轨迹）** | 内核运行与效果轨迹投影 | 零双写完整保留 `runId / objective / strategyId / actionRefs / outcome / verificationRefs / latencyMs / tokenCost` |
| **5. Verified Playbooks（程序性记忆）** | `learner.playbook` 事实 + 核验槽 | 结构化保留 `preconditions / strategy_steps / counterexamples / exit_conditions / version`；仅 Reflection 提议 → 独立迁移 Lift 核验晋升，负 Lift 自动降权 |
| **6. Working State（可恢复现场）** | 内核 `work` + Temporal Workflow | 承载目标计划、待审提议与三态工作单（`immediate` / `scheduled(fire_at)` / 有限枚举 `event`） |

- **全活动双轨抽取**：回合内显式表达走 `save_belief` 带 `span` + `undo_token`；活动后异步批抽走 `learner.clock` 攒批 + `purpose` 门控 + Link-Before-Create（独立全对先走 0-LLM 确定性正向反证与 Lift 结算，撤回/跳过先走 0-LLM 计数门控）。

### 3.2 唯一生产认知大脑：`learner/cognition@6.1`

- **生产唯一实现**：`executors/python-deriver/cognition_v6.py`（默认 `cognition@6.1`，演进自 [ADR-0011](adr/0011-dynamic-learning-environment-and-cognition-v4.md) 的 `cognition@4`；`cognition@4` / `cognition@6` 仅作历史与 Shadow 对照保留）。
- **核心契约**：
  - 动态状态空间 EKF-IRT + 双轨 FSRS-6 学科幂律衰减 + 双向非对称 FIRe + 最优停时；结构能力 $\theta_c$ 与读时保持 $R_c(t)$ 按 $\theta_c^{\mathrm{eff}}(t)=\theta_c+\psi_{\mathrm{KLI}(c)}\ln R_c(t)$ 单源耦合，禁止对同一证据重复衰减。
  - **强制三态信念契约**：每个知识点仅输出 `observed`、`prior_belief` 或 `unknown`；图谱/层级/隐式 FIRe 推测只能为 `prior_belief`，严禁伪装为 `observed` 或在 V1 兼容视图中翻成 `known`。独立作答与受助作答严格分轨。
  - **进程外零拷贝协议**：行分隔 JSON `{id, deriver, input}` → `{id, value}` / `{id, error}`，输入统一为 `CanonicalEvidenceSlice@v1`（经内核总线权限投影），无工具/模型/环境变量/网络权限；永久保持纯 Python stdlib（5–30ms）。
- **四通道利用**：通道 1（0-LLM 硬利用入排期/防剧透/路由）；通道 2（0-LLM 界面原位浮现 <150ms）；通道 3（C5 `LearnerContextAssembler` 双层装配：`B0–B9` 首轮 ≤800t 预装配 + 6 意图深度 `read_context`）；通道 4（后台直学成品 + 「今天」紧凑组合单）。

### 3.3 统一三色自治政策（合并四级自治定义）

消除历史“三色 vs 四级”口径分裂，内核与全部表面统一遵循下表映射（同一意图取最高风险）：

| 颜色 | 对应自治等级 | 适用范围 | 执行与呈现机制 |
| --- | --- | --- | --- |
| **绿灯** | **0 级（静默生效）**<br>**1 级（先做可撤回）** | 0 级：纯推导、统计、独立重做验题、有据推断边、更新「今天」观察；<br>1 级：已授权范围内非 `sticky` 教材块维护、明确拆题归档、带范围期限软偏好、同伴按学习者表达新增单日作业核销或至多三天过载保护（仅新增，锁定和目标仍需确认） | 0 级静默生效；<br>1 级直接落库并必返 `undo_token`（原处一键撤回） |
| **黄灯** | **2 级（就地采纳/拒绝）** | 触及 `sticky` 本人编辑块、图谱合拆（`evolve_graph`）、Playbook 降权等园艺建议 | 经 `proposals` 承载，仅在对应页面显示逐块差异或沉入非打扰待审收件箱，严禁首页审批弹窗 |
| **红灯** | **3 级（明确拍板）** | 目标承诺变更、动锁定项、覆写本人原创、私密外发授权、调整费用上限、永久删除 | AI 发出时内核自动转 `proposals`；本人确认具体影响与范围后方可执行，确认时重验基版本与授权 |

学习者拒绝按 `(goal, intent_key)` 持久化生效，重算、换措辞、跨日或换模型均不重推，仅在本人重开或授权的 `reopen_condition` 满足时解除。

---

## 4. 统一智能体平台、常驻工具与 Always-On 编排

### 4.1 统一底座：`AgentPlatform` + `llm-transport`（ADR-0014 / ADR-0015）

`ADR-0014` 正式取代 `ADR-0009`（早期手写循环）与 `ADR-0010`（Pi Agent SDK 选型），并由 [ADR-0015](adr/0015-standard-skill-md-and-agent-harness-v2.md) 升级至标准 `SKILL.md` 渐进披露与 AgentHarness v2：

- **`executors/llm-transport/`**：唯一 LLM 与云端语音传输层，承载 OpenAI Chat Completions（含 `response_format`、`tool_choice` 与推理模型 `reasoning_content` 同回合回传）/ Anthropic Messages（含 `tool_choice` 与 `thinking + signature` 原样回放）协议适配、TTFT 90s / Idle 60s 看门狗、5 次指数退避、401/402/403 快速失败、MAN-30 五档任务路由、Prompt Cache 账本与云端 TTS/ASR。
- **`executors/agent-platform/`**：唯一循环 `AgentRunner`（`runAgent` / `resumeAgent` 在工具交互处挂起和恢复，保存归档句柄、死循环态与压缩检查点；原生回合内 `steer` / `followUp` 双入 `EffectLedger`；JSON Schema 入参校验、非 Abort 工具异常隔离、签名级 Doom-Loop 熔断、`truncated` 续写与预算收口轮；并发读/写键屏障；一等 `runSubagent`、`AgentHarnessHooks` 与逐轮 `AgentRoundTelemetry`）、标准 `SkillRegistry`（L1 静态 `<available_skills>` 目录 + L2 `read_skill` + L3 `read_skill_resource` + Playbook 投影）、唯一 `StructuredOutputRunner`（原生 `json_schema` / 强制工具 Schema 优先 + `JsonRepair` 兜底 + `runDualBlindSolve`）、提交式 `ContextManager`（Committed Compaction Checkpoint + 可插拔 LLM 结构化摘要）与 `PromptComposer`。
- **标准 `SKILL.md` 与结构化执行**　教学与教研的静态指令和输出协议来自 `skills-md/<name>/SKILL.md` 及其 `references/`。伴学目录进入 `cache: 'static'`，动态节律进入 `cache: 'dynamic'`。标记 `runtime: agent`、`scope: background` 的教研配方进入独立目录，每次只投影当前任务所需的章节。伴学、首轮诊断与后台目录互相隔离。TS 负责输入投影、调用编排与强类型输出校验。禁止在平台之外新增 Agent 循环、LLM HTTP 调用或 JSON 修复器。

### 4.2 Always-On 两层编排与 10 常驻窄工具

- **90% 0-Token 直通 + ≤1200t 单轮无工具前哨**：提交/外部增量直驱确定性计算与异步抽取；到期 `scheduled` 与有限 `event` `work` 直接派发；前哨仅吃定长 8 项雷达指标快照 + `Memo` + ≤2 张家族卡，默认 0 工具单轮输出严格 JSON（`noop` / `upsert_work` / `cancel_work`），信息不足直接派 `deep_analyst`。任务分 `P0`（前台/Reactive/Prep）与 `P1`（Synthesis/Maintenance，硬限 ≤20% 后台预算，前台活跃 `<200ms` 抢占让路）。
- **10 常驻窄工具**（底统表窄，不回退六合一）：
  - **读 4（并发）**：`search_learning`、`open_learning`、`read_context`、`find_tools`。
  - **写与算 6（同 `ref` 互斥）**　`save_page`、`save_question`、`save_belief`、`save_edge`、`manage_activity`、`run_sandbox`。
    `save_belief` 必填 `category: 'directive' | 'hypothesis'`。
  - **经 `find_tools` 按需载入**：`evolve_graph`（默认黄灯）、`refresh_living_slots`（不动冷原答与 `sticky`）、`notion_read`（就地刷新 `capture.source`）及已启用 MCP 工具（通过顶层冻结 `call_discovered_tool`）。
- **唯一 7 码一枪自愈 `ToolError`**：`invalid_args | not_found(含 candidates[]) | access_revoked | basis_stale | version_conflict | evidence_not_opened | limit_exceeded`，必带 `message(≤60字)` 与可直接重放的 `next: { tool, args }`。
- **零新表自进化**：基于既有 `manifest` 与执行轨迹修剪低引用上下文块、14 天撤回率 >15% 触发单条 `when_not` 复盘、每周确定性 Python 计算 72h–14d 独立迁移 Lift 驱动 Playbook 晋升/降权，并由 25 条黄金回归守护（`pnpm test:golden`）。

---

## 5. 九大平台能力与复用地图（防重复造轮子权威清单）

统一计算与存储平台 **Kagami（镜心）** 按 [ADR-0051 §2、§7](adr/0051-unified-compute-storage-platform.md) 复用以下原语。
各阶段接通生产入口时同步更新本表。

**历史推导维护（MAN-677）**　宿主通过 `runtime/host/core/learner-host.ts` 的
`compactSupersededDerivations` 显式执行一批，唯一实现为 `kernel/src/derivations/compact.ts`。
每槽保留最近 3 条非影子历史（`superseded` 或 `failed`），另保留当前、末次、投影头及被引用的推导。
每批默认至多 128 条，上限 512。每次仅清理无下游引用的推导及其输出依赖，分批重入直至删除数为零。
快照规划后在学习者锁内核对时钟、代次和在途引用，与影子重建互斥。并发变化时放弃本批，重新调用即可。
压缩只推进回放下界，重建显式登记历史覆盖缺口。保留事实、命令、效果、变更目录及独立擦除凭据。

沿一次实际教学回合检查这些原语如何协作，见 [Agent 验收指南](AGENT.md)。

教学选择与可验证事实的边界见 [ADR-0048 提案](adr/0048-agent-evidence-and-teaching-choice.md)。该提案不扩大现有授权范围。

> 动手新建任何能力前，**必先核对本表**；已有原语一律直接复用或扩展，新增/扩展/退役平台原语须同步更新本节。「唯一权威入口」列由 `pnpm check:architecture-map` 机检：`{a,b}` 与通配符展开后逐个断言仓库路径存在，缺失即门禁失败。演进收敛方向（9 动作原子 × 6 领域模型原子、禁绝业务层脆弱正则与 Delete-First 反 Slop 铁律）见 [ADR-0044](adr/0044-unified-atomic-platform-and-plugin-substrate.md)。

| 平台层 | 唯一权威入口 | 核心能力（直接复用） | 严禁重复造（Anti-Duplication） |
| :--- | :--- | :--- | :--- |
| **1. LLM 传输与云端语音** | `executors/llm-transport/`（`stream-watchdog.ts`, `provider.ts`, `provider-stream.ts`, `anthropic-provider.ts`, `provider-settings.ts`（`./settings` 导出目标）, `routing-policy.ts`, `speech-synthesis.ts`, `speech-transcription.ts`） | 每轮 TTFT(90s) + Idle(60s) 看门狗、默认最多 5 次退避（教材、出题和入门规划的付费调用以及练习册逐题批改禁用传输重试）、401/402/403 快失败、SSE 帧解析、MAN-30 五档路由、Prompt Cache 账本、统一云端语音（OpenAI + `mimo-v2.5-tts` 整段/PCM16 24kHz 真流式、`mimo-v2.5-asr` 60s 分段连续口述、明确提交的口述原件共用 ASR 与照护暂停边界、全端 `SpeechControls`/`classroom-voice` 合流、AudioWorklet 瞬时打断与通勤按模式共用 ≤8 MiB 离线预取预算） | 禁止硬墙钟超时；禁止手写 `fetch` 调 OpenAI/Anthropic/TTS/ASR；禁止浏览器 `speechSynthesis`/`SpeechRecognition` 或常开监听；禁止转写自动发送或把 `turn_only` 音频落盘/绕过 `carePause` |
| **2. 通用 Agent 平台** | `packages/contracts/{skill-spec,agent-harness,json-repair}.ts`, `executors/agent-platform/`（`agent-runner.ts`, `suspension.ts`, `skill-registry.ts`, `prompt-composer.ts`, `structured-runner.ts`, `tool-registry.ts`, `completion-request.ts`, `context-manager.ts`, `subagent.ts`）、`kernel/src/agent-checkpoints.ts`、`executors/teaching/tool-result.ts`、`runtime/host/companion/{interactions,readable-answers,interaction-history}.ts`（MAN-362 按题面绑定向当前 Agent 回传原始作答与可读摘要，MAN-376 随作答仅另存可核实的已选文字，历史回执缺标签时显示项数）、`modules/activity/{views/interactive-check,commands/record-interactive-check}.ts`、`surfaces/web/src/presentation/mkx/Interaction.tsx`、`surfaces/web/src/use-abandon-interaction.ts` | MAN-566 按本轮授权与剩余次数投影工具声明，精确查名返回完整参数，执行仍校验原契约。工具、目标和参数路径共同限定一次纠错，拒绝、跳过或结果未确认均不重发。挂起时由 `RecoverySnapshot` 持久化字段纠错记录和 `AgentSpec.toolRecovery` 提供的挂载失败次数、禁用状态，恢复时按原额度继续。统一工具循环与 `tool_suspend` / `resumeAgent` 耐久交互、回合内 `steer`/`followUp` 双记账（检查点保存追加消息位置，恢复后按来源核验学习者原话）、标准 `SKILL.md` 三级渐进披露（L1 `<available_skills>` + `read_skill` / `read_skill_resource` + Playbook 投影）、原生 `json_schema`/`tool_choice` 结构化输出（技能可通过 `extractObject` 解包完整围栏后走同一解析器）、`defineToolSpec()` 单一 Schema 源与 `ToolRegistry.definitions()` 唯一 provider 工具目录、`ToolSurface` 统一控制内建工具、归档与按需发现（子集只收窄权限）、`AgentBudgets` 统一默认、单次、同伴简版与完整版预算、JSON Schema 入参校验与异常隔离、`AgentSpec.transformToolResult` 在遥测与模型回传前统一处理工具结果（含校验失败）、`ToolRegistry.unregister()` 按回合撤下工具、`assembleCompletionRequest()` / `runTextCompletion()` 统一 completion 装配（各车道保留重试策略）、签名级 Doom-Loop 熔断、提交式上下文压缩检查点、一等 `runSubagent`、`AgentHarnessHooks` 与逐轮 `AgentRoundTelemetry`、C5 静态/动态分层与混合 BM25/语义 `find_tools` | 禁止新建单体 Agent 循环或私有烟囱；禁止在 `ToolRegistry.definitions()` 之外另造 provider 工具 Schema；禁止把每轮变化的动态技能正文塞入 `cache: 'static'` 头部前缀；教学/教研技能统一写标准 `SKILL.md` |
| ↳ 检查点与发现 | `executors/agent-platform/agent-runner.ts` | MAN-632 独立读最多四路并发，按序回写。发现后次轮声明，恢复时复验；MAN-633 `ask_learner` 扩展 `single_choice` 与 `numeric_with_unit` 检查点，跳过/停问/恢复严格幂等且零重复记分 | 写入和交互保持串行 |
| ↳ 工具恢复 | `executors/agent-platform/tool-registry.ts` | 原生和代理共用校验与修复额度。呈递和讲义用七码引导 | 拒绝后不引导重发写入 |
| ↳ 验算修复 | `executors/teaching/learning-tools.ts` | 轨迹含作答与订正。每个来源限修一次，无来源共用一次 | 修复后可继续计算，换投影、句柄或组合来源不重置额度 |
| 后台教研 Agent | `executors/teaching/{skill-content,authoring-shared}.ts`、`executors/teaching/skills-md/{faculty-blind-rehearsal-skill,faculty-orchestrator-skill,faculty-representation-research-skill,living-mine-skill,maintenance-skill,question-author-skill,question-meta-garden-skill,question-verifier-skill,research-draft-skill,studio-critique-skill,textbook-author-skill}/SKILL.md` | `runAgent` 每阶段限读一次配方，有参考资料时可再读一次。有已授权回访页的巡航可再用至多四次工具调用完成发现、查验与登记，仍受原支出预留和逐轮授权约束。一次提交，按技能至多修复一次，模型请求硬顶含降级与协议重试，逐轮汇总用量。知识库维护（`executors/teaching/skills/maintenance-skill.ts`）仅在明确结束且空回、截断或结构无效时，以更小的获准快照和输出预算重做一次。严格模式拒绝缺失结束原因、拒答和按报错文字推断的截断，效果仅记录输出状态，成果以实际写入和待审提议计。盲解双路独立，仅复核阶段可接触私有答案 | 禁止将后台配方注入伴学目录，禁止给盲审注入人格或开放写工具 |
| 结构化输出修复 | `executors/agent-platform/structured-runner.ts`、`executors/teaching/authoring-shared.ts`、`runtime/host/knowledge/classroom-prep.ts` | 空回复、截断与解析失败共用一次恢复机会，各次响应分别记用量；课堂按版展开原文与备课共用一次恢复额度，`claimRecovery` 由宿主领用，`onReceipt` 只记录阶段和用量。解析时区分初稿和修复稿，技能可在修复稿中保留安全正文 | 首轮仍提供精确诊断；不为每阶段重置恢复预算，回执不存原稿、提示或内部思考 |
| **3. 耐久作业、实时流与自更新** | `kernel/src/durable-jobs.ts`, `kernel/src/work/{demand,effects,index,work-queries}.ts`, `kernel/src/sse-parser.ts`, `executors/temporal/`, `ops/release-updater/`, `surfaces/web/src/api.ts`, `surfaces/web/src/offline/client-store.ts` | `durable_jobs` 为状态表 + `durable_job_events` 事件流；dispatch/status 由 owner 模块内 4 条 UPDATE 推进（`kernel/src/durable-jobs.ts:197,205,222,230`），跨模块只读、禁止第二写路径。宿主通过 `readDurableJobRequest` 精确查询请求的作业与状态；PG `LISTEN/NOTIFY`、Temporal 三车道（共享预打包 `workflowBundle`，教材和出题通过实际读流刷新进度）、断流续传（`Disconnect ≠ Cancel`，回读已终止的作业即停止重连）、前端唯一 IndexedDB `mangekyo-client-v1` + 唯一 `EventSource(?includeMounts=1)`、零 `docker.sock` PID 1 监管器 + Ed25519 签名不可变发行包 | 禁止新建第二个 `indexedDB.open` 或全局 `EventSource`；禁止手写 SSE 解析器；禁止前端 `abort` 直接取消后台作业；禁止 `openStudio` 启动时动态注入全局 PG DDL trigger |
| 统一计算与存储平台影子代 | `kernel/src/schema.ts`、`kernel/src/projections/{schema,capture,authority,recovery,extract,catalog,query,p3,barrier}.ts`、`kernel/src/derivations/{batch-revalidate,propagation}.ts`、`kernel/src/bus.ts`、`kernel/src/commands/{reads,writes,handle}.ts`、`kernel/src/work/{effects,wait}.ts`、`runtime/host/core/catalog-recovery.ts`、`runtime/host/server.ts` | ADR-0051 P1 在原事务捕获变化，按原记录顺序回放。外源选源与拒绝同步推进授权水位，复用 routed outbox 和最高工作代次。按快照批量打开当前与固定修订，交付前逐条复验。P2 在同事务维护目录、部件、双向边和证据候选，历史逐页提取后按变化水位追赶。总线 v1 游标仅限原快照与接收方，原领域复核见证和证据资格。P3 在 v26 维护正反依赖、范围成员区间与投影水位，按快照批量拓扑复核固定修订、跟随时点与范围成员，撤权屏障与清理出站同事务登记，Temporal 沿反向依赖分批去重清理并推进验证水位。重建仅写影子代 | 禁止影子命中授予权限、跨代拼接、回退删除或授权水位 |
| 错因检查点（P4-a） | `kernel/src/projections/checkpoint.ts` | 原槽位发布后按概念登记范围与生效水位 | 禁止影子或落后水位放行 |
| ↳ 范围核验 | `runtime/host/core/{misconception-state,misconception-checkpoint}.ts` | 绑定完整模式与指针身份 | 缺失回到账本 |
| ↳ 交互读取 | `runtime/host/knowledge/misconceptions.ts` | 按用途和接收方重开来源并折叠旧证据 | 禁止以存储水位代替授权 |
| 认知检查点（P4-b） | `kernel/src/projections/cognition.ts` | 后台园艺按学习者全图发布 | 授权、擦除或版本变化即失效 |
| ↳ 后缀重放 | `executors/python-deriver/cognition_v6.py` | 校验图谱、先验与有序因果前缀 | 重建当前时刻输出 |
| ↳ 同用途授权读 | `kernel/src/declarations/types.ts`、`kernel/src/commands/{reads,purpose-witness}.ts`、`kernel/src/derivations/revalidate.ts`、`kernel/src/db/{learner,pg}.ts` | `openAuthorizedRead` 绑定用途、接收方策略和授权水位。混合清单可同快照批验相邻事实，不跨槽位或范围调整核验顺序。槽位与范围成员的每条推导链都须追溯到事实并逐项通过接收方策略。钉住读取默认取指定版，显式延续时逐跳证明内容未变且权限只增，交付前复核水位与当前版。事务外发布须重新打开上下文 | 禁止只比较首尾用途或内容来推断授权连续 |
| ↳ 宿主外发授权 | `runtime/host/core/outbound-read.ts`、`scripts/check-structure.mjs` | 模型按用途、接收方、暂缓与水位重验见证 | 禁止绕过命令写事实 |
| ↳ 读取失败 | `kernel/src/commands/errors.ts` | 单项拒绝可跳过。仅重开旧见证可区分 `witness_mismatch`，读间水位变化使整次读取失败 | 禁止返回部分结果 |
| ↳ 推导清理 | `kernel/src/derivations/compact.ts`、`runtime/host/core/learner-host.ts` | MAN-677 显式分批回收 | 不删除被引用的推导 |
| ↳ 分段读证 | `executors/agent-platform/evidence-window.ts`、`packages/contracts/agent-harness.ts` | 复用归档文本读取的 UTF-16 半开区间。显式提供版本、已读片段和未读区间，支持按位置或原文定位。题目分栏可另查同一行短区间内的全部检索词，标明非连续命中。宿主复核用途、接收方、版本和原文后才可在总额内展开 | 不把检索词、目录、命中条数或区间外的文字算作已核引文 |
| ↳ 随课取证 | `runtime/host/knowledge/{classroom-prep,classroom-authority,current-learning-object}.ts`、`runtime/host/classroom-workbook/{classroom-start,classroom-focus,classroom}.ts`、`modules/activity/views/classroom-handout.ts`、`executors/teaching/skills/{classroom-skill,lesson-reading}.ts` | 备课在 3000 字内按原文或位置展开一次。长材料保留版次、已读区间与逐字引文位置，课堂读取按原授权重开，单个长答累计最多 320 字，超出不静默截断。课堂追问钉住所见版本，传当轮展示块、已授权的既有作答、讲解或图解初始定义；口头复述不计作独立作答 | 只按原授权重读；未读区间不得声明已核实。不用未来作答回填当轮，不把仅展示或复述当作掌握 |
| ↳ 交卷检索与原文 | `modules/activity/views/workspace-search.ts`、`kernel/src/commands/fact-queries.ts`、`runtime/host/knowledge/{workspace-read,practice-history}.ts`、`runtime/host/companion/workspace-agent.ts` | 模型按交卷日、版次和题号选证。查找只给目录，单栏按题序、字段和定位原文取片段，读整份需显式选 submission；对照按判定和最短整天数选择，保留并列 | 目录不证明读过具体内容，不同修订或授权时期的定位符不能复用 |
| ↳ 对照学习证据 | `modules/activity/views/{evidence,concept-evidence}.ts`、`modules/learner/views/diagnosis-slice.ts`、`runtime/host/knowledge/practice-history.ts` | 以题位、答卷版本、展示与帮助时点核对。按可见交卷去重计次，同一时刻并列，卷内题位取自冻结卷面。时间线默认只给目录，按知识点或交卷选对照后才混合抽样 | 受助、订正、同一时刻冲突和未观测分开；检索命中或题号变化不等于独立掌握 |
| ↳ 独立背诵回执 | `surfaces/web/src/offline/{offline-outbox,encounter-receipts,outbox-tombstones}.ts`、`surfaces/web/src/memorize/{encounters,useMemorizeSession}.ts` | 沿用唯一出站队列与进度快照。在线和重放按请求号、原删除水位和词条键核对结果，历史记录按本组请求号标记归属，现有 kv 按号核对近一天结果，不增加作答正文，重放出队与回执共用本机事务 | 禁止从队列清空或其他任务的回执推断已保存，禁止换代重发 |
| ↳ 同伴已完成轮授权同步 | `runtime/host/companion/{sessions,stream}.ts`、`surfaces/web/src/{conversation,deletion-watermark}.ts` | 在已有挂载权限帧中附带不可用轮次 ID。同源授权变更只通知失效，会话历史重读裁决正文、回执和作品 | 禁止跨页传正文或只凭末轮状态判定整段历史有效 |
| ↳ 课堂与同伴随文释义 | `runtime/host/companion/inline-gloss.ts`、`surfaces/web/src/shell/InlineGloss.tsx` | 从本轮可读回答定位选词和近邻文字。发送前在锁内复验依据及原模型授权，返回和复用前重验。追问留在卡片内 | 禁止写入主对话或掌握度，禁止复用已撤权、暂缓、仅本轮或受封题保护的回答 |
| ↳ 同伴失败恢复 | `executors/teaching/{turn-effect,turn-errors,turn-witness}.ts`、`runtime/host/core/session-effects.ts`、`runtime/host/knowledge/session-history.ts`、`runtime/host/companion/stream.ts`、`surfaces/web/src/recovery.tsx` | 复用槽位错误码。历史、事件流及续问重验流草稿的完整依据，续问继承其依赖。未确认调用暂停自动重发 | 草稿不作为有效回复。仅本轮不留失败草稿。仅确认工作区授权失效时引导检查权限，禁止透传上游错误正文 |
| 后台调度 `schedule_agent_job` | `runtime/host/research/{schedule-agent-job,faculty-budget,event-hooks,maintenance-runtime,research-maintenance}.ts`、`runtime/host/core/{faculty-model-budget,http-kit,external-source-host}.ts` | 事件工作单只携带来源引用与触发信息。遇到未知指令，转发层结束工作单并在效果账本记录 `unsupported_instruction`，不复制载荷。已入队的维护任务返回相同原因。统一工作单、耐久入队、模型执行、按依据熔断、交互抢占、每日支出预留与撤权取消。维护减量恢复在预留后通过 `dispatchLockedEffect` 锁内复核原效果和授权。涉及外部来源时，维护决策和后续步骤每次发送前均在锁外确认远端访问，锁内核对同一见证、接收方和任务状态。模型返回后及成果写入前分别复核 | 禁止另建内存队列或重试时钟 |
| 碎片归巢与备课 | `modules/content/views/recent-fragment-homing.ts`、`runtime/host/knowledge/recent-fragments.ts` | 按教学授权和概念边归束近三天的碎片 | 不新增模型巡检 |
| 首批活教材 | `runtime/host/research/research-maintenance.ts` | 按学科选题，书架读取失败回执。空书架显式重试仅对规划与撰写跳过冷却和熔断 | 保留授权、照护暂停、预算和发布去重 |
| 声明式 Event Hooks | `kernel/src/event-hooks.ts`、`runtime/host/research/event-hooks.ts` | 六类学习事件、纯条件、静音与内核效果账本冷却 | 仅可读投影、调度白名单技能或返回 L2 待审意图，禁止直写事实和弹窗 |
| **4. 外源连接器与摄入** | `runtime/host/core/external-source-host.ts`（按库构造来源校验器，显式传入的连接器注册表优先。远端确认绑定事实版次、访问代次和资源键，选源代次或删除水位变化后须重新确认）, `executors/connectors/`, `kernel/src/external-source-guard.ts`, `modules/capture/views/{external-selection,external-source}.ts`（设置页共用选源，外发前核对授权连续性），`modules/capture/`，`runtime/host/core/{intake,intake-http,intake-link,capture-receipt,intake-voice,intake-voice-source}.ts`（摄入请求、语音口述、回执与错误映射），`modules/capture/views/{public-link,capture-receipt}.ts`（外发前后核对链接目标与交入回执） | AES-256-GCM 凭证库（`connector:<id>` vault 为唯一权威：Exa 密钥三态——缺失=未设置→env/`connector:exa` 回退，空串=显式清空，非空=已设置；MinerU 只读 `apiKey` 字段并以 `MANGEKYO_MINERU_TOKEN` 回退，服务地址只认 `MANGEKYO_MINERU_BASE_URL`，connector schema 不再重复配置）、IPv4/IPv6 SSRF 守卫 `BoundedHttp`（`boundedFetch` 覆盖响应头期限；非流式响应体经 `withBoundedFetch` + `readBoundedBytes`/`readBoundedText` 覆盖完整消费期限与字节上限）、唯一 `McpTransport`、自动挂载已启用 MCP、内核撤权零泄漏 `ExternalSourceGuard`、统一 `capture.source` 摄入管线、`enableIntakeLearningCommand` 同事务升级并幂等排识别、离线队列按记录用途重放 | 禁止在 `kernel/modules/runtime` 写死外部厂商名（如 `notion` 须为 0）；禁止各页造私有下载器或手工 MCP 勾选器；禁止前端假改用途或把 `ephemeral_24h` 落入持久离线队列 |
| **5. 认知大脑与记忆引擎** | `executors/python-deriver/cognition_v6.py` | `cognition@6.1` EKF v7、FIRe、FSRS、三态，低置信猜对不抬升均值 | 禁止 TS 复算或硬编码间隔 |
| 掌握与镜像 | `modules/learner/views/{mastery,mastery-mirror}.ts` | 保持率界线 0.60，静默成长镜与按季原件对照共用文本净化 | 禁止未验证结论直写画像 |
| 遗忘与复现 | `modules/activity/views/{concept-evidence,mastery-rebuttals}.ts`、`modules/learner/views/textbook-mastery.ts` | 已授权独立作答、认知反驳与传递陈旧度闭环，稳固须连续跨日异题复核且近期错误未反复 | 历史缺口不得提高新颖度，禁止单次失误弹窗追问 |
| 复现节律 | `modules/learner/views/recovery-rhythm.ts` | 从授权证据投影复现节律 | |
| FIRe | `modules/plan/views/{fire-credit,fire-compression,knowledge-graph-motif}.ts` | 断档母题与记忆回执共用先修边，仅投影隐式信用。考日只读，见 ADR-0038 | |
| 相似度 | `kernel/src/bus.ts` | 统一用 `cosineSimilarity`，业务层保留模型匹配、缺测和分值范围语义 | |
| 记录流 | `modules/learner/views/{record-flow,record-flow-mastery,record-flow-mistakes,retention,authoring-basis,question-selection}.ts`、`runtime/host/core/record-flow.ts` | 一次投影裁剪同伴视角、索引题目与题族首次接触、还原旧暂缓概念。旧认知引用逐题核对已授权的独立已评分作答 | |
| 局部重做 | `modules/activity/views/workbook-values.ts`、`surfaces/web/src/workbook-submission.ts` | 卷版与选题一同冻结 | 无范围按整卷解释 |
| 整卷配速 | `modules/activity/views/exam-pacing-slice.ts` | 先排除局部重做再截取可比记录 | 正式判分仍按完整发放 |
| 交卷证据 | `runtime/host/knowledge/workbook-diagnosis-source.ts`、`runtime/host/classroom-workbook/workbook-diagnosis.ts`、`runtime/host/companion/metacognitive-evidence.ts`、`modules/activity/views/{workbook,concept-evidence}.ts` | 核验提交版本和来源，区分本人作答、提交时反馈、有效批改。题目诊断与教学决策复用同一独立性判定，后者限当前单题和一致的近期概念结果 | 只授权原答不带参考答案，不推断独立性。近期独立答对不证明迁移 |
| 巡检证据 | `runtime/host/research/{research-maintenance,research-shared}.ts`、`modules/plan/views/maintenance-policy.ts`、`executors/teaching/skills/maintenance-skill.ts` | MAN-567 按授权、题位和答卷版本核验观测。无有效认知槽时复用同次读取的独立证据，保留来源供出题和写前复验 | 自动巡检逐项核对原件、交入凭据、采集来源及教材页的教研用途。暂缓、撤权或远端不可用时退出，证据不全保留未知 |
| 教学授权级联 | `runtime/host/knowledge/teaching-cascade.ts` | 同锁复核题版和口诀，递归验题源，重绑纯扩权依据并补授概念与边。启动逐项回填 | 禁止穿透暂缓或私有来源，撤权只改目标 |
| 题库概念关联 | `modules/content/views/knowledge-edge.ts`、`kernel/src/commands/fact-collection.ts`、`runtime/host/core/record-flow.ts`、`runtime/host/companion/workspace-access.ts`、`runtime/host/knowledge/{iqdb-read,iqdb,learner-context,organizer-relations,source-read}.ts` | 题库列表、工作区摘要和详情、命题与出卷候选按请求用途核验考查边、两端、来源及暂缓状态。仅题目端可凭连续的纯授权修订证明沿用原关联。待审关系先验工作区，再由本人按匹配的题目端点和固定题面锚点复核教学用途与题源 | 评分合同提示不能替代考查边。保留原始见证和独立出卷资格校验 |
| 授权知识图谱 | `kernel/src/commands/{fact-queries,reads}.ts`、`modules/content/views/knowledge-graph-overview.ts`、`runtime/host/knowledge/graph-mastery-read.ts` | `activeFactBatches` 在同一快照按用途和 ID 游标遍历，先建规范节点，再核验关系与全部依据。按用途预载当前行，固定版仅命中相同修订，收件人和外部来源仍逐次核验。演化视图复用同请求筛出的原卷题位，按教学用途重验。原卷题位、对照标题与边依据均核验材料当前可读性和暂缓状态 | 图谱、今天、记忆总览和节点自测不按展示范围裁剪授权图。已采纳关系的展示资格与 FIRe 核验证据分开。仅本人存储图的题目端、历史题位与节点重放沿用题库的连续纯授权修订核验，原始证明仍按原见证匹配。记忆脉络只装配已核验关系，暂缓概念独立提供无证据恢复行 |
| 交入概念对齐 | `runtime/host/core/{intake-concepts,capture-receipt}.ts` | 按用途与学科匹配名称和别名 | 隐藏或跨科同名时独立建档，保留原索引 |
| 概念合并审批 | `runtime/host/core/decisions.ts` | 园艺和通用审批共用原创确认，核对双方身份与修订 | 命令重验学科、用途与暂缓状态 |
| 合并后旧卷见证 | `modules/content/views/intake-question-bank.ts` | 题源和作答共用同代次相邻修订校验 | 只延续单独新增的合并指针，整条链逐跳重验 |
| 合并来源核验 | `modules/content/commands/knowledge-entity/writes.ts` | 核对全部原件用途和学科标签 | 原件失效、暂缓或学科冲突时拒绝合并 |
| ↳ 课堂概念 | `runtime/host/knowledge/classroom-concepts.ts` | 从授权图谱继承章节概念，开课和取证时复核概念及其依据 | 仅存储或暂缓的依据不参与绑定 |
| 知识关系待审 | `modules/content/views/{knowledge-edge,knowledge-graph-overview}.ts`、`runtime/host/knowledge/{memory-holds,source-read,organizer-relations,graph-mastery-read,recent-fragments}.ts`、`runtime/host/research/transparency.ts` | 预览、采纳事务和图谱待审摘要各按当前快照复核用途、修订、授权代次与撤回状态。用 `listMemoryHolds` 读取暂缓集合，`hasHeldKnowledgeSource` 核对两端及全部附加来源 | 暂缓不得靠来源版本推断，不改变本人原始资料的读取权限 |
| 图谱演进与活槽刷新（MAN-633 Wave B-3） | `modules/content/views/{knowledge-edge,graph-evolution,workspace-slice,knowledge-graph-overview,question-state}.ts`、`modules/content/commands/{evolve-graph,withdraw-knowledge-edge}.ts`、`modules/content/slots/{concept-living,textbook-living}.ts`、`executors/teaching/{graph-tools,workspace-tools,companion-tools}.ts`、`runtime/host/knowledge/{organizer-relations,source-read}.ts`、`runtime/host/companion/{graph-evolution,workspace-agent,teach}.ts`、`runtime/host/core/decisions.ts` | `save_edge` 支持块级 `explains` 锚点、合法跨科 `motifBridge`（`shares_motif`）与 `withdraw` 撤回（保留历史修订）；`evolve_graph`（合拆/改边/撤边）与 `refresh_living_slots` 经 `find_tools` 按需发现，结构变更恒走黄灯 L2 待审且采纳前逐项复验端点 `held`/`rev`/`accessEpoch`/`purpose`/`refusal`；`refresh_living_slots` 仅刷新可重算槽位并尊重 `carePause`/`memoryHold`/`curiosity`/`turn_only`，零触碰原答、本人编辑与 `sticky` 事实，有界读取传播 `truncated` | 禁止静默改图/撤边或绕过 L2 写 `motifBridge`/覆写已有边；禁止 `refresh_living_slots` 写入 `facts`/`fact_revs` 或泄漏暂缓/受限来源；禁止无界全库扫描 |
| AI 活动待审 | `kernel/src/commands/fact-queries.ts`、`modules/content/views/{question-state,knowledge-graph-overview}.ts`、`runtime/host/research/{ai-activity,transparency}.ts`、`runtime/host/knowledge/{routes,question-meta-review,organizer-relations}.ts`、`runtime/host/core/decisions.ts`、`surfaces/web/src/shell/AiActivityDrawer.tsx` | 按创建时钟与提议号翻页。题目补充与写命令共用合并预览，知识关联先取图谱可见项，再用审批预览重开端点与所有来源。教材与图谱通过 `handleUnifiedProposalDecision` 核对内核提议。旧入口另验提议类型、教材页及显式选块，决策后重读 | 不传解答、判据、提示正文或提议载荷，不以 HTTP 成功代替生效回执 |
| 题卡结构 | `modules/capture/views/vision-paper-ocr.ts` | 选项保留标签与正文，题图绑定原件坐标 | 手改正文留在原件，题卡仅存版本锚点 |
| 题库曝光 | `modules/activity/commands/workbook-presentation.ts` | 试卷和课堂按真实送达的题位去重 | 备课、许可、预留不计数 |
| ↳ 曝光读取 | `runtime/host/knowledge/iqdb-read.ts` | 复核教学授权、修订和暂缓后按题统计并防重 | |
| 拍卷所选微卷 | `modules/capture/views/intake-question-cards.ts`、`modules/content/views/intake-question-bank.ts`、`runtime/host/core/intake.ts`、`runtime/host/classroom-workbook/{intake-questions,routes}.ts`、`modules/activity/views/{captured-paper-grade,workbook-bank,concept-evidence}.ts`、`surfaces/web/src/workbook-v2/FocusedQuestionCard.tsx` | 发卷事务按原件、题卡、小题和入库版本核验题源，复用题库考查边并冻结依据。错答和订正按当前用途复核。单选、多选按明确题型和可区分的选项展示 | 未核验题保留练习，不从 OCR 标签认领概念。选项不提供判分依据，原答与批注不能代替确认答案，旧卷不追补 |
| 保持预测 | `modules/activity/views/learner-radar-support.ts`、`runtime/host/knowledge/learner-radar.ts` | 装配预测与对账依据，外发前逐项复验 | |
| 干预回放 | `modules/learner/views/{intervention-lift,retention-replay}.ts` | 干预窗口与独立回放样本选择 | |
| 检索存储 | `kernel/src/{commands/fact-queries,retrieval-store,work/work-queries}.ts` | `listFactIds` 的 JSON 字段可按单值或值集匹配当前或历史修订，`countStorageOnlyFacts` 仅返回排除暂停带入的记录后的份数，不返回标识或正文 | 禁止内核外裸 SQL 或模块回调袋 |
| 记忆链接 | `kernel/src/retrieval-store.ts` | `queryLinkEmbeddingCandidates` 在截取候选前检查目标与双方来源 | 暂缓项不返回正文或分数，不占候选名额 |
| 后台去重 | `kernel/src/projections/admission.ts` | 标题与策略复算复用学习者范围内的本地准入回执 | 只保留期限和状态，外部调用在锁外 |
| 目录与邻接检索 | `kernel/src/projections/{frontier,frontier-scopes,directory}.ts` | 题库、教材货架、概念先导、易混子图、规划/背诵/活矿/记录/回溯/近错子图、锚点边、目录头与 JSON 字段过滤分页早停、交互核验与覆盖点查按 Kagami 投影取证，未覆盖时安全回退原账本 | 同快照复核用途、暂缓与来源，禁止跨请求缓存 |
| 召回 | `executors/memory-engine/` | 今天计划、伴学与 dialectic 统一走 `facade.ts` 的 `recallStudy`，单预算、单嵌入配置、`degraded[]` 回执 | |
| 检索 | `executors/memory-engine/{retrieve,ranking,link-before-create}.ts` | PG18 过滤 HNSW、15 步认知 PPR、时效复核。memory-engine@2 以独立偏好对校准重排，链接逐对核验主体、命题、作用域、条件与极性 | 向量相似度只筛候选。无同义确认时保留独立记忆 |
| 工作区搜索 | `runtime/host/knowledge/workspace-read.ts`、`modules/activity/views/workspace-search.ts` | 仅融合预算内同模型、正余弦和直接事实见证匹配的向量命中 | |
| 口诀召回 | `kernel/src/retrieval-store.ts` | 按已授权作答或概念查口诀，宿主复核版本与当前作用域 | 不扩大存储用途 |
| C5 契约 | `packages/contracts/learner-context.ts` | `ContextBlockId`、`CONTEXT_BLOCK_CATALOG`、`SURFACE_BLOCK_MASKS` 统一定义块号、目录与表面掩码 | |
| C5 窗口 | `modules/companion/views/learner-context-assembler.ts` | B0–B9 掩码、窗口、水位与回退策略 | `STATIC_BLOCKS` 仅映射 B1/B2/B3/B5/B8 |
| Token 估算 | `packages/contracts/index.ts`（`estimateTokenCount` / `estimateTokenTenths`） | 全仓统一字符比例口径（非 ASCII 码点 15 十分位、ASCII 4 十分位），预算、截断、人格与首轮 JIT 共用 | 禁止在调用方重复实现字符比例公式 |
| 同伴复习 | `runtime/host/knowledge/companion-inventory.ts` | B3 复习索引上限 150 tokens，与分科检索、历史回顾共用逐题概念和题源授权复验。近 45 天仅保存的含错作答只报总份数，不入见证 | |
| 场景预览 | `surfaces/web/src/memory-overview/KeypointsPreviewCard.tsx` | 按当前场景入选条目的事实和版本关联记忆，只展示核实后的预览正文及省略原因 | 禁止用全局偏好、共同证据或同名内容推断本次入选 |
| 上下文装配 | `runtime/host/knowledge/{learner-context,current-learning-object,workspace-read}.ts`、`executors/teaching/first-turn-jit.ts` | `LearnerContextAssembler` 统一 C5、首轮 JIT 与记忆召回，复验用途、证据与暂停状态。选定笔记复用 `open_learning` 的同版读取，在 bridge 和整帧预算内按实际投递片段标明读取范围；候选、实际读取、已送模型和输出引用分开记录，`local:agent-context` 回执复核召回版本与暂缓 | 禁止各表面私拼上下文，标题锚点不能证明已读正文，引用不等同于学习者采纳 |
| 教学选证 | `runtime/host/knowledge/{context-focus,context-playbooks,studio-retrieval}.ts`、`executors/memory-engine/{ranking,retrieve}.ts` | 按当前对象、提问和获准的概念关系选证，专属教法须命中触发概念，关系依据随同入包；无关近因不补齐窗口 | 不用无关近因补齐窗口，不再另拼自动记忆包 |
| 同页原话 | `runtime/host/knowledge/{discussion-history,companion-recall,companion-turn-reads,context-regions,recall-preview}.ts` | 同伴通过 `read_context` 的 `history` 读取已授权的学习者提问。只限当前对象的同版本和同一组依赖，按真实完成时序检查，原文回看重验同一依据 | 旧会话原话不进入自动装配；未授权、暂停、仅本轮、来源已变、忘却和非学习对话不因命中学科词而入选 |
| 跟读自评回看 | `runtime/host/knowledge/shadow-observations.ts`、`runtime/host/companion/learning-tools.ts`、`executors/teaching/learning-tools.ts` | 同伴按需用 `read_context` 的 `shadow` 视点读取最近一次获准的练习原句和当时自评，可按原句片段精确定位；重验作品、教学来源、用途、暂缓与关怀暂停 | 禁止由提问含某个词自动装配自评，禁止发送随记或据自评推断发音和掌握 |
| 学情与干预 | `runtime/host/knowledge/context-cognition.ts`、`kernel/src/derivations/revalidate.ts`、`modules/learner/views/{retention,record-flow-mastery}.ts`、`runtime/host/companion/metacognitive-evidence.ts` | 限量补查目标作用域的当前推导，复验清单和逐条授权。首轮和按需读取按相同条件区分独立、受助、原题和迁移，三态信念与反证约束技能选择 | 受助记录、先验或原题答对均不能证明独立迁移 |
| 教学投递与引用 | `runtime/host/companion/{teach,learning-tools}.ts`、`runtime/host/knowledge/{teaching-memory-basis,recall-preview}.ts`、`executors/teaching/{turn-witness,recall-evidence,submission-attribution,companion-review,companion-tools}.ts`、`executors/teaching/skills/companion-skill.ts`、`executors/memory-engine/utilization.ts`、`surfaces/web/src/shell/{inline-citations.ts,AgentThinkingSteps.tsx,ReferenceWorkslot.tsx}` | 分开记录上下文候选、实际请求与有效引文，恢复时沿用原回合见证，引用预览重新验权；仅比对实际发出的可唯一归因原文，缺引文可核对一次，候选初稿不送往进度与增量流；以实际被接收请求和最终可见逐字引文判定利用 | 不以标题、词语重合或共同证据名义记作引用，不将引用计作学习成效 |
| ↳ 投递记账 | `runtime/host/knowledge/memory-utilization.ts` | 发布时复核授权与来源 | 排除暂缓项 |
| ↳ 练习关联 | `runtime/host/classroom-workbook/practice-feedback.ts` | 匹配后续独立作答 | 受助不计 |
| ↳ 学习记录检索 | `kernel/src/retrieval-learning.ts` | 扩权后沿当前访问依赖、题块和原件材料配对唤醒候选 | 逐条复核修订、用途、撤回与擦除 |
| ↳ 利用统计 | `kernel/src/retrieval-feedback.ts` | 按引用汇总并复核依据 | 撤权即清理 |
| 暂停记忆 | `runtime/host/knowledge/memory-holds.ts` | 行内引文经 `/api/bus/resolve` 复核，ReferenceWorkslot 与概念卡共用 `memoryHold`，推荐与上下文尊重暂缓 | 暂停条目零泄漏 |
| 记忆区域 | `runtime/host/knowledge/context-regions.ts` | 按意图和问题投影授权区域，续页绑定问题、区域、可读版本与已投递内容。预算裁剪后仅标记完整装包的偏好 | 原始作答不占候选窗口 |
| 记忆分页 | `modules/companion/views/{memory-claims,understanding,recall-packet}.ts` | 替代关系、理解版本与分页 | 按相同见证与原文排除已入请求的完整偏好和当轮提问 |
| 管理凭据 | `runtime/host/research/memory-overview.ts`、`runtime/host/companion/memory-management.ts` | 概览与撤回共用记忆出生命令清单，含本人呈递拒绝 | 仅撤回仍有效的目标记忆，不改变布局和业务事实 |
| 同轮追问见证 | `runtime/host/knowledge/claim-evidence.ts`、`modules/companion/views/claim-witness.ts` | MAN-665 按已授权回合、已完成的 turn:steer 步骤与消息序号核验逐字引文。提交与召回共用效果账本 | 队列、流和仅本轮消息不可作证 |
| M1 一等错因（MAN-303 / MAN-644） | `modules/learner/{facts/misconception,facts/misconception-pattern,commands/append-misconception,commands/align-misconception-pattern-purpose,commands/define-misconception-pattern,commands/merge-misconception-pattern,commands/withdraw-misconception-pattern,slots/misconception-state,derivers/misconception-state,views/misconception,views/misconception-pattern,views/misconception-state}.ts`、`modules/content/views/{knowledge-edge,question-authoring}.ts`、`modules/content/views/misconception-source.ts`、`runtime/host/knowledge/{misconceptions,misconception-patterns}.ts`、`runtime/host/core/misconception-state.ts` | 在来源事务内按实质证据、概念和题位追加见证并记录稳定错因模式身份；纯授权变更不重写指针，只校准模式用途，重复同源见证零新增。整卷讨论不生成逐题指针，明确绑定作答版次和题位的追问仅作上下文。错因模式可同概念语义合并（沿 `mergedIntoId` 重定向、保留历史来源与防环）或撤回；可重算状态由唯一槽位 `learner.misconceptionState` 记录支持、反证、上下文、竞争与证据水位，并在事实/暂缓/竞争变化时同事务复验。教材块与变式题可经 `addresses_pitfall` 边指向错因并反查原题位、作答、批改与概念；端点核对概念归属、全部来源、用途与合并链，建边不授予来源用途。读取按当前用途复核作答、原卷、题源与完整授权链，旧指针暂缓覆盖同一题位与概念的副本。重开有效批改与竞争模型槽位后按概念和错误模式归并。出题、教材锚点、口袋卡和同伴共用投影 | 禁止新增旧结晶或错因断言，禁止各端自行推算概率、合并错因或重建检查语；禁止混淆模式身份与可重算状态或另写第二份状态，禁止靠文案猜模式身份 |
| M1 错因竞争（MAN-673） | `modules/learner/derivers/model-competition/scoring.ts` | 按题目历史和负荷更新似然比 | 部分得分降权，重做与受助通过不消解 |
| ↳ 题位准入 | `runtime/host/research/faculty-signals.ts` | 按题位复核终评与独立作答 | 待批不建错因，暂缓附件不得参与 |
| 来源复核 | `runtime/host/knowledge/{claim-evidence,assertion-evidence}.ts` | 核对更正前驱、原话、作答及其授权。首轮和 C5 通过 M1 逐条复验来源 | |
| 伴学 | `runtime/host/companion/teach.ts`、`runtime/host/knowledge/teaching-memory-basis.ts` | 发送与发布前复验见证、期限和暂停状态 | B6/B7 软化时间，隔离私人情绪和短期状态 |
| 认知反驳 | `modules/learner/{views/model-competition,views/cognitive-rebuttal-values,facts/cognitive-rebuttal}.ts` | 被动竞争心智模型 | |
| 反驳声明 | `modules/learner/commands/declare-cognitive-rebuttal.ts` | `learner/model-competition@1` | |
| 季节蜕皮 | `modules/learner/views/season-molt.ts` | 双层心智胶囊纯领域原语，宿主未挂载 | |
| 命题依据 | `modules/learner/views/authoring-basis.ts` | `loadAuthoringBasis` 强制 `heldFactIds`，依序用显式锚点、组装见证、中文组合主题、练习兜底 | |
| 认知执行 | `runtime/host/knowledge/mastery-evaluator.ts` | 权限复验与认知执行 | |
| 0-Token ML 感知与简报（MAN-680） | `executors/python-deriver/{ml_sensorium.py,ml-sensorium-schema.ts}`、`executors/memory-engine/vector-geometry.ts`、`runtime/host/research/ml-briefing.ts` | 纯 Python stdlib S1 变点/假熟练（BOCPD/EWMA-CUSUM）、S2 残差共错聚类（PMI/轻量 NMF）、S3 向量孤岛引力/跨源张力/近重复归并候选；Kagami 有界读取与 `background-research` 隐私屏障，绑定 `auth_changed_tick` 同步撤权失效 | 禁止非 stdlib 依赖、模块级可变缓存或旁路全扫；`storage`-only、`memoryHold`、撤权、擦除、`curiosity` 与 `turn_only` 零泄漏；禁止直写三态信念或越权发通知 |
| 词汇 | `modules/learner/views/memorize-read.ts`、`runtime/host/classroom-workbook/memorize.ts` | 词汇依据、排程投影与引擎调度 | |
| **6. 统一 GenUI 呈现桥** | `modules/content/views/{asset-contract,asset-display,textbook-view,textbook-elastic,textbook-authoring}.ts`（教材演示块、编书落块、摘要与书架），`executors/teaching/skills/textbook-author-skill.ts`、`executors/teaching/skills-md/textbook-author-skill/SKILL.md`、`runtime/host/research/{faculty-artifacts,research-maintenance,research-shared}.ts`（MAN-282、MAN-305 整章与共创复用 mkx 校验与内核防剧透检查，互动节缺少有效 mkx 时按具名诊断修复，直接清洗仅保留安全摘要或丢弃该节），`modules/capture/views/classroom-pdf-content.ts`、`runtime/host/knowledge/source-read.ts`（讲义 PDF 与引文降级），`modules/activity/views/classroom-handout.ts`、`runtime/host/{classroom-workbook/classroom,knowledge/classroom-prep}.ts`（讲义复用教材 mkx 校验，沉淀保留源码，保留历史 V2 交互状态），`executors/teaching/{workspace-tools,skills/classroom-skill}.ts`（教材与讲义工具），`executors/teaching/skills/companion-skill.ts`、`executors/teaching/companion-tools.ts`、`executors/teaching/skills-md/companion/SKILL.md`（同伴图解开关与提示词），`executors/teaching/mount-guard.ts`、`runtime/host/companion/{workspace-agent,learning-tools}.ts`、`runtime/host/classroom-workbook/presentation-store.ts`（挂载与失败预算），`runtime/host/companion/sessions.ts`、`modules/activity/views/workspace.ts`、`runtime/host/research/study-folio.ts`、`surfaces/web/src/shell/DeskLens.tsx`（会话标题、搜索与导出降级），`surfaces/web/src/presentation/math-options.ts`（正文与图解的受限 KaTeX 选项），`surfaces/web/src/presentation/mkx/{Inline,MkxBlock,MkxLayout,MkxStage,MkxDrag,MkxSimFrame,MkxCapture,MkxDrawLayer,axes,clock}.tsx`、`surfaces/web/src/presentation/mkx/transition.ts`（GenUI 4.5 只读 Clock（演示与即时追问可用，冻结题卷禁用）、Stage/Preset 数值插值、跨图元 muted/highlight、数学坐标映射、有界 Repeat、原生布局、行内 Sym/SymVal 与正文、公式、SVG、拖拽和隔离仿真共享 pageDocState），`surfaces/web/src/presentation/canvas-theme.ts`（Sim 主题与 nonce），`surfaces/web/src/presentation/mkx/{bindings,capture,drawing,stage-layout}.ts`、`surfaces/web/src/iqdb.tsx`、`surfaces/web/src/workbook-v2/{mkx-question,sitting-draft}.ts`、`surfaces/web/src/workbook-v2/FocusedQuestionCard.tsx`（MAN-264 公开题面按槽位与路径受控作答，精简模式保留原生输入，交卷后只读，仿真仅按需记录白名单快照），`modules/content/views/state-predicate.ts`、`modules/activity/views/{question-assessment,workbook-grading-rules,workbook,concept-evidence,workbook-evidence-reader}.ts`、`runtime/host/classroom-workbook/{workbook-assessment,workbook-appeal}.ts`（MAN-265 仿真复算、升格复核及形成性证据过滤），`executors/teaching/skills/{question-author-skill,question-verifier-skill,question-assessment-contract}.ts`、`executors/teaching/skills-md/{question-author-skill,question-verifier-skill}/SKILL.md`、`runtime/host/server.ts`、`runtime/host/knowledge/{iqdb,authoring}.ts`（组合题灰度出题、独立验题与入库校验），`surfaces/web/src/presentation/mkx/mkx.css`, `modules/activity/commands/record-calc-artifact.ts`, `packages/contracts/presentation.ts`, `packages/presentation-runtime/math-expr.ts`, `packages/presentation-runtime/mkx/{parser,inline,svg-path,validator,assessment,fallback,sim,sim-shell,index}.ts`（MAN-376 页面与追问回执共用 `projectMkxFormula`，回执只保留可核实的静态公式正文）、`modules/content/views/{mkx-block,question-authoring,question-structure,question-verification,assessment}.ts`、`modules/capture/views/paper-pdf-content.ts`（MAN-263 题面与轻量追问共用捕获校验，题目入库和发卷按公开块合并核验，摘要与打印只取 fallback）, `packages/presentation-runtime/`（`validator.ts`, `normalize.ts`, `reactive.ts`, `inline-citations.ts`, `pedagogy-linter.ts`）, `surfaces/shared/presentation/`（`compiler.ts`, `page-doc-state.ts`, `plot-helpers.ts`）, `surfaces/web/src/presentation/`（`<ArtifactView />`, `page-doc-state.ts`）, `surfaces/web/src/math-text.tsx`, `surfaces/web/src/shell/CompanionThreadParts.tsx`（`InterleavedTurnBody`）, `runtime/host/core/http-kit.ts`（`/sandbox/micro-canvas`） | MAN-371 记录与笔记不按关键词生成示例图解。概念资产首屏通过来源校验后，以通用 ArtifactView 展示材料自带的独立交互。MAN-365 数学轴的可见刻度和单位共用 SVG 与 Stage 防撞布局的文字几何。同块同变量的 Drag 与 Slider 共享可写范围交集，空交集禁用关联控件。Slider 沿用原步长和起点，仅读数舍入，范围内拖动保留连续值。MAN-265 `MANGEKYO_QUESTION_MKX=1` 启用组合题出题，默认关闭，保留显式文字题与存量题。`Sim` 绑定结构化槽位，`captureKeys={[]}` 只记录输入，`inputs-only` 用 `inputBounds` 检查输入并以数学表达式复算。连续终态须通过字段、边界和守恒量验证。未命中升格，`formative-only` 保留卷面成绩并排除于掌握度证据。MAN-258 `mangekyo:sim` 复用同一 opaque-origin 沙箱，闭合并校验后才执行 Canvas2D 三回调，按 nonce 和 bind 同步原始值，连续 10 帧超过 50ms 自动暂停。MAN-260 冻结 `MkxDocument`（`protocol: "mkx"`、`version: 1`）及节点、元信息和校验契约。同伴概念图解默认直出 mkx，每轮至多两块，显式开关优先于环境变量，`MANGEKYO_COMPANION_MKX=0` 回退纯文。教材与讲义新图解共用 mkx，精简、朗读与导出取 `stripMkxToFallback` 摘要。正式断句、逐笔绘图与验算等受控场景保留 V1 `mount_artifact` 和每轮两次失败上限。历史 V2 只读，正文移除旧锚点，已保存卡片按顺序附在回合末尾。NativeKit 读取声明式节点与快照，`micro_canvas` 只通过 React 展示标签和纯文本摘要。沙箱仅供 `Sim`。 | 禁止各页面自造互动组件或图表协议；禁止硬编码学科模板骨架或开发者特调路由提示词；禁止堆砌 >3 个无意义滑块表单墙或给普通陈述性段落滥加 `data-sym` 装饰；禁止将视图态 `pageDocState` 写入 PG 领域事实；禁止绕过 `ArtifactView` 直接 `dangerouslySetInnerHTML` 或向前端泄露答案 |
| ↳ 同伴正文图解 | `packages/presentation-runtime/mkx/{parser,validator,fallback}.ts`、`executors/teaching/skills/companion-skill.ts` | 装饰色从解析器提供的属性位置修正，整块重新编译。首轮独立图解的受支持属性错误最多触发一次无工具修正，只换图解内容，仍不合格则转成文字 | 停问、执行过工具和受评作答不触发该模型修正。作品挂载与正文图解保持各自的协议 |
| ↳ 课堂图解实测 | `packages/presentation-runtime/mkx/{values,measurements}.ts`、`surfaces/web/src/presentation/mkx/{MkxBlock,MkxLayout}.tsx`、`executors/teaching/skills/lesson-reading.ts` | 网页与课堂共用变量求值、步长和读数精度。模型按教学需求通过 read_lesson 选择一个可用滑块的至多四个刻度，重新核实版本和授权，其他独立控件固定在初值 | 仅限可复现的数字演示。模拟器、时钟、隐藏分支或越界刻度均不能生成测量凭据。不会写入页面、冒充学生操作或作为独立掌握证据 |
| ↳ 质检 | `packages/presentation-runtime/pedagogy-linter.ts`、`runtime/host/research/faculty-artifacts.ts` | ArtifactPedagogyLinter | 零模型调用 |
| **7. 全站总线、UI 原语与动效** | `surfaces/web/src/ui/event-bus.ts` | 5 大主表面（今天/课堂/同伴/材料/我）与随处交入（移动端右下拇指弧线 FAB） | 禁止各页私造第二套同伴抽屉、采集弹窗、抽屉壳、第二出处侧栏 |
| ↳ 引文签名 | `runtime/host/core/settings.ts` | 单机首次生成 256 位随机密钥，本地 vault 加密保存，重启复用。不可写时告警并用临时密钥 | 禁止公开常量回退 |
| ↳ 引文密钥配置 | `runtime/host/server.ts` | 启动时初始化签名器，多实例或轮换可显式配置 `MANGEKYO_CITATION_SECRET`，优先于本地密钥 | 禁止回显密钥 |
| ↳ 总线 | `runtime/host/knowledge/{bus-assets,bus-surface,bus-passage-ref}.ts` | 六模块资产注册、用途复核、签名引文 | 禁止阅读、补读、对读写入掌握度 |
| ↳ 阅读辅助 | `runtime/host/knowledge/{bus-reading-aids,bus-annotations,textbook-dog-ears}.ts` | 批注、书页折角、四色荧光笔 | 禁止做题页放常驻「标句」按钮 |
| ↳ 原文追问 | `runtime/host/knowledge/source-interrogation.ts`、`runtime/host/core/reading.ts` | 选段、版本与用途复验 | |
| ↳ 逐字校验 | `modules/content/views/source-interrogation-view.ts` | 原文只读投影 | |
| ↳ 追问范围 | `executors/teaching/skills/companion-skill.ts` | 默认只发问题和选段 | 题名与授权背景须显式选择 |
| ↳ 来源核对 | `runtime/host/knowledge/source-read.ts`、`runtime/host/core/learning-materials.ts`、`runtime/host/knowledge/organizer-planning.ts` | 按固定修订或当前修订核对来源及见证。今天与背诵共用可推荐概念标题，首切只匹配核验后的概念。选词、标词与卡词回看沿试卷、题源、工作区条目和资产逐层核对材料。配对交入须完成转为学习使用且原件与文档均获准教学。非材料依据沿用教材逐版扩权校验，冻结题库和共享材料仍须通过原有见证检查 | 禁止从仍为仅保存、凭据失效、暂缓或仅剩擦除墓碑的材料回退到原件摘要、关联题干或标题 |
| ↳ 原文阅读 | `surfaces/web/src/workbook-v2/reading-passage.ts` | `/api/bus/{query,resolve,reading-aids}` | |
| ↳ 阅读位置 | `runtime/host/knowledge/reading-position.ts`、`modules/content/views/reading-position.ts` | 阅读位置 | |
| ↳ 防剧透 | `kernel/src/spoiler-policy.ts`、`modules/activity/views/bus-preview.ts` | 受保护资产、递归字段与私有块裁剪。题面与引文仅取公开块，递归过滤答案 | |
| ↳ 先修阅读 | `modules/activity/views/concept-evidence.ts` | 按概念选取可核对的最近独立作答。诊断与弱项投影共用题目版本匹配、概念预测信号 | |
| ↳ 教材 | `runtime/host/knowledge/textbook.ts` | 编书最多绑定 12 个知识点，微检验按可开练的候选题版嵌入引用，共创图解沿用插入与撤销命令 | 禁止在活教材 UI 暴露 Z0–Z3、rev、块数等工程代号 |
| ↳ 课堂与打印 | `surfaces/web/src/{ClassroomHandoutPane,classroom-print}.tsx` | 课堂与教材各自共享页级符号状态，目录、伴读和打印用摘要，L2 按需展开逐行源码差异 | |
| ↳ 活教材 2.0 | `surfaces/web/src/textbook/{TextbookWorkspace,ProposalReview,DiagramDiff,ExamMinefieldPanel}.tsx` | 出版级单栏阅读，零内部代号 | |
| ↳ 教材阅读 | `surfaces/web/src/textbook/{outline,textbook-speech}.ts` | 四档书本阅读模式（考前速览、脉络骨架、顺手精读、全部展开），渐进不剧透分步例题，随读微检验 | |
| ↳ 精装学科书架 | `surfaces/web/src/textbook/{ElasticTextbookWidgets,ReadingOrbitRail,StudioTextbooks,blocks}.tsx` | 原生 GenUI 4.0 图解与历史互动实验共存 | |
| ↳ 教材交互 | `surfaces/web/src/workbook-v2/DignityPivotBar.tsx` | 尊严安全阀与 10 秒手滑/概念偏差微探针 | |
| ↳ 章节/段落 | `runtime/host/knowledge/textbook.ts` | 段内悬停 AI 共创 `POST /api/textbooks/:ulid/assist` | |
| ↳ 知识图谱 | `runtime/host/knowledge/textbook.ts` | 章节/段落双向绑定 `POST/DELETE /api/textbooks/:ulid/concepts` | |
| ↳ 桌面透镜 | `surfaces/web/src/shell/DeskLens.tsx` | 60/40 统一桌面透镜 `UnifiedDeskLens`，iPad ≥880px 原生侧停、同伴/参考材料/双轨溯源三槽位常驻不卸载与防剧透隔离边框 | |
| ↳ 草稿层 | `surfaces/web/src/shell/{PenScratchLayer,CommandPalette,ReferenceWorkslot}.tsx` | Apple Pencil `pointerType==='pen'` 草稿层 | |
| ↳ 工作区 | `runtime/host/core/activity-requests.ts` | 工作区请求与游标 | |
| ↳ 交入与选取 | `surfaces/web/src/ui/{UnifiedCaptureSheet,CaptureReceipt,StudyObjectPicker}.tsx` | 统一交入与学习项选取 | 禁止私有学习项 `<select>`、三层嵌套 Tab |
| ↳ 对话与状态 | `surfaces/web/src/ui/{DialogHost,DurableJobProgressBar,StateBlock}.tsx` | 单层出栈 | 禁止轮询 hook、漏 `isImeComposing` 或 `Esc` 连关多层 |
| ↳ 深度工作 | `surfaces/web/src/ui/{DeepWorkKit,ErrorBoundary,UndoToast}.tsx` | 错误边界与撤销 | 禁止私造正则贴牌的伪跨学科工作台壳 |
| ↳ 材料概念中心 | `surfaces/web/src/knowledge-graph/{KnowledgeGraphView,ConceptEvolutionCard}.tsx` | 列表与图谱共用授权资源明细，按来源身份合并概念直接依据与知识边上的原件和笔记 | |
| ↳ 概念演进 | `runtime/host/knowledge/concept-evolution.ts` | 三份来源或跨月后按学习授权投影一句理解、至多三条演进与口径对照、可展开的历史证据 | |
| ↳ 概念依据 | `modules/content/views/{concept-evolution-compression,source-reconciler}.ts` | 概念演进压缩与来源核对 | |
| ↳ 动效与回声 | `surfaces/web/src/styles/motion.css`、`surfaces/web/src/CuriosityEcho.tsx`、`surfaces/web/src/shell/curiosity-handoff.tsx` | 提问与教材选段共用收藏入口，超限时由本人核对问题与补充后再保存。好奇心回声复用仅本轮隔离，独立探索只带所选灵感与本人补充，作品题名须在回声中逐次勾选。完整页挂载并接收仅本轮原稿后再关闭侧栏，交接只用内存 | 禁止将回声检索条件或侧栏标签自动拼入问题 |
| 划选追问 | `surfaces/web/src/studio-critique/PressureEditor.tsx`、`surfaces/web/src/textbook/thought-pin.ts` | 原稿边注与同伴槽共用选区 | 作答图钉只写演草纸 |
| ↳ 阅读呈现 | `surfaces/web/src/textbook/textbook-elastic.css`、`surfaces/web/src/presentation/mkx/MkxSimFrame.tsx` | 宽屏边注、隔离仿真 | 复用主题令牌 |
| **8. 教学、校园共驾与常驻维护** | `runtime/host/core/decisions.ts`、`kernel/src/commands/undo.ts` | 撤销令牌、时限、重放与提议决策。整命令撤回走 `undoCommand` | 保留审计历史 |
| 后台教研工作流（MAN-82） | `executors/temporal/src/faculty-orchestrator-workflow.ts`、`runtime/host/research/{faculty-orchestrator,faculty-wake,research}.ts` | 每库每学习者一个 Temporal 实例。按目标合并事实唤醒，派发前重读授权。待办与巡航分别计算到期时间，共用最近一次定时器。工作单唤醒只使待办时间失效，设置变更同时刷新两者 | 复习单独立保留附件、费用、授权和回执校验。旧协调器只供回放与排空 |
| 教材及图谱黄灯提议 | `runtime/host/core/decisions.ts`、`runtime/host/knowledge/{textbook,organizer-relations}.ts`、`runtime/host/research/ai-activity.ts` | 复用内核 `proposals`、命令与审批回执。按命令解析目标及差分，确认时按领域校验目标修订、来源、暂缓、拒绝和授权，撤销以真实命令回执为准 | 园艺候选按需重算。内部留稿经独立盲审与版本校验，不占学习者审批队列 |
| 块级修订 `propose_revision` | `runtime/host/core/propose-revision.ts`、`runtime/host/knowledge/studio-projects.ts`、`modules/content/facts/{critique-project,voice-habit}.ts`、`modules/content/commands/{edit-critique-project,save-voice-habit}.ts` | 教材、题目与题解、图谱、记忆声明及工坊共用命令与提议。L1 返回命令撤销令牌，L2 保存领域补丁、基版本和依据，L3 等待本人确认，采纳时由原命令重验。工坊作品沿用存储与教学用途，表达习气仅存储，展示时重验关联作品 | 禁止用效果账本保存或回填作品及习气，禁止绕过用途门控与原创保护 |
| 知识库园艺 | `modules/companion/views/{kb-gardening,kb-gardening-view}.ts`、`runtime/host/knowledge/kb-gardening.ts` | 手动和静默入口共用执行路径，先收集见证、远端确认后重算。执行前重开授权和核对轨迹，分层与命令只在提交阶段执行，绿灯可撤回七天 | |
| 沉淀 | `modules/companion/commands/propose-live-overlay.ts`、`modules/content/views/textbook-classroom-patch.ts` | L1/L2 蒸馏补丁 | 尊重 sticky |
| 教材组撤回 | `modules/content/views/textbook-undo-journal.ts` | 只读核对历史依据，绑定本次命令的修订记录 | |
| 教材提议审批 | `runtime/host/core/decisions.ts`、`runtime/host/knowledge/textbook.ts`、`modules/content/views/{textbook-view,textbook-edits}.ts` | 统一采纳省略选区时，在写事务中复核全部候选，仅自动选择均可采纳且无保护的新增块。逐块选择沿用依赖、依据与版本校验 | 禁止用历史回执推断选区或把采纳转成拒绝 |
| 题目园艺 | `modules/content/views/{packet-triage,question-meta-effects}.ts` | 封存计划与回执核验 | 禁止变式题工厂 |
| 例题对照（MAN-97） | `packages/presentation-runtime/worked-example.ts`、`runtime/host/knowledge/{autonomy-evidence,example-contrast}.ts`、`modules/learner/views/{misconception,autonomy-fading}.ts`、`surfaces/web/src/textbook/WorkedExampleView.tsx` | 教材与讲义按块匹配已获准的竞争旧直觉，共用独立作答和安全回退判定 | 点看只改变本地阅读状态，禁止写入作答或掌握度 |
| 弹性教材 | `modules/content/views/{textbook-elastic,archetype-folding}.ts` | 母题剥壳，归类与选题共用题族连通索引 | |
| 自留口诀 | `runtime/host/knowledge/personal-takeaways.ts`、`surfaces/web/src/shared/takeaway-changes.ts` | 教材、A4 卡与通勤揭晓仅本人可见 | 禁入模型与通勤缓存 |
| 原文核验 | `modules/content/views/{critique-project,exam-spec,source-reconciler}.ts` | 考纲与公版原文核验，精修按原稿锚点和禁止代写规则核验 | |
| 缺口首切 | `modules/content/views/{reading-preflight,source-gap-cut}.ts` | 大块非题册原件由 `projectFirstCut` 零模型结构切分并匹配薄弱点与活跃错因 | 仅存储原件零抽取 |
| 首切降级 | `modules/content/views/source-gap-cut.ts` | 最多两处 8–12 分钟切口，unknown 降级为 `reading_preflight@1` 主干段 | 尊重本人标注 sticky |
| 校园共驾 | `modules/plan/commands/record-school-rule.ts`、`modules/plan/views/school-copilot.ts` | 拍照驱动 SchoolPulse 与纸质页码划题路线 | |
| 靶向行动与三色工具（MAN-633 Wave B-2） | `executors/teaching/action-tools.ts`、`modules/activity/{facts/targeted-action,commands/prepare-targeted-action,commands/issue-targeted-action,views/targeted-action,views/targeted-action-values}.ts`、`modules/companion/{commands/save-companion-mnemonic,views/takeaway-mnemonic}.ts`、`modules/learner/commands/mark-study-text-l1.ts`、`runtime/host/companion/{targeted-actions,takeaway-tools,activity-management}.ts` | 靶向 1–5 题微卷/同构变式/靶向课堂严格分账（`candidate`/`issued`/`answered`/`graded`/`corrected`）并回写原表面，无合格题位保守拒绝；`propose_takeaway` 逐字核验 `author=learner` 原话（主动黄灯 L2，显式要求且可撤回标词/助记绿灯 L1）；`manage_activity` L1/L2/L3 分级（考期/目标/锁定恒为红灯 L3 待确认） | 禁止补造题目或越权直落红灯项，禁止无本人原话或无 `undo_token` 写 L1 |
| 维护 | `modules/plan/views/{maintenance-policy,silent-action-receipts}.ts` | 维护信号、执行资格、预算和静默回执 | |
| 临时呈递（ADR-0046） | `modules/companion/{facts/offering,facts/surface-activity,commands/manage-offering,commands/record-surface-activity,views/offering,views/surface-plan,views/surface-activity}.ts`、`runtime/host/companion/{routes,learning-tools,surface-plan,surface-request,surface-actions}.ts`、`runtime/host/research/{faculty-orchestrator,offering-tools,offering-artifacts,offering-artifact-checks,offering-reconciliation,offering-reconciliation-reads,overnight-digest,routes,surface-policy}.ts`、`runtime/host/knowledge/tts-route.ts`、`executors/teaching/{learning-tools,authoring-shared}.ts` | [HTTP v1](surface-plan-http-v1.md) 的 GET 只投影，`POST /api/surface-plan/view` 只读解析可恢复临时视图。发现工具、教研与昨夜摘要按用途核实来源并组合单身份 primary/fallback（MKX、已备音频/文字稿、纸卡、对照与受控 ActionRef），消费明日热身与锁定语义且不增今天全扫，按学习者串行预留、可见结算，本人拒绝同事务写 Directive。`GET /api/metrics/surface-reconciliation` 复用既有效果账本、`intervention-lift` 与 `cognition@6.1` 对账实际可见→打开→原业务完成→延迟独立表现并分别记账五类状态 | 禁止用载体、备选或缓存绕过授权，禁止缺音频假播放或伪造时长，禁止在依据失效时用文本 fallback 泄漏，禁止持久化临时布局/选区/草稿、另建跟踪表、用打开/成品数/wroteFactCount 代理学习改善或将辅助作答转为独立 |
| 考试节律 | `modules/plan/views/{campaign-and-micro,exam-taper,today,today-c5-signals}.ts` | 考试排序、冲刺和恢复窗口，今天 C5 零模型直读 | |
| 考试范围 | `packages/contracts/index.ts`（`examScopeTitle`）、`runtime/host/knowledge/exam-disciplines.ts` | 建档与考前考后共用学科别名，按授权来源归科 | |
| 考后恢复 | `runtime/host/knowledge/{organizer-planning,organizer}.ts`、`modules/plan/views/{campaign-and-micro,today-extras}.ts`、`modules/capture/views/intake-document.ts` | 纸卷拍回或本人交入时明确标为返卷的原件才计入 48 小时复盘窗。逐卷保留本人入口，原件和交入文档均获准教学才可分析。仅将已评定且科目明确的失分交给取舍策略分类 | 不按封存标题、时间或私密正文猜测返卷。日程和策略均不能证明失分 |
| 计划装配 | `runtime/host/knowledge/organizer.ts`、`runtime/host/knowledge/organizer-{planning,offline,relations}.ts` | 入口装配候选、离线复习与关系审阅。今天与离线复用快照，排除直接及旧错因、断言、作答暂缓的概念，回退考试范围时先滤拒绝与暂缓再截取 | |
| 标词与卷面 | `modules/learner/views/study-mark-read.ts`、`modules/activity/views/workbook-study-source.ts`、`runtime/host/knowledge/source-read.ts` | 校验标词片段，冻结题面与作答依据，仅保留最近一卷。词汇回看沿工作区题源核对材料，恢复授权须逐版证明只改用途 | 禁止用更正前的材料依据继续选词 |
| 通勤 | `modules/plan/views/{vocab-deck-practice,offline-deliverables,organizer-slice}.ts`、`surfaces/web/src/shared/{cloud-tts,commute-audio}.ts`、`runtime/host/knowledge/{organizer,organizer-offline}.ts`、`surfaces/web/src/today-v2/TodayCommuteAudio.tsx`、`surfaces/web/src/deletion-watermark.ts`、`surfaces/web/src/offline/{commute-bookmarks,offline-outbox}.ts` | 纸卡与串讲复用今天的独立测评快照，逐项区分薄弱、已稳与自留口诀，未判定不推测。记忆卡交集命中、到期和新卡排序，口袋 A4 折叠卡拍回核销与书签落库，通勤串讲可选纯静听或提问后停 4 秒再揭晓，播放与离线预取共用分段键。书签按学习者、删除水位、节目版本与含期次的段 ID 复用笔记命令，离线队列按请求 ID 和依据摘要区分段落引用。本机标记按段在 IndexedDB 事务内增删，入队和出队与标记变更原子提交，跨页通知后重读。在线与重放的 410 按请求 ID 和依据摘要登记失效，事务内撤下匹配缓存并保留失效签发时间上界，防止迟到副本回填，跨页停播，离线语音按整期依据隔离。在线绑定前同步落后的删除水位，重放时在写事务内复核整期选材依据（含 C5 见证、学科别名与来源边、掌握推导的关系边与作答依据、待订正试卷与评分、考前错因原始事实、自留口诀与原作答）的授权代次和段落内容 | 禁止通勤盲测 |
| 战略 | `modules/plan/views/{campaign-arc,triage-policy,capacity-ledger,school-pulse,strategic-alignment}.ts` | 5 期战略、40 页大包与零燃尽图总账 | |
| 远期沙盘与偏航对齐（MAN-681 Wave D2） | `executors/python-deriver/{long_horizon_mpc.py,long-horizon-schema.ts}`、`modules/plan/{facts/alignment-decision,commands/confirm-alignment-decision,views/long-horizon-alignment}.ts`、`runtime/host/research/long-horizon-sandbox.ts` | 纯 stdlib `faculty/long-horizon-mpc@1`（L1 产能/疲劳、L2 多周仿真与最晚安全启动日、L3 7–21 天备料雷达与 7d/14d `WAIT` 探针、S4 `object_edge` PPR 风险半径、S5 确定性层次贝叶斯 Bandit 与拒绝墓碑降温），零愧疚平滑重排（前台仅 1–2 步、零逾期红标）与红灯 L3 `plan.alignmentDecision` 10 秒偏航对齐（须本人显式确认才落盘目标/Triage）；严格复用 Kagami 有界原语与隐私屏障 | 禁止 S6 难度路由、7 天死日程、第二套调度系统、改写三态信念、模块级缓存或将 `storage`-only/`memoryHold`/撤权/擦除/`curiosity`/`turn_only` 事实送入特征 |
| 恢复 | `modules/plan/views/{first-week-arc,rolling-load,stuck-reorientation}.ts`、`modules/companion/{facts/strategic-bypass,commands/record-bypass}.ts` | 回归稳盘与卡壳改道（策略性绕过以正式事实落盘） | 禁止久别强制摸底 |
| 跨场对照 | `modules/plan/views/transfer-bridge.ts` | 提交后、跨场同构间隔 ≥10 天、遗忘拐点 [0.45,0.65] 且 ≥7 天未触碰才引一句 | 60 秒引子、临考与回归三态只读，不写掌握度 |
| 好奇心与脱拐 | `modules/learner/views/{mastery-mirror,curiosity-isolation,autonomy-fading,metacognitive-calibration}.ts`、`runtime/host/knowledge/studio-critique-routes.ts`、`surfaces/web/src/studio-critique/StudioCritiqueSurface.tsx` | 只读合并问题与摘录，按本地时段和照护暂停给出演练建议，求助打开同伴槽 | 查询不启动演练、计时或静音，不改陪伴设置 |
| 干预提升 | `modules/learner/views/{playbook,intervention-lift}.ts` | 触发窗口与新旧候选验收，覆盖教材和交互动作的 Playbook/Lift 实证闭环 | 禁止在 TS 复算 Python 统计 |
| 教学技能 | `executors/teaching/skill-content.ts`、`executors/teaching/skills-md/` | 内置技能提示词与参考资料 | 禁止多头像群聊或制造分数焦虑 |
| 教学工具 | `executors/teaching/{tool-input,learning-tools}.ts` | 共用 Schema、参数字段和回合句柄检查 | 长期嘱托只起草 |
| 嘱托与早报 | `modules/companion/views/standing-directive.ts`、`runtime/host/research/{standing-mandates,overnight-digest}.ts` | 触发、本人确认与摘要 | |
| 静默维护 | `runtime/host/research/{silent-action-receipts,playbook-lift-runner,research-maintenance,event-hooks,faculty-signals}.ts`、`runtime/host/knowledge/kb-gardening.ts` | 事件、显式请求与巡航空闲补位经 `scheduleMaintenance` 入队。巡航与维护共用急救卡、再解读选材、任务查重和发布校验。静默园艺在写入前复核维护授权和事件依据 | 保留事件见证，旧命令回执不计新成果 |
| 活教材编书 | `runtime/host/knowledge/{textbook-publishing,textbook-job}.ts` | 交互、巡航和自动维护共用生成、引用组装与发布命令，手动页保留独立撤销回执 | |
| 教研编排 | `runtime/host/research/{faculty-orchestrator,faculty-artifacts}.ts` | 教研团编排、留稿与盲审，执行复用第 3 项。巡航无待办才申请空闲维护 | 留稿待盲审与学习者审批分开 |
| Wave C 有界取证与整理 | `runtime/host/research/{wave-c-bounded-evidence,wave-c-semantic-gardening,wave-c-offering-eligibility}.ts` | 后台按需只读取证、受限只读子代理与沙箱自验、去 0.72 持续语义整理、六类议程消费与四类成品呈递核验 | 禁止子代理直写/联网/放大预算，禁止 0.72 字面等价推断，禁止自由探索读取好奇心私域，禁止草稿/未过盲审呈递 |
| 事务查询绑定 | `kernel/src/db/{learner,pg,pglite,types}.ts` | `tx.withBoundQueries` 让原库查询在回调内复用持锁连接 | 禁止跨库绑定 |
| 巡航备课 | `runtime/host/companion/classroom-jobs.ts` | 内部调度独占巡航身份、来源与额度，复用每日预留。锁外初始化，学习者锁内按原请求查重并建单 | 旧任务不得恢复为巡航 |
| 对话留白 | `packages/contracts/index.ts`（`DIALOGUE_PACING`） | Web 与学习者视图共用书写判定，宿主复用删改与卡题阈值 | 禁止各层重复定义阈值 |
| 同伴节拍 | `runtime/host/core/{dialogue-pacing,silent-action-effects}.ts` | 同伴节拍、安全回退与静默维护回执 | |
| 备课 | `executors/teaching/skills-md/classroom-prep/SKILL.md`、`runtime/host/knowledge/classroom-prep.ts`、`modules/activity/views/classroom-handout.ts`、`runtime/host/classroom-workbook/{classroom-start,classroom,routes}.ts`、`runtime/host/core/endpoint-kit.ts`、`surfaces/web/src/{classroom-start.tsx,classroom-preparations.ts,ClassroomHandoutPane.tsx}` | 首课短提示、常规备课，今天和课堂共用讲义来源与就绪状态；同步、排队与重备统一接入 C5 `classroom_start` 掩码，外发前与落盘锁内按需复查见证并在失效时安全降级。临时约课按 SHA-256 草稿指纹匹配，课程架可独立恢复跟踪。暂停、失败和取消保留原请求，重试核对建课命令并共用课堂 ID，完成后按结果直达 | 临时约课禁止按同名主题认领备课结果 |
| 课堂 | `runtime/host/classroom-workbook/{classroom-start,classroom,classroom-focus,exam-pacing-strategy,stuck-reorientation}.ts`、`surfaces/web/src/{classroom.tsx,classroom-contract.ts,ClassroomHandoutPane.tsx,ClassroomCopilotPane.tsx,workbook-v2/DignityPivotBar.tsx}`、`executors/teaching/skills/companion-skill.ts` | 开课装配、考期配速与卡壳改道。随堂追问按课堂、会话和讲义块隔离内存草稿，分开本人输入和可移除引用，改写或重备后仅保留本人追问、手写演算和发送状态供核对，回执只清理原稿。先看思路只预填当下讲解，发送后按帮助曝光处理。获准课堂回合启用 `learningToolsVersion: 1` 课堂受限只读/验算与瘦身 `mount_artifact`，首轮常驻安全 `edit_handout_blocks`（支持移动、重排与已核准题库引用，锁内复验冻结块）并开放课堂聊天 MKX，不装配同伴通用写工具与外部服务 | 禁止跨段复用题干或演算，不用未来作答回填当轮。聊天受理和模型答复均不构成约练回执 |
| 讲义换稿 | `modules/activity/commands/write-classroom.ts` | 重备复核外发授权并按独立请求去重，校验课堂版本后原子换稿，保留作答、学习记录与当次阅读定位。课堂内联题与讲义冻结同事务记录 activity.interactiveCheck；追问回合绑定当时的 classroom 修订与展示块 | assisted，不创建正式试卷作答 |
| 讲义收进教材 | `modules/activity/views/classroom-handout.ts`、`runtime/host/classroom-workbook/{classroom,classroom-focus}.ts`、`runtime/host/knowledge/{textbook,textbook-evolution,source-read}.ts`、`modules/content/views/textbook-authoring.ts` | 讲义按已呈现或已答回执核验教学授权，拒绝降级模板。按概念或主题归并，新页需两份不同内容。写入与标记同事务，课堂修订及来源进入依据链。课堂与教研扩写最多 32 块、12000 个正文码点、修订至第 20 版 | 不替换原创，不截断超限内容，不限制本人手动整理和撤销 |
| 微验 | `runtime/host/companion/{metacognitive-evidence,interactions}.ts` | 已授权自评与独立作答提供线索，ask_learner 负责暂停和恢复。未指定 bindPath 时，字段与核验的 path 均默认为空字符串，挂起前校验绑定与教学授权 | |
| 教学选择 | `executors/teaching/teaching-skills.ts`、`executors/teaching/{companion-tools,skills/companion-skill}.ts` | 返回少量附依据的教法候选，允许不选、简答或更换；禁追问、拒绝、封卷、暂停和静默仍由代码按真实状态裁决，按真实工具轨迹与最终答复核验 | 不固定主副技能或按生硬 token 截断，不靠改提示词代替行为校验 |
| 同伴提示 | `executors/teaching/{teaching-skills,companion-tools,intro-diagnostic,mount-guard,skills/companion-skill}.ts` | 通用 Agent 根据学习目标和获准材料生成 MKX 追问，ask_learner 校验九类控件绑定，从常显题干生成公开摘要，历史自测只读回放 | 保留防剧透 |
| 同伴自测 | `executors/teaching/skills-md/{companion,conceptual-surgery,discrimination,adversarial}/SKILL.md` | 材料与随读自测、10 秒自查、盲选与找茬 | 受助证据 |
| 讲解追问 | `executors/teaching/skills-md/{boundary-probe,feynman-rebuttal,studio-critique-dialogue}/SKILL.md` | 拆边界、费曼与开题压力测试 | 可跳过 |
| 选段压测 | `executors/teaching/skills/studio-critique-skill.ts`、`runtime/host/knowledge/studio-critique-routes.ts` | 限一个反例问题 | 禁止改写 |
| 专项协议 | `executors/teaching/skills-md/{intro-diagnostic-skill,studio-critique-skill}/SKILL.md` | 首轮诊断与精修结构化协议单独装载 | |
| 表达研究 | `executors/teaching/skills/faculty-representation-research-skill.ts` | 先诊断认知瓶颈和召回 craft Playbook，再规划信息层次与交互可视化 | 禁止硬编码提示词特调 |
| 盲审 | `executors/teaching/skills/faculty-blind-rehearsal-skill.ts` | presentation_clarity 视觉表达门控 | 禁止盲审异常直接丢弃可读草稿 |
| 创作 | `runtime/host/knowledge/{authoring,curiosity}.ts`、`modules/companion/views/maintenance-history.ts` | 题目与教材草稿装配成有序命令，维护历史投影 | |
| **9. 学科判分、纸面闭环与考前节律** | `runtime/host/core/intake-vision.ts` | 交入、拍回、PDF 共用耐久视觉管道 | 禁止绕过锚定快照或授权基线解析回传 PDF |
| 视觉提取 | `executors/document-extraction/paper-{process-vision,extraction}.ts` | 整页定位与单题细读，按双向梯度充分的图块判清晰度 | 发送结果不明不得重发 |
| 红笔识别 | `executors/document-extraction/paper-{ink,pixels}.ts` | 拍照与 PDF 共用局部纸色校正和笔迹核心连通判断 | 无可信纸色参考时不得确认扣分 |
| 板书与课堂笔记 | `modules/capture/views/vision-paper-ocr.ts`、`runtime/host/core/capture-receipt.ts`、`runtime/host/knowledge/{board-basis,board-notes,source-read}.ts`、`runtime/host/companion/workspace-agent.ts` | 教学授权下黄灯提议。按交入版本核对原提议、板书与原件配对、方向及全部来源。列表、审批、反链和采纳后的局部裁图共用知识关系暂缓判定，回执重放时复核 | 暂缓不删除已采纳边，不改变本人原件权限。禁止判分、自动改写教材 |
| 防雷卡拍回 | `surfaces/web/src/ui/{UnifiedCaptureSheet,CaptureInputs}.tsx`、`surfaces/web/src/{issued-paper-marker,today-v2/pocket-photo}.ts`、`executors/document-extraction/pdf-return-extractor-export.ts`、`modules/plan/views/offline-deliverables.ts`、`runtime/host/knowledge/organizer-offline.ts` | 复用交入选图和纸卷定位码读写。PK3 逐行绑定本人、学习日、整卡内容、来源授权与删除代次。照片仅在本机读格，冲突或模糊须手选。确认后同事务复核版次和所选条目，以个人笔记命令幂等保存 | 禁止发送或留存照片、按编号跨版套用、写入作答或掌握依据 |
| PDF 回传 | `runtime/host/classroom-workbook/{capture-papers,pdf-roundtrip,classroom,classroom-start}.ts`、`modules/capture/views/{paper,pdf-diagnostic-target}.ts` | 锚定 PDF 往返与诊断作业查询。发卷、复读、诊断和笔迹避坑锚按本人事实类型读取来源，课堂沿用教学用途，打印时复核随课材料当前版本、授权见证与已学块。个人发行记录与冻结原版沿用存储用途 | 禁止在请求内等待模型或在来源失效、未确认时交付原版 |
| 回传解析 | `executors/document-extraction/pdf-return-*.ts` | 同页跨日四层回看（`clean/ink/red/overlay`） | 跨题贴边不确认 |
| 模板差分 | `modules/capture/views/template-subtraction.ts` | 对照原卷分离学生笔迹和批改 | 红笔掩码须复核模板色差和回传纸色 |
| 纸面闭环 | `modules/capture/views/{anchored-pdf-strokes,exam-postmortem,anchored-pdf,blind-drop,paper-pdf-content}.ts` | 笔迹热区、校外纸卷盲投 | |
| 复盘投影 | `modules/capture/views/{paper,paper-answers,paper-process-assessment-view}.ts` | 原件与复盘投影 | |
| 纸卷判分 | `modules/capture/views/paper-process-assessment.ts` | 以 `strokeTrace` 的停顿与擦除热区诊断过程 | |
| 练习读取授权 | `runtime/host/classroom-workbook/workbook-teaching.ts`、`runtime/host/research/research.ts`、`surfaces/web/src/workbook-v2/AttemptUses.tsx` | `activity.setWorkspaceTeaching` 同事务切换试卷和当前作答。卷面按作答和卷的版本核对两项授权，后台教研单独确认与撤回，复用 `activity.setWorkbookResearchUse` | 禁止随交卷、送评或教学默许后台用途 |
| 卷面回看 | `surfaces/web/src/workbook-v2/{ReadingWorkspace,paper-overlay,paper-overlay-review,exam-postmortem}.tsx` | 卷面锚点、过程证据与批注 | |
| 复盘选择 | `surfaces/web/src/presentation/mkx/Interaction.tsx` | 歧义澄清、尾题归因用 MKX 单选 | 只更新原卷复盘 |
| 课堂打印 | `surfaces/web/src/{classroom-print.tsx,ui/useLiveResource.ts,workbook-v2/PdfExportReturnControls.tsx}` | 课堂打印单独启用逐次授权核验，复核前移除卷面并中止在途 PDF，当前课堂与会话匹配后恢复 | 禁止用待核验快照打印或下载 |
| 母题 | `modules/content/views/question-part-material.ts` | 母题依据按修订与授权代次匹配 | |
| 学科判分 | `modules/content/views/{question-evaluators,question-topology,code-sandbox-contract}.ts` | 有效数字分轨、拓扑与电路等价 | 禁止各题型复制判分器 |
| 组合判分 | `modules/content/views/{composable-grading,assessment-budget,set-order-relation}.ts` | `×10^`、断句与 `maxBreaks` | |
| 学科约束 | `modules/content/views/{symbolic-equivalence,geometry-vector-constraint,state-predicate}.ts` | 思政 `moduleScope/requiredActor` | |
| 作答判定 | `modules/activity/views/{question-assessment,assessment-diagnostics}.ts` | 按冻结标准离散直判或 Fast-Pass 升格，检查作答预算 | |
| 步骤核验 | `modules/activity/views/{workbook-step-checks,process-trace-asset}.ts` | 过程轨迹与投影错因 | |
| 考期节奏 | `modules/learner/views/exam-pacing-reminder.ts`、`runtime/host/knowledge/process-trace.ts` | 提醒与过程轨迹读取 | |
| 历史核验 | `modules/content/views/asset-contract.ts`、`modules/activity/views/{evidence-read,learning-attempt-read,workbook-operations,workbook-bank,workbook-rubric-basis,workbook-correction,workbook-attachments,workbook-views,today-values}.ts` | 同一快照共用展示和接触历史，每题独立核验截止时刻、许可和订正依据。主观题按冻结题位重建原卷、作答、共享来源与附件清单。本人回看所有非题库题时，沿共享材料的固定版本和跟随引用递归核验每版仅变更用途、授权代次连续且仍可读，保留原卷、作答和原判，送评仍用原冻结见证。今天的本人订正使用存储视图，教学轨迹和考后分析只取逐项复验可教学的有效评定。纯照片作答按原卷、题位和版本重验本人可读的附件。错题回看按作答和题位展示本人改答，与原卷和今天共用订正完成规则 | 订正不改变原始失分或独立作答证据 |
| 评阅契约 | `modules/content/views/assessment.ts` | 发布与结果共用的严格字段、修订引用及 JSON 校验 | |
| 结果封套 | `modules/activity/views/assessment-values.ts` | 消费评阅结果 | 禁止重复判分 |
| 代码判分 | `modules/activity/views/{code-sandbox-assessment,workbook-assessment-values}.ts` | `code-test-suite` 与 `traceFrames[]` | |
| 断句 | `modules/content/views/sentence-break-assessment.ts`、`modules/activity/views/sentence-break-publication.ts` | 断句判定与发布核验 | |
| 考前减负 | `surfaces/web/src/today-v2/{ExamTaperCard,ExamTaperToday,WorryDumpPad}.tsx` | 考前 72h 与 D06 瞬时杂念卸载笺 | 禁止倒计时、排名或分数焦虑 |
| 效果超时回收 | `kernel/src/work/effects.ts` | 按巡检时刻在学习者锁内核验超时、活跃作业、槽位和发布屏障 | 保留未决费用和重放身份 |
| 自研题去重 | `modules/content/views/question-authoring.ts` | 历史题在请求概念范围内比较公式骨架，草稿间还核对题型与作答结构 | 不跨概念合并 |
| 排程证据 | `runtime/host/core/record-flow.ts`、`modules/plan/views/metacognitive-patterns.ts` | 独立作答计数排除暂缓概念与题位 | |
| 练习收益 | `modules/plan/views/practice-value.ts` | 今天排程及明早预演共用独立作答信息增益、遗忘风险与练习间隔 | |
| 今天排程 | `modules/plan/derivers/today/schedule.ts` | 今天排程及明早预演 | 禁止在 ExamTaperCard 重造独立口袋卡或私有播放器 |
| 待订正推荐 | `runtime/host/knowledge/organizer-planning.ts`、`modules/plan/views/pending-corrections.ts`、`surfaces/web/src/today-v2/today-types.ts` | 逐题取最新作答，按本人可读的概念及学科来源排除拒绝项，再汇总计数、耗时与证据。今天和考前入口按同一作答与题号定位 | 拒绝仅约束推荐，不改订正状态、原卷权限或掌握证据 |
| 评估回执 | `runtime/host/core/{command-hooks,workbook-assessment-read}.ts` | 卷面、作答或共享来源变更用途时，按原评定输入定位候选。共用命令钩子在失效传播后、同一事务内复核完整依据，只有全部满足教学用途才续用原判 | |
| 代码评估 | `runtime/host/classroom-workbook/workbook-code-sandbox.ts` | 调用沙箱并交回评估投影 | |
| 逐题批改 | `runtime/host/classroom-workbook/{workbook,rubric-recovery}.ts`、`kernel/src/lifecycle.ts`、`kernel/src/work/{work-queries,effects}.ts`、`surfaces/web/src/workbook-v2/rubric-grading.ts` | `listSessionEffectSteps` 核对逐题回执、依据及擦除记录，`recordLocalRead` 固定请求代次。逐题外发回执记录原卷、作答、关联来源与接收账号，重试判定、发送前与落槽前均在锁内复核暂缓标记。未进入传输前失败由 `cancelUnsent` 释放空占位；确认已返回但结算复核拒绝的 `started` 占用在不落可读正文、不越过擦除屏障的前提下通过 `reject_erased_identity`（由 `ensureErasureFence` 幂等升级）安全结束为带拒绝码与 `returned` 标记的 `unknown`。过期与拒绝回执正文保持封闭。卷面或作答逐版纯扩权、无撤权改答或同接收端模型变更导致结算拒绝时，仅本人重新确认后可单题或整卷一次重批，保留 `MAN-562` 明确拒单与 `MAN-591` 已结束记录保护 | 禁止自动换代、混入成功步骤、按年龄或异常文案重发、跳过在途/断连/撤权/擦除守卫 |
| 正式评阅 | `runtime/host/classroom-workbook/{workbook-assessment,workbook-assessment-agent}.ts` | 原位批注及单句修改复核 | |
| 名师阅卷 | `executors/teaching/{skills/assessment-skill,python-ast-check}.ts` | 隔离验算与正式评阅回执 | |
| 薄大脑编排（MAN-682） | `runtime/host/research/{thin-brain-orchestrator,thin-brain-ledger,worker-primitives,worker-contracts,worker-witness}.ts` | 无状态短脉冲（≤3 轮、≤5 KB 态势板）与 3 并发只读原语、盲审隔离、树形微美元封顶、三池防饿死与 `<200ms` 整树熔断，唯一 `lockedTx` + CAS 落盘与同源聚合 | 禁止写死 Swarm 模板、前台经后台排队、子 Worker 写库或模块级缓存 |

`symbolic-equivalence@1` 只需非空文本 `expected`。作答和参考式仅去除首尾空白，字面命中直接满分，其余有效作答升格给名师阅卷。
旧题的 `variables`、`probeCount`、`tolerance` 和 `relativeTolerance` 不参与本地判分。

开放论述和实验设计的原位批注使用「可核验事实 × unknown 诚实分轨」。`openCritiqueValue` 采用 `verifiableChecks` 和 `ungradableDimensions` 双轨契约。
题面 `@check` / `@unknown` 声明数据驱动，零学科硬编码，≤3 处原稿锚点，核对原话与防代写规则。
单句修改「只复核这处修改」走 `POST /api/papers/:ulid/attempts/:ulid/critique-rechecks` 并留存修订轨迹。
主观维度在评估结果、投影和切片三层硬阻断于 `cognition@6.1` 之外。

- **工具交互挂起（MAN-297）**　宿主在 v24 初始化后调用 `ensureAgentCheckpoints`，持内核迁移锁幂等安装表和索引。
  按学习者和会话注入 `createAgentCheckpointStore`。工具返回 `kind: 'suspended'` 时，
  平台先保存回合、批内位置、用量、技能、守卫和剩余次数，再交还交互与不含正文的检查点引用。默认每回合最多两次，
  `maxSuspensions` 可调。启用挂起的批次按顺序执行，后续写入不会越过交互。
  宿主复验授权、重新装配同一技能、输入和效果账本后调用 `resumeAgent`，一次性认领并按原 `tool_call_id` 回填。
  新回合自动废弃旧交互，关页和切换会话按原回合调用 `abandonAgent`，普通断流不取消工作。
  同回合重试复用已有交互，已认领的回填结果随检查点保存供 Temporal 重放。
  完成或废弃即清空正文，永久擦除时清除该学习者的检查点。Temporal 仍独占耐久作业调度。
- **教学工具结果**　执行边界统一用 `teachingToolResult` 输出 `ToolExecutionOutput`，先判错再归档，
  保留原始回执字节、引用、图像及投递范围。按需工具以真实名称和参数进入钩子及恢复守卫，协议消息保留原始调用标识。

- **学习记录检索（MAN-284）**　第 5 项复用 `kernel/src/commands/fact-queries.ts` 的词内短语匹配，按命中词数排序。
  `kernel/src/retrieval-index.ts` 与 `kernel/src/retrieval-learning.ts` 按教学用途和上游来源投影材料、原件、教材页、工作区页和题干。
  宿主启动在 v24 初始化后调用 `ensureLearningRetrieval`，持迁移锁安装触发器并补投既有记录。
  `executors/memory-engine/embedding-backfill.ts` 回填同模型向量，工作区经 `runtime/host/knowledge/studio-retrieval.ts` 复验来源。
- **后台教研（MAN-300）**　第 3 项沿用 Temporal 三车道。交互车道同步中止本机后台调用，跨进程每 80ms 复核前台占用与来源版本、授权纪元。
  同技能同 `basisDigest` 连续失败或无效三次即停，有效结果清零。发布前持学习者锁复核，关怀、考前和日额度不足时静默让路。
  交卷、交入、即时检查卡住、遗忘阈值、间隔后复学及考前降噪由声明式规则求值，冷却按学习者、事件和动作持久化。
- **后台教研（MAN-283）**　第 3 项复用存储身份与耐久待办投递设置和学习事件。错题、授权交入与纠偏共用按库四小时冷却。
  第 8 项的 `runtime/host/research/faculty-budget.ts` 在模型发送前用内核效果记录登记费用上界，按学习者和宿主本地自然日累计。
- **随处交入（MAN-81）**　第 4 项由 `runtime/host/core/intake-link.ts` 保存公开链接原件，读取沿用知识层显式授权入口。
  第 7 项由 `surfaces/web/src/ui/UnifiedCaptureSheet.tsx` 统一全局、材料与交入页。
- **封存件解封（MAN-408）**　第 4 项由 `surfaces/web/src/{intake,IntakeLearningConsent}.tsx` 展示原件与用途。
  MAN-417 的原件详情与材料列表复用第 3 项 `surfaces/web/src/deletion-watermark.ts` 的同源失效通知。
  用途变更、恢复前台和进出选择框时重读，按原件身份、原件与文档修订核验。通知不携带正文或用途，冲突后不得自动重放。
  MAN-464 的 `surfaces/web/src/IntakeAnnotations.tsx` 复用同一失效通知，按原件重读批注，以各自的批注标识和事实修订核对教学用途。
  `runtime/host/core/{intake,intake-vision}.ts` 校验识别接收方与授权代次，排队后不改投其他模型。
  `modules/capture/commands/{enable-intake-learning,set-intake-research}.ts` 核对版本，教学覆盖原件和文档，可选后台教研只授权文档。
  `modules/capture/commands/{intake-vision-retry,intake-append-pages}.ts` 核对封存件版本，整份或逐页重试须重新确认接收方，新增页和缺少确认的旧任务仅在本地尝试识别。
  MAN-415 由 `runtime/host/server.ts` 在启动时准备 OCR 队列。缺少 MinerU 凭据时，普通待办保留原代次与回执，仅将旧封存待办以新代次转交现有默认队列。
  `runtime/host/core/{intake,intake-lifecycle}.ts` 在处理上传回执前分流旧封存请求，教学用途和视觉确认均不授权 MinerU。
  `modules/capture/commands/intake-cloud-completion.ts` 通过原完成命令保存本地结果，失败后保留原件，允许重新确认视觉识别接收方。
  `modules/activity/commands/workspace-teaching.ts` 阻止从工作区绕过解封，`runtime/host/knowledge/iqdb.ts` 对题库连带授权返回用途冲突。
  第 3 项 `runtime/host/research/{research,event-hooks,faculty-wake}.ts` 按文档教研权限唤醒。
- **交入标题与教材排版（MAN-274）**　第 4 项交入入口与 Web 共用 `surfaces/shared/presentation/intake-title.ts` 读取笔记首行标题。
  第 6 项 `math-text.tsx` 经 `surfaces/web/src/math-blocks.ts` 识别数学定界符，仅在活教材正文启用裸公式修复。
- **主观题批改（MAN-274）**　第 1 项 `provider-settings.ts` 统一判定本机无密钥模型，并为每个模型投影 `localZeroCost`。
  第 9 项逐题批改入口复核本机限制与账户版本。付费确认只覆盖当前作答和接收模型，整卷批改沿用逐题授权校验。
- **耗时入口的 HTTP 回执（MAN-83）**　教材生成、题库出题、对抗性练习和教研维护入队后即返回 `202 { job }`。
  客户端复用 `/api/jobs/:id` 读取状态和 `/api/jobs/:id/events` 订阅进展。未装配耐久作业的宿主返回原有直接执行结果。
- **独立盲解（MAN-266）**　题库命题复用 `runDualBlindSolve` 保留可用的盲解结果，经确定性比对及轻量语义复核裁决。
  单路可用或语义仍需复核时保留题目并附待核验摘要。
- **后台补题与组合题（MAN-286）**　后台维护与交互命题共用 `executors/teaching/skills/question-rigor.ts` 的题干校验，
  经 `question-verifier-skill.ts` 排除冲突和 Python 验算失败，待核验草稿保留摘要。组合题沿用固定版本的母题材料，
  `modules/content/views/question-authoring.ts` 在独立展示的回执中展开共同条件。
- **可读学习手账（MAN-138）**　`runtime/host/research/study-folio.ts` 在授权快照中复核来源、实证和删除状态，复用 `runtime/host/research/threshold-anthology.ts` 的门槛见证。
  `modules/learner/views/readable-study-folio.ts` 复用 `season-molt.ts` 过滤规则，只排印四节正文。个人 JSON 归档仍由内核原接口生成。
- **活教材边注与复学（MAN-152）**　`runtime/host/knowledge/textbook-reflections.ts` 在教学授权内重开原始订正、同伴追问及概念关联。
  `modules/content/views/textbook-classroom-patch.ts` 每页最多展示两条静默 L2 原话，教材修订仅记录来源版本、授权代次、原话位置区间与本人决定。同伴边注仅由模型在获授权追问中提出含逐字引文的黄灯提议，本人确认后才写入；确定性代码只核对作者、原话、授权、版本与逐字命中，撤权或原话变更即失效。
  `modules/plan/views/exam-pacing-and-reentry.ts` 复用稳固概念与回温排序，今天仅携带两分钟教材定位，不缓存原话。
- **首日微课（MAN-252、MAN-270、MAN-568、MAN-569）**　直开与备课共用 `modules/activity/views/classroom.ts` 的首课判定与讲义角色校验，备课提示词由 `executors/teaching/skills-md/classroom-prep/SKILL.md` 提供。两条路径经 `runtime/host/knowledge/classroom-prep.ts` 编排，后台巡航沿用 `runtime/host/core/faculty-model-budget.ts` 的预算限制。直开与临时备课共用受控引用解析、模板实例化与已确认调用。耐久任务保存选择和授权摘要，领取、每次实际外发和交付时复验。任务结果只回传课堂定位与就绪状态，原文由课堂读取时按授权重开。首课按三块上限保留合法顺序，口头复述在指定讲解之后单列，不计分。随堂练习按真实提交收据核对，不计独立掌握。超预算或角色缺失则退修或降级，提交前不展示评分依据。长材料保留版次、已读区间与逐字引文位置，正文和引用由原授权重开。展示、跳过和提交分别呈现。课堂事实保存讲义、步骤和首次结课时间。首课提示从可读课堂顺序、时长与讲义来源推断，不写入课堂事实。
  `runtime/host/knowledge/classroom-authority.ts` 复核课堂、原始回合与教学依据。`modules/plan/views/today-extras.ts` 仅在本地次日投影「明天验一验」，不写计划规则或离线缓存。
- **推导复盘与单步修补**　`modules/activity/views/{workbook-operations,workbook-derivation,workbook-step-checks,derivation-ecf}.ts` 仅依据有效判据、题步绑定与结构化参考比对投影首个分岔点，缺证据不猜测首错，保留 `MAN-273` 结构化优先级。`runtime/host/classroom-workbook/workbook.ts` 复用订正命令，修补仅属 `assisted_weak`，不改写原作答。
- **背诵卡型统一（MAN-620）**　`packages/contracts/index.ts` 为 `modules/learner/views/vocab-encounter.ts` 与 `surfaces/web/src/memorize/session-model.ts` 提供唯一可核卡型与卡包分类原语（`resolveMemorizeCardKind` / `isQaMemorizeCard` / `classifyMemorizeDeck`），只按显式卡型、卡包类型与 `recall` 模式决定问答回忆，不凭字面长度、问号或公式文本猜模式，保留 `MAN-104` 完整揭晓与本人自评。
- **原件断点续读（MAN-169）**　`surfaces/web/src/workbook-v2/reading-passage.ts` 提供段锚点，原件阅读态离开时经 `/api/materials/:id/reading-position` 保存一次位置。
  `runtime/host/knowledge/reading-position.ts` 在提交时复核原件授权、留存用途与关怀暂停。`modules/content/views/reading-position.ts` 只从存储用途读取当前书签，原件擦除一并清除书签。
- **原卷复盘**　`executors/document-extraction/paper-ink.ts` 分离首做与红笔，`modules/capture/views/paper-process-decode.ts` 按题位核对墨迹。
  `modules/capture/views/pdf-process-diagnostic.ts` 仅在步骤一一对应时沿用对照。原卷双态回看复用第 9 项图层，局部裁图保留原件。
  消歧沿用复盘更正命令并重算步骤及复盘，读法与红笔对照不单独构成掌握证据。
- **错因阶段短名**　`modules/learner/views/mastery.ts` 统一阶段规范化与中文短名。Web 经 `surfaces/web/src/learning-labels.ts` 展示短名，跨层回归测试校验一致性。缺失或未知阶段省略标签。
- **交卷前停顿与高负荷退场**　`modules/learner/views/model-competition-engine.ts` 统一负荷判定和独立作答后的状态变化。
  `runtime/host/knowledge/competition-evidence.ts` 为作答回执和后台推导共用题源、历史错因与独立性核验。
  `runtime/host/classroom-workbook/inhibition.ts` 只从获准的错因规律提取检查词，按题位和卷版投影，毕业确认仅随本次交卷返回。
- **LLM 上下文预算**　`executors/llm-transport/routing-policy.ts` 校验输入估算与输出预留之和。
  组装请求时，若声明的输出上限达到或超过上下文窗口，缺省输出最多取 65,536 token 与窗口四分之一向下取整的较小值，
  并从窗口余量扣除输入估算的 10%。组装和校验都将消息、工具定义及响应格式计入输入估算。
  校验未携带输出预算的请求时，按声明的输出上限预留。若该上限达到或超过窗口，则预留 256 token 与窗口四分之一向上取整的较小值。
  调用方提供正数输出预算时按请求值校验。
- **费曼反驳**　学习者主动讲解时加载 feynman-rebuttal，沿用获准工具，以 ask_learner 收集可跳过的修正。讲解与受助作答均不写独立掌握度。
  `surfaces/web/src/feynman-ui.tsx` 复用变式池和知识图谱单题；原话经 `runtime/host/knowledge/textbook.ts` 的段落蒸馏进入 L2 待审，保留原段。
- **跨域边界共创（MAN-151）**　`modules/plan/views/motif-breakdown-prompt.ts` 只读筛选双端有笔记或独立作答的母题，沿用 FIRe 禁传规则。
  同伴用 report_motif_counterexample 提议反例，学习者确认后才记录。图谱和精读页脚共用每天一次的展示回执。
  `runtime/host/knowledge/{routes,graph-mastery-read,source-read}.ts` 按教学用途复核原边、对话和即时追问原话，回读时重验来源版本与授权。
  学习者确认后，`content.recordKnowledgeEdgeEvidence` 仅追加边与作答见证及原话起点。两端读取时重开见证，边界笔记不能核验整条边。
- **盲选起手式**　`modules/plan/views/interleaved-discrimination.ts` 只读筛选跨周易混对。
  `runtime/host/knowledge/graph-mastery-read.ts` 复核教学授权和图谱依据，`organizer.ts` 只排入三分钟邀请。同伴按需读取 discrimination，
  通过 ask_learner 隐去章节并逐题提问。activity.interactiveCheck 的 discriminate 记录与历史首答共用七天冷却。
- **拍卷题目成熟度（MAN-672）**　`modules/content/views/intake-question-bank.ts` 逐题比对原件题面和作答结构。
  图注、残缺设问与选项无法区分的选择题均不能入库或生成微卷。模糊题须按原件版本逐题人工复核，更正学生作答不替代题面复核。
  经草稿核对的题目无论有无插图都记录原件见证，教学使用须同时核验材料与原件。修订题目、来源或判分合同时清除原件核对凭证。
  `modules/content/views/question-state.ts` 区分原始记录 `raw_intake`、已核对资产 `verified_asset` 和可练习题 `practice_ready`。
  停发或验题被拒的题目回到 `raw_intake`。只有通过题库既有用途、核验和判分依据检查的题目才可练习，拍卷复核不赋予教学用途，也不证明答案正确。
- **题库练习判分**　`numeric-tolerance@1` 复用 `numeric-equivalence@1` 的数值算法。无本机核验器时，
  IQDB 和图谱快卷仍冻结受支持的结构化题版，并保留 `unverified_ai` 标记。冻结与作答沿用题版、来源和教学用途校验。
- **活教材**　`runtime/host/knowledge/textbook-sediments.ts` 复用教学授权和作答证据，向弹性投影提供近 30 天的错因、订正与明确授权的块级追问。
  `activity.studyTurn` 仅关联已发送追问的位置和时间，不归档临时草稿或声音。
  MAN-359 第 6 项的 `surfaces/web/src/presentation/mkx/curve.tsx` 按连续段填充函数或参数曲线，每条至多采样 512 点。
  `MkxDrag.tsx` 复用同一 Axes 投影与逆映射，演示复位读取声明初值，作答确认仍由捕获绑定处理。
  MAN-315 第 6 项的 MKX 解析、行内指令、属性插值与 Web 排版共用 `packages/presentation-runtime/mkx/dollar-math.ts` 的数学定界规则。
  MAN-537 的成长镜和实证录通过同一 MKX 入口复用 `splitMathExcerpt` 和 `mapDollarMath`。学习者视图只在公式外过滤摘录语气，进步对照卡隔开受损原文后由 `MathLabel` 排版题干与作答。
  公式内的花括号保留给 TeX，公式外的表达式随视图态更新。图解仅将公式交给 `MathText`，精简作答保留纯文本。
  MAN-318 编书沿用第 6 项的章节校验与修复，检查滑块中文标签和可见文本中的内部路径。旧稿演示滑块由 `MkxLayout.tsx` 补参数名，捕获模式沿用作答标签。
  教材正文复用 `math-blocks.ts` 的代码与数学定界保护，由 `MathText` 将材料路径显示为站内链接。移动端标题和滚动留白共用第 7 项交入按钮的尺寸与安全区。
  MAN-310 正文与图解共用 `parseInline` 的 `:mark`、`:ink`、`:note` 语义树和纯文本降级。超出每段两处或单处 14 字的高亮退为强调。
  `SymbolRole` 随图解挂载在页内声明，同键冲突恢复中性，正文、KaTeX 与 SVG 共用视图态。根 Stack 才能选宽版，Compare 限两个对象，Metric 可紧凑显示。
  MAN-308 表达研究与编书共用现行 mkx 指南。编书沿用一次具名修复，易错点的触发、误区、原因与判据经 `textbook-authoring.ts`
  投影为原有 `[!pitfall]` 文本块，Web 的 `blocks.tsx` 按定义列表呈现，同时兼容旧稿正文和列表行。
- **跟读自评（MAN-164）**　`modules/activity/views/shadow-observation-evidence.ts` 与
  `runtime/host/knowledge/shadow-observations.ts` 共用挂载授权与观察投影。只在依据指向唯一概念时将自评送入
  `cognition@6.1` 辅助通道。自评对掌握度更新的权重为零，「还差口气」可作为提示信号。
  活教材沿用弹性投影收薄三次自评正确的同一句。「今天」满 24 小时才提示回听，同伴经 C5 引用学习者自评。
- **历史回响（MAN-119）**　`runtime/host/knowledge/bus-reading-aids.ts` 仅投影至少 21 天前的教学授权原注和独立作答。
  `surfaces/web/src/shell/ReferenceWorkslot.tsx` 最多展示两条，点击时按固定阅读块、原证修订和授权代次重验，沿用原句返回。
- **前置原位补读（MAN-137）**　`runtime/host/knowledge/bus-reading-aids.ts` 在教学快照内复验教材或讲义、先修边、独立作答与唯一解释。
  `modules/content/views/reading-preflight.ts` 按阅读顺序定位首次引用，每页至多两条。错因只取同题见证或已核验的失分环节。
  活教材与课堂共用 `surfaces/web/src/textbook/ElasticTextbookWidgets.tsx` 原位展开，不触发测验，不写掌握度。
- **划选追问（MAN-121）**　原稿只发送选段和相邻语境，沿用精修技能与授权模型，不写掌握度。
  试卷复用 `runtime/host/classroom-workbook/takeaway.ts`，先提交一级受助记录，再返回问题。
  封闭练习在交卷前由 `modules/activity/commands/help-exposure.ts` 复核封存题源、题项和预留卷面，不提前释放答案。
- **桌面透镜**　`surfaces/web/src/shell/DeskLens.tsx` 统一装配三槽位，`CompanionLensSlot.tsx` 管理聚焦与引用，
  `BacktraceSlotView.tsx` 展示双轨证据，`CompanionCorePane.tsx` 由侧栏与同伴完整页共用。
- **对话节拍**　`modules/learner/views/dialogue-pacing.ts` 只读推导四态。书写留白仅在本地生效，提交后由同伴与课堂共享动态 B1，沿用人格事实与防剧透红线。
- **校园共驾**　`manage_activity` 的核销和过载操作以 `companion` 身份调用 `plan.recordSchoolRule`。它只接受 `expectedRev: null` 和上述两种规则。命令成功后返回 `undo_token`、规则 ID 和修订号。「今天」按读到的规则 ID、类型和修订撤回，沿用学习者的 `plan.saveRule`。
- **宿主写入边界**　验算产物由 `activity.recordCalcArtifact` 写入，复核建议由 `companion.proposeLiveOverlay` 以可读作答为依据写入。订正复测需复验变式边、题目版本、可发状态和既往曝光，经题库组卷命令发放可打开的练习。宿主 API 不导出 `applyFactWrites`。
- **同题卡壳再定位（MAN-165）**　单题展示回执按既有连续失败口径核验母题、战略取舍和战役。仅在来源齐备且允许提示时返回一句定位。
  `companion.recordBypass` 的单题放行仅保存题源标识与时间，复用园艺撤销日志，不参与错因推导或考试归因。
- **独立作答证据**　宿主在同一授权快照中按需复核展示与帮助记录。Learner 按提交、修订、题项和概念对齐见证，选题和迁移桥共用事件投影。迁移桥至少需要两条不同、可评分且无反驳的独立证据。教材引子只取作答投影。
  `modules/activity/views/backtrace-evidence.ts` 从获准的原卷、材料和知识边读取跨场依据。自编题以原卷与题项定位。
  `runtime/host/knowledge/graph-mastery-read.ts` 为图谱与「今天」稳态提示共用掌握度读取，沿用独立作答与 cognition@6.1。
  `runtime/host/research/memory-overview.ts` 复用同一快照的最终题位证据与获准事实，仅用快照复核整卷材料、题位共享来源及作答附件，按提交修订、题位和概念计独立样本。成长镜沿用作答时间，申诉改判不追加样本（MAN-508）。
  同题已有批改反馈时，`modules/activity/views/{evidence-read,concept-evidence}.ts` 单独保留已核验题面展示、无提示和答案暴露的重做凭据。
  `modules/learner/views/record-flow.ts` 仅用它闭环同题更早的作答错因，保留演变记录，不向认知引擎追加独立样本（MAN-311）。
- **FIRe 先修线索（MAN-249）**　图谱、学情和母题回执沿用作答事实标识及其真实修订号。学情独立展示 FIRe 徽标，先验仅取 cognition@6.1 的输出。
- **认知反驳与考前预估（MAN-153）**　图谱、学情、考前预估和活教材共用经用途复核的认知反驳证据。
  考前预估将反驳修订列入清单。撤回使依赖的旧结果失效，`kernel/src/derivations/settled-value.ts` 在成功发布新结果时清除槽位错误。
- **生成任务恢复（MAN-290）**　教材、出题和入门规划复用传输层 `onActivity`，收到数据才推进流式进度，保留首字、空闲和 240 秒停滞检测。
  端点取消时，只有确定尚未调用模型或本机零费用的未结算尝试可释放。进程中断时，只有同一 Temporal 活动的更高尝试序号可接管带本机零费记录的 `started`。
  接管须复核输入、授权与删除水位。付费或来源不明的在途请求继续阻断重发，已完成结果复用。
- **视觉识别**　交入、拍回及 PDF 诊断在 `runtime/host/core/intake-vision.ts` 与备课共用 `runtime/host/core/endpoint-kit.ts` 的 `authorizedFetchChannel`，每次发送在锁内复核权限。备课涉及外部来源时，每次发送（含修复）及成课交付前先在锁外确认远程访问，再在锁内复核同一资源、版本与授权摘要。
  交入识别在可能发送前按工作和代次认领，同代活动不重复外发。每页返回后独立复核任务与原件，在锁内按原件版本和页码幂等保存已知用量。发布前再次复核接收方和授权。
  模型或授权变化时，原命令只为仍可写、同版同代的待办保存中止原因，保留先前归档的页面和更正，文档修订与作业完成同事务提交。
  遗留待办仅在对应工作已结束或不存在时显示恢复入口。本人重新核对接收方后，重试事务复核工作状态，申请新代次。接收方确认仅限本次选页，结束后清除凭据。剩余页重试需再确认，续拍新页先走本机识别。
  PDF 诊断沿用拍回作业。HTTP 返回 202 和代次，按代次查询不派新任务。仅显式新代次可跳过既有空回执。
- **教学工具与提示词**　`executors/teaching/learning-tools.ts` 注册唯一 Python 工具 `run_sandbox`。
  标题、备课及蒸馏的指令由 `executors/teaching/teaching-skills.ts` 从 `skills-md/` 加载。
- **回合暂存**　`runtime/host/core/dialogue-pacing.ts` 将草稿摘要与焦点摘要作为会话本地效果随回合提交。
  读取只认 15 分钟内的记录，草稿随终态清理，后续写入按容量和过期时间回收。
- **拍回识别**　上传与耐久排队共用事务。`paper-return-vision-v1` 由 Temporal 恢复。整页定位和单题细读各自禁用空结果及截断自动重发。按原件和作业代次认领效果。课堂以教学授权绑定卷面指纹，不作为存储用途输入。拍回与 PDF 诊断逐次发送前在锁外确认远端见证，在锁内复验原件、发放依据与视觉路由授权，回写前再次核验。原件预处理、远端核验或锁内检查失败时，`cancelUnsent` 先封闭本次传输入口。仅在确认从未调用传输函数时，`kernel/src/work/effects.ts` 才释放本次未发送凭据。暂时失败保留原作业重试。已收到的有效结果先保存为效果回执，再核验远端授权。核验暂时失败时复用回执，不重复发送，撤权后不得发布。已有有效回执时，Temporal 终态活动最多核验三次。来源持续不可用则阻塞，用户显式重试时先复核授权。指纹相同才用 `resumeBlockedWork` 保留代次与回执并更换出箱标识。指纹改变时通过 `hasUnsettledSessionEffect` 核对发送记录和擦除回执，确认无未决发送才申请新代次，PDF 各阶段的发送凭据随之隔离。领取、发布和终态清理均核对本次投递标识，迟到的旧活动不能结束新投递。结果修订和完成作业同事务提交。已发送而结果不明时，记录 `effect_outcome_unknown`，禁止自动重发及人工另起代次。仅在无在途作业且无未决发送时，显式重试可通过 `renewScope` 更新依据并申请下一代。
- **HTTP 请求体限制**　`runtime/host/core/http-kit.ts` 的 `readHttpBody` 统一执行大小上限。声明超限时直接拒绝进入业务处理，最多用 100 ms 丢弃在途字节后返回 413，避免连接重置吞掉响应。
- **HTTP 校验回执**　400 响应包含中文 `error` 与机读 `code`。可定位到具体字段时附带 `field`，嵌套字段使用点分路径，如 `conceptIds.0`。
- **有界进程与代码执行准入（MAN-200）**：`executors/code-sandbox/process.ts` 的 `runBoundedProcess` 是 timeout / 输出上限 / abort / 进程组 kill / clean env / POSIX rlimit 的唯一实现；`runner.ts` 的 `resolveCodeSandboxRunner(env)` 是镜像、unsafe 进程模式与生产拒绝的唯一准入。`document-extraction` 的 Swift/sips 与 `teaching/python-ast-check` 必须复用它，不得再裸 `execFile`/`spawn` 造第二套有界进程；容器生命周期（`container.ts` 的 `docker run`/`rm`）保留独立。
- **同一快照读取当前事实**（MAN-91）　只需 ID 时使用 `listFactIds`。同时使用当前修订、正文或状态时使用 `kernel/src/commands/fact-queries.ts` 的 `listLiveFactRows`。按 ID 集合或当前修订的 JSON 字段筛选时也排除撤回和删除标记。返回的用途取事实与当前修订的交集。指定用途时至少有一项须命中交集，显式空列表不匹配任何事实。`listRevisionProvenance` 按事实与修订号返回时钟及初版作者。历史版本、命令来源和对外发送前的授权复验仍走专用入口。
- **宿主读取原语（已归位）**：`runtime/host/core/studio-reads.ts` 与 `memory-claims.ts` 已删除（MAN-198）；`openObjective*`、`listPinnedTeachingMetadata`、`readCurrentTeachingFeedback`、`listTurnArtifactIds`、`listExternalSourceRevisions`、`readPaperReturnAssignment`、`findTextbookEditReceipt`、`listKnowledgeEdgeCandidateIds` 等纯只读投影全部下沉为 `modules/{activity,capture,companion,content}/views/*`，宿主只保留薄装配与授权。新增读取不得回堆宿主；后续读取原语按 [ADR-0018](adr/0018-host-deep-import-boundary.md)、`MAN-91` 与 `MAN-175` 继续走模块视图。

- **收工信号（MAN-182）**　Python `stopping_signal.fatigue_kind` 随已复验的 C5 B6 早停信号直读到「今天」。
  收工卡在考前使用通用文案。关怀暂停期间「今天」只展示休息与支持入口。
- **离线支持与关怀暂停（MAN-117）**　`surfaces/web/src/shell/CrisisSupportSheet.tsx` 随应用壳预缓存，指引固定在本地。
  `surfaces/web/src/shell/care-pause.ts` 复用 `runtime/host/core/care-pause.ts` 的暂停状态。历史回合只触发复核。
  应用壳用 `data-calm-deescalate` 关闭动效，暂停期间 `surfaces/web/src/shared/cloud-tts.ts` 的共享播放器也停止朗读和预取。

**MAN-299 即时追问**　同伴、教材追问和课堂聊天共用 `ask_learner`。每回合最多挂起两次。
MAN-381 每次调用模型前，Agent 将实际开放的工具名传给上下文投影。停问（含封卷）撤下追问，作品挂载仅允许静态展示（素材限图片，音频会产生跟读入口），宿主对常驻和旧入口一并复核，其他工具仍按各自授权执行。正常轮次的本地探索控件不代表可以提交。成功挂起期间由页面接管作答，恢复时先前的作品操作权限视为未知，主动跳过后不重发。挂载写入后无法确认作品可用时，本轮不再重挂。
作品写入后复用 `runtime/host/classroom-workbook/presentation-store.ts` 的会话投影，只有本轮开放的动作能作为操作依据。旧回执和展示图不代表有待答题卡。
MAN-368 在 MKX 校验和绑定检查后从常显题干生成公开摘要，旧调用的独立 fallback 不参与生成。
常显的静态 Formula 和 Metric 按阅读顺序进入摘要。Metric 只取实际展示的静态标签、值、单位和变化量，不读取被值替代的子内容。
题干含动态插值、SymVal、需格式化的 Metric 或无法安全转写的公式时，工具返回题干修复提示，避免丢失已知条件。
公开摘要按渲染器的数学分段逐段校验正文、标题、数值和兼容占位文字。行内和独立公式共用可见命令白名单，拒绝 TeX 注释及可隐藏参数的命令。
题干文字应从文档顶层、布局循环、切换面板和条件显示区域移到常显 Card 内。Stage 内的 Repeat 仍用于绘图，不从图元提取题干。
图形、精简、辅助说明和回执共用题设。出题时把已知条件、参照物、操作和任务写入题干，待判断关系和评分依据留在私有侧。
作图的已知点坐标由公开题干给出。画布说明只列坐标范围和轴向，避免从图元推断并公布被遮挡的点或待求位置。
MAN-367 复用第 6 项 MKX 校验器的枚举规则，仅将已核准的标签、属性和建议值带入 `invalid_args`。
同伴按第 2 项的回合调用计数限制追问，失败耗尽次数后撤下工具，改用纯文字续讲。
会话 SSE 的 `interaction_prompt` 只公开题面与作答位。由 MKX 捕获后，通过 `POST /api/interactions/:checkId/respond` 提交或跳过。
`activity.recordInteractiveCheck` 在同一事务内写入轻量事实、登记回复、索引获准的摘要并重新投递原教学工作。
Temporal 工作进程复用原工具调用标识恢复。自评、未判定和跳过不进入掌握度。
只有单知识点、首轮无提示且可离散核验的冷诊断可以作为独立见证。仅本轮材料不启用耐久追问。

### 跨包冻结契约（`.swarm-contracts/FROZEN.sha256`）

MAN-239 保留现有签名范围。`packages/contracts` 内的 `index`、`answer-control`、`skill-spec`、`agent-harness`、`json-repair` 和 `source-ref` 是尚未冻结的六个源文件。检查单列实际缺口，新增源文件须冻结，禁止把已有缺口换名、另设别名或通过条件导出指向包外。

由 `pnpm check:contracts` 强制校验（29 份核心跨包协议，含 8 份 `packages/contracts/*` 真实契约源文件，自动拒绝未冻结底层目标的纯重导空壳；变更须经正式契约评审与重签）：
- **C1 认知边界**：`cognition@6.1` 输入/输出契约与三态信念（`observed | prior_belief | unknown`）
- **C2 呈现与判分桥**：GenUI 4.0 `MkxDocument` 与受控 `InteractiveArtifact` 载荷
- **C3 耐久执行与车道调度**：`kernel/src/durable-jobs.ts`、`kernel/src/db/notifications.ts`、`executors/temporal/src/{lanes,worker-loop}.ts`
- **C4 记忆检索与画像边界**：4 路检索、水位隔离与 `memoryHold` 守卫
- **C5 唯一上下文装配器**：`LearnerContextAssembler`（`B0–B9` 表面预算掩码，块号与块目录以 `packages/contracts/learner-context.ts` 的 `ContextBlockId`/`CONTEXT_BLOCK_CATALOG` 为准；`modules/companion/views/learner-context-assembler.ts` 负责 `STATIC_BLOCKS` 局部映射、窗口、水位和回退策略，`runtime/host/knowledge/learner-context.ts` 负责读取与逐条撤权复验）与 `prompt-composer.ts`
- **教研团、宿主路由与飞轮握手契约**：`kernel/src/faculty-flywheel-contracts.ts`、`runtime/host/core/{context,routes}.ts`

---

## 6. 工程门禁（Anti-Goodhart Gate v2）与停止信号

### 6.1 唯一行数与语义棘轮口径

所有目录的行数基线与语义违例基线**唯一记录于 `scripts/ratchet-baselines.json`**。
18 项语义棘轮与单文件上限保持 Shrink-Only 单调只降不升，严格硬阻断。
按 [ADR-0040](adr/0040-advisory-package-line-budgets.md)，包级总行数 `lineBudgets`
在 `lineBudgetsMode: "advisory"` 下仅作提醒，`--release` 不再自动收紧。
文档只规定架构硬顶与收口目标，§6.1.1 债务账本另记快照日期、目标与期限。
任何 PR 不得夹带 `recalibrate baselines` 手改基线。上调、新增或删除数值叶时，
本次新增或修改的 `docs/adr/*.md` 正文须显式提及相应桶或子键，由 `pnpm check:baseline-direction`
校验，见 [ADR-0021](adr/0021-baseline-raise-requires-adr.md)。

- **单文件硬顶（硬阻断）与包级软观测（`advisory`）**：
  - `kernel/`、单个 `modules/*`、单个 `executors/*`：**单文件**硬顶 1,380 行（`lineBudgets.singleFileMax`，硬阻断，见 [ADR-0043](adr/0043-tighten-single-file-caps.md)，由 `scripts/check-structure.mjs` 的 `checkStructure` 在收集行数后逐文件判定）；包级总行数 `lineBudgets.{kernel,modules,executors}` 在 `lineBudgetsMode: "advisory"` 下仅作软观测。行号易漂移，以符号为准。
  - `runtime/*` 全部子包合并总计受 `lineBudgets.runtimeTotal` 软观测，防止通过拆包绕过。
    单文件上限 `singleFileMax`、宿主内部分层与 18 项语义棘轮保持硬阻断。
  - `packages/contracts/`（零外部依赖）与 `packages/presentation-runtime/`（零外部第三方依赖，仅可依赖 `@mangekyo/contracts`）：包级基线 `lineBudgets.{packagesContracts,packagesPresentationRuntime}` 处于软观测模式，单文件受 `singleFileMax` 硬阻断约束。
  - `surfaces/shared/` 与 `surfaces/web/`（含 TS/JS 与 CSS）：`surfaces/web/` **单文件**硬顶 ≤ 1,100 行（`lineBudgets.surfacesWebFileMax`，硬阻断，见 [ADR-0043](adr/0043-tighten-single-file-caps.md)）；包级基线 `lineBudgets.{surfacesShared,surfacesWeb}` 处于软观测模式。
  - `pnpm check:test-budget` 按 [ADR-0045](adr/0045-lean-high-signal-test-ceiling.md) 统计 TS/JS 与 Python 非空测试占比。
    全仓达到 10% 预警，达到 12% 或 `webInteractiveTestFiles === 0` 硬阻断。
    取代 [ADR-0029](adr/0029-test-architecture-gates.md) §2 旧下限，保留其余条款。
    `check:structure` 独立阻断新增或修改的测试代码行超过 120 字符，以及 `test/fixtures/` 下 H 类文件缺少两个静态测试调用方。存量例外见 ADR-0045。
- **`lineTargets` 已删键**：`scripts/ratchet-baselines.json` 不包含无依据的绝对规模「长期目标」键，不参与 `check:structure`、`ratchet:down` 或 CI；文档、PR 说明与验收**不得**再把旧目标数字当成承诺或门禁。当前唯一硬阻断行数门禁是单文件上限（`singleFileMax` / `surfacesWebFileMax`），包级 `lineBudgets` 按 [ADR-0040](adr/0040-advisory-package-line-budgets.md) 处于 `advisory` 软观测。
- **复杂度信号仅手动参照**：`pnpm lint:complexity`（Biome cognitive complexity，告警后仍退出 0）与 `node scripts/hotspot-report.mjs`（own McCabe + 30 天变更）**不接 CI、不进 `release:prepare`、不构成门禁或验收**；只用于重构排序参考。
- **18 项语义防作弊棘轮**对应 `scripts/ratchet-baselines.json` 的 `semanticRatchets` 下 18 个子键。
  第 16–18 项是 [ADR-0051 §1.3](adr/0051-unified-compute-storage-platform.md) 的 Kagami（镜心）门禁。
  1. `fakeModuleExports`：指向非真实 `facts/`、`slots/`、`views/` 文件的伪模块导出。
  2. `nonKernelRawSqlCalls`：`modules/*`、`runtime/*`、`executors/*` 内的裸 `.query(...)` 调用。
  3. `nonKernelCoreDmlWrites`：内核外对 `facts / fact_revs / derivations / slot_state / effects / work` 的直接 DML 写入。
  4. `smuggledHostFiles`：伪装塞入 `modules/*` 或 `kernel/src/` 的 `*-host*` / `studio-*` 文件。
  5. `modulePortsBags`：模块内禁止 `*Ports` / `*Deps`，并按声明、接口继承、文件内别名与匿名参数检查多回调依赖袋，含读取上下文混装独立服务的双回调形状。函数参数也不得用 `Record<string, any>` 或等价的字符串索引签名隐藏依赖。外部未知值可用 `unknown`，读取前须收窄。
  6. `studioServiceLocatorCalls`：`runtime/*` 内的全局服务定位器调用。
  7. `overlongCodeLines`：全层生产代码（含 `surfaces/web`）按 AST 排除注释与字面量。新增或修改代码遵守 Biome 行宽（至多 140 字符），同文件完全相同的旧行只能按原次数抵扣。沿用基线方向的比较点，明确指定的基点或推送旧提交不可读时失败。无比较点时用本地 HEAD 检查工作区。无 Git 的源码包仅执行全量 220 字符硬上限。
  8. `runtimeHostLayerViolations`：`runtime/host/{core,knowledge,research,classroom-workbook,companion}` 内部违反 `core → knowledge → research / classroom-workbook → companion` 拓扑的反向或同 rank 跨层互导；相对路径与 `@mangekyo/runtime-host/<layer>/*` 自包子路径均解析回 `runtime/host/` 内部文件后按同一 rank 规则判定，外部 `@mangekyo/runtime-*` 包不误伤。测试、fixture 与生成物对该生产棘轮显式豁免（`isSourceFile` 仅审计生产源文件）：`runtime/host/**/test/**` 的跨层 import 属测试场景搭建，不计入本棘轮；跨层测试依赖改由独立零容忍 `testLayerInversions` 门禁审计（见 [ADR-0029](adr/0029-test-architecture-gates.md)），不在本棘轮计分。
  9. `moduleRootSubpathExports`：`modules/*/package.json` 暴露在五构件（`./facts/*`、`./slots/*`、`./views/*`、可选的 `./blocks/*`，私有命令与推导器另有独立禁令）及包根 `.` 之外的非规范 subpath 导出。
  10. `webRawFetchCalls`：`surfaces/web/src/` 中绕过唯一传输层 `surfaces/web/src/api.ts` 的散落裸 `fetch()` 调用。
  11. `webAltTransportCalls`：`surfaces/web/src/` 中绕过唯一传输层 `surfaces/web/src/api.ts` 的原生 `XMLHttpRequest` / `EventSource` / `sendBeacon` / `WebSocket` 调用及静态别名绑定（见 [ADR-0034](adr/0034-web-transport-gate.md)）。
  12. `hostDeepInternalImports`：`runtime/host/` 生产源码（`SOURCE_EXTENSIONS` 8 种扩展名：`.ts`、`.tsx`、`.mts`、`.cts`、`.js`、`.jsx`、`.mjs`、`.cjs`）中以相对路径深引 `modules/`、`executors/`、`kernel/` 内部文件的 import/export（含 type-only；分 `modules`、`executors`、`kernel` 三个独立 Shrink-Only 子计数，合法宿主引用面与分期目标见 [ADR-0018](adr/0018-host-deep-import-boundary.md)）。
  13. `moduleRootFiles`：`modules/*` 根级（深度 1）仍停留在五构件目录之外的生产源文件数，按模块独立 Shrink-Only；排除包入口（`module.ts`/`index.*` 及 `package.json` `exports["."]` 目标）、测试、fixtures 与生成物。聚合目标：**v0.18.0 前 ≤100**（`check:structure` 输出的 `rootFiles=` 之和，`MAN-174` P4，已提前达成 0），**发布后愿景 0**（`MAN-176`）；即时强制仍是逐模块 Shrink-Only，**禁止**写成「目标 6」，也不得把发布后愿景 `0` 当成 v0.18.0 门禁。
  14. `dangerousHtml`：全层生产 TS/TSX 中的 `dangerouslySetInnerHTML` JSX 属性、对象属性与属性读取；原始 HTML 注入必须改走 `MathText`（KaTeX）或 `ArtifactView` 单一真相路径，公式与教材块不得自行拼接 KaTeX HTML（`MAN-174` P3）。
  15. `htmlSinkWrites`：全层生产源码文本级的原始 HTML sink 写入，匹配 `innerHTML`、`outerHTML`、`insertAdjacentHTML`、`document.write`、`createContextualFragment`，用于兜住 AST 看不到的字符串脚本；v0.19.0 前已清空至**零白名单**（全仓生产源码零豁免，含原 `micro-canvas-kit.ts` 与 `runtime/host/core/http-kit.ts`，`MAN-237` / `MAN-260`，见 [ADR-0037](adr/0037-dangerous-html-ratchet.md)）。
  16. `kagamiSingleSchemaOwnership` 禁止在内核指定的权威入口外建表、临时表或物化视图，覆盖 `SELECT INTO`。
  17. `noAdHocDataCaches` 禁止宿主与执行器私建模块级可变缓存，禁止宿主绕过平台写本地文件。
  18. `noBypassKagamiFullScan` 统计宿主读取整份学习流快照、无界读取活事实及透传这些入口的行为，只准递减。

**独立零容忍测试层门禁**不计入上述 18 项 Shrink-Only 棘轮，也没有基线。
`testLayerInversions` 审计测试和 fixture 的静态与字面量动态导入。
允许向下依赖真实实现（`kernel ← executors ← modules ← runtime ← surfaces`），
禁止 `kernel -> modules`、`kernel -> runtime`、`modules -> runtime`、`shared -> modules`。
目标命中 `tests?/__tests__/fixtures/samples` 或 `.test/.spec/.contract` 的辅助文件属于测试脚手架白名单。
违规直接失败，须通过测试归位或拆分修复，见 [ADR-0029](adr/0029-test-architecture-gates.md)。
`scripts/acceptance/**` 的 v0.15 journey/red-team 套件属于可选 nightly 车道，不进入普通 PR 门禁。
`schema-migrations.pg.test.ts` 守卫内核迁移 v1→latest schema 等价与版本连续。

#### 6.1.1 债务账本

目前仅第 18 项 `noBypassKagamiFullScan` 尚未清零。
`runtimeHostLayerViolations` 已由 #523/#527 清零，`moduleRootFiles` 六模块基线与实测均为零。
基线数值以 `scripts/ratchet-baselines.json` 为唯一权威，目标与期限以实测值和 `MAN-*` 工单为准。
任何缩减都必须附 `pnpm check:structure` 前后子计数。

| 棘轮 | 棘轮基线 / 实测（2026-12-19） | 目标 | 期限 / 票 |
| :--- | :--- | :--- | :--- |
| `noBypassKagamiFullScan` | 基线 87，实测 87 | 每次拆除旧路径同步下调，最终清零 | ADR-0051 P6，MAN-677 |
| `hostDeepInternalImports` | 基线 `modules` 0 / `executors` 0 / `kernel` 0；实测 `0/0/0` | 维持 `0/0/0`（Shrink-Only，新增即失败） | 基线已由 `094d3ec3`（PR #577）收紧；`kernel` 4 条由 `614f93e5` 收口至 `@mangekyo/kernel/host-api`（原 `runtime/host/core/context.ts:20,21`、`runtime/host/core/routes.ts:6,7`）；`MAN-175`、`MAN-210`、`MAN-192` |

**`moduleRootFiles` 愿景跟踪（不在本账本）**：六模块基线与实测均为 `0`（`pnpm check:structure` 输出 `rootFiles=0`），债务账已清，不再列为「未清零」；仅保留发布后愿景 `0` 的长期口径（`MAN-174`、`MAN-176`），任何新增根级生产文件都按第 13 项的 Shrink-Only 断言直接失败。

账本不构成新增许可：所列棘轮均为 Shrink-Only，新增违例直接失败；已清零项不得回涨。`hostDeepInternalImports` 三子桶基线均为 `0`、实测 `0/0/0`，已随实测收紧，无需再等 `release:prepare` 下调；后续任何回涨都会被 Shrink-Only 直接判定失败。

- **其他结构守卫**：`approvedPackages` 白名单（禁止私建未审批包）、全层反压行检测（含 `surfaces/web`，禁止 ≥3 条可执行语句挤在同一行）、AST 级 `no-orphan-wiring`（审计命令/推导器/工具/路由可达性）。

### 6.2 必跑命令与停止信号

- **提交前必跑**：`pnpm check:contracts`、`pnpm build:kernel && pnpm typecheck`、`pnpm check:structure`、`pnpm check:architecture-map`、`pnpm check:baseline-direction`、`pnpm check:test-budget`、`pnpm test:boundary && pnpm test`（涉及锁/并发/迁移改动加跑真实 PostgreSQL `pnpm test:pg`）。
- **发版准备**：在从 `origin/main` 切出的 `release/vX.Y.Z` 分支运行 `pnpm release:prepare`（内含完整 Anti-Goodhart Gate v2，最后才跑 `pnpm ratchet:down`）。release PR 的 `check:baseline-direction` 由 CI 注入 `MANGEKYO_RATCHET_RELEASE=1`，仅在全部变更叶子都是数值下调时豁免；普通 PR 不注入该变量、不得运行 `ratchet:down`、不得提交基线变更。release 合并后的 main push 以 `MANGEKYO_RATCHET_POST_MERGE=1` 复核，同样只放行纯数值下调；上调、新增、删除或其他变更仍须 ADR 覆盖。
- **遇到以下信号立即停止并按 [PRD §11](PRD.md#11-风险与推翻条件) 报告**：
  - 需求无法用 3 种领域数据 + 5 种模块构件 + `runtime/*` 薄装配表达；
  - 同一领域规则出现在两个模块，或填充任务被迫改动内核表/路由/另一模块内部；
  - 为局部任务不得不引入兼容旁路、第二写入路径、全局服务定位器或新登记表；
  - 新增执行环境或适配器需要改动 `modules/*` 代码。

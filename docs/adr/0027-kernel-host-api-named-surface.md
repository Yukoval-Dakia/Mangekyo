# ADR-0027：kernel `host-api` 最小命名公共面与宿主装配归位

2026-12-10｜已采用（`MAN-199` 执行 `MAN-192` B1 的后续 B2；关联 `MAN-174`）。

## 背景

`MAN-192`（B1）把 `runtime/host` 相对深引 `kernel/` 的数量从 **250 降到 148**，并把 `@mangekyo/kernel/host-api` 正式作为 package subpath 暴露。但 `kernel/src/host-api.ts` 仍以 `export * from './index.ts'` 转出内核领域根的全部符号：实测 **477 个导出**，其中宿主只实际使用 **236 个**，其余 241 个随 `export *` 一并暴露。后果有两个：

1. 宿主接缝不可审计：任何人往领域根加导出，都会自动进入宿主公共面。
2. 公共面与消费证据脱节：宿主不用的领域符号也成了宿主 API 的兼容负担。

B2 要求：禁止 `export *`，按宿主实际 import 精确命名转出；删除宿主未使用的导出；把宿主仍深引 kernel 内部的 8 组（work 47、loader 33、journal/read 13、revalidate 9、schema/db 5、isUnedited 3、contracts 3、propagation 1）收口到公共面；目标 `hostDeepInternalImports.kernel ≤ 35`；不删宿主仍在用的符号、不改行为、不抬基线。

## 决定

### 1. `host-api` 只做显式命名转出

`kernel/src/host-api.ts` 不再包含任何 `export *`，按宿主实际 import 逐名转出：

- 领域根已导出的宿主符号从 `./index.ts` 具名转出；
- 宿主专用符号（`Db`、`SnapshotOptions`、`LoadedModule`、`DurableJobManager`、work 原语等）从各自实现模块具名转出；
- 导出面从 **477 → 234**（宿主生产与测试实际 import 的并集），未使用的 243 个导出不再从宿主入口泄漏。
- 纯类型导出必须带 `type` 修饰：PG 车道以 `tsx` 直跑源码，未标记的类型再导出会变成运行时幻影导出（本票 CI 已实际捕获）。

`host-api` 仍是宿主唯一的内核附加接缝；模块与执行器继续只能使用包根 `@mangekyo/kernel`。

### 2. 宿主装配从 kernel 归位到 runtime/host

`kernel/src/host.ts`（65L，`createLearnerHost` / `HostCommandInput` / `LearnerHost`）是纯宿主装配：仓库内只有 `runtime/host` 的 8 个生产文件消费，`modules/*`、`executors/*`、`surfaces/*`、`packages/*` 零引用。它从 kernel 移到 **`runtime/host/core/learner-host.ts`**，包根与 `host-api` 不再导出这三个符号。

理由：

- ADR-0013 已裁定「多步编排与宿主装配归 `runtime/*`」；`kernel` 负责事实、推导与命令原语，不应沉淀宿主 facade。
- 具名转出让 `host-api` 从 25 行增至 67 行；kernel shrink-only 上限只剩 2 行余量。归位后 kernel **7832 → 7808L**，不修改 `scripts/ratchet-baselines.json`，也不靠压行/删注释过关。
- 该文件原本就以 `host` 命名却未匹配 `*-host` 门禁，属于历史漏网；归位后宿主装配回到合法位置。

### 3. 深引收口与剩余债务

B2 只迁移已枚举的 8 组宿主深引；以下 35 处保留为后续批次债务（≤ 上限 35）：

| 目标 | 数量 | 原因 |
|---|---:|---|
| `kernel/src/lifecycle.ts` | 11 | 未在本批枚举 |
| `kernel/src/derivations/gather.ts` | 10 | 未在本批枚举 |
| `kernel/src/derivations/candidate.ts` | 7 | 未在本批枚举 |
| `kernel/src/commands/writes.ts`（`applyFactWrites`） | 3 | 本批只迁 `isUneditedCompanionDraft` |
| `kernel/src/host-api.ts`（`core/context.ts`、`core/routes.ts`） | 2 | 冻结契约文件，不修改 |
| `kernel/src/loader.ts`（`core/context.ts`） | 1 | 冻结契约文件，不修改 |
| `kernel/src/export-archive.ts` | 1 | 未在本批枚举 |

`hostDeepInternalImports.kernel` 的 ceiling 保持基线 **148** 不变（实际 35），本 ADR 不抬高任何行数或语义基线。

## 后果

- **正面**：宿主公共面可审计、可按 import 证据收紧；kernel 行数下降 31L；宿主装配回到 runtime；`kernel ≤ 35` 达成。
- **约束**：任何新增 `host-api` 导出都必须有宿主实际 import 证据；`host-api` 禁止 `export *`。剩余 35 处深引按上表在后续批次偿还，冻结文件需随契约流程单独处理。
- **复核**：下一次 `ratchet:down` 窗口把 `hostDeepInternalImports.kernel` 收紧到实际值；若行数继续增长，优先归位宿主专用代码而不是抬基线。

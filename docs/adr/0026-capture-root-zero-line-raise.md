# ADR-0026：capture 根文件归位所需的 views 导出与行数小上调

2026-12-10｜已采用（Owner 授权「行数/契约需要时用 ADR-0021/0023 自行决定并继续」；关联 `MAN-194`、`MAN-174`、`MAN-189`）。

## 背景

MAN-194 要求把 `modules/capture` 的 36 个根级生产源文件按五构件归位：4 个 deriver 实现体、19 个纯投影、2 个纯转发 shim、11 个混合体。按仓库既有约定（对照 `modules/content` 的 `views/*-writes.ts` 与 `views/source-gap-cut.ts`），事实/命令/推导器目录只放 `defineFact` / `defineCommand` / `defineDeriver` / `defineSlot` 声明，其余解析、计划、投影与 FactWrite 构造 helper 归入 `views/`；本批实际把 34 个 helper/实现体移入 `views/`，删除 1 个纯转发 shim，保留 `module.ts` 与 1 个仍被引用的转发 shim。

`kernel/src/loader.ts` 要求 `derivers/*.ts` 顶层文件只能有唯一 default 导出、不得带具名导出；4 个 deriver 实现体（`external-block-work`、`extraction-pipeline`、`extraction`、`public-link`）带有被 slot/host 消费的运行时具名符号，因此按 ADR-0006 的 gather/derive 分离约定落在 `views/`，`derivers/*.ts` 保留原来的声明壳并从 `../views/*` 导入。

`runtime/host/classroom-workbook/capture-papers.ts` 是 MAN-189 已合版本，本批按要求不修改其导入。为让它继续保持现有 15 条根级相对导入可解析，必须在根层保留 14 个单行 `export *` 转发 shim（另 1 个 `paper-process-assessment-view.ts` shim 原本已存在）。此外 `runtime/host/core/context.ts` 是冻结契约文件（`.swarm-contracts/FROZEN.sha256`），本批不得改其 import，因此 `intake-operations.ts` 也保留 1 个根 shim。

## 决定

1. `modules/capture/package.json` 新增合法五构件导出：`"./views/*": "./views/*.ts"`。宿主与执行器测试改引 `@mangekyo/module-capture/views/*`；模块内部改引 `./views/*`。
2. 仅上调：

   - `lineBudgets.modules.capture`：**7282 → 7296（+14L）**

   增量来源：新增 15 个单行根转发 shim（+15L），删除纯转发 `intake-view.ts`（−1L）。移动本身零增行；`moduleRootFiles.capture` 仅下降（36 → 16），不上调。

3. 15 个新增根 shim 中，14 个服务 `capture-papers.ts` 的既有导入，1 个服务冻结的 `context.ts`；待两处解除冻结后一次性改为包导出并删除，删除后应同步 `ratchet:down` 收回本 ADR 的 14L。

## 后果

- `moduleRootFiles.capture` 由 36 降至 16；剩余 16 个全部是上述兼容 shim（含 1 个既有 shim），不是新领域逻辑。
- `hostDeepInternalImports.modules` 随宿主导入改包导出而下降；未新增深引。
- 其他行数桶与语义棘轮本次均不上调；不改变 ADR-0017 的 Shrink-Only 语义，也不改变 ADR-0021 的「上调须引用 ADR」检查。

## 复核

- 复核日：**2026-12-17**（下一次 `ratchet:down` 窗口前）。
- 触发回收条件：`capture-papers.ts` 的根级导入全部迁移为 `@mangekyo/module-capture/views/*` 后，删除 15 个 shim 并下调 `lineBudgets.modules.capture`。

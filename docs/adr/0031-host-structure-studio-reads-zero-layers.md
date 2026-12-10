# ADR-0031：studio-reads 归位与 runtime/host 层 DAG 保持清零

2026-12-10｜已采用（Owner 以「架构优先、不惧怕风险」授权本批宿主结构改造；关联 `MAN-198`、`MAN-91`、`MAN-174`、`MAN-175`）。

## 背景

`MAN-198` 要求宿主真正变薄：把 `runtime/host` 的纯领域投影下沉到 `modules/*/views`，并保持 `runtime/host` 内部分层环为零。`MAN-91` 已在 #523 把 `runtimeHostLayerViolations` 清零；本批只做读取投影归位，不重复搬运宿主层编排。

本批完成：

- **studio-reads 归位**：删除 `runtime/host/core/studio-reads.ts`（349L）与 `runtime/host/core/memory-claims.ts`，把 workspace 目录、课堂 care-pause、artifact 回执、会话标题、回忆交答、turn 来源见证、园艺输入、teaching 写入回执、题库 id、objective 引用、teaching metadata/feedback、turn artifact、外源修订、纸卷回收回执、教材编辑回执与知识边候选等纯只读投影下沉为 `modules/{activity,capture,companion,content}/views/*`；`readActivitySubmissionBirth` 与 `readRevisionData` 归位到 activity views。
- **保持宿主层 DAG 清零**：沿用 #518 activity views、#523 classroom/knowledge/research 编排与 #526 semantic locks 的现有分层，不再搬迁宿主层文件；`runtimeHostLayerViolations` 保持 0。
- **不把深引还款当宿主变薄**：本批同时把宿主对 module 根文件的相对深引改为 package 的 `./views/*` 公开面，但验收只按 `runtime/host` 行数计宿主变薄；深引子计数单独报告。

实测（`pnpm check:structure`）：`runtime` 39,763 → **39,601**；`hostDeepInternalImports` 保持 **114 / 0 / 147**（≤ #526 基线）；`moduleRootFiles` 保持 **0 / 16 / 0 / 12 / 0 / 11（合计 39）**；`runtimeHostLayerViolations` **0**。

本 ADR 记录一次**架构优先批准的模块行数上调**（ADR-0021 要求正文提及桶名）。宿主读取投影下沉新增了模块视图，按「只移语义、不压行、不删除未接线代码」的约束无法在既有桶内自对冲：

- `lineBudgets.modules.capture`：**7296 → 7319（+23L）**（`views/external-source-revisions.ts`、`views/paper-return.ts`）
- `lineBudgets.modules.companion`：**6023 → 6181（+158L）**（`views/objective-evidence.ts`、`views/memory-claims.ts`、`views/teaching-metadata.ts`、`views/teaching-feedback.ts`、`views/gardening-inputs.ts`、`views/teaching-writes.ts`）
- `lineBudgets.modules.content`：**12528 → 12582（+54L）**（`views/turn-artifacts.ts`、`views/textbook-receipt.ts`、`views/knowledge-edge-candidates.ts`、`views/question-bank.ts`）

其他行数桶（含 `runtimeTotal`、`kernel`、`activity`、`learner`、`plan`、`executors`）与全部语义棘轮本次均不上调；不执行全局 `--release`，不借上调掩盖产品逻辑。

## 决定

1. 纯只读投影按事实域归位：activity 事实的读取进 `modules/activity/views`，capture 进 `modules/capture/views`，companion 进 `modules/companion/views`，content 进 `modules/content/views`；宿主只保留薄装配、授权与 HTTP 编排。
2. 宿主只通过模块 package 的 `./views/*` 公开面引用只读投影，不再相对深引模块根文件。
3. 新增 `@mangekyo/kernel/host-api` 公开符号仅供宿主公共入口使用：本批补齐 `readCommandProposals` 与 `LoadedModule` 类型，删除对应宿主深引（不计入宿主变薄）。

## 后果

- `runtime/host` 变薄来自真实语义下沉（studio-reads/memory-claims 删除与视图归位），不以深引还款冒充。
- 本批不改变三色自治、写入单一入口、模块五构件与既有宿主层 DAG 约束。

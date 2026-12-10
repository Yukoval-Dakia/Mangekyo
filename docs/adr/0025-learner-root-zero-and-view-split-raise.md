# ADR-0025：learner 根文件归零与只读值/投影语义拆分的小幅行数上调

2026-12-10｜已采用（Owner 架构优先指令：learner 根文件目标尽量 0；纯读进 `views/`，混合体做真实语义拆分；行数不足时以 ADR 处理并继续；关联 `MAN-194`、`MAN-174`）。

## 背景

`moduleRootFiles` 要求 `modules/*` 根级只保留包入口。learner 在首批 14 个纯只读投影归位后仍有 16 个根级生产文件（`moduleRootFiles.learner = 30 → 16`）。这些文件全部是事实值解析、只读投影或纯治理变换，不含建表、网络、模型 SDK 或环境变量；但它们与 `facts/`、`commands/`、`derivers/`、`slots/` 的声明文件混放，形成 `facts → root` 倒挂。

本次将它们全部归入 `modules/learner/views/`，并对 5 个确实混合了两种职责的文件做真实语义拆分：

- `playbook-values.ts`（事实 schema/值/解析器/状态类型）↔ `playbook.ts`（反思、治理、核验、召回）；
- `open-question-values.ts`（常伴问题事实与命令载荷解析）↔ `curiosity-isolation.ts`（好奇心隔离、回声与现世观察）；
- `study-mark-values.ts`（标词事实/身份/撤回输入）↔ `study-mark.ts`（来源正文打开、句段切片）；
- `vocab-cue-values.ts`（词汇事实/命令载荷/材料正文）↔ `vocab-cue.ts`（选读投影与句段定位）；
- `workbook-review-values.ts`（复查事实/目标/见证）↔ `workbook-appeal-evaluation.ts`（申诉评分与原判对账）。

声明目录（`facts/`、`commands/`、`derivers/`、`slots/`）保持「仅一个默认声明导出」的装载约束，只把共享值与解析器改为从 `views/*` 导入。

## 决定

仅上调：

- `lineBudgets.modules.learner`：**11037 → 11054（+17L）**

该额度只用于上述 5 组语义拆分的导入头、文件分隔与 `export *` 门面；不用于新增业务行为、不改变任何语义。其余行数桶、语义棘轮与 `moduleRootFiles` 基线（learner 30）本次均不上调；`moduleRootFiles` 实测已降至 **0**，按 Shrink-Only 留待下一次 `ratchet:down` 收紧。

## 冻结契约重签

`modules/learner/model-competition.ts` 是 MAN-6 冻结的跨包契约。本次仅把文件移动到 `modules/learner/views/model-competition.ts`（内容字节不变，SHA-256 不变），并因路径调整重签 `modules/learner/slots/model-competition.ts`。`.swarm-contracts/FROZEN.sha256` 只改这两条路径/哈希，不放宽任何契约语义。

## 复核

- 复核日：**2026-12-17**（下一次 `ratchet:down` 窗口前）。
- 若后续 learner 出现真实死代码/重复实现，应优先 `ratchet:down` 收回该 17L；不得把本次上调当作继续增长许可。
- 本 ADR 不改变 ADR-0017 的 Shrink-Only 语义，也不改变 ADR-0021 的「上调须引用 ADR」检查。

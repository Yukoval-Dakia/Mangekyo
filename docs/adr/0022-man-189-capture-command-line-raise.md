# ADR-0022：MAN-189 Path A 的 capture 模块命令行数小上调

2026-12-10｜已采用（Owner 已拍板 MAN-189 走「模块命令替代 kernel 直写」Path A，并批准在 capture 无诚实 offset 时做 ADR-0021 小上调；关联 `MAN-189`、`MAN-174`）。

## 背景

MAN-189 要求命令成为事实唯一写入口，删除 `appendDirectFactRevision` 这类宿主直写 API。Path A 把捕获纸卷的视觉抽取与 PDF 提交修订迁移到 `capture.appendPaperRevision` 命令：

- 命令的 `write` 返回 command-only `restore` 写类型，保留既有 expectedRev CAS、fact schema、purpose/sticky 约束与 `bumpEpoch: true` 语义。
- 宿主不再直接调用 kernel 写函数，也不再产生孤儿 `command_id`。

`modules/capture` 的行数上限此前为 **7266 / 7266（零余量）**。本票新增的命令文件为 16 行；capture 内其余未接线功能（`clarificationRegions`、`openCapturedAssessment`、`projectIssuedPaper`、`paperReturnCoverage` 等）按约束不得删除，也没有其他已确认废弃/重复代码可作诚实 offset。

## 决定

仅上调：

- `lineBudgets.modules.capture`：**7266 → 7282（+16L）**

该额度只用于新增的 `modules/capture/commands/append-paper-revision.ts`，不用于其他 capture 代码。其他行数桶与语义棘轮本次均不上调。

## 复核

- 复核日：**2026-12-17**（下一次 `ratchet:down` 窗口前）。
- 若后续 capture 重构出现真实死代码/重复实现，应优先 `ratchet:down` 收回该 16L。
- 本 ADR 不改变 ADR-0017 的 Shrink-Only 语义，也不改变 ADR-0021 的「上调须引用 ADR」检查。

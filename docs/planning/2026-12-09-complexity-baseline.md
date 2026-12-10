# 圈复杂度基线（2026-12-09）

> 关联：MAN-179（3d：Biome 复杂度 lint 仅告警）。本文件是只读参照基线，不是门禁，也不构成「必须立即重构」的裁决。

## 口径

- 工具：`scripts/hotspot-report.mjs` 的 **own cyclomatic complexity**（McCabe）。嵌套函数独立计分，父函数不承担闭包内部的分支。
- 范围：`modules|executors|runtime|kernel|surfaces|packages` 下的生产 TS/TSX 文件，排除测试与生成文件。
- 变更窗口：最近 30 天（`--days 30`）。
- 基线提交：`246d4a6d`（`origin/main`）；报告窗口：最近 30 天。
- 与 Biome 的关系：Biome 的 `complexity/noExcessiveCognitiveComplexity` 使用 **Cognitive Complexity**（默认阈值 15），与下表的 McCabe 数值不可直接比较。两者是互补信号：Biome 负责本地告警，本表负责给出仓库级排序参照。

## 复现

```bash
node scripts/hotspot-report.mjs --top 20 --md
pnpm lint:complexity
```

`pnpm lint:complexity` 只打印告警并正常退出（退出码 0），仅用于本地排查；不在 CI 或必跑门禁中，告警不会让流水线失败。本次快照共检查 1,533 个 JS/TS 文件，产生 1,304 条复杂度告警（含测试文件），0 条错误。

## Top 20 自身圈复杂度函数

| 自身圈复杂度 | 位置 | 函数 |
|---:|---|---|
| 191 | `surfaces/web/src/shell/DeskLens.tsx:179` | `CompanionCorePane` |
| 165 | `modules/learner/views/record-flow.ts:488` | `indexRecordFlowSnapshot` |
| 142 | `runtime/host/companion/memory-gateway.ts:49` | `collectRecall` |
| 141 | `surfaces/web/src/today-v2/TodaySurface.tsx:112` | `TodaySurface` |
| 139 | `surfaces/web/src/workbook-v2/FocusedQuestionCard.tsx:362` | `FocusedQuestionCard` |
| 134 | `surfaces/web/src/workbook-v2/WorkbookSurface.tsx:79` | `WorkbookSession` |
| 110 | `executors/agent-platform/agent-runner.ts:275` | `runAgentStep` |
| 109 | `modules/activity/concept-evidence.ts:59` | `readConceptAttemptEvidence` |
| 108 | `surfaces/web/src/intake.tsx:107` | `OriginalDetails` |
| 106 | `modules/companion/views/kb-gardening.ts:349` | `buildKbGardeningPlan` |
| 99 | `executors/teaching/skills/companion-skill.ts:305` | `executeCompanionTurn` |
| 99 | `runtime/host/companion/memory-overview.ts:481` | `readMemoryOverview` |
| 92 | `executors/teaching/skills/assessment-skill.ts:67` | `parseAssessmentOutput` |
| 90 | `surfaces/web/src/textbook/TextbookWorkspace.tsx:208` | `Editor` |
| 88 | `runtime/host/knowledge/source-read.ts:155` | `resolveSourceInner` |
| 86 | `runtime/host/companion/memory-overview.ts:257` | `readGlassBoxOverview` |
| 86 | `runtime/host/knowledge/organizer.ts:267` | `<anonymous>` |
| 85 | `modules/plan/maintenance-policy.ts:533` | `planMaintenanceActions` |
| 85 | `surfaces/web/src/main.tsx:199` | `App` |
| 82 | `modules/plan/maintenance-policy.ts:366` | `buildMaintenanceContext` |

## 复杂度分布

| 自身圈复杂度 | 函数数 |
|---|---:|
| <=5 | 18,969 |
| 6-10 | 1,923 |
| 11-19 | 994 |
| 20-29 | 297 |
| 30+ | 243 |

## 使用方式

- 重构、拆分或评审时，优先参考本表与热点报告中的 cross-confirmed 项；高复杂度不等于缺陷，只表示改动成本与回归风险更高。
- 本表是某一提交的快照。后续仅在需要新的参照时重新运行脚本，不把数字写回成 CI 阈值。

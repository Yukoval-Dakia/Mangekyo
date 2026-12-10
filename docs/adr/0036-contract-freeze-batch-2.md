# ADR-0036：跨包冻结契约第二批 B1（wire / pipeline 依赖闭包）

2026-12-11｜**提案（Proposed，待 Owner 契约评审）**｜关联 `MAN-174`、`MAN-175`；承接 [ADR-0016](0016-presentation-runtime-and-contracts-slim.md) 的冻结清单与重导空壳规则、[ADR-0024](0024-memory-assembly-boundaries.md) 的 `recall@1` 契约面，并按 [ADR-0018](0018-host-deep-import-boundary.md) / [ADR-0027](0027-kernel-host-api-named-surface.md) 的接缝口径处理内核转出面。

> **范围**：本 ADR 是 contract-only 记录。本批**只**在 `.swarm-contracts/FROZEN.sha256` 追加 4 条指纹，**不改任何代码、不改 `scripts/ratchet-baselines.json`、不改 `docs/ARCHITECTURE.md`**。`docs/ARCHITECTURE.md` §跨包冻结契约 的「25 份」→「29 份」计数由后续单独一笔更新，避免与本仓进行中的文档 PR 冲突。

## 背景

`.swarm-contracts/FROZEN.sha256` 原有 25 份冻结契约，由 `pnpm check:contracts`（`scripts/check-frozen-contracts.mjs`）校验。该脚本除逐条比对 SHA-256 外，还执行**重导空壳（hollow）规则**：若某冻结文件整篇仅由 `export * from` / `export {…} from` 组成，则其重导目标必须同时出现在清单中，否则判失败并报 `hollow frozen re-export`。

因此冻结清单不能按「单个文件」孤立推进，必须按「依赖闭包」成组推进：冻结一个转出壳，就必须同时冻结它指向的真实契约源。

上一批已把 `packages/contracts/wire.ts`、`packages/contracts/recall.ts` 等 5 份 `packages/contracts/*` 源文件纳入冻结，但其类型基座仍未冻结，留下结构性缺口：

1. `wire.ts` 的 `Json` / `JsonObject` 来自 `primitives.ts`，证据切片类型来自 `pipeline.ts`；
2. 已冻结的 4 份契约文件都直接 import `primitives.ts`。

## 决定

本批 B1 在清单第 25 行 `packages/contracts/recall.ts` 之后追加 4 条指纹，格式沿用 `hash␠␠path`（两个空格），顺序按依赖从叶到根：

| # | 文件 | SHA-256 |
| --- | --- | --- |
| 26 | `packages/contracts/primitives.ts` | `aa62ff1bb10ea0604107da942d7a06e980f1b5f9590fcb4809dbf6e5cb3e00ac` |
| 27 | `packages/contracts/tool-error.ts` | `a270a111e608e4d8da5c6c74dd4a6f185dd7f09e3fc990b860e40de3b5d9f345` |
| 28 | `packages/contracts/pipeline.ts` | `7430516d32761c0a6fe3f12af2aaf31742013f6a0ba0d3ad56c2bc3e19e52d8a` |
| 29 | `kernel/src/pipeline-contracts.ts` | `60214357bea4a347c001490e948c489c0e6f2deb7ab40c5b4b49f833ae9ab33d` |

本批不新增、不重签、不删除任何既有 25 条指纹。

## 依赖闭包理由

实测的 import 图（行号为 `origin/main@0de37287` 状态）：

- `packages/contracts/primitives.ts`：**叶子**，无任何 import。它是 `@mangekyo/contracts` 的公共几何（`Json`、`JsonObject`、`FactId`、`FactSnapshot` 等），也是所有下游契约的最底层依赖。
- `packages/contracts/tool-error.ts`：仅依赖叶 `primitives.ts`（第 3 行取 `JsonObject`）。
- `packages/contracts/pipeline.ts`：第 12 行自 `primitives.ts` 取类型；第 13 行自 `tool-error.ts` 取 `GuidedToolError`、`ToolError`、`ToolErrorCode`、`ToolNext`。
- `packages/contracts/wire.ts`（上一批已冻结）：第 2 行 → `primitives.ts`；第 3 行 → `pipeline.ts`。
- 已冻结文件对 `primitives.ts` 的引用共 **4** 处：`wire.ts:2`、`recall.ts:5`、`learner-context.ts:3`、`faculty-flywheel.ts:2`。

即闭包为 `wire → {primitives, pipeline}`、`pipeline → {primitives, tool-error}`、`tool-error → primitives`、`primitives → ∅`。B1 之后，`wire.ts` 与 `pipeline.ts` 不再悬挂任何未冻结的类型基座，四份「以 `primitives` 为公共几何」的已冻结契约也才真正被指纹覆盖到底。

> 口径更正：任务书表述为「三个已冻结文件引用 primitives」，实测为 **4** 个（上列）。本 ADR 与 PR 证据以实测为准，闭包结论不受影响。

## hollow 规则对 `kernel/src/pipeline-contracts.ts` 的原子要求

`kernel/src/pipeline-contracts.ts` 全文两行，且两行都是纯重导：

```ts
export type * from '../../packages/contracts/pipeline.ts';
export type { GuidedToolError as ToolError } from '../../packages/contracts/pipeline.ts';
```

所以它是一个**转出壳**：按 hollow 规则，单独冻结它必然失败。以临时目录实测（不复用、不污染仓库）：

| 冻结集合 | 结果 |
| --- | --- |
| 仅 `kernel/src/pipeline-contracts.ts` | `ok = false`，报 `hollow frozen re-export "kernel/src/pipeline-contracts.ts": target "packages/contracts/pipeline.ts" must also be frozen in .swarm-contracts/FROZEN.sha256` |
| 追加 `packages/contracts/pipeline.ts` | `ok = true, verified = 2` |
| 再补齐 `primitives.ts` / `tool-error.ts` | `ok = true, verified = 4` |

结论：`kernel/src/pipeline-contracts.ts` 与 `packages/contracts/pipeline.ts` 必须**原子成组**。B1 把它们连同闭包基座（`primitives.ts`、`tool-error.ts`）放进同一次提交，是为满足这条不变量，而非凑数；任何拆开提交都会让 `pnpm check:contracts` 直接红。

## 验证

- `node scripts/check-frozen-contracts.mjs`（等同 `pnpm check:contracts`）：`check-frozen-contracts: OK (29 frozen contract files verified)`
- `pnpm check:baseline-direction`：`OK (base 0de37287833453a5ef12fa3ca31cd39c75f7f04e via origin/main; 0 raise(s), 0 lower(s), 0 addition(s), 0 removal(s), 0 other change(s) covered by ADR)`

本批不改 `scripts/ratchet-baselines.json`，故方向检查的 0 变更是预期结果而非豁免。

## 后续 B2 / B3 暂缓项

**B2：`packages/contracts/index.ts` 桶文件。** `index.ts` 是纯桶，12 行全部为 `export * from './x.ts'`。B1 之后其中 8 个目标已冻结，仍缺 `answer-control.ts`、`skill-spec.ts`、`agent-harness.ts`、`source-ref.ts` 4 个。按 hollow 规则，冻结桶必须一次覆盖全部重导目标，故 B2 是「`index.ts` + 上述 4 个」的原子 5 文件块，需独立一轮契约评审。B1 刻意不碰桶，避免把这 5 文件块的评审面拖进本批。

**B3：已冻结文件背后的内核 / 执行器兄弟文件。** 多个已冻结文件仍指向未冻结的同目录兄弟：`kernel/src/schema.ts → db/types.ts、lifecycle.ts、db/insert.ts`；`kernel/src/durable-jobs.ts → realtime-stream.ts`；`kernel/src/retrieval-tiers.ts → db/types.ts`；`executors/temporal/src/{lanes,worker-loop}.ts → index.ts、ref.ts、worker.ts`。暂缓理由：这些是内核实现侧伴生文件，冻结它们会把契约面实质推进到内核内部，须先裁决「契约边界停在何处」，并与 `MAN-175` 的宿主深引偿还（[ADR-0018](0018-host-deep-import-boundary.md)、[ADR-0027](0027-kernel-host-api-named-surface.md)）统一口径，不能由 contract-only 批次单方面扩张。

**文档计数。** `docs/ARCHITECTURE.md` §跨包冻结契约 现写「25 份核心跨包协议」，B1 后应为 29，且需补列新增的 4 个路径。为避开并行文档 PR 冲突，本批不改该文件，由后续单独一笔更新。

## 代价与风险

- **冻结面从 25 扩到 29**：`packages/contracts/{primitives,pipeline,tool-error}.ts` 此后任何字节改动都需走正式契约评审与重签，普通重构不能再顺手改这三个文件。这是为消除「壳冻结、源未冻结」缺口刻意支付的成本。
- **`pipeline-contracts.ts` 的语义重量大于其体积**：它只有两行，但冻结它等于冻结「内核以 `export *` 转出 `pipeline`」这一事实。若后续按 [ADR-0027](0027-kernel-host-api-named-surface.md) 的 `export *` 禁令方向改为具名转出或直接引用包路径，该条必须重签。
- **基座锁定风险（反向）**：冻结 `primitives.ts` 等同于锁定所有下游契约的公共几何。若将来需要调整 `Json` / `FactId` 形状，改动成本从「改一个文件」升级为「一次契约评审 + 全清单重签」，应按 [ADR-0021](0021-baseline-raise-requires-adr.md) 的范围评估。
- **可回滚**：本批仅向清单追加 4 行，回滚即删除这 4 行，无代码、数据与运行时状态副作用。

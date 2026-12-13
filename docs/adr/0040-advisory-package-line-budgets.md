# ADR-0040 包级行数上限降级为软观测，保留全部语义与单文件门禁

2026-12-13 ｜ 已采用

延续 [ADR-0020](0020-ratchet-cadence-and-line-targets.md) 与 [ADR-0039](0039-private-construct-implementations.md) 的结构门禁体系，修订 `scripts/ratchet-baselines.json` 中包级总行数基线的执行模式，同步更新其中的 `lineBudgetsMode` 与 `note` 字段。

## 起因

[ADR-0039](0039-private-construct-implementations.md)（#603）已经确立了 AST 级只读视图边界（`checkViewBoundaries`）、显式子路径包导出、零容忍 15 项语义棘轮、`testLayerInversions` 与 `no-orphan-wiring` 可达性审计。在语义边界、依赖方向和单文件体量已全面受控的前提下，继续将各包总行数上限（`lineBudgets`）作为阻断门禁，在剩余余量收窄到个位数时频繁触发非架构性阻断，带来了较高开发摩擦，却不再提供额外的架构保护。

## 决定

1. 在 `scripts/ratchet-baselines.json` 新增 `lineBudgetsMode: "advisory"` 并更新 `note` 说明，既有 `lineBudgets` 与 `semanticRatchets` 数值保持不变。
2. 包级总行数上限（`kernel`、`packagesContracts`、`packagesPresentationRuntime`、`runtimeTotal`、`surfacesShared`、`surfacesWeb`、`modules.*`、`executors.*`）在 `lineBudgetsMode: "advisory"` 下仅作软观测：超限时由 `check-structure.mjs` 以 `advisory` 形式输出提醒，不阻断 CI；在 `advisory` 模式下执行 `--update-ratchet --release` 时不再自动向下收紧包级 `lineBudgets`。
3. 以下门禁继续保持严格零容忍硬阻断：单文件上限（`singleFileMax`、`surfacesWebFileMax`）、全部 15 项 `semanticRatchets`、`checkViewBoundaries`、`testLayerInversions`、`no-orphan-wiring`、`overlongCodeLines=0`、`packedStatements=0`、`check-architecture-map` 与 `check-test-budget`。

## 回退

通过新 ADR 将 `scripts/ratchet-baselines.json` 中的 `lineBudgetsMode` 改回 `"enforce"`（或移除该字段），即可恢复包级总行数上限的硬阻断与 `--release` 自动收紧行为；无需数据或运行时代码迁移。

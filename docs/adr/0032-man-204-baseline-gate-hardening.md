# ADR-0032：基线方向门禁补洞与缺失行数桶回填

2026-12-10｜已采用（`MAN-204`，承接 [ADR-0021](0021-baseline-raise-requires-adr.md) 的基线方向审计，不改变 [ADR-0020](0020-ratchet-cadence-and-line-targets.md) 的 Shrink-Only 语义）。

## 背景

`pnpm check:baseline-direction` 此前只审计 `raised` 数字叶。删除一个基线键（`removed`）或新增一个更宽松的键（`added`）都能在 CI 全绿的情况下事实上调上限；`check-structure` 对缺失键回落到 `DEFAULT_MAX_SOURCE_LINES=15000`，其中 `packagesContracts` 与 `packagesPresentationRuntime` 的默认上限分别留下了 646L / 464L 的免审计额度。push 与 schedule 事件又没有使用 `event.before`：当 `origin/main` 已指向当前 HEAD 时，`merge-base(HEAD, origin/main)` 就是 HEAD，方向检查的 diff 恒为空。

本 ADR 记录三类补洞：

1. `removed` 与 `added` 数字叶与 `raised` 同口径：必须由本次新增或修改的 `docs/adr/*.md` 正文提及该桶的完整路径、去掉顶层 section 后的路径或最深层子键名，否则门禁失败；不再允许静默通过。
2. push 优先使用 `GITHUB_EVENT_BEFORE`（即 `github.event.before`）作为 base；PR 继续使用 `GITHUB_BASE_REF`；GitHub Actions 中没有任何可用 base 时显式跳过并打印 `::warning::` 与 `SKIPPED (GATE NOT ENFORCED)`，不再打印 OK。
3. 回填两个缺失的标量行数桶，取值来自 2026-12-10 的 `check:structure` 实测：`lineBudgets.packagesContracts = 3354`、`lineBudgets.packagesPresentationRuntime = 1536`。`singleFileMax=15000` 与 `surfacesWebFileMax=1650` 已存在于基线文件，本批不改动。`shrinkScalar` 遇到缺失键时改为报错并拒绝写入，避免 `--release` 静默跳过。

## 决定

- 方向门禁的 `added` / `removed` / `raised` 三类变更共用同一套 ADR 覆盖规则；只有 `lowered` 与数值不变继续无条件通过。
- base 解析顺序为：显式 `--base` / `MANGEKYO_BASELINE_BASE_REF` / `BASELINE_BASE_REF` → PR 的 `GITHUB_BASE_REF` → push 的 `GITHUB_EVENT_BEFORE` → 本地 `origin/main`。GitHub Actions 中没有 `event.before` 的事件（schedule、workflow_dispatch、新分支 push）显式跳过。
- 新增的两个键只记录当前实测值，不抬高任何既有基线；`kernel`、`runtimeTotal`、`surfacesShared`、`surfacesWeb`、各 `modules` / `executors` 桶与全部语义棘轮均保持不变。

## 后果

- 删除或新增基线键会在 PR 与直推 main 的 push 上都需要 ADR 审计；CI 不再因 `origin/main == HEAD` 产生假绿。
- 新增 `packages/contracts` 或 `packages/presentation-runtime` 代码时，行数上限不再回落到默认值；`--release` 遇到缺键会直接失败，需先补齐实测上限。
- 本 ADR 只收紧门禁与回填既有默认值，不修改任何产品、模块或运行时行为。

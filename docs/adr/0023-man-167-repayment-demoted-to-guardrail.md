# ADR-0023：`MAN-167` 的 `3,093L` 机械还款目标降级为护栏

2026-12-10｜已采用（Owner 2026-12-10 方向）｜关联 `MAN-167`、`MAN-174`、`MAN-176`、`MAN-179`；修订 [ADR-0017](0017-shrink-only-baseline-reset-and-repayment.md) 的「还款义务」与 [ADR-0020](0020-ratchet-cadence-and-line-targets.md) 的 D3 推荐；纳入 [ADR-0021](0021-baseline-raise-requires-adr.md)（上调须引用 ADR）与 [ADR-0022](0022-man-189-capture-command-line-raise.md)（capture `7266 → 7282`，+16L）。

> **范围**：本 ADR 只记录 2026-12-10 Owner 方向，不改脚本、不改门禁、不改 `scripts/ratchet-baselines.json`。`lineTargets` 的删键由 R1 工具负责（见 D4），本 ADR 不代劳。
>
> **2026-12-11 勘误（结论不变）**：`moduleRootFiles` 的当前值只以 `scripts/ratchet-baselines.json` 为唯一权威。自 2026-12-10（基线提交 `616fb8f3`）起六模块上限全部为 `0`，`pnpm check:structure` 实测 `rootFiles=0`，D3 的聚合 `≤100` 已提前达成。D3 与「未做事项」里原记的「基线 182 / 实测 176」是 2026-12-09 及以前的快照，**已作废**，仅作历史记录；D3 的「不得写成 6」与「发布后愿景 `0` 不作 v0.18.0 门禁」结论不变。

## 背景

[ADR-0017](0017-shrink-only-baseline-reset-and-repayment.md) 把一次性的基线重设记成一笔 `3,093L` 欠账：open PR 毛增需求 `2,486L` + 增量 5% 余量 `129L` + 当日手工抬高 `478L`，期限 v0.18.0，票 `MAN-167`。它同时明确了 Shrink-Only 的硬上限（`lineBudgets`）与「`3,093L` 必须在 v0.18.0 前还清」这一**机械还款目标**。

2026-12-10，Owner 明确调整方向：**`3,093L` 不再作为机械还款额度或验收门禁**。理由是：

1. **它不是质量指标，而是某组 open PR 的毛增量快照。** 把它当成必须逐行删回的欠账，会把「删到数字」而不是「改结构」变成最优策略；而压行、改名、伪 `./facts/*` 导出、新增 `*Ports`/`*Deps` 袋早已被明令禁止，继续保留数字目标只会制造隐性 Goodhart 压力。
2. **真实价值在具体缺陷，不在总额。** 值得做的是已审计的死代码（`scripts/no-orphan-wiring.mjs` 的存量白名单）、重复实现、以及热点函数的复杂度（`scripts/hotspot-report.mjs` / `docs/planning/2026-12-09-complexity-baseline.md`），而不是凑够 `3,093L`。
3. **上限已经能兜底。** `lineBudgets` 的 Shrink-Only 仍会阻止无限膨胀；不需要再叠一个「必须还多少行」的额度。

## 决定

### D1：撤销 `3,093L` 的机械还款义务

- `3,093L` 不再是验收标准、不再是 v0.18.0 的还清期限、不再作为 `MAN-167` 的完成条件。
- 删除「v0.18.0 前必须还清 `3,093L`」这类表述；`MAN-167` 改为「按真实缺陷机会式清理」，完成标准是**已确认的死代码/重复实现/热点复杂度被处理**，不是行数达标。
- 本 ADR 不追溯否定 ADR-0017 记录的历史数字（`2,615L` 借入、`478L` 手工抬高、`3,093L` 总账仍是当日事实），只撤销它作为**未来还款目标**的效力。

### D2：`lineBudgets` 仍是唯一可执行的行数门禁

- ADR-0017 的「新上限」列、Shrink-Only 单调只降不升、`singleFileMax=15,000`、`surfacesWebFileMax=1,650` 全部继续有效。
- 任何上调仍须新 ADR 并在正文点名桶/子键（[ADR-0021](0021-baseline-raise-requires-adr.md)）；[ADR-0022](0022-man-189-capture-command-line-raise.md) 的 `modules.capture 7266 → 7282（+16L）` 已获批准，继续有效，不被本 ADR 撤销。
- `MAN-167` 的清理如果让某个桶真实下降，按既有节奏在发版窗口跑 `pnpm ratchet:down` 收紧，不额外造还款额度。

### D3：`3,093L` 之外的文档目标同步收敛

本 ADR 与 [ADR-0020](0020-ratchet-cadence-and-line-targets.md) 的 2026-12-10 定稿一起，统一其余两个漂移目标：

- **`lineTargets`（12,000 / 6,000 / 35,000）**：无依据、无脚本读取的死键，**删除**（ADR-0020 D3 选项 B），由 R1 工具从 `scripts/ratchet-baselines.json` 删键；文档与验收不得再把它当目标或门禁。
- **`moduleRootFiles`**：单一目标为 **v0.18.0 前聚合口径 ≤100**（`check:structure` 输出的 `rootFiles=` 之和，`MAN-174` P4），**发布后愿景 0**（`MAN-176`）；即时强制仍是逐模块 Shrink-Only（数值以 `scripts/ratchet-baselines.json` 为唯一权威，见文首 2026-12-11 勘误），不得写成 6，也不得把发布后愿景 `0` 当作 v0.18.0 门禁。

### D4：复杂度信号仅手动参照

`pnpm lint:complexity`（Biome cognitive complexity，告警后退出 0）与 `node scripts/hotspot-report.mjs`（own McCabe + 30 天变更）**不接 CI、不进 `release:prepare`、不构成门禁或验收**，只作重构排序的手动参照；基线快照见 `docs/planning/2026-12-09-complexity-baseline.md`。

## 后果

- **正面**：`MAN-167` 从「凑够 3,093L」变成「处理真实缺陷」，与 Anti-Goodhart 的方向一致；行数只保留可执行的上限护栏，不再有第二个规模目标；ADR-0020 的 D3 未决项收敛为「删除 `lineTargets`」。
- **约束**：以后不能再用「还欠多少行」来验收；`MAN-167` 的进展要用具体缺陷（死代码、重复实现、热点函数、N+1）举证，而不是行数。
- **风险**：删掉数字目标后，行数可能长期不降。这是可接受的：`lineBudgets` 仍封顶，且「不做无意义删行」本来就是本 ADR 的目的。若未来 Owner 想重新引入规模目标，必须新开 ADR，不能恢复旧 `lineTargets`。
- **与既有 ADR 的关系**：ADR-0017 的一次性重设、上限与 Shrink-Only 语义继续有效，只有「`3,093L` 还款义务」被本 ADR 取代；ADR-0020 的 D1/D2（发版收紧、5% 余量）继续有效，D3 由本 ADR + ADR-0020 定稿收敛为选项 B；ADR-0021 的上调须引用 ADR 不变；ADR-0022 的 capture +16L 不变。
- **可回滚**：本 ADR 只改文档，回滚即删除本文件并撤回 ADR-0017/0020/ARCHITECTURE 的交叉引用；不改任何基线数字。

## 未做事项

- 本 PR **只改 `docs/*`**；不改 `scripts/check-structure.mjs`、`package.json`、`.github/workflows/`、`scripts/ratchet-baselines.json`。
- 本 PR **不删除** `lineTargets` 键；该动作由 R1 工具完成。
- 本 PR **不新增/修改**任何 ADR 编号；ADR-0022 已由 `MAN-189` 占用，本 ADR 为 0023。
- 本 PR **不宣称** `moduleRootFiles` 已达标（当时实测 176 > 100 > 0）。（2026-12-11：六模块上限与实测均已归零，聚合 `≤100` 提前达成；数值以 `scripts/ratchet-baselines.json` 为唯一权威，见文首勘误。）

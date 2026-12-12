# ADR-0020：棘轮节奏、余量与 `lineTargets`——发版时收紧，行数降为护栏

2026-12-09｜**已采用（Accepted，2026-12-10 Owner 定稿，选 B）**（关联 `MAN-180`；承接 `MAN-167`、`MAN-174`，部分修订 [ADR-0017](0017-shrink-only-baseline-reset-and-repayment.md) 的节奏与 `lineTargets` 部分）。

> **状态说明**：本 ADR 已于 2026-12-10 由 Owner 定稿并采用（选 B）。D2 的 `max(50, ceil(actual×5%))` 余量与 release-only 收紧已在 `scripts/check-structure.mjs` 落地，`lineTargets` 已从基线删除。`MAN-217` 已落地显式更新模式、基线冻结、`release:prepare` 与 CI release 注入（release PR 按 `release/` 分支前缀注入；合并后的 main push 仅对纯数值下调放行）。MAN-224 的收敛历史、周期和重开方式见下文 D3。ADR-0017 记录的一次性重设与 `MAN-167` 继续有效；其中 `3,093L` 机械还款义务已由 [ADR-0023](0023-man-167-repayment-demoted-to-guardrail.md) 降级为护栏。
>
> **2026-12-10 Owner 定稿（收敛本文未决项）**：
> 1. **D3 选 B：删除 `lineTargets`**。不再把 `12,000` / `6,000` / `35,000` 的任何形式当作目标、承诺或验收；由 R1 工具从 `scripts/ratchet-baselines.json` 删键。下文选项 A 仅保留为历史记录，被否决。
> 2. **`moduleRootFiles` 单一目标**：v0.18.0 前聚合口径 **≤100**（`check:structure` 输出 `rootFiles=` 之和，`MAN-174` P4），发布后愿景 **0**（`MAN-176`）。即时强制仍是逐模块 Shrink-Only（数值以 `scripts/ratchet-baselines.json` 为唯一权威，见文首 2026-12-11 勘误）；**不得**写成「目标 = 模块数 6」，也不得把发布后愿景 `0` 当成 v0.18.0 门禁。
> 3. **复杂度信号仅手动参照**：`pnpm lint:complexity` 与 `scripts/hotspot-report.mjs` 不接 CI、不进 `release:prepare`，不构成门禁或验收（见 `docs/planning/2026-12-09-complexity-baseline.md`）。
> 4. **`3,093L` 降级**：`MAN-167` 的机械还款目标由 [ADR-0023](0023-man-167-repayment-demoted-to-guardrail.md) 降级为护栏；本文 D1/D2 的发版收紧节奏与 5% 余量仍有效，`lineBudgets` 仍是唯一可执行行数门禁。
>
> **2026-12-11 勘误（目标与结论不变，现值作废）**：`moduleRootFiles` 的当前值只以 `scripts/ratchet-baselines.json` 为唯一权威，本文不再抄写会漂移的实测数。自 2026-12-10（基线提交 `616fb8f3`）起六模块上限全部为 `0`，`pnpm check:structure` 实测 `rootFiles=0`，v0.18.0 前聚合 `≤100` 已提前达成；因此下文「不得宣称 0 已达标」的旧表述作废，改为「不得把发布后愿景 `0` 当成 v0.18.0 门禁」。定稿块第 2 条、D4 指标分层表、D4 第 4 项与「基线说明」原记的「基线 182 / 实测 176」，以及「未做事项」里的 `215` 早期手工值，都是 2026-12-09 及以前的快照，仅作历史记录；单一目标（v0.18.0 前聚合 `≤100`、发布后愿景 `0`）与「不得写成目标 = 模块数 6」不变。

一句话：**把 `ratchet:down` 从「每个 PR 谁记得谁跑」改为「发版准备时固定跑一次」；每次收紧保留 5%（且不少于 50L）余量；`lineTargets` 重新锚定为「当前实际值 − 20%」的停止线（原推荐 A，2026-12-10 定稿改为 B：直接删除）；行数预算与已归零语义棘轮降为护栏，四项结构不变式升为持续主信号。**

## 背景

### 1. 镜像棘轮不是理论风险，已经发生过

[ADR-0017](0017-shrink-only-baseline-reset-and-repayment.md) 已记录完整实证：

- `pnpm ratchet:down` 把每个桶的上限压到恰好等于当前实际值，`kernel`、`runtimeTotal`、`surfacesShared`、`surfacesWeb`、6 个 `modules/*`、9 个 `executors/*` 全部 `actual == ceiling`，余量为 0；任何一行新增都必然违规。
- 2026-12-09 有 7 个已通过本地门禁的 open PR（`#463`、`#466`、`#467`、`#468`、`#469`、`#470`、`#471`）被整队列阻断，毛增需求 `2,486L`，而仓库审计过的死代码池仅 `211L`，对冲不可行。
- `check-structure.mjs` 的 `shrinkScalar` 只有下调路径；`origin/main` 上却出现 `chore(ratchet): recalibrate baselines after rebase onto main` 这类提交，只能是手工抬高。ADR-0017 审计当日手工抬高合计 `+478L`。

ADR-0017 用一次性重设把余量补了回来，但没有修掉**节奏**这个根因。按 2026-12-09 实测：

| 桶 | 实际 | 当前上限 | 余量 |
|---|---:|---:|---:|
| `runtimeTotal` | 39,699 | 40,248 | +549（1.4%） |
| `modules.content` | 12,384 | 12,528 | +144（1.2%） |
| `surfacesWeb` | 52,682 | 53,364 | +682（1.3%） |
| `kernel` | 7,834 | 7,834 | 0 |
| `modules.capture` | 7,266 | 7,266 | 0 |
| `executors.teaching` | 9,506 | 9,540 | +34 |

19 个行数桶里有 **11 个余量为 0**（`kernel`、`surfacesShared`、`modules.capture` 与 8 个 `executors/*`）。只要下一次有人在发版前跑一次现行 `ratchet:down`，这 19 个桶会全部回到 `actual == ceiling`，镜像棘轮原样复现。**根因是「每个 PR 都可能收紧」的节奏，不是某一次基线数字。**

### 2. `lineTargets` 既没有依据，也从未生效

`scripts/ratchet-baselines.json` 当前的 `lineTargets` 是：

```json
{
  "modules.content": "<= 6000",
  "runtimeTotal": "<= 12000",
  "surfacesWeb": "<= 35000"
}
```

三个问题：

1. **没有依据**：`git log -S 'lineTargets' -- scripts/ratchet-baselines.json` 只能追到 `dabdb0ac`（2026-12-06，`install Anti-Goodhart Gate v2`）一次性写入；全仓 `docs/`、`GLOSSARY.md`、`AGENTS.md` 没有计算过程或来源说明。
2. **与现实脱节**：按 2026-12-09 实测，`runtimeTotal` 是目标的 `3.31×`（39,699 / 12,000），`modules.content` 是 `2.06×`（12,384 / 6,000），`surfacesWeb` 是 `1.51×`（52,682 / 35,000）。
3. **从未被读取**：`grep -rn lineTargets scripts` 只命中基线 JSON 本身，`check-structure.mjs` 没有任何代码读取它。也就是说，它连「软目标」都不是，只是三行会漂移的注释。

保留一个 `3.31×` 于现实、无依据、且不参与任何计算的数字，会让人误以为存在一个正在逼近的目标。这是本 ADR 必须处理它的原因。

### 3. 行数是唯一持续信号，但它是糟糕的主指标

现有 10 项语义棘轮中 8 项已实际归零：

`fakeModuleExports`、`nonKernelRawSqlCalls`、`nonKernelCoreDmlWrites`、`smuggledHostFiles`、`modulePortsBags`、`studioServiceLocatorCalls`、`overlongCodeLines`、`webRawFetchCalls`。

归零后它们不再提供治理信号，只剩「防止旧病复发」的回归价值。真正还有存量的只有 `runtimeHostLayerViolations`（23）与 `moduleRootSubpathExports`（34）。与此同时，行数是唯一持续变化的数字，但它不适合当主预算：

- 行数不能度量架构质量。设计良好、去重充分的代码会更短；复制粘贴会同时抬高行数和坏味道。把行数当主预算，会把「删行」而不是「改结构」变成最优策略。
- 本仓调研没有找到一手资料支持「每文件/每桶行数硬上限作为 CI 主门禁」。CodeScene 把行数当复杂度的代理，但明确要和改动频次一起看，用于**排序重构投资**，不是提交时门禁（见 `docs/planning/2026-12-09-architecture-governance-frontier-assessment.md` §2、§5）。
- 行数仍有两个不可替代的价值：单文件可读性护栏（`singleFileMax=15,000`、`surfacesWebFileMax=1,650`），以及 `runtimeTotal` 合并计数防止拆子包绕过预算。因此应保留为**护栏**，而不是主指标。

## 决定

### D1：`ratchet:down` 只在发版准备时跑，PR 之间保留余量

1. **普通 PR 冻结基线。** `pnpm check:baseline-direction` 默认拒绝基线改动（含下调），逐项接受同一 PR 新增或修改的 `docs/adr/*.md` 正文对该桶或子键的覆盖。需要减重时，上限留给发版统一收紧。
2. **发版准备时固定跑一次 `pnpm ratchet:down`。** 发版 PR 按 §5.2 显式设置 `MANGEKYO_RATCHET_RELEASE=1`，两次发版之间保留预算余量。
3. **更新必须选显式模式。** 直接运行 `node scripts/check-structure.mjs --update-ratchet` 会被拒绝。`pnpm ratchet:down` 携带 `--release`，手动指定 `--semantic-only` 时只收紧 `semanticRatchets`。
4. **发版收紧逐桶单调不增。** 上调须有 ADR 覆盖并按 ADR-0017 给出举证。

**为什么是发版而不是每个 PR**：镜像棘轮的成因是「每一行新增都立刻被上一次收紧的上限审判」。把收紧放到发版，等于把「预算评估」从逐事件改为窗口制：窗口内允许在既有余量里正常开发，窗口结束时一次性把真实减重沉淀为新的上限。这与 SRE 错误预算的窗口思路同构，但只是类比，不是已被验证的行业实践；本 ADR 不声称它是行业标准。

### D2：每次收紧保留 5%（且不少于 50L）余量

`ratchet:down` 不再把上限压到 `actual`，而是压到：

```text
headroom(actual) = max(50, ceil(actual × 0.05))
nextCeiling      = min(currentCeiling, max(targetFloor, actual + headroom(actual)))
```

- **5% 的来源**：不是行业定理，是按本仓观测校准的工程常数。ADR-0017 记录的 7 个 PR 中，`runtimeTotal` 毛增 `+1,021L`（约 2.6%），`surfacesWeb` `+649L`（约 1.2%），`modules.content` `+137L`（约 1.1%）。5% 约为最大观测桶增速的 2 倍，足以吸收一个发版周期的正常增量，又不至于让上限长期脱离实际。
- **口径区别**：ADR-0017 的「5% 余量」是「实测增量的 5%」（合计 `129L`），本 ADR 的 5% 是「桶实际值的 5%」。两者不是同一个数，也不是对 ADR-0017 的重算；后者只用于发版窗口余量。
- **不少于 50L**：小桶（如 `executors.python-deriver` 968L）的 5% 只有 49L，向上取整后仍可能被一次小改动击穿；50L 是下限。
- **行数桶有 5% 余量，语义棘轮没有。** `semanticRatchets` 是缺陷计数，不是正常开发会增长的预算；它们仍按 `min(ceiling, max(target, actual))` 收紧，零目标桶必须保持 0。
- **首次发版预计 0 改动。** 按 2026-12-09 数据，三个主要桶的当前余量（1.2%–1.4%）都小于 5%，`actual + 5%` 高于当前上限，公式取 `min(current, ...)` 后不改变任何上限。这不是失效，而是先保留 ADR-0017 已留出的余量；等 `actual + headroom` 低于当前上限（三个主要桶约需再降 3.4%–3.7%）后，下一次发版才会真正收紧。

`surfacesWeb` 恢复 **53364**。#481 将上限错误收紧至 **52765**，其中只有 **15L** 是净删，**584L** 是原有余量。以实测 **52765L** 代入 `min(53364, 52765 + max(50, ceil(52765 × 5%)))`，上限应保持 **53364**，余量为 **599L**。

**5% 是可复审常数，不是手改对象。** 连续两个发版后，如果出现「正常 PR 频繁击穿余量」或「上限长期不降」，应新开 ADR 调整比例；不允许在 PR 里手改基线来绕过。

### D3：Shrink-Only 的「够低了」语义与 `lineTargets` 二选一

Shrink-Only 的目标不能永远是「越低越好」，否则它必然被压到镜像。需要一个「够低了」的停止条件。`lineTargets` 正好可以承担这个角色，但必须先解决它无依据、未生效的问题。两个选项：

#### 选项 A（推荐）：把 `lineTargets` 重新锚定为可推导的停止线

- **锚点**：本 ADR 获批并实施时的**实际值**，不是当前上限（用上限会把 ADR-0017 的借入余量继承进目标，不公平）。
- **公式**：`target = ceil(anchor × 0.8)`，即当前实际值 − 20%。
- **语义**：`lineTargets` 是 `ratchet:down` 的**下限**（floor），不是交付承诺、不是 PR 门槛、没有期限。`nextCeiling = max(target, actual + headroom)`；上限永远不会低于目标，当 `actual + headroom` 降到目标以下时，上限停在目标，不再自动收紧（因此目标附近仍保留 `headroom` 的余量）。这样「够低了」有了精确含义：**目标就是停止线。**
- **当前数值**（以 2026-12-09 实测为锚）：

| 桶 | 当前实际 | 目标（−20%） | 距目标 |
|---|---:|---:|---:|
| `runtimeTotal` | 39,699 | 31,760 | −7,939 |
| `modules.content` | 12,384 | 9,908 | −2,476 |
| `surfacesWeb` | 52,682 | 42,146 | −10,536 |
| **合计** | — | — | **−20,951** |

- **实施细节**：`lineTargets` 从字符串改为数值；若实施时实际值与上表相差超过 5%，允许在实施 PR 中按同一公式重算一次，并在 PR 说明中记录新旧值，之后不得再手改。
- **代价**：这等于给代码库一个 `20,951L` 的长期规模愿景。即使明确「不是 KPI、没有期限」，仍可能被误读为承诺；如果团队不想再引入一个规模目标，选 B。
- **收益**：改动最小（现有键名可保留，脚本开始读取它），语义清晰，直接补上「够低了」的缺口；20% 是透明的机械推导，不是又一个拍脑袋数字。

#### 选项 B（备选）：明确废弃 `lineTargets`

- 从 `scripts/ratchet-baselines.json` 删除 `lineTargets`，从 `ARCHITECTURE.md` §6.1 删除「长期目标」措辞；不再保留任何绝对规模目标。
- 「够低了」改由**收敛规则**定义：某个桶连续两个发版周期的实际值下降都小于 `max(1%, 20L)`，就在发版报告中标记为 `settled`，之后不再自动收紧；要恢复收紧，必须由一张 `MAN-*` 票显式重新打开。该状态记录在发版报告或独立的历史文件，不写入 `ratchet-baselines.json` 的 ceiling。
- MAN-224 将发版周期定义为 `release-meta.json` 中相邻的两个版本。仅发版更新在 `scripts/ratchet-release-history.json` 记录各桶实际行数与重开票号，首次运行只采样，同版本复跑替换最新样本，回退版本或历史损坏则拒绝写入。普通检查和语义收紧不写历史。发版提交应包含本次历史。
- 相邻样本下降量为上次实际值减本次实际值，门槛按上次实际值计算。连续两次严格小于门槛时，从本次起保留原行数上限，命令输出列出已收敛的桶。仍检查超限，语义项独立收紧。发版准备时可对已收敛桶使用 `node scripts/check-structure.mjs --update-ratchet --release --reopen=modules.plan:MAN-224`，换成获批的桶与票号。该版本作为重新采样起点。
- **代价**：实现比 A 多一步（需要保存/比较上一发版的实际值或 settled 标记），且失去了一个简单的长期里程碑；「settled」是过程判断，不如目标线客观。
- **收益**：最诚实，彻底避免再造一个无依据的规模目标；与「行数只是护栏」的定位最一致。

#### 推荐与取舍

**推荐 A**，理由排序：

1. 它直接回答「够低了」——目标就是停止线；B 的 `settled` 需要额外状态和历史比较，可执行性更差。
2. 它保留现有 `lineTargets` 键，脚本改动最小；旧值被替换成有公式、有锚点、有数字的新值。
3. 20% 是机械推导，不是新的拍脑袋；且定位为「自动收紧的下限」而非「交付目标」，不进入 PR 门禁，不产生还款义务。

**但 A 的前提是 Owner 接受「仓库里存在一个 20% 的长期规模下限」**。如果 Owner 认为这仍然会把行数重新抬成目标，选 B；B 的代价是实现更复杂、没有绝对停止点，但方向与本 ADR「行数降为护栏」最一致。无论选哪个，**都不允许保留旧的 12,000 / 6,000 / 35,000**。

**2026-12-10 定稿：选 B（删除）。** Owner 不接受再造一个绝对规模下限；A 的 `20,951L` 即使标注「停止线」仍会被误读为承诺。B 的 `settled` 收敛规则是实现细节，`lineTargets` 的删键由 R1 工具执行；在此之前它仍是**无读取的死键**，不进入任何验收。下文选项 A 与「推荐 A」保留为历史分析，不再代表最终决定。

### D4：指标分层——行数与已归零棘轮降为护栏，四项结构不变式升为主信号

| 层 | 指标 | 角色 | 目标/基线 |
|---|---|---|---|
| **护栏** | `lineBudgets`（19 个桶）、`singleFileMax=15,000`、`surfacesWebFileMax=1,650` | 防止单文件无限膨胀、防止拆子包绕过预算；不承担「度量架构质量」的职责 | 发版时按 D2 收紧，保留 5% 余量 |
| **回归护栏** | 8 项已归零语义棘轮：`fakeModuleExports`、`nonKernelRawSqlCalls`、`nonKernelCoreDmlWrites`、`smuggledHostFiles`、`modulePortsBags`、`studioServiceLocatorCalls`、`overlongCodeLines`、`webRawFetchCalls` | 防止旧病复发；不再当作治理健康度宣传 | 全部保持 `0` |
| **持续主信号** | `runtimeHostLayerViolations`（23）、`moduleRootSubpathExports`（34）、`hostDeepInternalImports`（约 303）、`moduleRootFiles`（上限以 `scripts/ratchet-baselines.json` 为唯一权威，2026-12-10 起六模块均为 0） | 结构不变式；每个新违例都是一个具体的边界缺陷，不是可优化的分数 | 前三个目标 `0`；`moduleRootFiles` 为 v0.18.0 前聚合 **≤100**、发布后愿景 `0` |

四项主信号的定义：

1. **`runtimeHostLayerViolations`（已有，23）**：`runtime/host/{core,knowledge,research,classroom-workbook,companion}` 内部违反 `core → knowledge → research / classroom-workbook → companion` 拓扑的反向或同层互导。目标 0。
2. **`moduleRootSubpathExports`（已有，34）**：`modules/*/package.json` 暴露在五构件（`./facts/*`、`./commands/*`、`./slots/*`、`./derivers/*`、`./views/*`、`./blocks/*`）及包根 `.` 之外的非规范 subpath 导出。目标 0。
3. **`hostDeepInternalImports`（新增，按本 ADR 口径手工实测约 303）**：`runtime/host/<layer>/` 内跨层引用另一层**具体实现文件**、且目标文件不是该层 `index.ts` 的静态导入数。排除组合根 `runtime/host/server.ts`、`test/`、`fixtures/`、`*.test.ts`；同层内部导入不计（层内聚是正常的）。它补的是 `runtimeHostLayerViolations` 只查方向、不查「绕过层门面」的缺口。目标 0。
4. **`moduleRootFiles`（已有，2026-12-10 起六模块上限与实测均为 0）**：`modules/<name>/` 根级（深度 1）非测试 `.ts/.tsx` 文件数，排除 `*.test.*`、`*.spec.*`、`*.d.ts`、生成文件。目标是**聚合口径 v0.18.0 前 ≤100**、**发布后愿景 0**；即时强制仍是逐模块 Shrink-Only。不能写成「目标 = 模块数 6」（6 是把「每模块一个 `module.ts`」误当成聚合目标）；聚合 `≤100` 已于 2026-12-10 提前达成 0，但仍不得把发布后愿景 `0` 当成 v0.18.0 门禁。它把「模块五构件」变成可计数的结构信号。

**为什么是这四项，而不是再发明几个数字**：

- 它们衡量的是**边界形状**，不是体积。每一个新增违例都能指到具体文件与导入，不存在只靠压行就能优化的捷径；`hostDeepInternalImports` 的正解是走层门面，`moduleRootFiles` 的正解是把文件放进五构件，都是结构修复。
- 它们不会因为「归零」而失去意义：归零后仍然是每次 `check:structure` 的断言，任何新增都失败。这与「历史债务清零后就不再提供信号」的 8 项回归护栏不同。
- `moduleRootFiles` 有被「把文件挪进 `views/` 但语义不符」钻空子的风险；必须与五构件导出检查、`modulePortsBags`、`fakeModuleExports` 一起看，不能单独作为重构目标。

**基线说明**：`hostDeepInternalImports=303` 是 2026-12-09 用一次性脚本按上述口径实测的，**不是正式基线**；`moduleRootFiles` 以 `scripts/ratchet-baselines.json` 为唯一权威（2026-12-10 起六模块上限均为 `0`，`pnpm check:structure` 实测 `rootFiles=0`），本节原记的基线/实测与更早的 `215` 手工值已作废，见文首 2026-12-11 勘误。P2 落地扫描器后，以脚本输出为准，在实施 PR 中登记初始基线并只降不升；不得把这些数直接写死为「永不变化的真值」。

## 设计草案（P2 实施用，本 PR 不改代码）

### 5.1 `scripts/check-structure.mjs` 改动草案（约 30 行）

```js
// 仅示意；实施时保持现有函数结构，不引入新 DI 袋/服务定位器。
const HEADROOM_RATIO = 0.05;
const MIN_HEADROOM = 50;
const headroom = actual => Math.max(MIN_HEADROOM, Math.ceil(actual * HEADROOM_RATIO));

function nextCeiling(current, actual, target) {
  const floor = typeof target === 'number' ? target : 0;
  return Math.min(current, Math.max(floor, actual + headroom(actual)));
}

const targetFor = bucket => current.lineTargets?.[bucket];
const shrinkScalar = (field, actual) => {
  const ceiling = current.lineBudgets[field];
  if (typeof ceiling !== 'number') return;
  const next = nextCeiling(ceiling, actual, targetFor(field));
  if (next < ceiling) {
    changes.push(`lineBudgets.${field}: ${ceiling} -> ${next}`);
    current.lineBudgets[field] = next;
  }
};

// modules / executors 同理，bucket 名为 `modules.${name}` / `executors.${name}`。
// semanticRatchets 按 target 收紧，不保留 5% 余量：
// next = Math.min(ceiling, Math.max(semanticTargets[key] ?? 0, actual))
```

入口要求 `--update-ratchet` 同时指定 `--release` 或 `--semantic-only`，两者互斥。

`package.json`：

```json
{
  "scripts": {
    "ratchet:down": "node scripts/check-structure.mjs --update-ratchet --release",
    "release:prepare": "pnpm check:contracts && pnpm build:kernel && pnpm typecheck && pnpm check:structure && pnpm check:test-budget && pnpm test:boundary && pnpm test && pnpm ratchet:down"
  }
}
```

要点：

- `nextCeiling` 对没有 target 的桶取 `floor=0`，退化为 `min(current, actual + headroom)`；对 `lineTargets` 桶取目标下限。
- 幂等：同一实际值连续跑两次，第二次 `next === ceiling`，不产生 diff。
- 只降不升：`Math.min(current, ...)` 保证任何情况下不抬高；target 高于 current 时也不会。
- 语义棘轮不加余量：缺陷计数没有「正常增长」，新增一个就必须失败。
- 新增 `hostDeepInternalImports`/`moduleRootFiles` 时，复用现有 AST 导入解析与模块目录扫描；只扩展 `SEMANTIC_RATCHET_KEYS` 与 `semanticTargets`，不新建平行门禁。

### 5.2 发版流程

1. 从 `origin/main` 切 release 分支；`pnpm install --frozen-lockfile`。
2. 运行 `pnpm release:prepare`。它先跑完整 Anti-Goodhart Gate v2，最后跑 `pnpm ratchet:down`；任一检查失败都不写基线。
3. 人工检查 `scripts/ratchet-baselines.json` 的 diff：
   - 每个数值只能下降；
   - **本次被收紧的**行数桶，收紧后 `ceiling - actual` 不小于 `max(50, 5%)`（`lineTargets` 已按 D3 选 B 删除，不设绝对停止线）；未收紧的桶保留原上限（当前 ADR-0017 余量可能低于 5%，这是允许的）；
   - 没有非本 ADR 允许的字段变动。
4. 提交 `chore(ratchet): release vX.Y.Z`，开 release PR，过 CI 后合并、打 tag。普通 PR 的 CI job 不设置 release 环境变量，基线默认冻结。release PR 提交收紧后的基线时，发版流程必须为运行 `pnpm check:baseline-direction` 的进程设置 `MANGEKYO_RATCHET_RELEASE=1`，只有全部变更叶子都是数值下调时才适用该豁免。若 diff 含上调、新增、删除或其他变更，则各项变更仍须由同一 PR 新增或修改的 ADR 正文覆盖。CI 以 `github.head_ref` 的 `release/` 前缀识别 release PR，并只在该 PR 的 `check:baseline-direction` step 注入该变量；其他事件与非 `release/` 分支保持空值。release PR 合并后，main push 用 `MANGEKYO_RATCHET_POST_MERGE=1` 复核同一 diff，同样只放行纯数值下调；上调、新增、删除或其他变更仍须同一 PR 新增或修改的 ADR 正文覆盖。
5. 在发版说明中附一行棘轮摘要：各桶 `旧上限 → 新上限`、`actual`、余量、四项主信号当前值。

**当前仓库没有自动发版流水线**，所以「自动」的准确含义是：发版准备阶段一条命令固定执行，而不是靠每个 PR 作者自觉；不是指 tag 时由 CI 回写（tag 是不可变提交，回写会造成 tag 与基线不一致）。如果后续引入 release workflow，应把 `release:prepare` 作为 workflow 的固定 step，而不是在 PR CI 里跑。

### 5.3 新主信号扫描器（P2）

- `hostDeepInternalImports`：在 `runtime/host/<layer>/` 的 AST 导入上解析相对路径；目标落在另一 layer 目录、且 basename 不是 `index.ts` 时计数。排除 `server.ts`、`test/`、`fixtures/`、`*.test.ts`。首版只统计静态 `import` / `export ... from`，不统计动态 `import()`（动态导入单独列为后续工作）。`companion` 当前没有 `index.ts`，首版会把所有指向它的跨层具体文件导入计入；这是真实信号，后续补门面即可。
- `moduleRootFiles`：对每个 `modules/<name>/` 统计深度 1 的 `.ts/.tsx`，排除测试与声明文件；即时上限是逐模块 Shrink-Only，v0.18.0 的门禁是**聚合 `rootFiles=` ≤100**，发布后愿景 0。
- 两个指标都进 `semanticRatchets` 与 `semanticTargets`，在 `check:structure` 成功输出中与现有 10 项并列打印；发版报告中单独列趋势。

### 5.4 `AGENTS.md` 需要同步的措辞

把现有第 26 行的「10 项语义棘轮……Shrink-Only 行数上限……」改为：

> `pnpm check:structure`：导入方向、运行时全局禁令、全层反压行（含 `surfaces/web`）、8 项已归零语义棘轮（含 `fakeModuleExports`、`overlongCodeLines`、`webRawFetchCalls`）作为回归护栏、4 项持续主信号（`runtimeHostLayerViolations`、`moduleRootSubpathExports`、`hostDeepInternalImports`、`moduleRootFiles`）；Shrink-Only 行数上限是护栏（唯一基线在 `scripts/ratchet-baselines.json`）。**PR 内只跑检查、不得更新基线；发版准备时统一跑 `pnpm ratchet:down`，保留 5%（≥50L）余量，触及 `lineTargets` 停止线后不再自动收紧。**

并在门禁段落补一条：

> **棘轮节奏**：`ratchet:down` 只在发版准备时跑一次；普通 PR 修改 `scripts/ratchet-baselines.json` 即失败；任何抬高上限都必须新开 ADR。`lineTargets` 是自动收紧的停止线，不是交付承诺、不是 PR 门槛。

同步把 ADR 计数从 13 改为 14（本 ADR 生效后），并链接 `docs/adr/0020-ratchet-cadence-and-line-targets.md`。

### 5.5 `docs/ARCHITECTURE.md` 需要同步的措辞

> **2026-12-10 定稿后**：本节按选项 A（把 `lineTargets` 改成停止线）写的段落已作废；实际同步以选项 B（删除 `lineTargets`、不再保留任何绝对规模目标）为准。保留下文只为记录当时的草案。

**§6.1 第一段**在「Shrink-Only 单调只降不升」之后补：

> **节奏**：PR 只读校验，不更新基线；发版准备时由 `pnpm ratchet:down` 统一收紧一次，并保留 5%（≥50L）余量。`lineTargets` 是自动收紧的停止线（当前实际值 × 0.8），不是交付承诺、不是 PR 门槛、没有期限；当 `actual + 5%` 触及停止线后，该桶不再自动压低。详见 [ADR-0020](adr/0020-ratchet-cadence-and-line-targets.md)。

**「默认硬顶与长期目标」**改为「默认硬顶与棘轮停止线」，删除「长期目标总计 ≤ 12,000 / ≤ 35,000 / ≤ 6,000」的旧措辞，替换为：

> `lineTargets`（`runtimeTotal`、`modules.content`、`surfacesWeb`）是 `ratchet:down` 的下限，按 ADR-0020 的公式在实施时锚定；它们不是愿景值，也不是当前上限的依据。行数预算的作用是护栏：单文件可读性、防止拆子包绕过、防止无限膨胀。

**「10 项语义防作弊棘轮（目标全部清零至 0）」**改为分层：

> **8 项回归护栏（已归零，目标保持 0）**：`fakeModuleExports`、`nonKernelRawSqlCalls`、`nonKernelCoreDmlWrites`、`smuggledHostFiles`、`modulePortsBags`、`studioServiceLocatorCalls`、`overlongCodeLines`、`webRawFetchCalls`。
>
> **4 项持续主信号（结构不变式）**：`runtimeHostLayerViolations`、`moduleRootSubpathExports`、`hostDeepInternalImports`、`moduleRootFiles`。前三个目标 0；`moduleRootFiles` 为 v0.18.0 前聚合 ≤100、发布后愿景 0。

保留现有 10 项的定义，追加两项：

> 11. `hostDeepInternalImports`：`runtime/host/*` 跨层引用非 `index.ts` 具体实现文件的导入数（排除 `server.ts` 与测试）。
> 12. `moduleRootFiles`：`modules/*` 根级非测试源文件数；即时逐模块 Shrink-Only，聚合目标 v0.18.0 前 ≤100、发布后愿景 0。

**§6.2 必跑命令**在提交前清单后补：

> 发版准备另行运行 `pnpm release:prepare`（内含 `pnpm ratchet:down`）；普通 PR 不得运行 `ratchet:down` 或提交基线变更。

### 5.6 P2 实施顺序与验收

1. **Owner 先拍板 D3 的 A/B**；未拍板前不写脚本。
2. 若选 A：把 `lineTargets` 改为数值并按 §D3 重算（若实际值漂移 >5%，在 PR 中记录）；实现 §5.1 的 `nextCeiling`、`--release` 守卫、`release:prepare`。
3. 若选 B：删除 `lineTargets`；实现 §D3 的 `settled` 收敛规则；脚本仍按 §5.1 的余量公式收紧。
4. 同 PR 或紧随的 PR 增加 `hostDeepInternalImports` 与 `moduleRootFiles` 扫描器，登记初始基线，只降不升。
5. 更新 `AGENTS.md`、`docs/ARCHITECTURE.md`；ADR 计数改 14。
6. 跑全套门禁；在一个真实发版周期观察余量是否合适，再决定是否新开 ADR 调 5%。

P2 验收：

- `pnpm ratchet:down` 在同一实际值上连续跑两次，第二次无 diff（幂等）。
- 基线 diff 只降不升；**本次被收紧的**行数桶余量 ≥ `max(50, 5%)`（未收紧的桶保留原上限），除非已到 `lineTargets` 停止线；`moduleRootFiles` 聚合不高于 100（v0.18.0 门禁），且逐模块单调不增。
- 普通 PR 的 `check:structure` 通过，且不产生基线 diff；修改基线的普通 PR 被拦下（若基线单调性检查同批落地）。
- `check:structure` 输出包含 12 项语义信号，其中 4 项主信号单独可读。
- `AGENTS.md`/`ARCHITECTURE.md` 与 ADR-0020 措辞一致；全套 Anti-Goodhart Gate v2 全绿。

## 取舍与风险

- **5% 余量可能偏松**：按 2026-12-09 观测，最大桶增速约 2.6%，5% 约为其两倍；如果连续两个发版出现「上限长期不降」，说明余量过大，应新开 ADR 调低，而不是手改基线。反过来，如果正常 PR 频繁击穿，也不应手改基线放宽，而应先评估是否新开 ADR 调整余量，或在窗口内做真实减重。
- **选项 A 的 20,951L 可能被误读为承诺**：文档必须始终称其为「停止线/下限」，不得写成「目标」「欠账」「期限」。如果 Owner 认为这个风险不可接受，选 B。旧值 12,000/6,000/35,000 无论如何必须消失。
- **`moduleRootFiles` 可被「搬家」钻空子**：把根级文件挪进 `views/` 但不改变语义，会降低计数而不改善结构。必须与五构件导出、`modulePortsBags`、`fakeModuleExports` 联合审查；本 ADR 不把「计数下降」本身当作成功。
- **`hostDeepInternalImports` 首版不含动态导入**：动态 `import()` 可能绕过统计；先上线静态版本，动态导入单列后续工作，避免首版口径过大。
- **手工抬高仍可能发生**：本 ADR 的节奏与 `--release` 守卫不是安全边界。P2 的基线单调性 CI 检查（非 release PR 不得改基线、数值不得上调）才是硬约束；在该检查落地前，仍依赖 ADR 纪律与 review。
- **这是文档 PR，不改变任何行为**：在 P2 合入前，镜像棘轮仍可能复现；本 ADR 的价值是把决策、公式、数字和验收写成可执行的合同。

## 未做事项

- 本 PR **只新增本 ADR**；不改 `scripts/check-structure.mjs`、`package.json`、`.github/workflows/ci.yml`、`scripts/ratchet-baselines.json`。
- 本 PR **不更新** `AGENTS.md`/`docs/ARCHITECTURE.md`；§5.4/§5.5 是给 P2 的措辞草案。
- 本 PR **不实现** `hostDeepInternalImports`/`moduleRootFiles` 扫描器；303/215 是当时的手工实测，不是正式基线。（2026-12-11：两个扫描器均已落地，现值以 `scripts/ratchet-baselines.json` 为唯一权威；见文首勘误。）
- 本 PR **不决定** D3 的 A/B；推荐 A，最终由 Owner 拍板。（2026-12-10 定稿：Owner 选 B，删除 `lineTargets`；见文首定稿块。）
- 本 PR **不改变** ADR-0017 的 `3,093L` 还款义务、`MAN-167` 期限或 5% 重设记录。（2026-12-10：`3,093L` 机械还款义务已由 [ADR-0023](0023-man-167-repayment-demoted-to-guardrail.md) 降级为护栏；5% 重设记录仍有效。）
- 本 PR **不新增** ADR-0018/0019 的占位；0020 由 `MAN-180` 预留。

## 后果

- **正面**：镜像棘轮从「每次 PR 都可能发生」变为「发版时的显式决策」；上限不再贴着实际值，普通 PR 有可用余量；`lineTargets` 要么变成有公式的停止线，要么被诚实删除；行数回到护栏位置，四项结构不变式成为持续可读的主信号。
- **约束**：发版负责人多一个固定步骤；5% 余量需要连续两个发版校验；新增两个扫描器需要维护；选项 A 会留下一个 20,951L 的长期规模下限，必须始终标注为「停止线」而非承诺。
- **可回滚**：本 ADR 只改文档，回滚即删除本文件；P2 的脚本改动可按 commit 回滚。已发生的基线下降不需要回滚（Shrink-Only 仍成立）。
- **与 ADR-0017 的关系**：ADR-0017 解决的是「一次性重设与还款」，本 ADR 解决的是「以后怎么跑」。两者不冲突；若本 ADR 获批，ADR-0017 的决定 5（`ratchet:down` 只会单向收紧）仍然成立，但其「每个 PR 都可能跑」的隐含节奏被本 ADR 的 D1 取代。

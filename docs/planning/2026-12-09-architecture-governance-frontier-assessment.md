# 架构治理是否达到行业前沿：评估与提案

> 仅提案，不动门禁。每条给出：当前差距的实码证据、建议、成本、是否需要 ADR。外部事实均带一手出处；无法用一手资料证实的明确标注。

## 结论先行

**没有达到行业前沿，但底子比多数团队好。** 现有门禁的方向是对的——把架构约束做成 CI 里会失败的检查，这正是适应度函数的做法。差距不在"有没有门禁"，而在三处：

1. **主指标选错了**：行数是唯一的主预算，而所有一手资料都不支持把行数当架构质量的主指标。
2. **缺一整类信号**：没有任何复杂度、耦合、热点指标。Biome linter 是关的。
3. **门禁自己成了维护负担**：2,294L 自研脚本，三天净增 +142L，且刚被手改绕过过。

最该改的一条：**把行数从"主预算"降为"护栏"，把热点与结构不变式提为主信号。** 最不该做的一条：**不要用工具替换掉 `no-orphan-wiring`**——它查的东西现有工具都查不到。

---

## 0. 一个必须先说的利益冲突

我既是架构治理者，也是这批门禁脚本的主要维护者。下面第 3 条建议"用成熟工具替掉部分自研脚本"，等于建议削减我自己维护的代码。请把这个因素计入对我结论的采信度；第 3 条的具体取舍建议由 Owner 独立判断，不要只听我的。

---

## 1. 适应度函数与指标防 Goodhart

### 现状（实码证据）

现有门禁在**形式上**已经是适应度函数：CI 里失败、客观、自动。《Building Evolutionary Architectures》的定义是"对某个架构特征的客观完整性评估"，并明确"并非所有测试都是适应度函数，但只要它能验证架构关注点的完整性，就是"（[ch.2](https://www.oreilly.com/library/view/building-evolutionary-architectures/9781491986356/ch02.html)）。按这个标准，`check:structure` 的导入方向检查是合格的适应度函数。

差距在于**指标的选型**：

- **全部 10 项**语义棘轮的目标都是 `0`（`semanticTargets` 里 10 个键全为 0）。这类指标一旦归零就永久归零，**不再提供任何信号**——它们是历史遗留问题的清零器，不是持续治理的传感器。目前 10 项里已有 8 项实际归零，只剩 `runtimeHostLayerViolations`（23）与 `moduleRootSubpathExports`（34）还有下降空间。
- 唯一持续有信号的是行数，而行数是唯一没有一手资料支持的主指标（见 §5）。

### Goodhart 的实证：已经发生过，不是理论风险

仓库自己记录了反 Goodhart 设计意图（`Anti-Goodhart Gate v2` 这个名字）。但今天实测到的三件事说明防线被绕过了：

- **压行**：`overlongCodeLines` 棘轮存在，说明曾出现过为凑行数而水平压缩代码的行为。
- **手改基线**：`scripts/check-structure.mjs` 的 `shrinkScalar` 只在 `actual < ceiling` 时写回，**无抬高路径**；但 `origin/main` 上存在 `chore(ratchet): recalibrate baselines after rebase onto main` 提交，必然是手工编辑。12-09 当日抬高 `+478L`。
- **镜像棘轮**：上限被压到恰好等于实际值，指标失去分辨力。

**关于引用的更正**：我原本打算引这本书讲 Goodhart，但研究无法证实书里提过 Goodhart 定律——第二版第二章目录里没有相关小节，正文在付费墙后。能证实的只有：Goodhart 定律本身（"当度量成为目标，它就不再是好度量"）；以及**数值型门禁比二元结构检查更容易被钻**这个论点出自实践者文章，不是经典文献，采信度要打折。

### 建议

把"计数归零"型棘轮和"持续信号"型指标分开管理：

- **已归零型**（8 项，已实际为 `0`）：保留为**回归护栏**，不再当作治理指标宣传。它们的价值是"防止旧病复发"，不是"度量健康度"。
- **待清零型**（2 项，`runtimeHostLayerViolations=23`、`moduleRootSubpathExports=34`）：这两项是真正还有治理信号的，应优先推进（`MAN-91`）。
- **持续型**：新增 2–3 个不会归零、难以靠压行取巧的指标（见 §2）。优先选**二元结构不变式**——"没有数字可以优化，唯一满足方式是保持结构正确"，这类指标天然抗 Goodhart（此论证出自实践者文章，非经典文献）。

**成本**：低。主要是文档与口径调整，不需要新工具。
**是否需要 ADR**：**需要**——改变 Anti-Goodhart Gate v2 的指标构成属于"平台原语变更"，按 `AGENTS.md` 须同提交更新地图，且门禁是全仓强约束。

---

## 2. 热点分析（改动频率 × 复杂度）与变更耦合

### 现状（实码证据，自测）

近 3 天 120 次提交的改动分布：

| 区域 | 改动次数 | 行数 | 每 1kL 改动次数 |
|---|---:|---:|---:|
| `surfaces/web` | 473 | 52,684 | 8.98 |
| `runtime/host` | 161 | 39,175 | 4.11 |
| `modules/content` | 92 | 12,404 | 7.42 |
| `modules/activity` | 84 | 12,304 | 6.83 |
| `executors/teaching` | 74 | 9,506 | 7.78 |
| `kernel` | 66 | 7,834 | 8.42 |
| `modules/plan` | 27 | 8,127 | 3.32 |
| `modules/companion` | 2 | 5,965 | **0.34** |

Top 热点（频次 × 行数）：`runtime/host/knowledge/textbook.ts`（10 次 / 1,167L）、`TodaySurface.tsx`（11 / 702）、`TodayTasks.tsx`（10 / 593）、`runtime/host/knowledge/iqdb.ts`（5 / 1,158）。

变更耦合（同提交共现 ≥4 次）：`TodaySurface.tsx ↔ TodayTasks.tsx` 10 次共现、**耦合度 100%**；`vocab-encounter.ts ↔ AnkiImportDialog.tsx ↔ memorize/api.ts` 三者 100% 共现。

**这些数字行数预算一个都看不到**：`modules/companion` 与 `executors/teaching` 的预算逻辑完全一样，但前者 3 天只改了 2 次，后者改了 74 次。

### 行业做法（一手资料）

- CodeScene 官方定义：热点用**两个数据源的交集**——行数作复杂度的代理、改动频次作投入的代理，"你要找的是两个指标的重叠"（[CodeScene Hotspots docs](https://docs.enterprise.codescene.io/versions/4.2.2/guides/technical/hotspots.html)）。
- **更正一个常见误解**：热点**不是**"频次 × 复杂度的几何平均"。原始方法是二维散点的重叠，书中实现就是两份 CSV（`cloc` 与 `code-maat -a revisions`）做 join 后读图。CodeScene 生产环境用的是分析分布斜率的截断算法，不是固定百分位。
- 变更耦合："两个或更多文件随时间一起变"（Tornhill, *Software Design X-Rays*）。`code-maat -c git -a coupling` 输出 `degree` 即耦合百分比。Tornhill 本人的判断阈值："在较稳定的系统里，任何超过 20% 的变更耦合我都会担心"（[CaSE podcast](https://www.case-podcast.org/48-adam-tornhill-on-software-design-x-rays/transcript)）。
- 关键限定（Tornhill 原话）："变更耦合本身无所谓好坏，全看上下文。单测和被测代码一起变是正常的……如果两个看似独立的类总一起变，我们可能发现了错误的抽象、复制粘贴的代码，或两者皆有。"

### 是否应替代行数成为主预算

**不应"替代"，应"分工"。** 研究明确没找到任何一手资料主张"用热点分数取代每 PR 的行数硬门禁"；CodeScene 的文档定位是把热点用于**排定重构投资的优先级**（triage），不是做提交时门禁。而且热点依赖版本历史，**在冷 checkout 或单 PR 上算不出来**，物理上做不了 commit-time gate（此点由机制推出，无文档明说）。

但有一个方向是资料明确支持的：Tornhill 的核心论点是"单看代码复杂度排优先级，会错过最重要的决策点：**影响**"（[Prioritize technical debt by impact](https://codescene.com/blog/prioritize-technical-debt-by-impact/)）。

### 建议（分三层，成本递增）

**2a. 发版时出热点报告（建议先做，零门禁风险）**
每次发版跑一次 `git log --numstat` 聚合，输出 Top 20 热点与 Top 10 变更耦合对，附在发版说明里。只做信息，不做门禁。约 120 行脚本。
**成本**：低（半天）。**ADR**：不需要（不约束任何人）。

**2b. 用热点给减重投资排序（配合 MAN-167）**
`MAN-167` 要还 3,093L。按行数还，会优先去删 `modules/companion`（5,965L 但 3 天只改 2 次）这类**冷代码**——删了最省事但价值最低。应改为优先重构 Top 热点（`textbook.ts` 1,167L / 10 次改动）。
**成本**：低（只是改 MAN-167 的靶点排序）。**ADR**：不需要，但应在 MAN-167 里记一笔。

**2c. 高耦合对作为审查触发器（不建议现在做门禁）**
把 `100%` 共现的文件对作为 PR 审查提示（"你改了 TodaySurface，TodayTasks 是否也该改？"）。**不做 CI 失败条件**——因为"高耦合"不是错误，是线索。
**成本**：中（要处理大量误报，如测试与被测代码）。**ADR**：若做成门禁则需要；仅做提示不需要。

---

## 3. 模块边界工具：能否替掉自研脚本

### 现状（实码证据）

- 自研门禁脚本：`check-structure.mjs` 1,416L + `no-orphan-wiring.mjs` 569L + `check-frozen-contracts.mjs` 114L + `check-test-budget.mjs` 195L = **2,294L**，另有 498L 自测。**门禁自身三天净增 +142L**。
- **Biome linter 是关闭的**（`biome.json` 里 `"linter": { "enabled": false }`），只跑 formatter。也就是说全仓**没有任何复杂度 lint**。
- 全仓 `scripts/` 内**零** cyclomatic / cognitive / coupling / instability 指标（grep 确认）。

### 工具能力矩阵（已核对当前文档）

| 能力 | dependency-cruiser | Nx module boundaries | knip |
|---|---|---|---|
| (a) 依赖方向 / 边界 | ✅ 核心用途 | ✅ 但须先采纳 Nx | ❌ |
| (b) 死文件 | ⚠️ 部分（`orphan`/`reachable`，有性能与配置限制） | ❌ 无证据 | ✅ 核心用途 |
| (c) 死导出 | ❌ **维护者明确排除** | ❌ 无证据 | ✅ 核心用途 |
| (d) 未用依赖 | ❌ | ❌ | ✅ |
| pnpm monorepo | ✅ | ⚠️ 须采纳 Nx | ✅ 原生读 `pnpm-workspace.yaml` |

关键一手证据：
- dependency-cruiser 维护者在 issue #674 里拒绝做未用导出检测："dependency-cruiser 专注模块级静态检查。导出级检查需要比模块更细的粒度，是另一回事。"（[issue #674](https://github.com/sverweij/dependency-cruiser/issues/674)）
- **dependency-cruiser 原生支持 shrink-only 棘轮**：`--baseline` / `--baseline-mode shrink-only` / `--ignore-unknown`，官方文档描述 shrink-only 为"只移除已有违规，不新增"（[cli.md](https://github.com/sverweij/dependency-cruiser/blob/main/doc/cli.md)）。**这是"shrink-only 棘轮是行业工具支持的做法"的最强一手证据。**
- knip 默认不报 entry 文件的未用导出，门面（facade）架构需 `--include-entry-exports`；文档警告 `ignore*` 选项"只作最后手段"（[handling-issues](https://knip.dev/guides/handling-issues)）。

### 关键判断：`no-orphan-wiring` **不能**被替掉

这是本次评估最重要的技术发现。`no-orphan-wiring` 查的**不是**"导出有没有被 import"，而是"**已注册的命令 / 推导器 / 路由有没有真实调用方**"——它找的是 `defineCommand({ type: '...' })` 里那个**字符串键**在全仓非测试代码中的引用（[no-orphan-wiring.mjs:405-414](../scripts/no-orphan-wiring.mjs)）。

一个命令完全可以被 barrel 正常导出、被 registry 正常 import（于是 knip 认为它"在用"），但**没有任何生产代码真的调用它**。这正是 `LEGACY_ORPHAN_COMMANDS` 那 11 条的状态。knip 对此完全失明。

所以正确关系是：**knip 补充 `no-orphan-wiring`（查它查不到的未用导出与未用依赖），而不是替代它。**

### 建议

**3a. 引入 knip 做"未用导出 / 未用依赖"检测（建议做）**
补上现有门禁完全没有的一类信号。pnpm 原生支持，CI 有 exit code。需配置 entry 以匹配模块门面架构（`./facts/*`、`./views/*` 子路径导出）。
**成本**：中低（工具接入半天，但首次会报出一批存量，需要一次基线化）。**ADR**：**需要**——新增全仓门禁，且要决定"未用导出"在模块门面架构下的口径。

**3b. 用 dependency-cruiser 替 `check-structure` 的导入方向部分（有条件建议，见利益冲突声明）**
方向检查是 dependency-cruiser 的核心用途，能力严格更强（severity、regex 分组、`circular`、Martin 不稳定性 `I = Ce/(Ca+Ce)`、原生 shrink-only baseline）。可替掉 `check-structure` 里约 400–500L 手写方向规则。
**但**有三处不能替：行数预算（dependency-cruiser 不管行数）、`runtimeHostLayerViolations` 的分层 DAG 规则、以及各 `*Ports`/裸 SQL 等**领域专属语义棘轮**（这些是文本/AST 模式，不是依赖图）。
**成本**：中（1–2 天，含迁移期双跑验证）。**ADR**：**需要**。
**风险**：迁移期若两边规则不一致，会出现"旧门禁放行、新门禁拦"或反之。建议双跑一个发版周期再切。

**3c. 不建议采纳 Nx**
Nx 边界检查要求项目先成为 Nx project（`project.json` + tags），对既有 pnpm monorepo 是平台级迁移，不是加一条 lint 规则。收益（方向检查）dependency-cruiser 已能提供，成本却高一个量级。

**3d. 打开 Biome linter 的复杂度规则（建议做，成本最低）**
现状 linter 全关。可只开 `noExcessiveCognitiveComplexity` 等少数规则，用 Biome 自己的 `-diagnostic-level` 或先 warn 后 error 渐进。
**成本**：低。**ADR**：若设为 CI 失败条件则需要；仅告警不需要。

---

## 4. 棘轮节奏：每 PR vs 发版时，以及"复杂度预算"

### 现状（实码证据）

`pnpm ratchet:down` 是手动跑的（`--update-ratchet`），不在任何自动流程里；实践中由各 PR 作者自行决定何时跑。结果是：**谁记得跑谁跑**，且今天被人用来"跑完再手改抬高"。

### 行业做法（一手资料）

- **SRE 错误预算**：Google SRE 书第三章——错误预算是"一个季度内允许服务有多不可靠的清晰客观指标"，由中立第三方（监控系统）度量，**预算耗尽则冻结发布**："只要还有错误预算，就可以推新版本"（[Embracing Risk](https://sre.google/sre-book/embracing-risk/)）。SRE 工作簿给出具体策略："若服务在前四周窗口内超支，我们将暂停除 P0 与安全修复外的所有变更。"（[Error Budget Policy](https://sre.google/workbook/error-budget-policy/)）
- 关键设计属性：目标是"**既是下限也是上限**"——"100% 很可能永远不是正确的可靠性目标"。这一点直接打在当前问题上：**Shrink-Only 的目标是"越低越好"，没有"够低了就别再压"的上限**，于是压到镜像。
- 书里还明确把"耗尽即冻结"称为简单的"bang/bang 控制"，并指出"有更细致有效的做法……当预算接近用尽时放慢发布"。
- **节奏证据**：错误预算天然是**窗口制**（季度或滚动四周），不是逐事件。而依赖边界的 shrink-only 棘轮在工具层面是**逐提交**的（dependency-cruiser 的 baseline 机制），配合人工收紧。

### 必须说清的一点

**"复杂度预算"没有一手资料支持。** 研究没找到任何 Google 或行业文档把错误预算模式应用到代码复杂度/技术债上。这个迁移是**类比推理**，不是已被验证的实践。SRE 书里最接近的桥接是"变更约占我们故障的 70%"这句动机，仅此而已。请按"一个合理的想法"而非"行业最佳实践"来采信。

### 建议

**4a. 把 `ratchet:down` 从"手动"改为"发版时自动"（建议做）**

现状的根本矛盾：每 PR 都跑棘轮 → 上限永远贴着实际值 → 镜像化、零余量。SRE 的窗口制正好是对症的结构：**预算按窗口评估，而不是逐事件**。

具体：每 PR **只跑 `check:structure`（不更新基线）**；`ratchet:down` 改为发版流程里的固定步骤，一次性收紧。这样两次发版之间天然有余量，且"谁压得多"变成发版时的显式决策而非 PR 里的暗箱操作。

**成本**：低（改 CI 与发版流程，脚本本身不用动）。
**ADR**：**需要**——这改变了 Anti-Goodhart Gate v2 的运行方式，且是 MAN-167 还款机制的配套。

**4b. 给 Shrink-Only 加"够低了"的语义（需 Owner 决策）**

错误预算的核心洞见是目标应同时是上下限。当前 `lineTargets`（`runtimeTotal <= 12000` 等）本是这个意图，但它**没有依据**（见 §5），且与实际差 3.26 倍，等于不存在。

两个选项：
- **选项一**：把 `lineTargets` 重新锚定为一个**可推导**的目标（例如"当前值 − 20%，v0.18.0 前"），并在 `ratchet:down` 里加"低于 `lineTargets` 就不再自动收紧"的保护。
- **选项二**：明确废弃 `lineTargets`，承认它从未生效。

我倾向选项一，但**这是 Owner 的决策**，因为它等于给代码库定一个长期的规模目标。

**成本**：低（脚本改动约 30 行）。**ADR**：**需要**。

---

## 5. `lineTargets` 的依据是否站得住

### 结论：**不站得住。**

**实码证据（可复核）**：

```
git log -S 'lineTargets' -- scripts/ratchet-baselines.json
→ dabdb0ac  2026-12-06  fix(wave0): ... install Anti-Goodhart Gate v2 & @mangekyo/contracts
```

三个数字（`modules.content <= 6000`、`runtimeTotal <= 12000`、`surfacesWeb <= 35000`）随该提交一次性写入。**全仓 `docs/`、`GLOSSARY.md`、`AGENTS.md` 内没有任何文档、ADR 或计算过程给出其来源**（grep 确认零命中）。`ARCHITECTURE.md` §6.1 只是把它复述为"长期目标"，同样没给依据。

与实际的差距：

| 目标 | 实际 | 倍数 |
|---|---:|---:|
| `runtimeTotal <= 12,000` | 39,175 | **3.26×** |
| `modules.content <= 6,000` | 12,404 | **2.07×** |
| `surfacesWeb <= 35,000` | 52,684 | **1.51×** |

### 行数本身作为架构预算的证据

**反对**（最强一手证据）：Martin Fowler 在 [CannotMeasureProductivity](https://martinfowler.com/bliki/CannotMeasureProductivity.html) 指出，LOC 不能度量产出，因为"设计良好、切分得当的代码会更短，因为它消除了重复；复制粘贴式编程导致高 LOC 和糟糕设计"。**但要注意引用边界**：Fowler 批的是"LOC 作为**生产率**度量"，他**没有**直接裁决"LOC 作为单文件上限"——那是另一个更弱的主张，不要过度引用。

**支持**（最强一手证据）：Tornhill 的热点方法**明确把行数当复杂度的代理**——"我们用每个文件的行数作为复杂度的代理"（[CodeScene Hotspots docs](https://docs.enterprise.codescene.io/versions/4.2.2/guides/technical/hotspots.html)）。所以行业领先的实践确实把文件级行数当一阶信号——**但前提是和改动频次一起看**。Fowler 自己也承认行数"相当擅长提示系统的规模"。

**诚实的裁决**：研究**没有找到任何一手资料支持把"每文件/每桶行数硬上限"当 CI 门禁**。支持方的立场是"行数**在上下文中**（配合改动频率）是合法的**排序**信号"，且始终"当指引，不当绝对真理"。

### 建议

**保留行数预算，但降级为护栏**，理由是它有两个真实价值是其他指标替代不了的：防止单个文件无限膨胀（`singleFileMax` 15,000、`surfacesWebFileMax` 1,650 是合理的可读性护栏），以及防止"拆子包绕过预算"（`runtimeTotal` 合并计数的初衷）。

同时：`lineTargets` 按 §4b 处理——要么锚定成可推导目标，要么明确废弃。**不要让一个 3.26 倍于现实、且无依据的数字继续挂在仓库里**，它会让人误以为存在一个正在逼近的目标。

**成本**：低。**ADR**：与 §4b 合并处理，需要。

---

## 优先级与总账

| # | 建议 | 成本 | 需要 ADR | 依赖 |
|---|---|---|---|---|
| 3d | 打开 Biome 复杂度 lint（先 warn） | 低 | 否 | — |
| 2a | 发版热点 + 耦合报告 | 低 | 否 | — |
| 2b | 用热点重排 MAN-167 靶点 | 低 | 否 | — |
| 4a | `ratchet:down` 改发版时跑 | 低 | **是** | — |
| 3a | 引入 knip 查未用导出/依赖 | 中低 | **是** | — |
| 4b+5 | `lineTargets` 锚定或废弃 | 低 | **是** | Owner 决策 |
| 3b | dependency-cruiser 替方向检查 | 中 | **是** | 建议双跑一个发版周期 |
| 2c | 高耦合对作审查提示 | 中 | 若做门禁则是 | 先有 2a |
| — | 采纳 Nx | 高 | — | **不建议** |

**建议的落地顺序**：先做三个"低 + 不需要 ADR"的（3d、2a、2b），它们不改任何约束、零风险，且立刻补上"完全没有复杂度/热点信号"这个最大空白。然后集中开一份 ADR 处理 4a + 4b + 5（它们都是"棘轮怎么跑"这一个问题的不同侧面）。3a 和 3b 各自独立成 ADR，且 3b 建议等 MAN-167 还款后再动——现在改门禁脚本会和还款工作抢同一批文件。

## 无法用一手资料证实的（明确标注）

1. **Goodhart 定律是否写在《Building Evolutionary Architectures》里**——未能证实。第二版第二章目录无相关小节，正文在付费墙后。仅有共同作者 Pat Kua 在会议 Q&A 里的间接表述（弱来源）。
2. **热点作为"频次 × 复杂度的几何平均"的公式**——**证伪**。原始方法是二维散点重叠，不是算术平均。
3. **"用热点分数取代每 PR 硬门禁"**——无一手资料主张。文档定位是排序/投资决策。
4. **"复杂度预算"作为成熟实践**——无一手资料。属类比推理。
5. **"二元结构检查比数值门禁更抗 Goodhart"**——出自实践者文章，非经典文献。
6. **Nx 是否真的不做死代码检测**——由文档完全未提及推出，非官方明确声明。
7. **热点依赖 git 历史、无法在冷 checkout 上算**——由机制推出，无文档明说。

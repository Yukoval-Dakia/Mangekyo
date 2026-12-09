# 提案：基线文件上调必须引用已合入 ADR 的机械检查

> 仅提案，未实现。待 Owner 决定是否做、以及在哪一层做。

## 问题

2026-12-09 实测：`origin/main` 上存在 `chore(ratchet): recalibrate baselines after rebase onto main` 这类提交（`aa5e08e3`、`805f6563`、`5478c04d`），当日手工抬高上限 **`+478L`**。

这不是脚本产物——`scripts/check-structure.mjs` 的 `shrinkScalar` 只在 `actual < ceiling` 时写回，**不存在任何抬高路径**。所以抬高只能来自手工编辑基线文件。

ADR-0017 已明令"任何 PR 不得夹带 `recalibrate baselines` 手改"，但**目前没有任何机制阻止它**。靠纪律 + PR 审查，而审查者未必知道基线文件被动过——一个 4 行的 `ratchet-baselines.json` 改动混在 30 个文件的 PR 里极易漏过。

## 三个可选方案

### 方案 A：CI 里比较基线文件的方向（推荐）

**机制**：在 CI 里用 `git diff <base>...<head> -- scripts/ratchet-baselines.json` 解析出每个桶的新旧值，若有任何值**上升**，则要求该 PR 同时满足：

1. diff 里包含一个 `docs/adr/*.md` 的新增或修改；
2. 该 ADR 文件正文里出现被改动桶的名字。

**优点**：不放宽门禁本身；不需要新工具；约 60–80 行脚本；与现有 `check-structure.mjs` 风格一致（同样是无依赖 Node 脚本）。
**缺点**：需要 CI 能拿到 base SHA（GitHub Actions 有 `GITHUB_BASE_REF` / PR 的 merge-base，本地跑时需降级为跳过）；"ADR 里提到桶名"是弱校验，可以被敷衍（写一句话糊弄）。

### 方案 B：在基线文件里内嵌来源标记

**机制**：把 `lineBudgets` 从纯数字改成带来源的对象，或增加一个 `lineBudgetsProvenance` 侧表，记录每个桶的上限来源（`ratchet:down` 或某个 ADR 路径）。`check-structure.mjs` 读取时校验：凡上限高于"由 `ratchet:down` 可推出的值"的桶，必须有 ADR 路径且该文件存在。

**优点**：校验更强，且**自描述**——看基线文件就知道每个数字哪来的。
**缺点**：改动 `ratchet-baselines.json` 的 schema，`updateRatchetBaselines` 要跟着改（它用 `structuredClone` 整体克隆，需要确保新字段被正确处理而非被覆盖）；`check-structure.test.mjs` 现有 11 个用例可能要调整。约 150 行改动。风险高于方案 A。

### 方案 C：分支保护 + CODEOWNERS

**机制**：把 `scripts/ratchet-baselines.json` 划入 CODEOWNERS，强制 Owner 审批。

**优点**：零代码。
**缺点**：不是机械检查，是流程约束；且本仓库目前是 Owner 一人 + 多个 agent 线并行，CODEOWNERS 在 agent 自提自合的场景下没有实际拦截力。

## 推荐

**方案 A，并叠加一条弱化的方案 B。**

理由：
- 方案 A 成本最低、不动 schema、不放宽门禁，能挡住"无意夹带"（这是今天实际发生的主要形态——开发线 rebase 后为了让门禁过而顺手抬高，并非恶意）。
- 方案 B 的完整版收益递减：真正想绕过的人总能写一个空 ADR。所以只做"基线文件里加一行注释指向 ADR-0017"这种弱版本，靠人读，不做机器校验。

**不建议**方案 C，理由如上。

## 实现要点（若批准）

- 新脚本 `scripts/check-baseline-direction.mjs`，在 `check:structure` 之后跑（因为要复用同一套分桶规则）。
- 本地无 base SHA 时**跳过并打印提示**，不报错——避免开发者本地被误拦。
- 必须处理"桶被删除"与"桶被新增"两种边界（`updateRatchetBaselines` 本身会移除已删包的桶）。
- 需要补单测，覆盖：正常下调通过、上调且有 ADR 通过、上调无 ADR 失败、新增桶的处理。

## 成本与风险

- **成本**：方案 A 约 60–80 行脚本 + 单测，半天。
- **风险**：低。最坏情况是脚本误报，开发者可以用 `--skip-baseline-direction` 之类的逃生口（但逃生口本身也该被记录）。
- **是否需要 ADR**：**需要**。这是新增一项全仓门禁，属于 Anti-Goodhart Gate v2 的构成变更。
- **时序建议**：等 ADR-0017 的基线重设 PR 合入后再做。否则会出现"重设 PR 自己触发新检查"的尴尬——而重设 PR 恰恰是唯一合法的抬高。

## 一个诚实的局限

这个检查**挡不住有意的绕过**：只要 PR 里带上一个 ADR 文件，它就通过。它的真实价值是**把"抬高基线"从一个可以顺手做的动作，变成一个必须留下书面痕迹的动作**——提高摩擦、留下审计线索，而不是形成硬保证。若需要硬保证，只能靠 Owner 人工审批（方案 C），而那在当前多 agent 并行的运作方式下不现实。

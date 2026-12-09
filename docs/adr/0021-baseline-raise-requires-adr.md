# ADR-0021：基线文件上调必须引用 ADR 的 CI 方向检查

2026-12-10｜已采用（Owner 已批准 `MAN-178` 措施；承接 [ADR-0017](0017-shrink-only-baseline-reset-and-repayment.md)，与 [ADR-0020](0020-ratchet-cadence-and-line-targets.md) 的棘轮节奏提案并行）。

## 背景

[ADR-0017](0017-shrink-only-baseline-reset-and-repayment.md) 已明令「任何 PR 不得再夹带 `recalibrate baselines` 手改」，但没有任何机械检查阻止它。2026-12-09 实测 `origin/main` 上仍出现多张 PR 各自手改 `scripts/ratchet-baselines.json` 并互相冲突；当日手工抬高合计 `+478L`。`check-structure.mjs` 的 `shrinkScalar` 只在 `actual < ceiling` 时写回，不存在抬高路径，因此这些抬高只能来自手工编辑。

靠纪律与 PR 审查不足：一个 4 行的基线改动混在 30 个文件的 PR 里极易漏过。提案与方案 A 见 `docs/planning/2026-12-09-baseline-raise-check-proposal.md`。

## 决定

新增一项 CI 门禁 `pnpm check:baseline-direction`，在 `pnpm check:structure` 之后运行：

1. **取 base**：优先使用 `--base <ref>` 或 `MANGEKYO_BASELINE_BASE_REF` / `BASELINE_BASE_REF` 环境变量；CI 回退到 `GITHUB_BASE_REF` 对应的 `origin/<base>`；否则使用 `git merge-base HEAD origin/main`。本地找不到任何 base 时打印提示并以 0 跳过，不误拦开发者。
2. **递归比较所有数值叶子**：包括 `lineBudgets` 的嵌套 `modules` / `executors`、`semanticRatchets.hostDeepInternalImports` 的三个子键，以及 `version` 等其余数值字段。
3. **任一位上升即要求 ADR**：本次 PR 必须新增或修改 `docs/adr/*.md`（直接子文件，不含 `superseded/`），且正文出现该桶的完整路径、去掉顶层 section 后的路径，或最深层子键名之一。
4. **下调、删除、数值不变一律通过。新增桶允许**，但脚本会列出新增项，PR 说明必须解释其来源。
5. **不提供跳过开关**。检查失败只有两条正路：撤回上调，或按本 ADR 补一份说明理由的 ADR。

本 ADR 不修改任何现有基线，也不改变 `check:structure` 的 Shrink-Only 语义；它只新增「调高时必须留下书面痕迹」的审计层。

## 为什么是弱校验

脚本只能检查 ADR 正文是否出现桶名，挡不住有意绕过：只要 PR 里带一个空 ADR 就会通过。本检查的真实价值是把「抬高基线」从一个可以顺手做的动作，变成必须留下书面痕迹、且会出现在 PR diff 里的动作——提高摩擦、留下审计线索，而不是形成硬保证。硬保证仍只能靠 Owner 对 ADR 内容的人工审阅。

## 后果

- **正面**：无意夹带的手工抬高会在 CI 失败；合法的重设必须附带 ADR，审查者能在 diff 中直接看到理由；对现有 Shrink-Only 门禁零放宽。
- **约束**：CI 需要 base 历史。`repository` job 的 checkout 使用 `fetch-depth: 0`；本地无 `origin/main` 时该检查跳过。
- **风险**：ADR 提及桶名的匹配是子串匹配，`modules` 这类短键名可能被无关正文命中；这与「弱校验」的定位一致，不额外收紧以免误报。
- **可回滚**：删除脚本、`package.json` 入口、CI step 与 `AGENTS.md` 条目即可；不影响基线数字。

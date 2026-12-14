# ADR-0045：精简高信噪比测试原则与 10% 测试比例硬上限

2026-12-14 ｜ 已全面生效（Step 1 + Step 2 均已落盘；Owner 2026-12-14 拍板「测试比例降低到 10% 以下」；取代 [ADR-0029](0029-test-architecture-gates.md) §2 的分层测试比例下限，完整保留 ADR-0029 §1 `testLayerInversions=0`、§3 acceptance 可选车道与 §4 PG 迁移等价守卫；初始基线 `origin/main@9964334f` → 瘦身达成基线 `origin/main@b0313f3c`）

---

## 背景

在 v0.19.0 封板基线（`origin/main@9964334f`）上，`pnpm check:test-budget` 实测：
- `prodNonEmptyLines: 213,333`、`testNonEmptyLines: 98,491`、`helperNonEmptyLines: 7,139`；
- 全仓非空测试占比 **`testRatio = 0.3088`（30.88%）**，共 729 个测试与测试辅助文件。

长期按票堆砌的碎片回归文件与高 Mock 镜像单测，带来了高维护成本、漫长 CI 运行时间与重构摩擦；而 [ADR-0029](0029-test-architecture-gates.md) §2 在 `scripts/check-test-budget.mjs` 硬编码的 `TEST_RATIO_FLOORS = { modules: 0.16, 'surfaces/web': 0.14 }` 及 `webLayer.testRatio < 0.05` 告警，会直接阻断对冗余测试的精简。

## 决定

1. **确立「精简高信噪比测试」原则**：
   - 全仓非空测试占比 `testRatio = testNonEmptyLines / (prodNonEmptyLines + testNonEmptyLines + helperNonEmptyLines)` 须 **严格低于 `10%`（`< 0.10`）**；
   - 保留高价值不变量与真实行为契约：冻结跨包契约、权限/隐私/用途/擦除/防剧透防线、PG18 迁移等价与并发锁不变量、核心数学引擎 `cognition@6.1` 与两层判分协议、安全沙箱红线、以及少量高信号端到端交互测试；
   - 坚决清退按单票堆砌的碎片回归文件、逐行镜像实现细节的高 Mock 单测与重复样板测试；
   - **严禁 Prompt 变更检测测试（Change-Detector Tests，Owner 2026-12-14 铁律）**：
     - **禁止**：断言系统提示词、`SKILL.md`、工具 `description` 或内置学科包自然语言关键词/中文措辞不变的 `toContain` / `toMatch` / `assert.match`（此类测试本质是在锁死文案改动而非验证系统正确性）；
     - **允许且鼓励**：验证真实行为与状态机路由决策（如 `deriveDialoguePacingMode`、`selectTeachingSkills`、模式切换与分支装配）、协议/解析器校验、隐私/安全/防泄密边界（如退场协议未残留、私有文本不回显）、动态数据注入（如用户主题或自定义学科包字段是否带入）与示例可执行性（如 `SKILL.md` 内 MKX 示例或工具示例 JSON 能否通过真实 validator/schema 校验）；
   - **完整保留** [ADR-0029](0029-test-architecture-gates.md) 的三条结构铁律：§1 `testLayerInversions=0`（零容忍跨层依赖禁止）、§3 `acceptance` 可选夜间车道、§4 PostgreSQL 迁移等价与顺序守卫，以及 `webInteractiveTestFiles === 0` 防盲告警。

2. **两步生效路线（均已完成并锁定）**：
   - **Step 1（已合入 `e6de4fa5` / PR #771 — 解除旧下限）**：
     - 将 `scripts/check-test-budget.mjs` 的 `TEST_RATIO_FLOORS` 清空为 `{}`（解除原 `modules: 0.16` 与 `surfaces/web: 0.14` 分层下限）；
     - 移除 `webLayer.testRatio < 0.05` 低比例告警，仅保留 `webInteractiveTestFiles === 0`（至少保留有效交互 DOM/UI 测试防盲）以及 `test-health-report` 透明读数；
     - 解锁全仓三大开发组并行完成测试瘦身：于 `origin/main@b0313f3c` 达成 `prodNonEmptyLines: 213,586`、`testNonEmptyLines: 19,836`、`helperNonEmptyLines: 5,744`、全仓 **`testRatio = 0.0829`（8.29% < 10%，累计净删 78,655 行冗余测试）**、`webInteractiveTestFiles: 12`。
   - **Step 2（本 PR 正式生效 — 锁定 `< 10%` 硬上限）**：
     - 在 `scripts/check-test-budget.mjs` 导出并强制执行 `MAX_TEST_RATIO = 0.10`，全仓 `testRatio >= 0.10` 直接计入 `violations` 并以非零退出码阻断 CI，防止碎片化测试再度膨胀；同时继续保留 `webInteractiveTestFiles === 0` 防盲守卫。

## 后果与回退

- 本 ADR 仅更新测试比例门禁策略与相关文档，不触碰 `.swarm-contracts/FROZEN.sha256`、`scripts/ratchet-baselines.json` 或任何生产行为。
- 仍须严守反作弊纪律：严禁靠删有效安全/契约/并发测试或把测试逻辑伪装进生产文件来凑比例；`helperNonEmptyLines` 继续留在分母与测试清单审计中。
- 如未来确需调整 `MAX_TEST_RATIO`，须另立新 ADR 经 Owner 批准。

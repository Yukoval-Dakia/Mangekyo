# ADR-0029：测试架构门禁补齐（MAN-196）

2026-12-10｜已采用（Owner 指示「测试门禁按真实约束落地，不因当前覆盖率低而软化」；承接 [ADR-0017](0017-shrink-only-baseline-reset-and-repayment.md)、[ADR-0018](0018-host-deep-import-boundary.md)、[ADR-0020](0020-ratchet-cadence-and-line-targets.md)、[ADR-0021](0021-baseline-raise-requires-adr.md)，与并行中的 [ADR-0024](0024-memory-assembly-boundaries.md) 无重叠）。

## 背景

四条测试相关缺口长期存在：

1. `check:structure` 的 `isSourceFile` 把测试、fixture、生成物整体排除，测试文件因此成为跨层依赖的后门：实测 `kernel -> modules/runtime`、`modules -> runtime`、`shared -> modules` 共 25 处导入，其中 5 处指向 `test/`/`fixtures/` 辅助文件，另 20 处指向真实生产实现。
2. `check:test-budget` 只打印 JSON；`surfaces/web` 覆盖不足只写 `warnings`，进程仍以 0 退出；`modules` 没有任何下限。它是报告，不是门禁。
3. `scripts/acceptance/v015/*.spec.mjs` 并非 vitest 用例，也从未进入 CI；文件名的 `.spec` 会让人误以为它们在跑。
4. kernel 迁移只有 durable work 的局部回放；没有「旧库升级后的 schema 与全新建库一致」的证明。`scripts/release/build-test-fixture.mjs` 用行首启发式计数迁移，漏掉 9 个 `tx => ...` 单行迁移，实测写入 `release-meta.maxSchemaVersion = 15`，而实际迁移为 24。

## 决定

1. **testLayerInversions（零容忍，无 baseline）**：`check:structure` 内新增独立测试文件扫描，解析静态 `import`/`export ... from`/字面量动态 `import()`；允许向下依赖真实实现（`kernel ← executors ← modules ← runtime ← surfaces`），禁止 `kernel -> modules`、`kernel -> runtime`、`modules -> runtime`、`shared -> modules`。MAN-207 将跨层辅助文件例外收窄至 `scripts/check-structure.mjs` 中的 `TEST_LAYER_HELPERS` 精确路径。受限层的动态加载必须能解析目标，含通过 `fileURLToPath(new URL(..., import.meta.url))` 打开的模块目录。跨宿主的纸卷、教材及图谱验收由宿主测试驱动，学习者偏好命令测试归入学习者模块。首批 25 处命中中 5 处为白名单辅助文件，其余 20 处按「测试归位/拆分」修复：`kernel` 集成测试移入 `runtime/host/*/test`，modules 的 host 契约测试移入对应 runtime 层；纯模块断言保留在模块内。
2. **test-budget 真失败**：为 `modules`、`surfaces/web` 设诚实下限 `0.16` / `0.14`（按 2026-12-10 测试归位后实测 `0.1696` / `0.1530` 定档，只许上调）；原 `warnings` 全部升级为 `violations`，非零退出；新增 `scripts/check-test-budget.test.mjs` 覆盖读数、下限、warning 与 CLI 退出码。MAN-205 将辅助文件单列为 `helperNonEmptyLines`。测试目录或文件名只提供候选，实际注册用例的文件才计入测试行。分母保留生产、测试和辅助文件的全部非空行。生产代码中的样例字符串不计为测试。
3. **acceptance 可选车道**：`journeys.spec.mjs` / `redteam.spec.mjs` / `run-all.spec.mjs` 更名为 `.mjs`（它们不是 vitest 用例）；新增 `scripts/acceptance/v015/acceptance.e2e.mjs` 与 `vitest.acceptance.config.ts`，默认 `pnpm test` 显式排除 `scripts/acceptance/**`；CI 增加 nightly + `workflow_dispatch` 的 `acceptance` job，安装 Chromium 后以 `MANGEKYO_ACCEPTANCE_BROWSER=1` 跑 8 条 journey 与 4 个 red-team gate，不阻塞普通 PR。
4. **迁移等价与数量/顺序守卫**：新增 `kernel/src/schema-migrations.pg.test.ts`：v1（`kernelSchemaStatements`）升级到 latest 后，与全新建库逐项比较 columns、constraints、indexes、triggers、functions、views、enums、sequences（schema 名归一化）；并断言 `kernel_schema_migrations` 版本连续 `1..N` 且 `N` 等于 `scripts/release/migration-count.mjs` 的解析值。`build-test-fixture.mjs` 改用同一解析器；`migration-count.test.mjs` 固定当前 24 并覆盖混合迁移写法。

## 后果

- 测试文件从「生产门禁整体豁免」改为「只允许向下依赖」的显式边界；新增跨层测试 import 直接失败，没有 baseline 可抬。
- 仅移动/拆分测试文件，不改生产代码，不修改 `scripts/ratchet-baselines.json`；12 项语义棘轮不变，`testLayerInversions` 是独立的零容忍检查。
- 迁移等价测试需要 PostgreSQL；无 `MANGEKYO_TEST_DATABASE_URL` 时 skip，CI `postgres` job 覆盖。当前证明的是 v1→latest；若要逐版本 `vN -> latest`，需要生产侧显式暴露 migrations 测试缝，另行立项。
- acceptance nightly 依赖外网安装 Playwright/Chromium；失败不影响 PR，但进入夜间告警。`release-meta.maxSchemaVersion` 从错误的 15 修正为 24，修复了发行包对已升级数据库的错误拒绝。

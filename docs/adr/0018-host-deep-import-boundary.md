# ADR-0018：宿主深引模块、执行器与内核内部的边界

2026-12-09｜**已批准（Owner 2026-12-09 22:35「ADR 全部批准」，记录见 `MAN-174`）**｜关联 `MAN-175`、`MAN-174`；受 [ADR-0013](0013-module-five-primitives-and-host-assembly.md) 与 [ADR-0017](0017-shrink-only-baseline-reset-and-repayment.md) 约束。

> 本 ADR 已生效。`hostDeepInternalImports` 棘轮按合入实测值冻结债务（`747 / 139 / 250`），只禁止增长，不放宽任何既有约束；分期偿还见 §5 与 `MAN-175`。

## 背景

Anti-Goodhart Gate v2 已经管住「模块不能往外伸手」：`modules/*` 不能相对深引其他模块、执行器、宿主或运行时。但它没有管住反方向：`runtime/host/` 可以用相对路径直接伸手进 `modules/`、`executors/`、`kernel/` 的内部文件。结果是模块的 `package.json` `exports` 不是事实上的接缝，宿主可以绕过公开面直接绑定内部文件名；业务编排也因此更容易沉淀在宿主。

按本 ADR 的口径实测 `origin/main` = `1a65b35d`（2026-12-09）：`runtime/host/` 下 92 个生产 `.ts` 文件中，相对深引 **`modules/` 747 处、`executors/` 139 处、`kernel/` 250 处，合计 1,136 处**。`MAN-175` 在 `78c68607` 上记录的约 `940 / 170 / 200+` 是更早的快照；本 ADR 以合入时的实测值为唯一基线，不沿用票据估算。

## 决定

### 1. 合法宿主引用面

宿主的合法依赖只允许通过目标包声明的公开面进入，**包内相对路径一律不是合法形式**：

1. **`modules/*`**：仅允许 `@mangekyo/module-<name>/<construct>/<file>` 形式的 package specifier，其中 `<construct>` 必须是五构件目录之一：`facts/`、`commands/`、`slots/`、`derivers/`、`views/`、`blocks/`，且该 subpath 必须真实存在于目标模块的 `package.json` `exports`。模块根目录文件（如 `today.ts`、`values.ts`）不是合法引用面；确需共享的只读投影应下沉为 `modules/*/views/*`，再经 package export 暴露。
2. **`kernel/`**：仅允许内核对外宿主接口——`@mangekyo/kernel` 包根，以及后续应补齐的 `@mangekyo/kernel/host-api` 子路径（当前 `kernel/src/host-api.ts` 是宿主专用入口，但尚未作为 package export 暴露）。除此之外的 `kernel/src/**` 均为内部实现：命令处理器、推导器、生命周期、schema、work、loader 等不得由宿主直接相对引用。
3. **`executors/*`**：仅允许各执行器 `package.json` `exports` 声明的公开入口（包根或公开子路径）。尚无 `exports` 的执行器必须在偿还批次中补齐公开入口；补齐前，宿主的任何相对引用都计入债务。

**形式与目标分开判定**：即使相对路径指向的文件本身属于上述公开目标（例如 `modules/*/views/*` 或 `kernel/src/host-api.ts`），只要它绕过 package specifier，就仍计入 `hostDeepInternalImports`。这样棘轮只测「是否绕过包边界」这一件事，不需要维护一份会漂移的公开文件白名单，也不会把「目标合法」误当成「接缝合法」。

### 2. 计分口径（确定性）

`scripts/check-structure.mjs` 的 `hostDeepInternalImports` 按以下规则计数，代码注释与本 ADR 必须保持一致：

- **扫描范围**：`runtime/host/` 递归下的生产源码文件（即 `scripts/check-structure.mjs` 的 `SOURCE_EXTENSIONS`：`.ts`、`.tsx`、`.mts`、`.cts`、`.js`、`.jsx`、`.mjs`、`.cjs`）；排除 `*.test.*`、`*.spec.*`、`*.contract.*`、`*.d.ts`，以及 `tests/`、`__tests__/`、`fixtures/`、生成目录中的文件。
- **计入的语法**：静态 `import`、`export ... from`、`import x = require(...)`、字面量 `import('...')`、字面量 `require('...')`。
- **计入的条件**：specifier 以 `./` 或 `../` 开头，按源文件位置解析后落在仓库根的 `modules/`、`executors/` 或 `kernel/` 下。
- **type-only 计入**：`import type` / `export type` 同样计入；类型耦合也是耦合，且避免用类型导入继续绑定内部文件名。
- **每条 import/export 语句计 1 次**：不按导入符号数、不按目标文件去重。
- **不计入**：bare package specifier（如 `@mangekyo/module-plan/views/today`、`@mangekyo/kernel`）；`runtime/host` 内部的相对引用；解析到仓库外或 `packages/`、`surfaces/` 的相对引用；非字面量动态 specifier（无法确定性分类，另行按现有代码评审处理）。
- **三个子计数**：按解析结果的首段路径归入 `modules`、`executors`、`kernel`，三者独立比较、独立收紧，不允许一个桶的下降抵消另一个桶的上升。

### 3. 棘轮接入与基线

`scripts/ratchet-baselines.json` 新增：

```json
"semanticRatchets": {
  "hostDeepInternalImports": {
    "modules": 747,
    "executors": 139,
    "kernel": 250
  }
}
```

- 该键接入现有 Shrink-Only 机制：`pnpm check:structure` 对每个子键独立比较；`pnpm ratchet:down`（`--update-ratchet`）只在实际值低于上限时下调对应子键。
- 本次只新增键值，不修改任何既有行数或语义上限；`hostDeepInternalImports` 的基线是**债务冻结值**，不是合法性背书。
- 本 PR 不运行 `pnpm ratchet:down`：它会同时把行数预算压到当前实际值，吞掉 [ADR-0017](0017-shrink-only-baseline-reset-and-repayment.md) 保留的 5% 余量。后续偿还批次在真实减债完成后再运行，属正常 Shrink-Only 收紧。
- 2026-12-11（`MAN-175`）：扫描面从仅 `.ts` 扩展到上述 `SOURCE_EXTENSIONS`；合入时宿主已无 kernel 深引，`semanticRatchets.hostDeepInternalImports.kernel` 由 `4` 收紧至 `0`（`modules` / `executors` 维持 `0`）。

### 4. 例外与审批途径

- **P1 不设文件级例外白名单。** 任何「这个相对深引很稳定」的理由都不构成新增债务的依据；棘轮默认上限就是当前债务，新增即失败。
- 公开入口缺失是**目标包的问题**，不是宿主的例外：在目标包补 `exports`（模块只能是五构件 subpath；执行器补公开入口；内核补 `host-api`），或把纯只读投影下沉到 `modules/*/views/*`。
- 确因平台限制无法通过公开面表达的，必须新开 ADR 修订或 Owner 批准的 ADR 修正案，写明范围、到期日、偿还票与失败回退；批准前仍按现有上限执行。例外不得表现为静默修改 `scripts/ratchet-baselines.json` 抬高上限。
- 严禁用伪 `./facts/*` 导出、空转发壳、改名或新增 `*Ports`/`*Deps` 袋来「消除」计数。

### 5. 分期偿还目标

基线总量 1,136（`747 / 139 / 250`）。每个阶段按子桶向下取整，且每批合入后运行 `pnpm ratchet:down` 锁定已完成的下降：

| 阶段 | 截止 | 总量目标 | `modules` | `executors` | `kernel` |
|---|---|---|---|---|---|
| P1 | 2026-12-11 | 冻结在 1,136 | 747 | 139 | 250 |
| P2 | 2026-12-14 | ≤ 795（−30%） | ≤ 522 | ≤ 97 | ≤ 175 |
| P3 | 2026-12-18 | ≤ 568（−50%） | ≤ 373 | ≤ 69 | ≤ 125 |
| P4 | v0.18.0 前 | ≤ 340（≤ 基线 30%） | ≤ 224 | ≤ 41 | ≤ 75 |

- 阶段目标按总账计算，但每个子桶都不得超过自己的阶段上限；不允许跨桶调剂。
- 偿还顺序按热点优先：先处理同一宿主文件里反复出现的模块根文件深引与 kernel 内部深引，再补执行器公开入口。
- 每次 PR 必须附 `pnpm check:structure` 前后子计数，证明净下降；禁止用新增文件、搬迁或改名制造假下降。

## 后果

- **正面**：宿主深引第一次成为可见、可比较、只减不增的债务；三个子桶独立收紧，避免「模块降了、内核升了」互相抵消；公开面缺失会被暴露为需要补 `exports` 或下沉 `views` 的具体工作，而不是继续由宿主兜底。
- **约束**：基线值很大，P1 不会让数字变好看；它只冻结现状。任何新深引都会直接失败。补齐模块/执行器公开面可能触发契约评审与 `moduleRootSubpathExports` 的合法五构件导出增长，但后者只统计非五构件导出，不会因此被抬高。
- **不做**：本 ADR 不要求一次性重构 1,136 处；不新增例外白名单；不改变 `modules/*` 五构件与零泄漏约束；不改变 ADR-0017 的行数预算纪律；不把该指标伪装成已清零。
- **未决**：执行器公开入口的具体命名与最小导出集合，由各执行器偿还批次按 `MAN-175` 子任务分别提案；内核 `host-api` 的正式 package 导出需与 `.swarm-contracts` 冻结契约流程协同。

---

## 勘误（2026-12-11）

本节追加于正文之后，不修改上文历史快照：

- **基线现状**：`scripts/ratchet-baselines.json` 的 `semanticRatchets.hostDeepInternalImports` 现为 `{"modules":0,"executors":0,"kernel":0}`（提交 `094d3ec3`，PR #577；`kernel` 4 条已先由 `614f93e5` 收口至 `@mangekyo/kernel/host-api`）。文首、§3 与 §5 中的 `747 / 139 / 250` 及合计 `1,136` 均为 ADR 合入时的**历史快照**，不再代表当前基线或上限。
- **`host-api` 已导出**：`kernel/package.json` 已包含 `exports["./host-api"]`（`types` → `./dist/kernel/src/host-api.d.ts`，`default` → `./dist/kernel/src/host-api.js`），§1 第 2 条所称「尚未作为 package export 暴露」已不成立。
- **扫描面**：§2 的 8 种 `SOURCE_EXTENSIONS` 表述与当前 `scripts/check-structure.mjs` 一致（`.ts`、`.tsx`、`.mts`、`.cts`、`.js`、`.jsx`、`.mjs`、`.cjs`）。

当前数值以 `scripts/ratchet-baselines.json` 为唯一权威；本勘误不重写正文历史记录。

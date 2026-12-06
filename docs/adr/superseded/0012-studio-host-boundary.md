# Studio 宿主边界冻结与装配层收口路线

> **Status: Superseded by [ADR-0013](../0013-module-five-primitives-and-host-assembly.md)**（2026-12-03：本决议确立的冻结红线已落地并由 ADR-0013 的五构件与按域薄宿主装配收口取代；本文件仅作历史归档）。

2026-12-02｜历史过渡决议（已由 [ADR-0013](../0013-module-five-primitives-and-host-assembly.md) 延伸并落位）。

## 背景

`docs/PRD.md §5` 与 `docs/implementation-contract.md §1` 确立了四层单向依赖架构：`modules/*` 仅写四种领域构件（事实类型、命令、推导器/槽位、块），不接触数据库连接、HTTP 路由、模型 SDK 或环境变量；`kernel/` 保持领域无关，只提供事实/推导存储、生效协议、统一总线与生命周期契约。

在历史快速迭代中，为将 `runtime/` 压进 `MAX_RUNTIME_LINES = 8,000` 硬顶，仓库出现了三类边界穿洞（详见治理审计）：

1. **宿主反向迁入模块**：56 个 `*-studio-host.ts` / `*-host.ts`（约 18,261 行，含课堂、教材、同伴与规划应用编排）被置入 `modules/*`，致使 `modules/companion`、`modules/plan`、`modules/activity` 全面贴近 15,000 行上限。
2. **内核混入 Studio/HTTP 并反向导出 DB 事务**：`kernel/src/` 留存 `studio-session-host.ts`、`http-kit.ts`、`stream-kit.ts` 及 3 个 `studio-*-reads.ts`（约 1,364 行）；`@mangekyo/kernel` 根导出暴露了 `DbTransaction`、`ReadTransaction`、`createCommandHandler` 与 35+ SQL 助手，且 `kernel/test/package-boundary/` 仅封堵 `Db` 而漏检上述符号。
3. **伪 `./facts/*` 导出绕过**：部分 `modules/*/package.json` 将根目录宿主或策略实现文件映射为 `./facts/*` 导出别名，绕过了 `scripts/check-structure.mjs` 的跨模块子路径约束。

在 Wave B 直接跨百文件大搬迁会引入高合并风险且无短期学习者收益，但若不立即冻结边界，后续改动将继续扩大穿洞并把 `kernel/` 腐化为巨型业务仓储。

## 决定

1. **Wave B 立即生效的冻结红线（零新增穿洞）**：
   - 严禁在 `modules/*` 或 `kernel/src/` 中新增任何 `*-studio-host.ts`、`*-host.ts` 或 HTTP/SSE 路由适配文件。
   - 严禁在 `modules/*/package.json` 中新增指向非 `facts/` 真实目录的 `./facts/*` 导出别名。
   - 严禁在 `modules/*` 中新增裸 PG `tx.query(...)` 或直写内核表（如 `INSERT/UPDATE effects`、`facts`、`derivations`）；存量高危裸写须立即清除。
2. **内核水位护栏（防内核仓储化）**：
   - 仅高危事务不变量与高频通用读下沉至 `kernel/src/bus.ts` 的参数化通用原语；严禁按界面页面在 `kernel/src/commands/` 复制 `listXxxPage()` 专用读函数。
   - 设立内核警戒水位 **≤ 11,500 行**（距 `docs/PRD.md §8` 的 15,000 行硬顶保留 ≥ 3,500 行安全余量）。
3. **v1.1 分波物理迁出与装配层拆分**：
   - 将应用装配层从单一 `runtime/studio`（8k 瓶颈）拆分为按域自治的薄装配包（如 `runtime/studio-hosts/<domain>` 或独立 `apps/studio-*`），在保持 HTTP/SSE 契约不变的前提下分波迁出存量 56 个 `*-studio-host.ts` 与 `kernel/src/studio-*`。
   - 将 `DbTransaction`、`ReadTransaction`、`createCommandHandler` 及全部宿主 SQL 助手从 `@mangekyo/kernel` 根入口剥离至宿主专用入口（如 `@mangekyo/kernel/host`），同步收紧 `kernel/test/package-boundary/` 与 `scripts/check-structure.mjs`，使 `modules/*` 在编译期彻底丧失直接触达数据库与宿主的可能。

## 后果

- **短期（Wave B）**：保持各领域 P0 止血与 UI/UX 重设计零阻塞、低合并冲突，同时止住边界继续恶化，使 `modules/*` 借助死代码清零回归安全行数水位。
- **中期（v1.1）**：完成物理迁出后，6 个领域模块回归 6,000–10,000 行纯领域构件区间，`kernel/` 回归纯领域无关内核，真正兑现 `docs/PRD.md §5` 与 `§8` 的可并行开发与便宜模型填充保证。

## 与 ADR-0013 的衔接

本决议确立的冻结红线已落地为 `scripts/check-structure.mjs` 的自动化硬门禁（登记存量 `modules/*/*-host.ts` 与 `kernel/src/studio-session-host.ts` 清单，阻断任何新增 `*-host.ts` / `*-studio-host.ts`）。其结构性治本方案由 [ADR-0013](../0013-module-five-primitives-and-host-assembly.md) 正式延伸并落位：

- **只读聚合归位 `views/`**：模块新增第 5 种轻构件「只读视图（View）」，通过 `./views/*` 暴露纯函数只读投影（零 DB、零网络、零副作用，示范见 `modules/plan/views/today-summary.ts`），供 Web 界面与 AI 同伴共用；
- **多步外部编排归位 `runtime/<domain>/`**：`runtime/*` 按域分治且各子包独立适用 `MAX_RUNTIME_LINES = 8,000` 上限，彻底消除把宿主逻辑倒灌进 `modules/*` 的激励。

## 推翻条件

- 若某业务能力经核实无法用 `docs/PRD.md §5` 的四种模块构件 + `kernel/src/bus.ts` 通用原语表达，不得借「放进 `*-studio-host.ts`」绕过，必须停下按 `docs/PRD.md §11` 报告 owner 重新审视内核模型。
- 若 Wave B 期间 `kernel/` 非测试代码突破 11,500 行警戒线，立即暂停向 `kernel/` 迁移业务读函数并提前启动 v1.1 宿主迁出。

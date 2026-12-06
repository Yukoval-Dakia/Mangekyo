# ADR-0013：模块五构件修正（只读视图 View）与 `runtime/*` 按域分治装配

2026-12-03｜已采用（延伸并取代 [ADR-0012](superseded/0012-studio-host-boundary.md)，同步修订 `docs/PRD.md §5/§8/§9/§11`、`GLOSSARY.md`、`AGENTS.md`、`docs/ARCHITECTURE.md` 与 `scripts/check-structure.mjs`）。

## 背景

`docs/PRD.md §5` 最初将领域模块收敛为四种可写构件（事实类型、命令、推导器与槽位、块），并将整个 `runtime/` 压在单一 8,000 行上限内。在 16.8 万行真实生产演进中，这一约束在写路径与派生计算上极其成功，但在两处反复产生结构性张力：

1. **跨模块只读拼装缺少合法名分**：大量供 Web 界面与 AI 同伴共用的只读聚合数据（如「今天」总览、带掌握度脉搏的活教材页、学情与校准视图）既非用户可改的事实、也非写命令、又过于轻量实时而不宜全量持久化为槽位。缺乏正式「只读视图（View）」构件迫使代码以 `*-read.ts`、`*-view.ts` 与 `studio-*-reads.ts` 形式渗入模块与内核。
2. **多步外部副作用编排被单一 `runtime/` 8k 红线倒逼回模块**：同伴多轮流式对话、互动课堂推进、拍卷异步入库等跨命令与外部模型/SSE 编排本应位于 `runtime/`，但单一 8k 封顶导致 50 个 `*-host.ts`（约 1.8 万行）倒灌回 `modules/*`。

## 决定

1. **模块正式升级为五构件（四写算画 + 一只读投影）**：
   - 保留 `事实类型 / 命令 / 推导器（含槽位）/ 块`；
   - 正式纳入第 5 种轻构件 **`只读视图（View）`**：纯函数/声明式只读投影，仅消费本模块与其它模块公开的 `./facts/*`、`./slots/*`、`./views/*` 契约，不建表、无副作用、拿不到数据库连接/HTTP/模型 SDK/环境变量，一处定义、界面与 AI 同伴共用。
2. **`runtime/*` 实行按域分治的薄宿主装配层**：
   - 将多步外部副作用编排（HTTP/SSE、跨命令事务、LLM 流式循环、外部服务适配）合法承接在 `runtime/<package>/` 下按域分治的薄装配包中；
   - `scripts/check-structure.mjs`（Anti-Goodhart Gate v2）对全部 `runtime/*` 子包实行**合并总行数 Shrink-Only 棘轮封顶**（基线与长期目标见 `scripts/ratchet-baselines.json` 与 [ARCHITECTURE.md §6](../ARCHITECTURE.md#6-工程门禁anti-goodhart-gate-v2与停止信号)），同时防止拆子包绕过与向 `modules/*` 倒灌。
3. **跨模块导入白名单同步扩展为 `./facts/*`、`./slots/*`、`./views/*`**，继续严格禁止跨模块引用内部实现与任何运行时全局访问。

## 后果

- **正面**：给只读读模型与多步编排分别提供清晰合法的归宿，消除开发者与 Agent 钻空子写 `*-studio-host.ts` 的动机；`modules/*` 得以逐步回归 100% 纯领域、零数据库依赖的理想态。
- **纪律**：严禁借 `views/` 隐藏写副作用或数据库查询；严禁在 `runtime/*` 中沉淀独立领域真相或第二套调度大脑。

# Wave G6 验证记录

## 黄金回归

`pnpm test:golden` 运行 15 项前哨场景、10 项工具场景和可在 PGlite 验证的 PRD §9 反证。`pnpm test` 自动发现同一套测试。真实 PostgreSQL 反证随 `pnpm test:pg` 运行。

[前哨场景](../../executors/teaching/test/golden/scout.ts)驱动 Living Mine 雷达、工作分诊、首轮 JIT、自治回执、撤回率筛选和 Lift 判定。[工具场景](../../executors/teaching/test/golden/tools.ts)使用真实总线与 Agent 循环，按返回的 `next` 执行一次恢复。7 种错误均获得可用结果或安全读取。混合批次、句柄回读和同引用写入各有独立断言。

[固定 token 基线](../../executors/teaching/test/golden/token-baseline.ts)逐场景检查序列化快照、JIT 和工具响应的估算值。前哨硬上限为 1,200，JIT 硬上限为 800。基线使用首版门禁的固定夹具和本地估算器。实际供应商 token 与换模型后的决策质量需要另行测量。

## PRD §9 反证

| §9 | 实际观察 | 入口 |
| --- | --- | --- |
| 1 | 更正已提交，旧候选要求重新 gather，槽位没有旧值生效 | [核对旧候选](../../kernel/src/prd-counterexamples.test.ts) |
| 2 | 两种先后都观察到 PostgreSQL 学习者锁阻塞。更正后只能读到重新计算的结果 | [并发反证](../../kernel/src/prd-counterexamples.pg.test.ts) |
| 3 | 范围新增后，密封候选仍以原水位生效并标为 `behind` | [范围传播](../../kernel/src/derivations/candidate-propagation.pg.test.ts) |
| 4 | gather 的第二次读取进入清单。更正该材料后候选无法生效 | [核对末次读取](../../kernel/src/prd-counterexamples.test.ts) |
| 5 | 账本保留稳定效果 ID 和 `unknown`，重放不再次发送。定价账本保留未结算额度 | [效果反证](../../kernel/src/prd-counterexamples.test.ts)、[PG 定价账本](../../kernel/src/work/work.pg.test.ts) |
| 6 | 重发交卷复用同一回执，两个真实提交分别保留相同答案 | [Workbook 提交反证](../../kernel/src/prd-counterexamples.test.ts) |
| 7 | 掌握度失败留下阻塞状态，判分仍能读取 | [候选失败隔离](../../kernel/src/prd-counterexamples.test.ts) |
| 8 | Capture 保留本人修订，重抽差异在提议中可见 | [重抽反证](../../kernel/src/prd-counterexamples.test.ts) |
| 9 | 声明目录标明槽位无可用方法，已生效结果仍能读取 | [方法停用反证](../../kernel/src/prd-counterexamples.test.ts) |
| 10 | Studio 无模型配置且 Temporal 不可用时，「今天」仍打开已保存练习，确定性判分可回读 | [Studio HTTP 反证](../../runtime/studio/test/offline-resilience.pg.test.ts) |

## 自进化审计范围

撤回筛选按 14 天窗口和唯一撤回凭据计算。15% 恰好不触发，超过 15% 时一次返回一条 `when_not` 候选。已在窗口内复盘的 Skill 不重复入选。Lift 验证通过独立变式和迁移场景，拒绝把受助或同题重做作为正向证据。确定性 Python 与 TypeScript Lift 的同输入对账仍由[现有测试](../../modules/learner/intervention-lift.test.ts)覆盖。

生产验收还需观察前哨分诊到工作派发的完整路径、复盘候选的消费与留存，以及真实付费效果的供应商查询能力。ContextBundle 与预备库存引用率的实际跟踪和修剪也需要单独举证。

## 本机门禁结果

Node 26.10.0、pnpm 10.33.0、PGlite 0.5.16、本机 PostgreSQL 18.7。

- `pnpm test:golden` 通过。独立调用汇总为黄金场景 25/25、分诊 15/15、自愈 7/7。固定 JIT 夹具估算为 780 token。
- `pnpm test` 通过 428 项。`pnpm test:pg` 通过 104 项。PG 使用 `127.0.0.1:55432`，测试在各自临时 schema 内运行。
- `pnpm check:structure`、`pnpm check:test-budget`、`pnpm typecheck`、`pnpm test:boundary`、Web build 和 `git diff --check` 通过。测试占比 9.83%，新增测试入口共 125 行。`runtime/` 为 8,000 行，`surfaces/web/src` 为 47,169 行。模块中 `Db` 与 `db:` 的扫描结果为零。

首次 HTTP 反证在空数据库里期待「今天」出现练习，实际得到空列表。复验通过 Workbook 正常保存入口建立练习，再观察「今天」与判分读回。空库结果保留为该次试验的观察。

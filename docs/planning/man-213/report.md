# MAN-213 · 第 3 题 D→B 后，明日旧项被哪一项替换

基线 `87e93becb25f35afbd9ed9d980c1a20e72f57667`（origin/main）。取证，不是修复。有一个独立 worktree 和一套新建的隔离 PG18；两入口各用一份独立 schema。结论：**“明日旧项被替换”的前提不成立**。第 3 题证据确实产生了一个真实项，但它只进今日候选、进不了任何明日入口；同伴入口也没有更正写路径。

## 冻结输入（前后相同）

| 输入 | 值 | 证据 |
| --- | --- | --- |
| 时钟 | `2026-12-10T02:00:00Z`（注入 `openOrganizer(..., now)`） | [probe.log](evidence/probe.log) `now` |
| 时区 | `UTC`；今日 2026-12-10，明日 2026-12-11 | 同上；`tomorrowWarmup.day` |
| 预算 | 15 分钟，「先排 15 分钟」；当次总计 9 分钟 | 同上 `frozen` |
| 锁 | 无 | 同上 `frozen.rules=[]` |
| 用途 | 交入 `learning`；参考答案确认 `teaching` | `finish()` 与 confirm-drafts 201 |
| 数据集 | 新建 `mk-man213-pg`，随机本机端口 32770；`withLearnerDatabase` 每次独立 schema | `docker ps`、probe 日志 |

## 两入口（各自独立学习者副本）

| 入口 | 更正前 | 更正后 | 旧 D 可查 | 掌握度 | 明日入口 |
| --- | --- | --- | --- | --- | --- |
| 题卡 HTTP `POST /api/materials/:id/correction` | D，incorrect | 200；B，`learnerCorrected=true`，correct；同 requestId 重放 200；旧 rev 写 C 得 409 | 是，rev 2 的 `completeVisionIntake`，作者 learner，tick 2 | 仍 `unknown`，`independentCount=0`；纸卷摘要 1 对 0 错，basis rev 3 | 空 |
| 同伴对话 `POST /api/sessions`（真实回合，mock 提供商） | D，incorrect | **仍是 D，incorrect**；回合文本声称“已改成 B”，但只有 `activity.submitTurn`，无 `correctIntakeText` | 是 | 不变 | 空 |
| 今日「接下来备好了」 | `captured-review:<material>@2`，3 分钟，`open.kind=material`，原因“第 3 题核验判错。” | 该候选消失，换成“梳理刚交入的《man213-dom》” | 是 | 否 | — |

同伴侧工具事实：该回合提供给模型的工具只有 `python`、`read_file`、`write_file`、`mount_artifact`、`open_tool_result`；模型用 `find_tools` 查“更正题卡里第 3 题的学生答案”，返回 `items=[]`。同一回合之后仍说“已改成 B”。命令表只有 `captureIntake / completeVisionIntake / confirmIntakeQuestions / submitTurn`。

## 明日两项：一个真实项，一个对照项

| 项 | ID | 来源 | 能打开吗 | 受第 3 题影响 | 归因字段 |
| --- | --- | --- | --- | --- | --- |
| 旧项（计划器选入明日） | `captured-review:558D6DEC11309054DE38A438CE@2`；`open {kind:'material',id:558D6DEC11309054DE38A438CE,rev:2}`；3 分钟 | `capturedPaperPlanning` 从 intake rev 2 的核验判错生成（[today-values.ts:198](../../../modules/activity/views/today-values.ts)） | **不能**。唯一明日入口只接受 `activity`/`pack` 且 ≤3 分钟（[tomorrow-warmup.ts:30](../../../modules/plan/views/tomorrow-warmup.ts)、`:59`） | 是：更正后核验为 correct，候选消失 | 自身 reason 可读；**替换原因不存在** |
| 对照项（与本题无关） | `2782873A51095D78768FD0D4E4@1`，`open {kind:'activity',id:2782873A51095D78768FD0D4E4,rev:1}`，3 分钟 | 由该卡另建的单题练习卷（control） | 是，`/today` 显示“明早 3 分钟开场” | 否：更正前后完全一样 | 无“因为…”字段 |

计划器层面已把旧项选进明日 `items`（用同一候选对象调用 `planToday`，返回 `[captured-review:…]`），但 `planTomorrowWarmup` 把它丢掉并返回 `empty`；把同一对象的 `open.kind` 改成 `activity` 就返回 `suggested`。所以缺的不是“候选”，是**能展示 material 类候选的明日界面**。

## 浏览器 DOM（真实 host + 真实 PG + 刷新）

host 以 `MANGEKYO_PROCESS=web` 起在隔离 schema 上，SPA 由 host 自己提供；Chrome 驱动真实页面。

| 页面 | 更正前 | 更正后 | 对照（单题卷） |
| --- | --- | --- | --- |
| `/materials/saved/F54EA1DFDD405B51911926B1C1` | “黑笔作答 D / 按识别原答 · 核验错误” | 保存后“黑笔作答 B / 本人已更正 · 核验正确”；刷新并展开后仍为 B | — |
| `/today`（同一学习者） | 有“回练《man213-dom》的 1 道核验错题 / 第 3 题核验判错。/ 打开原件”；**无**“明早 3 分钟开场” | 该回练消失；**仍无**“明早 3 分钟开场” | 出现“明早 3 分钟开场 / man213-dom（错题复盘）/ 约 3 分钟”；试卷 `49E2551F37886B9C3E1643E92B@1` |

DOM 文本与截图在 [evidence/dom](evidence/dom/)。没有“明天的安排”页面可驱动，也没有替换说明可读；这不是快照缺失，是界面缺失（[TodayTasks.tsx:397](../../../surfaces/web/src/today-v2/TodayTasks.tsx) 只有 3 分钟热身卡）。

## 负例

| 负例 | 结果 |
| --- | --- |
| 已锁任务不被覆盖 | 同一候选加明日 warmup 锁后返回 `locked`；更正前后都锁定，未被替换 |
| 缺独立证据不提升 | 更正后掌握度仍 `unknown`、`independentCount=0`，只更新纸卷摘要（1 对 0 错） |
| 用途撤销 | 第二份卷撤掉 teaching 后，其 `captured-review` 消失；明日热身不变 |
| 旧规划迟交 | 同 head 的 `PRD §9.1 rejects an old candidate after correction` 通过；迟到视觉完成 `wrote=[]` |
| 重新抽取 | 更正后 `retry-vision` 409；迟到旧抽取不覆盖 B |
| 冲突 | 旧 rev 写 C 409；同 requestId 重放 200 |

## 缺的那一跳（按顺序）

1. **没有明日安排投影。** 产品只有 `/api/today`（[routes.ts:283](../../../runtime/host/knowledge/routes.ts)）里的 `tomorrowWarmup`。真实请求 `GET /api/today/tomorrow` 返回 404。ADR-0019 也把明日只记成热身预览。
2. **唯一明日入口拒绝本题证据的形态。** 旧项 `open.kind=material`，`warmupOpen` 只认 `activity|pack`；即使计划器已选中它，展示层也丢弃。
3. **没有替换归因字段。** `TomorrowWarmup` 只有 `state/activityId/title/minutes/open`；PRD 承诺的“旁边注明因为你更正了第 3 题”（[PRD.md:48](../../../docs/PRD.md)）没有任何承载字段。
4. **同伴没有更正写路径。** 同伴工具目录没有更正题卡的工具；模型说“改好了”不产生修订或回执。

## 结论与不可解锁原因

- 结论：**前提不成立**。真实旧项存在且确受第 3 题影响，但它只能进今日候选；明日入口（热身）结构上无法容纳它。不能拿“单题卷热身”充当替代项，那就只是证明热身存在。
- MAN-214 **不可解锁**。首个断点：明日没有消费这条证据的界面/投影，因此没有“被替换的明日旧项”可复验。第二个断点是同伴入口没有更正工具，两入口的验收无法同时满足。
- 需要 owner 决策（停止条件命中）：“哪一张明日界面代表 PRD 承诺”。可选项：
  - A. 把明日热身扩成能承载 material/review 的“明日安排”（同一投影，加归因字段）。
  - B. 新增独立“明日安排”槽位（新投影，按五构件评估；改动面最大）。
  - C. 收窄 PRD 到“明早 3 分钟开场”，另立一票处理今日替换归因。
- 同伴入口另需决定：是否允许模型代学习者提交更正（复用现有 `activity.correctIntakeText`，actor 与审核口径需 owner 定），不是新增第二写路径。

## 失败续点与下一动作启动条件

- 续点 1：隔离数据丢失时，重跑 [probe 补丁](evidence/man213-probe.patch)；它自建 schema，只清 `test_pool_*`。
- 续点 2：host 起不来时，先确认 `MANGEKYO_PROCESS=web`、`MANGEKYO_DATABASE_URL`、schema 三者；DOM 脚本见 [evidence/dom.mjs](evidence/dom.mjs)，seeder 在补丁内。
- 续点 3：若 main 越过 `87e93bec`，先重跑 `organizer.ts:454`、`tomorrow-warmup.ts:30/59`、`today-values.ts:198` 三处和本次 probe。
- 启动条件：owner 选定 A/B/C；且能给出一个“确受第 3 题影响、明日可打开”的旧项与一项可替代项；同伴入口的 actor 口径同时确定。只有那时才开 MAN-214 的最小切片。

## 复验

```sh
pnpm install --frozen-lockfile && pnpm build:kernel
git apply docs/planning/man-213/evidence/man213-probe.patch
db=$(docker run --rm -d --tmpfs /var/lib/postgresql -p 127.0.0.1::5432 \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=poteto pgvector/pgvector:0.8.2-pg18-trixie)
until docker exec "$db" pg_isready -U postgres -d poteto >/dev/null 2>&1; do sleep 1; done
port=$(docker port "$db" 5432/tcp | cut -d: -f2)
MANGEKYO_TEST_DATABASE_URL="postgresql://postgres@127.0.0.1:$port/poteto" \
  pnpm exec vitest run --config vitest.pg.config.ts runtime/host/companion/test/man213-tomorrow-old-item.pg.test.ts
docker stop "$db"
```

同 head 门禁：`check:contracts` 25 项通过；`build:kernel && typecheck` 通过；`check:structure` 通过（hostDeep 1/0/4，未上调）；`check:baseline-direction` 0 变更；`check:test-budget` 无违规；`test:boundary` 通过。另跑 `intake-question-cards.pg.test.ts`、`kernel/src/prd-counterexamples.pg.test.ts`、`prd-counterexamples.test.ts`、`tomorrow-warmup.test.ts` 全绿（7 + 10 例）。

# MAN-637 · 长期档案基准

本目录记录 [ADR-0051 §6](../../../docs/adr/0051-unified-compute-storage-platform.md) 的 P0 对照。复现本次耗时和往返数据请使用提交 `34d072a27f5ade31f41c4eecf2f6981312be624e`，该轮生产代码基于 `63604993ef43247de36c4e6b56405c97fc41a7e0`。在既有内核 schema 上执行，不创建任何目标投影，不接入服务启动、CI 或生产请求。

[本次三档结果与执行计划摘要](baseline.md) 是短样本。P6 的判定需要在同一台机器跑标准轮次，在同权限、同水位下复测并完成真实档案验收。

## 复跑

从仓库根目录运行。使用本地 SSD、独占的 PG18 实例和已安装的工作区依赖。此次机器为 Apple M4，10 核、16 GiB，Node 26.10.0，pnpm 10.33.0，Docker 中运行 PG 18.4，JIT 关闭，shared_buffers 为 256 MiB。固定 4 个连接，东京时区，应用时钟 2026-12-17T03:00:00Z，种子 MAN-637-v1。仅替换应用 Date，数据库、计时器、CPU 和耗时使用实时时钟。下方为宿主机命令。复现本轮延迟时将同版本 Node、Python 3 和工作区放在 Linux arm64 容器中，使用 `--network container:$lab` 与 PG 共享回环地址，端口固定为 5432。容器可见 10 核、约 2.42 GiB 内存。跨虚拟机转发端口会改变逐条查询的成本。

```sh
set -eu
pnpm build:kernel
lab=$(docker run -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=p0 -e POSTGRES_DB=p0_synthetic \
  pgvector/pgvector:0.8.2-pg18-trixie -c jit=off -c shared_buffers=256MB)
trap 'docker rm -fv "$lab" >/dev/null' EXIT
until docker exec "$lab" pg_isready -h 127.0.0.1 -U postgres -d p0_synthetic >/dev/null; do sleep 1; done
export TZ=Asia/Tokyo
export P0_DATABASE_URL="postgresql://postgres:p0@$(docker port "$lab" 5432)/p0_synthetic"
pnpm --silent bench:platform --reference > /tmp/p0-reference.jsonl
P0_SAMPLES=3 pnpm --silent bench:platform > /tmp/p0-short.jsonl
P0_SIZES=9108,9401 P0_PATHS=iqdb/questions,memorize/deck,memorize/today pnpm --silent bench:platform
# 标准轮次耗时较长，三组分别在隔离环境运行
P0_LOAD=idle pnpm --silent bench:platform --standard > /tmp/p0-idle.jsonl
P0_LOAD=background pnpm --silent bench:platform --standard > /tmp/p0-background.jsonl
P0_LOAD=race pnpm --silent bench:platform --standard > /tmp/p0-race.jsonl
```

- 合成模式只接受回环地址上的 `p0_synthetic`，每档创建随机 schema，结束时销毁。批量装载只在空夹具中成对写入事实头与修订，沿用学习者写锁与时钟。教材、考期、实测变更和对账走现有命令。首次建库、装载和 ANALYZE 计入 setupMs。
- 每档前台串行。idle 无脚本后台流量。background 每秒尝试一笔独立工作区页面保存。race 每秒交替授权和撤权另一道题，再重算教学上下文。都最多一个在途任务，忙则跳过并计数，末尾排空，失败或未执行使进程失败。写请求的修订、命令、回执随轮次增长。
- 普通模式每路径首次调用一次，预热一次，默认采样 5 次，可用 P0_SAMPLES 和 P0_PATHS 做短测。标准模式每路径首调一次，3 轮各预热 20 次后采样 200 次，禁用路径筛选。首次调用复用建库后的连接与缓存，不表示系统冷启动。每条路径最后另跑诊断，不计入分位数。教学授权交替开关，诊断先对齐到仅保存，再分别测授权（grant）和撤权（diagnostic），结束时保持仅保存。
- 档案含 40 个概念、667 题与 667 条目标边、30 个教材页、8 题卷、40 词词书、一个本地外源选择、一条考试规则。一条错因来自历史卷，其余指针各指向一次交互，约三分之二共享热门概念。默认 1,459 个指针，其中 652 个允许教学。9,401 档用 1,504 个指针，其余参数与默认一致。9,108 和 9,401 都只重现已知规模与部分分布。
- 三档均由命令暂缓一个概念，撤回一题教学许可，保存一份共 20 版的工作区页。在 12 月 10 日展示另一份单题卷并提交，12 月 17 日再次提交后订正旧作答。用内核生效接口发布 64 个仅限夹具的推导，各依赖同一题和一个不同交互，保留完整 manifest。题位数取原卷题目总数。依赖数和最大扇出按生效推导的直接事实输入去重。修订和暂缓比例分别是多版本对象、有效暂缓标记占活跃事实的比例。
- 有效事件按本人 storage 口径统计可见原卷作答和订正，以及剔除暂缓来源和概念后的有效交互归因。原卷按修订总数给出读取上界，要求无截断。交互使用领域解析器。仅计夹具内这两类事件，不外推为其他来源的全档认知样本数。
- 前 1 万的剩余空间由仅保存的跳过作答补足。之后每 100 条加 1 次跳过、1 个旧工作区页和 98 个离线验算表格工件。工件不接入证据，固定业务集合以测无关数据增长。P0_TAIL=checks 把增量全部换成跳过作答，pages 取 1% 跳过和 99% 页面，notes 将混合组工件替换为旧笔记。大列表和普通页分别解读，不跨分布比较提速。
- 宿主入口包括今天、记忆总览、卷前提示、教学授权、教材货架、一跳双向概念邻域、外源本地设置与核验状态、背诵、上下文预览、纸卡及其对账。另测完整题库、指定词书、今日复习、带锚点的教学上下文和 40 条工作区目录。读请求以学习者本人为主体，使用各入口既有用途。隔离提供方配置，禁用 fetch，不跑模型、远端同步与导出。测量含宿主装配、连接排队、快照和 JSON 序列化，不含 HTTP 传输及路由中间件。

### 生产装配与隔离

[宿主装配](assembly.mjs) 对照 [server.ts](../../../runtime/host/server.ts)。教材页读完按空架状态调用维护货架。记忆总览使用园艺健康度和照护暂停状态。今天读取照护与实际隔离配置，题库使用原卷保存和 Python 宿主。前台写入和并发命令共用传播、教研变化、教研唤醒、学习变化、嵌入与模型竞争调度钩子。离线设置无模型、嵌入地址或题库 WASM，未启动消费者。基础库存装载与实测传播分开。

通过连接器授权、选源和采集命令创建一份 capture.source。只替换连接器的远端答复，保留选源复验、两次快照和学习者锁。合成模式先验证获准读取，再验证不可核实时拒绝，随后恢复模拟授权以测量完整路径。副本模式固定不可核实，不模拟真实材料获准。拒绝探针失败会阻断基准，不把预期拒绝当作成功交付。

## 计量说明

JSONL 首行为配置，每档输出初始库存与逐路径记录。series 每个数组依次为本轮 P50、P95、P99，取最近秩。worstP95 取最大轮次。错误请求保留耗时，failures、errorRate 和 timeouts 覆盖首调、预热、样本及诊断。连接和单 SQL 超时 120 秒，整次调用超过 120 秒也记超时，等调用返回再继续。发生错误和超时均退出非零。

- sql 为前台 pg 客户端 query 调用，control 为事务和 SET 等控制语句，pg 为其余调用。现有内核在连接上串行执行，每次数据调用按一次应用往返计。repeated 统计请求内相同 SQL 模板首条之后的调用，参数不参与。pgMs 含传输、数据库、解码，checkoutMs 含建连。lockAcquireMs 是学习者 FOR UPDATE 的往返上界，lockHeldMs 从拿到返回到提交或回滚返回。两项均非 PG 内部纯等待时间。
- returned 是返回行累计。诊断的 visited 是各事务 pg_stat_xact_user_tables 中当前 schema 的顺序读取与索引取回元组增量，含重复访问，索引独占扫描另看计划。payloadBytes 只累计返回行中 data 和 value 的 JSON UTF-8 字节，responseBytes 为整份响应。诊断探针 SQL 不计入业务往返。commands 按 PostgreSQL 返回的语句类型汇总次数和耗时，包括写入。
- cpuMs 为应用进程 CPU，pythonMs 为常驻推导子进程累计 CPU 差值，进程退出时不可用。并发时计入同进程后台工作。walBytes 按整轮实例 WAL 插入位置差统计，含并发和维护。index_bytes 仅含 facts 与 fact_revs。
- 合成诊断按模板总耗时取前三条非学习者锁 SELECT 或 WITH，首组参数只驻留内存，在只读快照执行 EXPLAIN (ANALYZE, BUFFERS)。修改型 CTE 被只读事务拒绝时只报耗时和次数。输出调用数、总耗时、根节点共享块命中和读取，以及逐节点算子、实际行、循环、过滤行。禁止输出 SQL、计划谓词、参数、正文、对象标识或指纹。计划重放不复原写事务中间态。

## 离线语义对照

`--reference` 仅在独立合成库运行。预期图由 513 个概念和两个共享题源的笛卡尔积独立生成。对同一快照、接收方、teaching、asOf 和显式暂缓集合，按边身份排序逐一比对题目、题版、概念、边及边版，另比对可见节点全集。图关系是无序集合，排序只为精确比较，重复项也失败。单来源撤权及重授后旧代见证必须消失。

历史场景通过展示许可、显示回执、交卷、订正和 256 次较新交卷构造。参考身份来自原命令及回执。读取上界取同快照全体事实数，要求未截断。按原作答在前、订正在后，逐项比较提交与修订、原卷与卷版、题位、概念、事件种类、结论、暴露、时刻和有序依据。教学用途须为空。固定 256 窗口只报告漏项，不用作正确性标准。全部字段精确比较，数值容差为零。漏项、多项、变序、重复、错误拒绝或越权均失败。

输出为一行可直接差分的 JSON，独立于机器和计时。仅合成场景输出身份。graph 保留每一阶段的节点顺序、版本、全部题目见证与可打开的题目，拒绝清单只供离线核对，不进入可见结果。history 记录原始证据与订正的身份、次序、依据、时间和可打开的证据。support 和 counterEvidence 分别索引答对和答错的事件，保留帮助等级，受助订正不升格为独立答对。后续阶段在同种子、同主体、同用途与时点下复跑，使用 `cmp /tmp/p0-reference.jsonl /tmp/candidate.jsonl` 比较。不能将快照中拒绝项的身份返回给接收方。

故障用事务内抛错模拟提交前中断，用新命令处理器重投同号请求模拟提交后回执丢失。断言回滚不增 tick、后台提交不改变已有快照、重放只推进一次。这里只验证现有账本和命令的恢复边界。P1 另验变化捕获与 worker 中断，P3 另验对外发送和永久擦除。

## 获准的重度档案

只对获准、隔离且无人连接的本地恢复库设置 P0_REAL=D212 或 D219、P0_APPROVED_COPY=yes、P0_SCHEMA、P0_DATABASE_URL 和 P0_ANCHORS。恢复库名固定为 p0_copy。P0_ANCHORS 通过本地环境传入包含 concept、paper、deck 三个有效事实 ID 的 JSON，禁止写入报告或提交。使用相同的单人宿主身份，运行 `pnpm --silent bench:platform`。合成恢复演练可用 P0_REAL=synthetic-copy，结果不记入真实档案组。

[副本管理](copy.mjs) 通过本机 postgres 库创建随机数据库，以 p0_copy 为模板。角色需能连接 postgres、克隆自己的模板和创建数据库。所有业务读取仅在一次性克隆中执行。关闭连接池后删除该克隆，模板保留。普通快照仍只读，外源锁定快照允许 SELECT FOR UPDATE。禁用后台负载、写入口、建表、装载和计划重放。读前读后精确比对事实与修订计数、最大变更和修订 tick、命令数及最大 tick、学习者时钟总和、耐久事件最大 seq。失配直接失败。读取失败或受限时单列。

本次没有获准的 D212、D219 副本，真实档案复跑**未验收**。下列均为既有观测，采样环境不同，不参与本次分位数和验收。

| 来源 | 观测 |
|---|---|
| 架构提案与 [MAN-625](https://linear.app/yukoval-studios/issue/MAN-625) 的 D212 | 9,108 活跃事实，1,459 个错因指针，652 个允许教学。今天 44.6 s，记忆 24.4 s，8 题空交前提示 34,174 ms，教材 4.75 s，背诵 9.1 s，对账 21.6 s，授权 11.9–22.8 s |
| [MAN-635](https://linear.app/yukoval-studios/issue/MAN-635) 与 [MAN-636](https://linear.app/yukoval-studios/issue/MAN-636) 的 R72 D219 | 9,401 活跃事实，1,504 个错因指针。667 题列表 2,745 / 2,755 / 2,666 ms，忙时 4,268 ms。指定词书 110 / 107 / 111 ms，默认 4,188 / 4,151 / 4,156 ms，今日复习 8,365 / 8,218 / 8,226 ms，忙时 10.2–12.2 s |
| R73 D226 主控观测 | learner-context 2–3 s，workspace/access 2.46 s |

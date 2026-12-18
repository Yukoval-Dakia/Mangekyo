# P0 复测 · 2026-12-18

按[基准协议](README.md)运行 mixed 三档，串行前台，idle 模式，每条路径先首调一次、预热一次、测量三次，再独立诊断。短样本 P95 取三次最高值。Node 26.10.0 和 PG 18.4 在同一 Linux arm64 虚拟机内通过回环 TCP 通信。时间单位为 ms，大小单位为字节。

本轮替换了旧装配的全部路径数据。宿主采用离线配置，含维护货架、园艺健康度、照护暂停和命令传播。外源走本地选择与两次快照，远端答复由夹具控制。部分时间内同机另有验证任务。此前通过宿主机转发端口采样时负载波动很大，已剔除该轮所有样本。不可跨环境据此声称提速。P6 仍须在固定机器按标准轮次验收。

## 主要观测

- 20 万档的教材货架往返 48 次，首要查询的执行计划含 200,022 行顺序扫描。诊断累计访问 733,763 个元组。仅限制 SQL 次数无法控制这个成本。
- 20 万档记忆总览往返 2,455 次，其中耗时最高的查询模板执行 1,624 次。今天往返 10,479 次，耗时最高的模板执行 10,322 次。两条路径都需要收窄候选范围并按批打开见证。

## 夹具库存

三档均含 1,459 个错因指针，其中 652 个允许教学。各有 9 个原卷题位、667 条目标边、1 个暂缓标记、1 份外源、1 条迟到订正。多版本对象 4 个，最高 20 版，3 个对象的访问代次已改变。64 个有效推导共 128 条直接事实依赖，最大扇出 64。按本文统计范围可见 1,447 个事件，其中 2 个为原卷作答与订正。

| 活跃事实 | 修订数 | 仅保存 | 暂缓占比 | 多版本占比 | learner时钟 | 索引字节 |
|---|---|---|---|---|---|---|
| 10000 | 10022 | 7627 | 0.0100% | 0.0400% | 66 | 10149888 |
| 50000 | 50022 | 47627 | 0.0020% | 0.0080% | 66 | 49987584 |
| 200000 | 200022 | 197627 | 0.0005% | 0.0020% | 66 | 198705152 |

## 语义与后台负载

- 完整参考快照在两次独立 PG18 建库后逐字节一致。每阶段输出 513 个概念，初始有 1,026 个可见关联。暂缓、撤权及重授后分别有 513 条可见、513 条拒绝。旧作答及订正共 2 条，固定窗口仅得 0 条，教学用途拒绝 2 条。事务回滚、后台提交时快照隔离及同号重投通过。
- 合成档案的外源探针每档执行两次连接器复核，分别验证授权可读与未核实拒绝。另用含外源的 1 万档恢复库演练一次性克隆，核验不可用时拒绝读取。卷前、目录、指定词书及工作区均完成，账本前后相同，已删除临时克隆。未使用真实个人档案。
- background 在 9,108 条合成档案上测 learner-context、workspace/access 和 setTeaching，各采两次。后台完成 4 次，忙时跳过 0 次，前后台均无失败。
- race 在 9,108 条合成档案上测 learner-context、workspace/access 和 setTeaching，各采两次。后台完成 5 次，忙时跳过 1 次，前后台均无失败。

## 三档明细

热态各指标取各自 P95。访问行和正文字节取独立诊断，教学授权主表的诊断列为撤权方向，双向分列见文末。WAL 为热态整轮总量。卷前提示结果为空，仍经过规则加载。题库返回 667 题，货架 30 页，工作区目录 40 条。

### 10,000 个活跃事实

装载 3357 ms，初始修订 10022，仅保存 7627，暂缓 1，边 667，时钟 66，索引 10149888 字节。失败 0 次，超时 0 次。

| 路径 | 首调 | P50 | P95 | SQL | 控制 | PG | 重复 | 访问行 | 返回行 | 正文字节 | 响应字节 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| today | 2724 | 2486.13 | 2569.85 | 8567 | 2 | 8565 | 8528 | 394535 | 27225 | 4233967 | 5624 |
| memory/overview | 615 | 911.7 | 958.67 | 2443 | 2 | 2441 | 2408 | 379230 | 18085 | 3046208 | 33738 |
| pre-submit-pitfalls | 648 | 241.7 | 453.21 | 656 | 2 | 654 | 648 | 32874 | 2754 | 567356 | 2 |
| textbooks?shelf=1 | 44 | 41.43 | 54.83 | 52 | 4 | 48 | 40 | 72472 | 4364 | 541959 | 7581 |
| neighborhood | 32 | 26.63 | 26.88 | 90 | 2 | 88 | 84 | 10850 | 754 | 269633 | 23733 |
| external | 4 | 1.88 | 2.53 | 9 | 2 | 7 | 2 | 11 | 6 | 2098 | 2058 |
| memorize/session | 350 | 296.38 | 406.03 | 1000 | 2 | 998 | 986 | 75096 | 4901 | 880125 | 3456 |
| context-preview | 172 | 187.27 | 191.42 | 657 | 2 | 655 | 649 | 64509 | 4865 | 963273 | 92653 |
| pocket-cheatsheet | 2153 | 2080.95 | 2230.66 | 7485 | 2 | 7483 | 7453 | 363359 | 27021 | 3994349 | 557 |
| iqdb/questions | 554 | 543.45 | 567.39 | 2343 | 2 | 2341 | 2333 | 57008 | 7284 | 972064 | 201709 |
| memorize/deck | 92 | 79.88 | 93.05 | 341 | 2 | 339 | 334 | 11361 | 669 | 131297 | 1502 |
| memorize/today | 470 | 449.64 | 457.83 | 1696 | 2 | 1694 | 1673 | 191215 | 14101 | 2480632 | 3456 |
| learner-context | 167 | 174.84 | 177.79 | 658 | 2 | 656 | 650 | 64442 | 4866 | 963377 | 93230 |
| workspace/access | 79 | 53.29 | 54.74 | 116 | 2 | 114 | 98 | 62871 | 4449 | 647078 | 14550 |
| setTeaching | 213 | 158.14 | 166.6 | 34 | 2 | 32 | 20 | 565 | 16 | 945 | 117 |
| reconcile | 4268 | 4135.48 | 4149.38 | 14989 | 4 | 14985 | 14947 | 728793 | 54069 | 7990758 | 169 |

| 路径 | PG耗时 | 连接排队 | 取锁上界 | 持锁 | 应用CPU | PythonCPU | WAL |
|---|---|---|---|---|---|---|---|
| today | 2145.9 | 0.04 | 0 | 0 | 801.06 | 0 | 0 |
| memory/overview | 792.08 | 0.04 | 0 | 0 | 396.96 | 10 | 0 |
| pre-submit-pitfalls | 418.34 | 0.04 | 0 | 0 | 89.67 | 0 | 0 |
| textbooks?shelf=1 | 47.17 | 0.16 | 0 | 0 | 28.12 | 0 | 0 |
| neighborhood | 24.08 | 0.02 | 0 | 0 | 13.25 | 0 | 0 |
| external | 1.49 | 0.01 | 0 | 0 | 0.89 | 0 | 0 |
| memorize/session | 376.94 | 0.08 | 0 | 0 | 195.37 | 0 | 0 |
| context-preview | 178.46 | 0.03 | 0 | 0 | 41.17 | 0 | 0 |
| pocket-cheatsheet | 2024.77 | 0.07 | 0 | 0 | 562.76 | 0 | 0 |
| iqdb/questions | 520.54 | 0.03 | 0 | 0 | 158.27 | 0 | 0 |
| memorize/deck | 90.46 | 0.03 | 0 | 0 | 12.36 | 0 | 0 |
| memorize/today | 422.56 | 0.02 | 0 | 0 | 139.34 | 0 | 0 |
| learner-context | 166.22 | 0.04 | 0 | 0 | 33.77 | 0 | 0 |
| workspace/access | 45.46 | 0.09 | 0 | 0 | 21.64 | 0 | 0 |
| setTeaching | 165.76 | 0.02 | 0.07 | 166.4 | 1.92 | 0 | 36280 |
| reconcile | 3784.94 | 0.05 | 0.15 | 2206.82 | 1028.63 | 10 | 8664 |

各路径按总耗时排名第一的 SELECT 或 WITH。耗时为诊断中该模板全部调用之和。共享块与算子来自对其中一条的只读重放。扫描行取扫描节点中最大的（实际行加过滤行）乘循环数，避免把同一执行树的层级重复相加。

| 路径 | 调用次数 | 总耗时 | 共享命中 | 共享读取 | 最大扫描行 | 算子 |
|---|---|---|---|---|---|---|
| today | 8422 | 1890.51 | 9 | 0 | 1 | Index Scan、Index Only Scan |
| memory/overview | 1624 | 481.41 | 9 | 0 | 1 | Index Scan、Index Only Scan |
| pre-submit-pitfalls | 647 | 175.95 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| textbooks?shelf=1 | 2 | 13.14 | 3594 | 0 | 10022 | Seq Scan、Function Scan、Index Only Scan |
| neighborhood | 69 | 13.5 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| external | 3 | 1.23 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memorize/session | 985 | 207.46 | 9 | 0 | 1 | Index Scan、Index Only Scan |
| context-preview | 646 | 140.41 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| pocket-cheatsheet | 7358 | 2080.46 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| iqdb/questions | 2333 | 539.51 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| memorize/deck | 335 | 71.5 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| memorize/today | 1638 | 350.16 | 9 | 0 | 1 | Index Scan、Index Only Scan |
| learner-context | 647 | 141.69 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| workspace/access | 78 | 21.09 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| setTeaching | 6 | 1.66 | 32 | 0 | 70 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| reconcile | 14719 | 3660.12 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |

### 50,000 个活跃事实

装载 8182 ms，初始修订 50022，仅保存 47627，暂缓 1，边 667，时钟 66，索引 49987584 字节。失败 0 次，超时 0 次。

| 路径 | 首调 | P50 | P95 | SQL | 控制 | PG | 重复 | 访问行 | 返回行 | 正文字节 | 响应字节 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| today | 4895 | 4655.96 | 4831.85 | 8969 | 2 | 8967 | 8930 | 745580 | 29625 | 4377967 | 5624 |
| memory/overview | 1590 | 1087.19 | 1145.24 | 2445 | 2 | 2443 | 2410 | 822444 | 20885 | 3161408 | 33738 |
| pre-submit-pitfalls | 225 | 253.15 | 291.95 | 656 | 2 | 654 | 648 | 98145 | 2754 | 567356 | 2 |
| textbooks?shelf=1 | 82 | 87.5 | 104.4 | 52 | 4 | 48 | 40 | 256340 | 5164 | 570759 | 7581 |
| neighborhood | 28 | 28.63 | 30.01 | 90 | 2 | 88 | 84 | 50846 | 754 | 269633 | 23733 |
| external | 4 | 1.6 | 1.74 | 9 | 2 | 7 | 2 | 9 | 6 | 2098 | 2058 |
| memorize/session | 286 | 330.7 | 605.32 | 1000 | 2 | 998 | 986 | 183974 | 4901 | 880125 | 3456 |
| context-preview | 217 | 254.69 | 274.08 | 657 | 2 | 655 | 649 | 185716 | 4865 | 963273 | 92653 |
| pocket-cheatsheet | 2530 | 2648.27 | 2886.48 | 7887 | 2 | 7885 | 7855 | 690275 | 29421 | 4138349 | 557 |
| iqdb/questions | 861 | 861.35 | 872.76 | 2343 | 2 | 2341 | 2333 | 210681 | 8084 | 1000864 | 201709 |
| memorize/deck | 108 | 79.96 | 127.52 | 341 | 2 | 339 | 334 | 1672 | 669 | 131297 | 1502 |
| memorize/today | 555 | 677.06 | 684.22 | 1696 | 2 | 1694 | 1673 | 573005 | 14901 | 2509432 | 3456 |
| learner-context | 244 | 215.39 | 233.06 | 658 | 2 | 656 | 650 | 181019 | 4866 | 963377 | 93230 |
| workspace/access | 158 | 92.31 | 93.94 | 125 | 2 | 123 | 107 | 250390 | 5258 | 671794 | 13934 |
| setTeaching | 859 | 787.78 | 800.49 | 34 | 2 | 32 | 20 | 565 | 16 | 945 | 117 |
| reconcile | 4236 | 4441.68 | 5592.93 | 15793 | 4 | 15789 | 15751 | 1387935 | 58869 | 8278758 | 169 |

| 路径 | PG耗时 | 连接排队 | 取锁上界 | 持锁 | 应用CPU | PythonCPU | WAL |
|---|---|---|---|---|---|---|---|
| today | 3819.83 | 0.09 | 0 | 0 | 1885.91 | 40 | 0 |
| memory/overview | 939.44 | 0.09 | 0 | 0 | 472.75 | 10 | 0 |
| pre-submit-pitfalls | 272.54 | 0.05 | 0 | 0 | 54.18 | 0 | 0 |
| textbooks?shelf=1 | 93.94 | 0.06 | 0 | 0 | 30.58 | 0 | 0 |
| neighborhood | 27.3 | 0.04 | 0 | 0 | 14.42 | 0 | 0 |
| external | 1.32 | 0.01 | 0 | 0 | 0.71 | 0 | 0 |
| memorize/session | 579.46 | 0.09 | 0 | 0 | 148.78 | 0 | 0 |
| context-preview | 252.86 | 0.09 | 0 | 0 | 126.86 | 0 | 0 |
| pocket-cheatsheet | 2626.09 | 0.03 | 0 | 0 | 678.43 | 10 | 24632 |
| iqdb/questions | 777.01 | 0.07 | 0 | 0 | 289.58 | 0 | 0 |
| memorize/deck | 124.88 | 0.03 | 0 | 0 | 78.46 | 0 | 0 |
| memorize/today | 634.04 | 0.06 | 0 | 0 | 161.39 | 0 | 0 |
| learner-context | 219.17 | 0.03 | 0 | 0 | 47.01 | 0 | 56 |
| workspace/access | 83.14 | 0.12 | 0 | 0 | 27.05 | 0 | 0 |
| setTeaching | 799.48 | 0.02 | 0.11 | 800.25 | 2.27 | 0 | 205440 |
| reconcile | 5066.18 | 0.07 | 0.17 | 2817.28 | 1316.32 | 10 | 104960 |

各路径按总耗时排名第一的 SELECT 或 WITH。耗时为诊断中该模板全部调用之和。共享块与算子来自对其中一条的只读重放。扫描行取扫描节点中最大的（实际行加过滤行）乘循环数，避免把同一执行树的层级重复相加。

| 路径 | 调用次数 | 总耗时 | 共享命中 | 共享读取 | 最大扫描行 | 算子 |
|---|---|---|---|---|---|---|
| today | 8822 | 3003.83 | 10 | 0 | 1 | Index Scan、Index Only Scan |
| memory/overview | 1624 | 494.42 | 10 | 0 | 1 | Index Scan、Index Only Scan |
| pre-submit-pitfalls | 647 | 188.78 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| textbooks?shelf=1 | 38 | 35.82 | 10 | 0 | 1 | Index Scan、Index Only Scan |
| neighborhood | 69 | 11.99 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| external | 3 | 0.74 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| memorize/session | 985 | 261.76 | 10 | 0 | 1 | Index Scan、Index Only Scan |
| context-preview | 646 | 201.04 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| pocket-cheatsheet | 7758 | 2776.87 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| iqdb/questions | 2333 | 579.23 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| memorize/deck | 335 | 75.48 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| memorize/today | 1638 | 472.57 | 10 | 0 | 1 | Index Scan、Index Only Scan |
| learner-context | 647 | 157.32 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| workspace/access | 87 | 23.37 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| setTeaching | 6 | 2.06 | 33 | 0 | 70 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| reconcile | 15519 | 4344.05 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |

### 200,000 个活跃事实

装载 15423 ms，初始修订 200022，仅保存 197627，暂缓 1，边 667，时钟 66，索引 198705152 字节。失败 0 次，超时 0 次。

| 路径 | 首调 | P50 | P95 | SQL | 控制 | PG | 重复 | 访问行 | 返回行 | 正文字节 | 响应字节 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| today | 4837 | 3529.11 | 3857.01 | 10481 | 2 | 10479 | 10442 | 1081373 | 38625 | 4917967 | 5624 |
| memory/overview | 900 | 859.28 | 1056.01 | 2457 | 2 | 2455 | 2422 | 1212736 | 31385 | 3593408 | 33738 |
| pre-submit-pitfalls | 179 | 222.15 | 308.48 | 656 | 2 | 654 | 648 | 4840 | 2754 | 567356 | 2 |
| textbooks?shelf=1 | 164 | 140.2 | 145.39 | 52 | 4 | 48 | 40 | 733763 | 8164 | 678759 | 7581 |
| neighborhood | 18 | 17.05 | 18.49 | 90 | 2 | 88 | 84 | 1491 | 754 | 269633 | 23733 |
| external | 3 | 1.41 | 1.45 | 9 | 2 | 7 | 2 | 9 | 6 | 2098 | 2058 |
| memorize/session | 281 | 307.37 | 338.23 | 1000 | 2 | 998 | 986 | 211427 | 4901 | 880125 | 3456 |
| context-preview | 179 | 181.31 | 191.02 | 657 | 2 | 655 | 649 | 10197 | 4865 | 963273 | 92653 |
| pocket-cheatsheet | 2663 | 2564.36 | 2642.07 | 9399 | 2 | 9397 | 9367 | 896682 | 38421 | 4678349 | 557 |
| iqdb/questions | 655 | 743.1 | 772.83 | 2343 | 2 | 2341 | 2333 | 415678 | 11084 | 1108864 | 201709 |
| memorize/deck | 96 | 92.16 | 94.09 | 341 | 2 | 339 | 334 | 1672 | 669 | 131297 | 1502 |
| memorize/today | 591 | 598.93 | 622.69 | 1696 | 2 | 1694 | 1673 | 810419 | 17901 | 2617432 | 3456 |
| learner-context | 186 | 179.47 | 182.5 | 658 | 2 | 656 | 650 | 10287 | 4866 | 963377 | 93230 |
| workspace/access | 351 | 232.79 | 267.56 | 125 | 2 | 123 | 107 | 696216 | 8258 | 779794 | 13934 |
| setTeaching | 3459 | 3241.77 | 4191.15 | 34 | 2 | 32 | 20 | 565 | 16 | 945 | 117 |
| reconcile | 5780 | 7133.15 | 7139.08 | 18817 | 4 | 18813 | 18775 | 1826772 | 76869 | 9358758 | 169 |

| 路径 | PG耗时 | 连接排队 | 取锁上界 | 持锁 | 应用CPU | PythonCPU | WAL |
|---|---|---|---|---|---|---|---|
| today | 3327.76 | 0.02 | 0 | 0 | 955.83 | 0 | 1935448 |
| memory/overview | 920.56 | 0.02 | 0 | 0 | 280.67 | 0 | 0 |
| pre-submit-pitfalls | 288.62 | 0.05 | 0 | 0 | 130.04 | 0 | 0 |
| textbooks?shelf=1 | 138.2 | 0.04 | 0 | 0 | 24.27 | 0 | 0 |
| neighborhood | 16.73 | 0.02 | 0 | 0 | 4.81 | 0 | 0 |
| external | 1.21 | 0.01 | 0 | 0 | 0.45 | 0 | 0 |
| memorize/session | 323.53 | 0.02 | 0 | 0 | 108.95 | 0 | 0 |
| context-preview | 180.61 | 0.02 | 0 | 0 | 34.41 | 0 | 0 |
| pocket-cheatsheet | 2447.3 | 0.02 | 0 | 0 | 647.81 | 0 | 0 |
| iqdb/questions | 716.87 | 0.03 | 0 | 0 | 153.19 | 0 | 0 |
| memorize/deck | 91.8 | 0.02 | 0 | 0 | 12.67 | 0 | 0 |
| memorize/today | 589.55 | 0.02 | 0 | 0 | 146.48 | 0 | 176 |
| learner-context | 172.31 | 0.02 | 0 | 0 | 35.83 | 0 | 0 |
| workspace/access | 251.69 | 0.12 | 0 | 0 | 46.66 | 0 | 0 |
| setTeaching | 4188.49 | 0.06 | 0.19 | 4190.79 | 5.25 | 0 | 116280 |
| reconcile | 6517.87 | 0.08 | 0.18 | 4277.3 | 1809.68 | 10 | 8696 |

各路径按总耗时排名第一的 SELECT 或 WITH。耗时为诊断中该模板全部调用之和。共享块与算子来自对其中一条的只读重放。扫描行取扫描节点中最大的（实际行加过滤行）乘循环数，避免把同一执行树的层级重复相加。

| 路径 | 调用次数 | 总耗时 | 共享命中 | 共享读取 | 最大扫描行 | 算子 |
|---|---|---|---|---|---|---|
| today | 10322 | 2530.2 | 10 | 0 | 1 | Index Scan、Index Only Scan |
| memory/overview | 1624 | 445.71 | 10 | 0 | 1 | Index Scan、Index Only Scan |
| pre-submit-pitfalls | 647 | 157.12 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| textbooks?shelf=1 | 2 | 66.34 | 19178 | 0 | 200022 | Seq Scan、Bitmap Heap Scan、Bitmap Index Scan、Function Scan、Index Only Scan |
| neighborhood | 69 | 11.63 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| external | 3 | 0.68 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| memorize/session | 985 | 240.31 | 10 | 0 | 1 | Index Scan、Index Only Scan |
| context-preview | 646 | 143.94 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| pocket-cheatsheet | 9258 | 2042.75 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| iqdb/questions | 2333 | 564.93 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| memorize/deck | 335 | 77.58 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| memorize/today | 1638 | 404.76 | 10 | 0 | 1 | Index Scan、Index Only Scan |
| learner-context | 647 | 162.85 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| workspace/access | 1 | 54.84 | 197655 | 0 | 194346.99 | Index Scan、Index Only Scan |
| setTeaching | 6 | 1.76 | 33 | 0 | 70 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |
| reconcile | 18519 | 5436.14 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Seq Scan、Function Scan、CTE Scan |

## 授权与撤权的方向差异

同一档的两个独立诊断各执行一次，包含探针开销。INSERT 耗时是该类语句的往返总和。为避免复写业务，不对写 SQL 执行 EXPLAIN ANALYZE。

| 规模 | 操作 | 耗时 | 持锁 | 访问行 | SELECT耗时 | INSERT次数 | INSERT耗时 |
|---|---|---|---|---|---|---|---|
| 10000 | 授权 | 158.55 | 157.3 | 93127 | 2.69 | 6 | 149.91 |
| 10000 | 撤权 | 7.21 | 6.72 | 565 | 2.67 | 6 | 0.57 |
| 50000 | 授权 | 819.55 | 818.81 | 354638 | 4.02 | 6 | 809.37 |
| 50000 | 撤权 | 9.01 | 8.22 | 565 | 3.59 | 6 | 0.82 |
| 200000 | 授权 | 3334.63 | 3333.13 | 1207590 | 3.85 | 6 | 3318.04 |
| 200000 | 撤权 | 9.8 | 9.03 | 565 | 3.17 | 6 | 1.58 |

## P2 接入目录与证据索引（MAN-639）

2026-12-18 在同一 Apple M4、Node 26.10.0 与临时 PG 18.4 上复测。夹具仍为 `MAN-637-v1`，9,108 个活跃事实，种子、时区、查询范围和期望身份不变；P2 侧在 `seedProfile` 后执行 `backfillCatalog`，18 类活跃事实的 `gaps` 均为 0。P0 与 P2 各按相同短样本协议（1 次预热、3 次采样）串行运行，均无失败和超时。

| 路径 | P0 P95 (ms) | P2 P95 (ms) | P0 PG 往返 | P2 PG 往返 | P0 SQL | P2 SQL | 响应字节 | 响应摘要 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| memory/overview | 974.41 | 819.27 | 2441 | 1543 | 2443 | 1545 | 33738 | 一致 |
| pre-submit-pitfalls | 267.37 | 22.50 | 654 | 9 | 656 | 11 | 2 | 一致 |
| textbooks?shelf=1 | 40.76 | 30.17 | 48 | 19 | 52 | 23 | 7581 | 一致 |
| neighborhood | 32.26 | 27.62 | 88 | 88 | 90 | 90 | 23733 | 一致 |
| iqdb/questions | 878.11 | 92.98 | 2341 | 27 | 2343 | 29 | 201709 | 一致 |
| workbook/list | 4.58 | 3.50 | 10 | 10 | 12 | 12 | 377 | 一致 |

- 六条路径的 JSON 响应摘要逐项相等，题库 667 题、货架 30 页、目录 40 条与邻域 18 条均保持原顺序和总数。
- 卷前提示的逐题嵌套快照被同快照批读替换，PG 往返从 654 降至 9。题库、记忆总览与教材货架分别复用同快照事实记录器、按批预取题目来源和状态；同权差分零变化。
- `workbook/list` 的 PG 往返仍为 10、SQL 仍为 12，本轮没有减少该路径的往返。两次独立 P2 短样本复测中，`workbook/list` P95 分别为 11.08 ms 与 3.50 ms，`memory/overview` 分别为 593.81 ms 与 819.27 ms，而 PG 往返与 SQL 数完全一致；可见单轮短样本波动明显，个位数毫秒差异不作为提速证据。所有路径均为单轮短样本，本轮另有同机验证任务，耗时只用于观察方向；P6 达标仍需固定机器按标准轮次复测。
- `--reference` 输出与 MAN-637 P0 完整参考快照逐字节一致，SHA-256 为 `f930abcaa9adb3c27b3249ebc21c9918ddc8bdc8b4ac5064fb902a76839f0ec5`。其中目录查询验证了 513 个概念、1,026 条边、第 513 个概念的反向入边、固定窗口之前的旧作答与订正、游标与固定 `asOf`；证据索引以题位级归一化返回独立作答与受助订正两轨。
- `catalog-recovery.mjs` 在一次性合成库验证：128 条各 16 KiB 的无关数据不会改变固定结果页（往返数不随无关档案增长）；回填中途抛错后继续可幂等追平；回填期间并发新增、改正、撤权后重授及永久擦除均被追赶且无缺口；分别清空 `object_head / object_part / object_edge / evidence_event` 再重建，逐表 JSON 完整一致，擦除对象不出现在任何表，旧边在改版后消失。
- P2 未切换生产目录读路径与权限屏障，原领域读取、权限校验和同步传播继续生效；真实个人档案 D212/D219 仍未取得获准副本，未做真实档案验收。临时 PG18 容器在验收完成后销毁。

## P3 统一依赖、撤权屏障与清理（MAN-640）

2026-12-18 在同一 Apple M4、Node 26.10.0 与临时 PG 18.4 上复测，夹具仍为 `MAN-637-v1` 单档 9,108 条事实。`setTeaching` 以同样短样本协议（1 次预热、3 次采样）跑三档；P3 在普通授权事务中原子维护 `access_epoch`、`auth_changed_tick`、`dependency`、`scope_member`、`projection_head` 与清理出站，同步传播走批量反向依赖更新，检索依赖复用同一反查索引。所有档均零失败、零超时，热态授权方向（grant）与撤权方向诊断均通过。

| 活跃事实 | 首调 ms | P50 ms | P95 ms | SQL | PG 往返 | 授权诊断 ms | 撤权诊断 ms | 目标 P95 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 10000 | 55 | 28.79 | 31.16 | 12 | 10 | 29.69 | 20.28 | 65 |
| 50000 | 110 | 26.44 | 31.61 | 12 | 10 | 43.05 | 20.28 | 110 |
| 200000 | 166 | 21.53 | 21.55 | 12 | 10 | 34.91 | 10.58 | 180 |

- 三档 `setTeaching` 的 PG 数据往返均为 **10 次**，达到 6–10 次目标；P95 分别为 **31.16 / 31.61 / 21.55 ms**，均低于 65 / 110 / 180 ms 上限。`coldMs` 也未出现旧版首次授权随档案规模线性退化的扫描。
- 夹具装载时间随档案增大（10k 约 7 s、50k 约 27 s、200k 约 171 s），主要包含 P2 目录全量回填与一次性来源依赖写入；该装载成本不计入热态 P95，报告保留实测值供后续批量化优化。
- 高扇出清理演练：3 个授权源各挂 24 个依赖输出，撤权提交同事务标记全部 72 个输出失效并登记 `kernel.authCleanup`；按批大小 2 清理的分页进度为 `[processed 2 / affected 48 / done false]`、`[processed 1 / affected 24 / done true]`，重复投递与中断回滚从已提交游标继续，最终有效投影头仅保留未受影响项并推进验证水位。
- 交错撤权演练覆盖：worker 暂停时立即拒绝对旧 `setPurpose` 结果的读取、候选采纳与在途 effect 分发；旧总线路由句柄在撤权及重授换访问代次后均不复活；历史暂缓/擦除/外源选择变化与外源拒绝在同一受控提交推进屏障并清理；事务中断后已提交批次不半写，恢复后后续页面幂等追平。真实 D212/D219 仍未取得获准副本，未做真实档案验收。

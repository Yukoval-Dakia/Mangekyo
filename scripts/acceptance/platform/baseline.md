# P0 首次测量 · 2026-12-17

使用[基准协议](README.md)的 mixed 分布。每条路径首调一次、预热一次、测量三次，最后独立诊断。下表为短样本，P95 取三次最大值。主脚本为 idle，机器在部分样本期间还运行了隔离夹具和校验任务。数值用于定位，不作为标准后台负载或服务达标证明。时间单位为 ms，大小单位为字节。

## 主要耗时

- 20 万档 today 的首要 SELECT 模板调用 10,324 次，总计 3,585 ms。重放一次只扫到一行，主要成本来自重复打开。reconcile 同一请求内最重的模板调用 18,526 次，总计 6,316 ms。
- 教材货架在三档中都发起 34 次数据往返。20 万档最重模板的执行树出现 200,000 行顺序扫描，诊断共访问 206,672 行。单设往返上限无法发现这个问题。
- setTeaching 从仅保存开始交替授权与撤权。三档主表的 P95 包含两种操作，末尾单次诊断只采到撤权。补充的双向诊断见文末。主表的计划排名只计 SELECT，新版脚本还对 WITH 做只读重放。

## 压力对照

固定 50,000 个活跃事实，改变第 10,001 条起的数据类型。每项也采三次。对照只运行到所列路径，未完成的路径未计入。单看总数会掩盖列表膨胀和逐条读取。

| 增量分布 | 路径 | P50 | P95 | PG | 返回行 | 响应字节 |
|---|---|---|---|---|---|---|
| checks | today | 19416.84 | 20075.97 | 48503 | 105666 | 5188 |
| pages | today | 8866.57 | 8915.18 | 9212 | 184866 | 5188 |
| notes | textbooks?shelf=1 | 13987.68 | 14850.19 | 39234 | 160472 | 4515477 |

## 语义与后台负载

- PG18 回放的 513 个概念、1,026 个题目关联完整匹配。暂缓、撤权、重授后分别可见 513、513、513 条。旧作答及订正有 2 条有效证据，固定窗口仅得 0 条，教学用途可见 0 条。回滚、快照隔离及同号重投通过，提交只增加 1 tick。
- 9,108 条的合成档案上，对 learner-context、workspace/access 和 setTeaching 各测两次。普通后台完成 4 笔写入，撤权与重算完成 3 次，两种负载下前后台均无失败。另用合成档案复制到只读角色，验证卷前、外源、指定词书和工作区可读。没有使用真实个人档案。

## 三档明细

每个表格的首调、热态时间和次数来自实跑。SQL、控制、PG、重复及其余热态列均为各指标 P95。访问行和正文字节取独立诊断。WAL 为热态整轮总量。外源只读取本地目录。卷前提示结果为空，仍经过规则加载。题库返回全部 667 题，教材 30 页，工作区目录 40 条。

### 10,000 个活跃事实

装载 3180 ms，初始修订 10000，仅保存 7626，暂缓 0，边 667，时钟 33，索引 10084352 字节。失败 0 次，超时 0 次。

| 路径 | 首调 | P50 | P95 | SQL | 控制 | PG | 重复 | 访问行 | 返回行 | 正文字节 | 响应字节 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| today | 3715 | 3734.15 | 3749.04 | 8505 | 2 | 8503 | 8473 | 329816 | 25666 | 3943871 | 5188 |
| memory/overview | 716 | 709.43 | 712.83 | 1671 | 2 | 1669 | 1649 | 268674 | 10937 | 1992749 | 32884 |
| pre-submit-pitfalls | 301 | 234.76 | 237.62 | 662 | 2 | 660 | 654 | 32766 | 2765 | 570039 | 2 |
| textbooks?shelf=1 | 27 | 28.82 | 30.48 | 36 | 2 | 34 | 29 | 31466 | 2872 | 355584 | 7478 |
| neighborhood | 33 | 29.24 | 39.91 | 90 | 2 | 88 | 84 | 10822 | 753 | 269582 | 23733 |
| external | 4 | 1.41 | 1.54 | 6 | 2 | 4 | 0 | 2 | 3 | 167 | 1786 |
| memorize/session | 366 | 397.69 | 444.91 | 1003 | 2 | 1001 | 989 | 74842 | 4908 | 880491 | 3462 |
| context-preview | 315 | 235.66 | 249.38 | 663 | 2 | 661 | 655 | 64223 | 4875 | 965927 | 92653 |
| pocket-cheatsheet | 2678 | 5911.46 | 6782.35 | 7425 | 2 | 7423 | 7400 | 331546 | 25467 | 3705179 | 557 |
| iqdb/questions | 4012 | 3013.22 | 3544.85 | 2341 | 2 | 2339 | 2333 | 56779 | 5812 | 694104 | 202477 |
| memorize/deck | 269 | 215.74 | 244.19 | 341 | 2 | 339 | 334 | 11339 | 669 | 131297 | 1502 |
| memorize/today | 780 | 966.34 | 1001.29 | 1668 | 2 | 1666 | 1653 | 170471 | 12595 | 2198182 | 3462 |
| learner-context | 323 | 463.36 | 518.63 | 664 | 2 | 662 | 656 | 64225 | 4876 | 966031 | 93230 |
| workspace/access | 85 | 79.88 | 82.12 | 77 | 2 | 75 | 69 | 42284 | 4382 | 634957 | 14375 |
| setTeaching | 203 | 190.07 | 206.16 | 34 | 2 | 32 | 20 | 1393 | 16 | 945 | 117 |
| reconcile | 7604 | 5495.66 | 5988.75 | 14868 | 4 | 14864 | 14832 | 625456 | 50961 | 7412418 | 169 |

| 路径 | PG耗时 | 连接排队 | 取锁上界 | 持锁 | 应用CPU | PythonCPU | WAL |
|---|---|---|---|---|---|---|---|
| today | 3361.94 | 0.03 | 0 | 0 | 826.01 | 0 | 544 |
| memory/overview | 613.22 | 0.02 | 0 | 0 | 200.02 | 0 | 0 |
| pre-submit-pitfalls | 229.18 | 0.02 | 0 | 0 | 36.58 | 0 | 0 |
| textbooks?shelf=1 | 26.84 | 0.02 | 0 | 0 | 13.23 | 0 | 0 |
| neighborhood | 37.57 | 0.02 | 0 | 0 | 13.18 | 0 | 0 |
| external | 1.31 | 0.01 | 0 | 0 | 0.61 | 0 | 0 |
| memorize/session | 430.04 | 0.03 | 0 | 0 | 66.56 | 0 | 0 |
| context-preview | 238.91 | 0.03 | 0 | 0 | 94.02 | 0 | 0 |
| pocket-cheatsheet | 6242.18 | 0.05 | 0 | 0 | 1371.86 | 0 | 56 |
| iqdb/questions | 3235.39 | 0.1 | 0 | 0 | 625.09 | 0 | 9244320 |
| memorize/deck | 238.53 | 0.02 | 0 | 0 | 38.29 | 0 | 0 |
| memorize/today | 962.08 | 0.03 | 0 | 0 | 220.97 | 0 | 310584 |
| learner-context | 492.64 | 0.03 | 0 | 0 | 99.72 | 0 | 0 |
| workspace/access | 73.1 | 0.12 | 0 | 0 | 31.54 | 0 | 0 |
| setTeaching | 204.86 | 0.03 | 0.51 | 205.62 | 4.66 | 0 | 36240 |
| reconcile | 5642.06 | 0.03 | 0.2 | 2855.13 | 1025.24 | 0 | 8696 |

各路径按总耗时排名第一的 SELECT。耗时为诊断中该模板全部调用之和。共享块与算子来自对其中一条的只读重放。扫描行取扫描节点中最大的（实际行加过滤行）乘循环数，避免把同一执行树的层级重复相加。

| 路径 | 调用次数 | 总耗时 | 共享命中 | 共享读取 | 最大扫描行 | 算子 |
|---|---|---|---|---|---|---|
| today | 8424 | 3033.68 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memory/overview | 1615 | 592.53 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| pre-submit-pitfalls | 653 | 200.68 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| textbooks?shelf=1 | 30 | 13.34 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| neighborhood | 69 | 23.35 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| external | 1 | 0.35 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memorize/session | 988 | 436.9 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| context-preview | 652 | 214.96 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| pocket-cheatsheet | 7362 | 7465.36 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| iqdb/questions | 2333 | 1917.73 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memorize/deck | 335 | 174.19 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memorize/today | 1640 | 1034.31 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| learner-context | 653 | 490.82 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| workspace/access | 70 | 34.69 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| setTeaching | 6 | 5.29 | 50 | 0 | 37 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| reconcile | 14726 | 5062.16 | 9 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |

### 50,000 个活跃事实

装载 5101 ms，初始修订 50000，仅保存 47626，暂缓 0，边 667，时钟 33，索引 49864704 字节。失败 0 次，超时 0 次。

| 路径 | 首调 | P50 | P95 | SQL | 控制 | PG | 重复 | 访问行 | 返回行 | 正文字节 | 响应字节 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| today | 3498 | 3663.64 | 3899.33 | 8908 | 2 | 8906 | 8876 | 532271 | 28066 | 4087871 | 5188 |
| memory/overview | 747 | 856.94 | 898.52 | 1674 | 2 | 1672 | 1652 | 360777 | 12537 | 2050349 | 32884 |
| pre-submit-pitfalls | 245 | 246.91 | 251.09 | 662 | 2 | 660 | 654 | 83216 | 2765 | 570039 | 2 |
| textbooks?shelf=1 | 50 | 42.15 | 49.68 | 36 | 2 | 34 | 29 | 103672 | 3672 | 384384 | 7478 |
| neighborhood | 39 | 35.19 | 45.45 | 90 | 2 | 88 | 84 | 50822 | 753 | 269582 | 23733 |
| external | 3 | 1.55 | 1.57 | 6 | 2 | 4 | 0 | 2 | 3 | 167 | 1786 |
| memorize/session | 440 | 397.69 | 400.88 | 1003 | 2 | 1001 | 989 | 187479 | 4908 | 880491 | 3462 |
| context-preview | 263 | 312.4 | 318.24 | 663 | 2 | 661 | 655 | 185749 | 4875 | 965927 | 92653 |
| pocket-cheatsheet | 3149 | 4578.09 | 6282.14 | 7828 | 2 | 7826 | 7803 | 482372 | 27867 | 3849179 | 557 |
| iqdb/questions | 1075 | 1249.76 | 1325.66 | 2341 | 2 | 2339 | 2333 | 208985 | 6612 | 722904 | 202477 |
| memorize/deck | 158 | 150.06 | 170.03 | 341 | 2 | 339 | 334 | 1672 | 669 | 131297 | 1502 |
| memorize/today | 912 | 832.97 | 834.61 | 1668 | 2 | 1666 | 1653 | 478484 | 13395 | 2226982 | 3462 |
| learner-context | 259 | 283.51 | 292.21 | 664 | 2 | 662 | 656 | 186058 | 4876 | 966031 | 93230 |
| workspace/access | 84 | 76.79 | 77 | 87 | 2 | 85 | 79 | 149973 | 5192 | 660616 | 13934 |
| setTeaching | 836 | 749.13 | 768.67 | 34 | 2 | 32 | 20 | 1393 | 16 | 945 | 117 |
| reconcile | 5882 | 6158.2 | 6686.28 | 15674 | 4 | 15670 | 15638 | 982891 | 55761 | 7700418 | 169 |

| 路径 | PG耗时 | 连接排队 | 取锁上界 | 持锁 | 应用CPU | PythonCPU | WAL |
|---|---|---|---|---|---|---|---|
| today | 3499.05 | 0.02 | 0 | 0 | 784.12 | 0 | 663464 |
| memory/overview | 791.99 | 0.01 | 0 | 0 | 238.5 | 0 | 8672480 |
| pre-submit-pitfalls | 243.55 | 0.02 | 0 | 0 | 34.18 | 0 | 0 |
| textbooks?shelf=1 | 46.69 | 0.02 | 0 | 0 | 18 | 0 | 0 |
| neighborhood | 43.21 | 0.02 | 0 | 0 | 61.87 | 0 | 0 |
| external | 1.39 | 0.01 | 0 | 0 | 0.49 | 0 | 0 |
| memorize/session | 391.21 | 0.02 | 0 | 0 | 50.95 | 0 | 394400 |
| context-preview | 308.04 | 0.02 | 0 | 0 | 46.15 | 0 | 8331232 |
| pocket-cheatsheet | 5891.51 | 0.05 | 0 | 0 | 1172.88 | 0 | 23635232 |
| iqdb/questions | 1239.77 | 0.03 | 0 | 0 | 205.54 | 0 | 0 |
| memorize/deck | 167.03 | 0.02 | 0 | 0 | 22.49 | 0 | 0 |
| memorize/today | 808.92 | 0.02 | 0 | 0 | 128.29 | 0 | 398992 |
| learner-context | 283.12 | 0.02 | 0 | 0 | 89.55 | 0 | 0 |
| workspace/access | 70.74 | 0.1 | 0 | 0 | 21.86 | 0 | 0 |
| setTeaching | 767.2 | 0.02 | 0.35 | 768 | 3.8 | 0 | 40288 |
| reconcile | 6335.27 | 0.04 | 0.21 | 3348.42 | 1126.94 | 0 | 70583144 |

各路径按总耗时排名第一的 SELECT。耗时为诊断中该模板全部调用之和。共享块与算子来自对其中一条的只读重放。扫描行取扫描节点中最大的（实际行加过滤行）乘循环数，避免把同一执行树的层级重复相加。

| 路径 | 调用次数 | 总耗时 | 共享命中 | 共享读取 | 最大扫描行 | 算子 |
|---|---|---|---|---|---|---|
| today | 8824 | 3277.06 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memory/overview | 1615 | 690.38 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| pre-submit-pitfalls | 653 | 238.12 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| textbooks?shelf=1 | 1 | 12.9 | 6757 | 0 | 50000 | Seq Scan、Bitmap Heap Scan、Bitmap Index Scan、Function Scan、Index Only Scan |
| neighborhood | 69 | 21.47 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| external | 1 | 0.36 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memorize/session | 988 | 330 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| context-preview | 652 | 204.66 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| pocket-cheatsheet | 7762 | 3391.68 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| iqdb/questions | 2333 | 1041.73 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memorize/deck | 335 | 143.51 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memorize/today | 1640 | 548.7 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| learner-context | 653 | 220.6 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| workspace/access | 80 | 27.87 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| setTeaching | 6 | 2.28 | 51 | 0 | 37 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| reconcile | 15526 | 5403.38 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |

### 200,000 个活跃事实

装载 13680 ms，初始修订 200000，仅保存 197626，暂缓 0，边 667，时钟 33，索引 199786496 字节。失败 0 次，超时 0 次。

| 路径 | 首调 | P50 | P95 | SQL | 控制 | PG | 重复 | 访问行 | 返回行 | 正文字节 | 响应字节 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| today | 4249 | 4274.27 | 4463.02 | 10420 | 2 | 10418 | 10388 | 677945 | 37066 | 4627871 | 5188 |
| memory/overview | 865 | 956.9 | 1151.26 | 1686 | 2 | 1684 | 1664 | 451819 | 18537 | 2266349 | 32884 |
| pre-submit-pitfalls | 305 | 279.41 | 325.99 | 662 | 2 | 660 | 654 | 4825 | 2765 | 570039 | 2 |
| textbooks?shelf=1 | 89 | 79.88 | 90.64 | 36 | 2 | 34 | 29 | 206672 | 6672 | 492384 | 7478 |
| neighborhood | 37 | 38.5 | 43.77 | 90 | 2 | 88 | 84 | 1489 | 753 | 269582 | 23733 |
| external | 4 | 1.93 | 2.67 | 6 | 2 | 4 | 0 | 2 | 3 | 167 | 1786 |
| memorize/session | 389 | 376.02 | 387.64 | 1003 | 2 | 1001 | 989 | 211265 | 4908 | 880491 | 3462 |
| context-preview | 241 | 245.45 | 337.01 | 663 | 2 | 661 | 655 | 10092 | 4875 | 965927 | 92653 |
| pocket-cheatsheet | 3526 | 6120.73 | 8174.46 | 9340 | 2 | 9338 | 9315 | 281864 | 36867 | 4389179 | 557 |
| iqdb/questions | 958 | 1009.88 | 1411.31 | 2341 | 2 | 2339 | 2333 | 214026 | 9612 | 830904 | 202477 |
| memorize/deck | 263 | 216.26 | 240.87 | 341 | 2 | 339 | 334 | 1672 | 669 | 131297 | 1502 |
| memorize/today | 908 | 1149.88 | 1272.07 | 1668 | 2 | 1666 | 1653 | 428043 | 16395 | 2334982 | 3462 |
| learner-context | 313 | 275.81 | 293.2 | 664 | 2 | 662 | 656 | 9776 | 4876 | 966031 | 93230 |
| workspace/access | 241 | 152.81 | 160.56 | 87 | 2 | 85 | 79 | 280847 | 8192 | 768616 | 13934 |
| setTeaching | 3627 | 4316.94 | 4423.91 | 34 | 2 | 32 | 20 | 1393 | 16 | 945 | 117 |
| reconcile | 15113 | 7101.79 | 7477.37 | 18698 | 4 | 18694 | 18662 | 561076 | 73761 | 8780418 | 169 |

| 路径 | PG耗时 | 连接排队 | 取锁上界 | 持锁 | 应用CPU | PythonCPU | WAL |
|---|---|---|---|---|---|---|---|
| today | 4001.32 | 0.03 | 0 | 0 | 918.02 | 0 | 56 |
| memory/overview | 1000.46 | 0.03 | 0 | 0 | 282.01 | 0 | 527976 |
| pre-submit-pitfalls | 314.59 | 0.02 | 0 | 0 | 53.34 | 0 | 0 |
| textbooks?shelf=1 | 86.11 | 0.02 | 0 | 0 | 73.65 | 0 | 0 |
| neighborhood | 40.25 | 0.03 | 0 | 0 | 9.93 | 0 | 0 |
| external | 2.26 | 0.02 | 0 | 0 | 0.83 | 0 | 0 |
| memorize/session | 377.71 | 0.02 | 0 | 0 | 49.58 | 0 | 0 |
| context-preview | 323.98 | 0.01 | 0 | 0 | 59.58 | 0 | 0 |
| pocket-cheatsheet | 7721.2 | 0.07 | 0 | 0 | 1315.94 | 0 | 56 |
| iqdb/questions | 1324.32 | 0.02 | 0 | 0 | 318.97 | 0 | 0 |
| memorize/deck | 232.1 | 0.02 | 0 | 0 | 38.03 | 0 | 0 |
| memorize/today | 1219.65 | 0.02 | 0 | 0 | 298.78 | 0 | 0 |
| learner-context | 282.97 | 0.01 | 0 | 0 | 44.7 | 0 | 0 |
| workspace/access | 151.41 | 0.1 | 0 | 0 | 29.8 | 0 | 0 |
| setTeaching | 4421.3 | 0.07 | 0.78 | 4422.29 | 7.04 | 0 | 36096 |
| reconcile | 7093.31 | 0.04 | 0.29 | 3799.52 | 1194.29 | 0 | 17408 |

各路径按总耗时排名第一的 SELECT。耗时为诊断中该模板全部调用之和。共享块与算子来自对其中一条的只读重放。扫描行取扫描节点中最大的（实际行加过滤行）乘循环数，避免把同一执行树的层级重复相加。

| 路径 | 调用次数 | 总耗时 | 共享命中 | 共享读取 | 最大扫描行 | 算子 |
|---|---|---|---|---|---|---|
| today | 10324 | 3585.18 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memory/overview | 1615 | 697.99 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| pre-submit-pitfalls | 653 | 221.7 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| textbooks?shelf=1 | 1 | 37.34 | 20455 | 0 | 200000 | Seq Scan、Index Scan、Function Scan、Index Only Scan |
| neighborhood | 69 | 21.62 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| external | 1 | 0.39 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memorize/session | 988 | 308.2 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| context-preview | 652 | 324.94 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| pocket-cheatsheet | 9262 | 4494.65 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| iqdb/questions | 2333 | 1361.96 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memorize/deck | 335 | 228.74 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| memorize/today | 1640 | 645.01 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| learner-context | 653 | 231.18 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| workspace/access | 80 | 38.59 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| setTeaching | 6 | 5.39 | 51 | 0 | 37 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |
| reconcile | 18526 | 6315.76 | 10 | 0 | 1 | Index Scan、Index Only Scan、WorkTable Scan、Function Scan、CTE Scan |

## 教学授权双向诊断

追加一轮独立诊断，使用 P0_PATHS=setTeaching、P0_SAMPLES=1，在各档新建数据上分别采一次授权和撤权。时间为诊断调用耗时，包含计量开销，不并入主表。INSERT 耗时包含整条数据库语句和往返，不把它归因到某一个索引。写入不做 EXPLAIN ANALYZE 重放。

| 规模 | 操作 | 耗时 | 持锁 | 访问行 | SELECT 耗时 | INSERT 次数 | INSERT 耗时 |
|---|---|---:|---:|---:|---:|---:|---:|
| 10000 | 授权 | 299.43 | 288.60 | 95651 | 18.74 | 6 | 255.43 |
| 10000 | 撤权 | 35.90 | 34.05 | 2603 | 16.53 | 6 | 4.89 |
| 50000 | 授权 | 921.54 | 919.37 | 357624 | 9.05 | 6 | 886.91 |
| 50000 | 撤权 | 19.82 | 15.01 | 2603 | 8.45 | 6 | 1.94 |
| 200000 | 授权 | 3258.04 | 3245.17 | 1210244 | 6.25 | 6 | 3234.18 |
| 200000 | 撤权 | 14.09 | 13.17 | 1393 | 7.27 | 6 | 1.83 |

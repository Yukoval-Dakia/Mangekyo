# MAN-91 / MAN-212 宿主与六模块视图验收

本轮从[第四轮集成验收](architecture-integration.md)的 `7c7121e6` 继续。本轮代码及测试截至 `e8e62cee`。分支为 `fix/learning-authority`，主线比较点为 `657285a7`。下表按 `pnpm check:structure` 的生产代码口径统计，排除测试、夹具和构建产物。视图只统计六个模块内的 `views/`。

| 范围 | 主线 | 本轮起点 | 本轮结束 | 相对起点 | 相对主线 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 宿主 | 39,826 | 40,212 | 40,025 | −187 | +199 |
| 领域视图 | 52,420 | 52,548 | 52,419 | −129 | −1 |

宿主保持 112 个生产文件，距上限 40,248 行还剩 223 行。视图保持 329 个生产文件。结构检查增加分项输出，并用含测试、夹具和非视图构件的样例校验统计口径。

| 宿主分层 | 行数 | 本轮增减 | 模块视图 | 行数 | 本轮增减 |
| --- | ---: | ---: | --- | ---: | ---: |
| knowledge | 9,934 | −70 | activity | 11,635 | −3 |
| research | 8,847 | −57 | content | 10,980 | −6 |
| classroom-workbook | 8,137 | −33 | learner | 10,016 | −25 |
| core | 6,584 | −15 | plan | 7,961 | −75 |
| companion | 5,956 | −12 | capture | 6,534 | −8 |
| 入口 | 567 | 0 | companion | 5,293 | −12 |

## 复现与验收

| 入口及用例 | 可复现的行为与变更 |
| --- | --- |
| [当前事实](../../../runtime/host/research/test/live-facts.pg.test.ts) | 事实只允许保存、修订只允许教学时，同时请求两种用途曾能读取。现以交集筛选并返回有效用途。部分重叠不再返回过宽的用途，显式空用途列表不匹配，`all` 仍有效。按 ID、当前 JSON 字段和用途筛选先于截断。PG 查询计数中，研究列表由 3 次降为 1 次，单项由 2 次降为 1 次。历史匹配与原始状态读取仍有独立入口。 |
| [练习列表](../../../runtime/host/classroom-workbook/test/workbook-lists.pg.test.ts) | 模拟删除标记与旧行并存，原先列出 4 份卷，现只保留 2 份。JSON 数字 `1e25` 也会命中文本形式的卷号，订正列表在 SQL 初筛后再核对原始类型、卷号和作答。 |
| [作答证据](../../../runtime/host/classroom-workbook/test/sealed-practice-evidence.test.ts) | 同一快照中两次判定只枚举一次跨卷记录，无展示凭据时不枚举。各修订的时钟按卷号与修订号批量取回。展示许可和截止时刻逐项复验，同一份记录在跨卷反馈前为独立，反馈后为未知。历史回溯仍能识别撤回前的接触。 |
| [同伴记忆](../../../runtime/host/companion/test/memory-hold-zero-leak.pg.test.ts) | 原读取漏掉数字版本 `2` 的临时状态。改为使用领域版本识别，拒绝字符串版本，截止时刻退出召回。暂停、证据来源、替代关系和接收人逐项核验。C5 将多用途读取合为一次，原话水位与 160 个候选位置分开计算。 |
| [来源](../../../runtime/host/knowledge/test/source-read.test.ts)与[题目](../../../modules/content/views/question-part-material.test.ts) | 共用授权快照内的原件、原题和教材投影，固定修订与跟随读取仍分开。不同接收人重新核验。母题按 ID、修订及授权代次匹配。纸卷重开、外源设置和教学采纳保留授权连续性检查。 |
| [计划](../../../runtime/host/knowledge/test/today-projection.test.ts)与[干预证据](../../../runtime/host/research/test/playbook-lift-episodes.test.ts) | 离线主题沿用「今天」同一快照的排序、拒绝和锁定判断，提前返回。考试日历与维护资格由计划视图统一决定。题目及题族按首次接触建立索引，保留同刻与缺时刻语义。重叠的干预窗口共享候选记录，发布前另行复验。 |

## 复杂度与剩余风险

使用 [hotspot-report.mjs](../../../scripts/hotspot-report.mjs) 的 `collectFunctionComplexity` 和 `bucketByComplexity` 对两个版本同范围的生产 TS 文件逐函数统计。宿主最大值由 136 降至 72，复杂度至少 30 的函数由 55 个降至 53 个。视图最大值由 107 降至 85，至少 30 的由 79 个降至 76 个。拆分出的函数各自计数。

- 同伴召回 `collectRecall` 从 136 降至 32，来源解析 `resolveSourceInner` 从 88 降至 31。园艺计划 `buildKbGardeningPlan` 从 106 降至 39，维护动作选择 `planMaintenanceActions` 从 85 降至 13。
- 宿主的会话提交、HTTP 入口与上下文组装仍复杂。视图的概念作答证据、命题依据和题型聚类仍需关注。跨卷来源与修订索引的内存开销随历史规模增长。上述次数来自指定样例，未测真实用户延迟和峰值内存。
- 29 份冻结文件、签名清单和行数基线保持原样。保留旧上下文接口、六个既有未冻结入口和 C4/C5 两条装配路径，沿用[第四轮的评审范围](architecture-integration.md#验收范围)。

## 本地验证

- 契约、内核构建、全仓及 Web 类型、结构、架构地图 159 条路径、基线方向、测试预算、包边界和 Web 生产构建均通过。
- `pnpm test` 通过 331 个文件、1,859 条。独立临时 PG18 的 `MANGEKYO_PG_WORKERS=1 pnpm test:pg` 通过 65 个文件、202 条。另跑黄金回归 9 条，计数不与全套相加。
- 纸卷本地验收脚本通过，识别使用固定响应。没有连接 TEST，未配置远端提示验收，未跑真实模型或浏览器验收。远端 CI 以 PR 对应提交为准。

# MAN-91 / MAN-212 宿主与领域视图第二轮验收

接续[第一轮验收](architecture-host-views.md)。比较点为主线 `0a35d429`，本轮生产代码及测试截至 `25058190`。按 `pnpm check:structure` 统计宿主与六个模块的视图，排除测试、夹具和构建产物。

| 生产范围 | 文件数 | 改前行数 | 改后行数 | 净变化 |
| --- | ---: | ---: | ---: | ---: |
| runtime/host | 112 | 40,025 | 39,377 | −648 |
| modules/*/views | 329 | 52,419 | 52,224 | −195 |
| 合计 | 441 | 92,444 | 91,601 | −843 |

| 宿主分层 | 现有行数 | 变化 | 视图所属模块 | 现有行数 | 变化 |
| --- | ---: | ---: | --- | ---: | ---: |
| knowledge | 9,822 | −112 | activity | 11,609 | −26 |
| research | 8,692 | −155 | content | 10,993 | +13 |
| classroom-workbook | 7,978 | −159 | learner | 9,923 | −93 |
| core | 6,466 | −118 | plan | 7,906 | −55 |
| companion | 5,852 | −104 | capture | 6,537 | +3 |
| 入口 | 567 | 0 | companion | 5,256 | −37 |

## 复现与回归

| 场景 | 证据和行为边界 |
| --- | --- |
| [共享材料](../../../modules/content/samples/purpose-widening.test.ts) | 同一来源的不同授权代次或类型曾被修订号去重掩盖。逐份核验见证，仅对完全相同的引用复用读取。128 项上限按独立修订计算，允许纯扩权，拒绝内容变化。 |
| [工作室连续修订](../../../runtime/host/knowledge/test/studio-critique-routes.test.ts) | 毫秒时间相同时，后一次保存可能被忽略，宏观评议成功后仍不能进入段落评议。作品修订键改用事务内的学习者时钟，保留原有历史读取。固定同一毫秒连续写入两条压测、锁定和草稿，再从读接口核对。 |
| [题目与反馈](../../../modules/activity/test/workbook-study-source.test.ts) | 同卷连续 10 题，作答读取由 20 次降到 1 次，题源读取由 100 次降到 10 次。只保留同一快照内最近一卷，通过该题教学核验才返回反馈。换卷、换修订或换作答须重新读取。 |
| [今天与离线主题](../../../runtime/host/knowledge/test/today-projection.test.ts) | 学习者拒绝「微分」后，缺订正或收集失败时仍可能回填该主题。口袋卡、通勤音频在截取前排除拒绝项，复用同一快照里的排程筛选并提前返回。仅保存的图谱标题或题干、上游材料不可读的题干曾激活三个未到期词，现须具备教学用途。 |
| [标词](../../../modules/learner/memorize-read.test.ts)与[复习](../../../modules/plan/views/vocab-deck-practice.test.ts) | 读取排程时重开原文及题目，核对片段、作答和反馈。缺失、改写、撤权的上下文不再进入复习。排程与实际分组共享选词规则。 |
| [学习上下文](../../../runtime/host/knowledge/test/context-evidence.test.ts)与[首轮同伴](../../../runtime/host/companion/test/first-turn-jit.test.ts) | 错因结晶的任一固定来源被拒收、暂停、撤权或重新授权后，旧见证不再可用。首轮选教法逐候选提取见证，避免跨候选保留完整来源。发送和重放仍复验。 |
| [考试预测](../../../runtime/host/research/test/live-facts.pg.test.ts)与[研究分流](../../../runtime/host/research/test/research-triage.test.ts) | 小样例的 PostgreSQL 查询从 5 次降到 2 次。134 项分 128 和 6 两批，第二批仍能胜出，覆盖同日排序、撤销及修订用途。近期作答中有旧版无效数据时，不能提前入队。 |
| [题型聚类](../../../modules/content/archetype-folding-edge.test.ts)与[选题](../../../modules/learner/question-selection.test.ts) | 共用内容模块的题族索引，保留剧透方向与首次接触语义。另用 5,000 组生成输入对照起点与本轮聚类结果，输出一致。 |
| [雷达](../../../runtime/host/knowledge/learner-radar.ts)与[依赖检查](../../../scripts/check-structure-di.test.mjs) | 移除不限定键和值的依赖字典。结构检查覆盖模块中以字符串索引且值为 any 的参数及本地别名，保留需要显式收窄的 unknown。 |

[平台原语地图](../../ARCHITECTURE.md)同步了题族索引、评估值解析、概念证据、记录流及学习雷达的归属。冻结的 29 个文件、指纹清单和行数基线无变化。按既定裁决保留旧上下文接口及六个未冻结入口，继续禁止扩大缺口。

## 复杂度与限制

用 [hotspot-report.mjs](../../../scripts/hotspot-report.mjs) 的 `collectFunctionComplexity` 与 `bucketByComplexity` 对相同生产文件逐函数统计，拆出的函数单独计数。

- 宿主最大值由 72 降至 63，至少 30 的函数由 53 个降至 52 个。会话提交由 72 降至 54，首轮收集由 66 降至 39。最高值是工作区读取。
- 视图最大值由 85 降至 62，至少 30 的函数仍为 76 个。概念作答证据由 85 降至 60，题型聚类由 75 降至 53。命题依据与既往接触判断仍为高复杂度路径。
- 宿主与视图合计净降约 0.91%，主要收益集中在减少重复读取和统一权限判断。查询及读取次数只针对表中样例，未测真实学习历史的峰值内存和端到端延迟。

## 本地验证

- 契约、内核构建、全仓及 Web 类型、结构、架构地图 165 条路径、基线方向、测试预算、内核包边界、Web 生产构建和 `pnpm exec tsc --noEmit` 均通过。
- `pnpm test` 通过 347 个文件、1,932 条测试。独立临时 PostgreSQL 18 上 `MANGEKYO_PG_WORKERS=1 pnpm test:pg` 通过 65 个文件、203 条测试。另跑黄金回归 9 条，计数不与全套相加。
- 纸卷本地验收脚本通过，使用固定识别响应。未访问 TEST，未跑远端提示、真实模型或浏览器验收。远端结果以 PR 对应提交为准。

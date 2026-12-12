# 第三轮架构验收与续接

在 `fix/learning-authority` 上，从 `ef851795` 继续。主线比较点为 `657285a7724b339ba11c1369d6b7fc6bbfa7c43b`。前两轮的复现和冻结边界见[第二轮记录](architecture-continuation.md)。

## MAN-213、MAN-214 原卷更正

上次的试点没有旧的次日排程，无法证明替换。这次在隔离开发库用同一张加法卷分两次重放，另交一份可锁定的单词卷。次日零点的完整「今天」必须先排入第 3 题的核验错题，才可以继续。当天展示的「明早热身」只接受活动或包，锁住这份单词卷用作对照。

1. 运行 `pnpm build:kernel`，使用独占开发用 PG18 和 pgvector。给下列命令提供该实例的 `MANGEKYO_TEST_DATABASE_URL`。不用共享环境。
2. 运行 `pnpm vitest run --config vitest.pg.config.ts runtime/host/companion/test/original-answer-plan.pg.test.ts runtime/host/companion/test/intake-question-cards.pg.test.ts`。每条路径从空数据开始，夹具可以重用已清空的 schema。只重放写入后半段会丢失旧项和锁定对照。
3. 在题卡将 D 更正为 B，另一次在同伴输入「第 3 题我选的是 B，不是 D」。检查题号、D 和 B，确认前保持原值。两处都调用原有题卡命令。新版本必须是学习者写入的第 3 版，历史第 2 版仍为 D。单独检查相同请求重放、并发、旧版本、重复题号与撤权再授权。
4. 比较次日完整排程中已选任务（`items`）的 ID 集合，另核对整个 `protectedItems` 列表。只去掉 `captured-review:<材料>@2`，只加入 `material:<材料>@3`。首条理由包含「因为你更正了第 3 题」，证据包含对应交入第 3 版。单词卷锁定不变，独立作答仍为 0，掌握度未知。只有更正标记、没有核验判对时，当天候选和次日入选项都不归因，仍计入原卷红笔错数。迟到的旧识别结果必须零写入。

失败后先从第一条失败断言重放。旧项缺失时先查时区、原卷用途、确认答案和对照卷。识别与确认分别看 `original-answer.ts`、`intake-correction.ts`。核验成功但理由缺失时沿 `capturedPaperPlanning`、`extractIntakeFreshMaterialHints`、`projectFreshMaterialCandidates`、`plainWhySentence` 核对同一交入及版本。需要更改独立性口径、锁定含义或冻结契约时，停在对应边界交 owner 裁决。不得靠放开旧值、用途或撤权检查让重放通过。

[浏览器与数据库重放原始值](original-answer-replay.json)来自 Chrome 158 的 375 × 790 视口。用一次性组件入口加载真实 `MaterialOriginal`、`CompanionCorePane`、`ReadyTaskItem` 和 `MicroCanvasFrame`。卷面由固定识别数据产生，确认写入走真实 HTTP，次日结果来自同库同一时区的宿主排程，传给任务卡后读 DOM。两次都先看到「第 3 题核验判错」，确认后均出现对应题号和更正理由。题卡保存与同伴确认各向更正接口发一个 POST，同伴先取消时为零。直接重放相同请求返回 200，另一旧请求 409，旧识别写入为空。JSON 中两条路径的材料 ID 相同源于固定夹具，命令 ID 独立。概念任务的排序也发生了变化。记录仅覆盖组件和本地宿主，未覆盖完整导航、实时 OCR 或外部模型。

最初的浏览器脚本漏点「核对详情」，响应日志还引用了旧变量，修正测试脚本后重放通过。常规 PG 套件不依赖 Chrome。独立只读接手人能复述启动、验收、续接和升级条件，并指出 schema 重用、保护项及未核验负例的验证边界。已修订说明并在 PG 夹具增加完整保护列表和次日负例断言。

## MAN-203 检索与上下文

- 在 `workspace-search.pg.test.ts` 里保存「惯性定律」，写入 512 维向量，再查「牛顿第一法则」。查询嵌入响应受控，PG18、索引、授权、搜索工具与缓存均走实际路径。仅将 R3 中通过预算、同模型、有限正余弦且直接见证的 ID、版本、类型和授权代际一致的记录标为语义结果。缺配置或错模型时保留词法和降级信息，空查询不调用嵌入。撤权后旧结果失效，重新搜索为空。见证在发送前复核。
- `iqdb-storage-visibility.pg.test.ts` 核对单侧向量不参与名称提案，保留别名与撤权行为。`retrieval.pg.test.ts` 另覆盖负余弦、留置和见证不一致。
- `man50-cognition-context.test.ts` 实测同一教学用途读取含偏好的授权事实原来两次，现一次。161 条较新的原始作答不挤掉 160 项窗口内的偏好，未授权的最新作答不推进可见水位。各用途仍分开检查，未授权内容只用于原有省略统计。
- ADR-0024 D4 尚待评审。当前 `teach.ts`、`companion-skill.ts` 和 `companion-tools.ts` 有独立的 `learningMemory` 与 C5 装配路径。合并这两条路径涉及 C4/C5 的预算、摘要、撤权见证和冻结契约。本次保留现有契约，未按提案删除单独注入点。

## MAN-235 与 MAN-205

- 宿主和 Web 对嵌入图解复用同一个编译入口。生产者保留可用的 v1/v2 内容，不可用时尝试内置模板。接收方核对对象 ID、版本、来源、模板与联动帧。依赖提交、宿主处理或混合来源的载荷不渲染。三个内置模板、旧载荷与损坏帧见 `concept-visual.test.mjs`。本轮在 Chrome 再次核对了画布受限符号属性。
- 订正微变式与教材脉搏将曝光、耗时读取分开传入。扫描器覆盖文件内类型别名、继承、匿名参数及双回调服务组合，仍有跨文件类型解析的盲区。用 `check-structure-di.test.mjs` 复查领域投影、观察器与服务混装的区别。
- 对新增与修改代码按 Biome 140 字符检查。旧行在同一文件按原出现次数保留，全量 220 字符上限继续执行。显式基点不可读时失败，GitHub 推送提供但找不到的旧提交也失败。见 `changed-line-width.test.mjs` 与 `check-baseline-direction.test.mjs`。未改行数基线、冻结清单及冻结文件。旧注册器和六个未冻结入口仍按[第二轮说明](architecture-continuation.md)处理。

## 变更与验证范围

| 提交 | 范围 |
| --- | --- |
| `b0427646` | MAN-214 两个入口与次日理由 |
| `2990d5c2` | MAN-203 工作区、IQDB 与上下文查询 |
| `769193e4` | MAN-235 概念图解 |
| `13c15607` | MAN-205 拆分曝光与耗时读取 |
| `756d28a8` | MAN-205 依赖形状、行宽与推送基点 |

- 代码批次合计通过 `pnpm check:contracts`、`build:kernel`、`typecheck`、`check:structure`、`check:architecture-map`、指定主线比较点的 `check:baseline-direction`、`check:test-budget`、`test:boundary` 和 Web 生产构建。地图核验 128 个路径。29 个指纹匹配，6 个既有缺口单列。相对主线，契约目录、冻结清单、`runtime/host/core/context.ts` 和 `scripts/ratchet-baselines.json` 均无差异。
- `pnpm test` 通过 306 个文件、1,632 项。之后只补强了 PG 夹具断言和验收记录，重新检查类型、结构与测试预算。临时开发 PG18 使用 pgvector 0.8.2，`MANGEKYO_PG_WORKERS=1 pnpm test:pg` 复跑通过 61 个文件、178 项，耗时 51.72 秒。
- 第一次全量 PG 通过 177 项。四页本机识别超过 20 秒，该套件清理也超时。用计时包装器调用系统 Swift 单测耗时 3.987 秒，四个进程分别为 1.73、0.52、0.52、0.50 秒。撤去包装器后按原限制重跑全套通过。第二轮也出现过类似超时，尚无首次变慢的根因证据。
- 结果来自本地分支，未发布、未跑远端 CI，也未接触 TEST。MAN-218、MAN-226、MAN-227、MAN-234 等在途分支未并入。需要远端同版本 CI 或冻结契约评审的事项仍待独立验收。

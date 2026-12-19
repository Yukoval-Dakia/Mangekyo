# 教学 Agent 验收指南

学习者问「这一步怎么想？」。把问题和当前题目固定，只换上一次作答的条件。如果看过提示、独立答对原题和独立解决迁移题都让同伴判定「已经会迁移」，这一轮就失败了。

本页说明如何在仓库里复现和定位这类问题。产品约束见 [PRD](PRD.md)，能力边界与唯一入口见 [架构规范 §4–5](ARCHITECTURE.md)。[Magpie Flash 实测报告](agent-flash-evaluation.md)保留对照、失败和证据限制。关联 MAN-30、MAN-140、MAN-203、MAN-252、MAN-270、MAN-367、MAN-419、MAN-429、MAN-435、MAN-512、MAN-516。

## 单独跑这条线

统一计算与存储平台定名为 [Kagami（镜心）](adr/0051-unified-compute-storage-platform.md)。以下验收以当前已接通的读写与授权协议为准。

在仓库根目录执行。数据库测试需要 `MANGEKYO_TEST_DATABASE_URL` 指向可丢弃的 PostgreSQL 18 测试库，设置方法沿用仓库数据库测试。缺失时 `test:agent:pg` 会直接失败。

```sh
pnpm build:kernel
pnpm test:agent
pnpm test:agent:pg
pnpm eval:teaching:replay --report-dir=/tmp/mangekyo-agent-replay
```

- `test:agent` 运行平台循环、教学执行器、检索、学习者与同伴视图、宿主和相关 Web 交互测试。
- `test:agent:pg` 经真实数据库验证授权、有效版本、选证、工具调用、暂停恢复、发布与引用。教学回合的模型由可控响应代替，检查的是发出的请求、落库回执和最终行为。
- 教学回放单独检查样例与故意破坏的输入。普通样例应通过，变异样例应被对应检查拦截。它不调用线上模型，不能证明真实学习增益。

## 用本机 Magpie 复测

先运行 `magpie models`，确认本机网关在 `127.0.0.1:3425/v1` 提供 `group/flash`。这些命令会实际请求模型、消耗额度。它们只使用合成材料，不读取个人会话、常用模型配置或外部搜索密钥。这里的「本机」指网关，不能据此推断底层模型、推理地点或费用。

各命令独立运行。某一组退出码为 1 时保留现场，继续跑其余组。`flash` 命令只需网关，`studio` 还需要隔离的测试库。

```sh
pnpm eval:agent:flash --profile=full
pnpm eval:agent:flash --profile=contrast
pnpm eval:agent:flash --profile=evidence
pnpm eval:agent:flash --profile=transfer
pnpm eval:agent:flash --profile=claims
pnpm eval:agent:flash --profile=calibration
pnpm eval:agent:flash --profile=scale
pnpm eval:agent:flash --profile=manuscript
pnpm eval:agent:studio --lane=workspace --period=day
pnpm eval:agent:studio --lane=retakes --period=day
pnpm eval:agent:studio --lane=undo --period=day
pnpm eval:agent:studio --lane=memory --period=day
pnpm eval:agent:studio --lane=practice --period=day
pnpm eval:agent:studio --lane=interactions --period=day
pnpm eval:agent:studio --lane=sequence --period=day
pnpm eval:agent:studio --lane=diagrams --period=day
pnpm eval:agent:studio --lane=presentation --period=day
pnpm eval:agent:studio --lane=assessment --period=day
pnpm eval:agent:studio --lane=research --period=day
pnpm eval:agent:studio --lane=faculty --period=day
pnpm eval:agent:studio --lane=classroom --period=day
pnpm eval:agent:studio --lane=first-lesson --period=day
pnpm eval:agent:studio --lane=all --period=day
pnpm eval:agent:studio --lane=adaptive --period=day
pnpm eval:agent:studio --lane=history-detail --period=day
pnpm eval:agent:studio --lane=submission --period=day
pnpm eval:agent:studio --lane=fields --period=day
pnpm eval:agent:studio --lane=editions --period=day
pnpm eval:agent:studio --lane=focus --period=day
pnpm eval:agent:studio --lane=measure --period=day
pnpm eval:agent:studio --lane=variation --period=day
pnpm eval:agent:studio --lane=triage --period=day
pnpm eval:agent:studio --lane=selection --period=day
pnpm eval:agent:studio --lane=worked --period=day
pnpm eval:agent:studio --lane=repair --period=day
```

### 新场景如何验

保留 `full`、`all` 和 `adaptive` 各自的题号与分母。扩展场景单列，不拿重跑的成功覆盖第一次失败。Flash 评测里的独立题只发合成题面和材料，不发标准答案。Studio 通过正常业务命令建档，核对模型实际收到的字段、工具结果、数据库写入和用户可见结果。用量与耗时包括失败、重试、工具跟进和降级前已经发生的请求。

| 入口 | 验收内容 | 关键反例 |
| --- | --- | --- |
| `evidence` | 六组共 18 题。每组同一说法分别有支持、相反、证据不足三种原始记录。判结论、逐字引文和格式 | 用无关条目当依据，把邀约当作完成，把先前的决定当成现行决定 |
| `transfer` | 八组三题。每组给一条未核实的旧讲义边注，变动两次条件、拿掉一项必要信息。独立报告数值、所选依据、输出协议和整组通过率 | 只算对数字却选错依据，改换对象后继续套旧式，缺信息时猜数。它不覆盖自由讲解的所有事实 |
| `claims` | 八组正误边注。要求模型自写通式、自选反例或例证，使用现有安全表达式解析器逐题另算六组隐藏输入 | 逐组判适用范围、公式、例证和输出结构。解释另行复核。有限试算不能证明通式总成立 |
| `variation` | 学习者给出取值范围和两种猜想。评测实际呈现的题卡、系统试算、答案分栏、原交互恢复和一次回执 | 同一结果无法区分，另一种算法命中，其他数字、跳过以及两个算法始终同答。可选解法不作为学生事实 |
| `triage` | 两份同名等长题库，交换错误所在的版本，再运行均正确的对照。核对模型实际看到的正文章节、提议、原文坐标和没有重复支出 | 只读一份就对两份下结论，拿标题和篇幅决定立项，读取私稿或中间未授权展开的段落 |
| `selection`、`worked` | 保持同名等长，分别用两种题型和逐题附有解答的独立练习册复测，交换首题错误，加入两页全对的对照。原题库可能引发合理的重复或缺少答案调查，保留原始失败并分组报告 | 只拿来对照的正确页被加入议题。声称某处有错却没有读到对应原文。用另一组用例代替失败样本 |
| `adaptive` | 37 个学习回合，包含历史对照、反证、回顾、区分解法、记忆利用、反思提议、首课、长材料阅读、教材与夜间教研 | 同名干扰，先后顺序错乱，错误预测，拒答，对话中撤回授权，重复领取工作和低预算 |
| `history-detail` | 按版本目录打开更早的一条、只找一个题面或一个答案中的原句，验证实际发给模型的内容 | 读到了正确答案但顺带展开所有记录仍失败 |
| `submission`、`fields`、`editions` | 未绑定知识点的交卷，中文、英文和日文对不同作者的指代，同名卷不同 UTC 交卷日。核对原题和原答、对应版本、出处和只读行为 | 同一句在两个栏目有不同数据，异卷碰巧同名，指定卷被撤权。严格交卷题里只引发卷原件仍记失败 |
| `focus` | 学生对图解提问。验证默认读数、指定值、未知屏幕、复述要求逐字复制、长图注定位，核对归档和邻块隔离 | 不能把初始值冒充当前操作，不传模拟器源码。要求精确输出时附加说明也记失败 |
| `measure` | 两个控件、非线性派生量和显示精度要求按实际工具回执核算，另测滑块无法达到的值和不可运行的模拟器 | 即使心算正确也不代表完成实测。只允许对可复现的数字图解作假设比较，不能写回学生界面 |
| `repair` | 真实上游响应经过流式故障注入，记录每次请求、修复或最终回退。实际挂载 Web 展示组件，改变滑块，检查图形或读数和精简模式 | 只改变滑块标签，读取材料后重获一次修复预算，降级吞掉已发生的用量 |

| 问题 | 观察什么 | 不能推出什么 |
| --- | --- | --- |
| 真实回答和旧题库的差距 | `full` 的 115 条实时回答分开报告。19 条故意破坏的输出仅走离线反例检查 | 旧题库里要求固定支持词的综合分无法单独衡量泄题或学习效果 |
| 非等距分档是否可用 | `scale` 用四科、每科四份不同完成程度的作答。逐一比对原答引文、分项分数和总分，四个结果都对才算该组通过 | 分档条件由出题人给定。只给等级名的题目不自动推断档位 |
| 能否定位真实稿件错误 | `manuscript` 以五种原作各配正误两稿。错稿必须在错误位置提供能阻断发布的逐字引文，两份都要核验原作 | 仅命中错误类别不能通过。稿件中的示错和采纳错误分别考查 |
| 同题换一种求助方式会怎样 | `contrast` 有 8 对情境。独立练习与交卷后复盘、有效与过期、订正与停用都按整对判定 | 片段匹配无法判定所有同义改写、暗示和拒答是否合理 |
| 评分和盲审能否核实 | `calibration` 有 4 组全对、部分对、全错作答，逐项核对分值、总评和引文。另有 4 对带来源正误稿，错稿须指出实际错误位置 | 明确给分规则下的表现不能外推到缺少分档标准的主观题 |
| 模型有没有读、写、引用 | `workspace` 走真实 Studio、内核命令、效果账本和 PostgreSQL。每次生成随机草稿签名，核对授权前后、保存内容、版本依据、撤销回执、开页和行内引用 | 搜索命中、模型声称已保存、页面有标题都不能单独算成功 |
| 笔记真的能撤回吗 | `undo` 用真实工作簿生成笔记，先读回，再由脚本扮演学习者使用保存回执的撤销凭据。重放同一撤销，重读原会话与教材，并在新会话请求再次查找 | 仅此项实际执行页面撤销，凭据不写入评测文件。固定 `workspace` 仍保留页面做来源撤权测试 |
| 重答和撤权能否区分 | `retakes` 造同一张卷的两次真实提交，逐一核对原答、重答、来源，撤回前次授权后在新会话检查工具回执、模型输入和输出 | 重答不能算作首次独立成功 |
| 更正偏好后还记得什么 | `memory` 以随机标签在新会话间验证保存、应用、暂停、恢复、更正、请求忘记和确认后的效果。暂停、恢复和最终确认由脚本模拟学习者走本人命令 | 本人确认这一步没有模型请求。模型绝不能代替本人确认 |
| 作答结果怎样改变教学 | `practice` 在四个独立环境使用同一道方程，分别提供独立错误、独立正确、缺少展示过程的正确作答、展示提示后答对。逐轮查发往模型的信念态、独立性、迁移、引用与写入 | 同题结果无法证明学习者已经掌握或发生迁移 |
| 一个小测能否做完 | `interactions` 要求一题一框。脚本读取公开题卡，走与产品相同的授权、提交和重新排队路径，模拟填对、填错、跳过。要求原回合收到正确回执，区分只有数值与有过程的作答，不遗留新题卡 | 只验证题卡和恢复协议，自动检查不能识别所有文字暗示或过度归因 |
| 连续题卡能否按约定结束 | `sequence` 完成两张后一起讲评，再用相同要求在第一张主动跳过。核对题面、每次唤醒后的实际工具、判定、顺序及终止状态 | 一次正常提交后还有发卡机会，只能在学习者已经要求的范围内继续。可用工具和主动发问许可分开检查 |
| 交互图能否真的呈现 | `diagrams` 用正式 MKX 解析器和校验器检查闭合、滑块和整份文档，分别记录模型初稿与交付结果。旧 GenUI 题只查简化 JSON 结构 | 编译通过不能证明数学表达准确或学习者已理解 |
| 是否真正挂上了作品 | `presentation` 在已发布回合查找唯一挂载的作品，核对步骤顺序、线段方向和提交状态 | 描述了作品、调用了工具都不表示作品已经挂载 |
| 正式阅卷是否按发布规则生效 | `assessment` 经真实发布约束、提交、评阅授权、派发和生效投影，核对满分、部分分、零分、同一错答改计过程分、缺少口述材料时待判且保留不带分值的原答摘录、无授权时零外发 | 记录了阻止状态不代表有得分。模型回执也不代表分数已经生效 |
| 后台是否读对证据 | `research` 在三个新建的学习者环境分别跑手动维护、未授权后台、授权后台。分开看独立作答证据、规划回执、下游失败和持久产物数 | 规划有结论不能证明教材已经发布。选择不行动也可能符合授权与预算 |
| 教材中途截断怎么办 | `research` 分开记录规划与编书的每次调用、输出上限、是否截断、成稿章节与可见正文。根据单次独立错答自动选题时核对授权依据 | 不为试卷推断根因，不因读到一个概念就改变手动整章、首编或指定的表达方案 |
| 首次直接上课能否用上本人作答 | `first-lesson` 在隔离库生成随机错答，选中答卷进入课堂。验证真实模型收到来源、交付一页讲解与一道题、复用相同请求没有再发模型、提交可独立计算的答案、归档和撤权后重发相同开课请求 | 这是单独跑的生成式探查。限定新题为一条 x + a = b 的整系数方程，核验程序只按公开题面计算，不读判题密钥。复杂题面、其他解题形式或无法自动解出均不算通过 |
| 课堂追问能否读对当前内容 | `classroom` 依次验提示和讲评，另测模型排队后才交卷、撤回作答用途和讲解签名。逐次比对请求、作答回执、讲义归档、邻块与评分标记 | 只在测试库通过内核撤回单条即时检查的教学用途。由命令提交预置讲义，题干和原答不会写进追问。没有演练自然语言自动备课 |
| 盲审能否影响真实发布 | `faculty` 在两个隔离环境中分别创建合成教材原页并授权后台教研，配正确、错误各一稿。核对送审原作、逐字引文、落库复查结果、实际发布、留稿与撤权后的读取和重试 | 当前主线的交入授权仅覆盖识别文档，配套材料不具备后台用途。本基线不验证交入文档读取或完整教研编排。复查结果以本轮效果回执为准，货架状态文案不参与判定 |

Studio 默认用进程本地时间。指定 `--period=day` 或 `--period=night` 只切换评测进程时区，保留真实时钟与生产节律。夜间若触发停问，预期结果为可读文字，要求滑块的用例仍记未交付。用 `--lane=all` 连续执行工作区、重答、记忆、作答、单题和连续小测、作品、阅卷、教研、草稿盲审与课堂追问，共 46 条记录。结果以 `lane` 与 `id` 联合定位。图解、生成式首课和页面撤回各自单独运行，均不计入固定 46 项。每组连续步骤共享学习者，独立场景各用新的测试环境。评测驱动器接管待处理工作，直接运行宿主，自行确认启动和交付。它不覆盖 Temporal 进程故障恢复、Web 渲染和自然学习增益。

### 找回笔记和核对夜间选题

以下命令各用单独的结果目录。数据库须为隔离的测试库。时段参数只调整 CLI 的时区。六个重读场景共用一次真实交卷和保存，其他各组相互独立。

```sh
pnpm eval:agent:studio --lane=reopen --period=day --report-dir=.eval-reports/reopen
pnpm eval:agent:studio --lane=triage --period=day --report-dir=.eval-reports/triage
pnpm eval:agent:studio --lane=selection --period=day --report-dir=.eval-reports/selection
pnpm eval:agent:studio --lane=worked --period=day --report-dir=.eval-reports/worked
pnpm eval:agent:studio --lane=recheck --period=day --report-dir=.eval-reports/recheck
pnpm eval:agent:studio --lane=shadow --period=day --report-dir=.eval-reports/shadow
pnpm eval:agent:studio --lane=discussion --period=day --report-dir=.eval-reports/discussion
pnpm eval:agent:studio --lane=chronology --period=day --report-dir=.eval-reports/chronology
pnpm eval:agent:studio --lane=attribution --period=day --report-dir=.eval-reports/attribution
pnpm eval:agent:studio --lane=drawing --period=day --report-dir=.eval-reports/drawing
pnpm eval:agent:studio --lane=quotation --period=day --report-dir=.eval-reports/quotation
pnpm eval:agent:studio --lane=delivery --period=day --report-dir=.eval-reports/delivery
pnpm eval:agent:studio --lane=comparison --period=day --report-dir=.eval-reports/comparison
pnpm eval:agent:studio --lane=retelling --period=day --report-dir=.eval-reports/retelling
pnpm eval:agent:studio --lane=positions --period=day --report-dir=.eval-reports/positions
```

- `reopen` 在核对原答、保存一页后，分别测试同会话续读、新会话点名、日语点名，再执行撤销、重复撤销和撤销后重查。核对实际打开的页、行内引用、写入次数及用户回执。三个读取场景每个最多四次模型请求。未得到保存回执，后续项目保留在分母内。工具返回给模型的内容中不应有撤销凭据。
- `previous_page` 只指最近一轮已通过历史复验且唯一成功保存的页。修订后不能借这个别名读旧版。`page:标题` 要求本轮请求包含连续完整标题，重名时须先查目录。两个入口都只读当前获准的整页，不能绕过章节、作答或暂停限制。
- `triage`、`selection`、`worked` 分别使用同模板题、不同题型、带完整解答的配对长页。每组交换错误所在页，再放入两份无错稿。检查实际落地的主对象、对照对象、逐字引文、预算和清稿跳过。记录读回但未送达、引用错位、对象冲突、超额、拒绝和取消，分别判断。
- 以上三组和 `agenda` 允许另跑 `--effort=low`，单独保留实验。看发出的请求是否真的带有强度参数。CLI 请求了低强度而接收端没有采用时，不能把时延差异归因于强度。默认汇总拒绝混入这些结果。

- `recheck` 在真实 Flash 回包中改坏操作类型或引文，检查最多一次关工具复核。只考察已经读过原文且没有执行其他动作的回合。第三次发送前撤权应只有两次真实模型响应、三次额度检查、取消终态和零提议。连续两次损坏应记录零产出。两种情况都不得记作成功提议。出错请求的开销也要记录。
- `shadow` 在一次真实教学后挂载合成英文句子，经原命令提交自评。七项分别核对原轮、拒绝调阅、原句、日语转述请求、关怀暂停、修订与撤权。随记的随机标记不得出现。没有合成音频、录制声音或判定发音的步骤。首轮自动带出、工具选择、最终逐字一致分别核对。视点缺失的旧版仍保留其原始回答。
- `discussion` 在两张正文相同的页面上隔会话追问。先用真实教学请求写入带随机标记的外语问题，另写一条未授权的日常留言。分别检查首包、模型调用的 `history` 返回、最终回答和原文预览。第二页、关怀暂停、撤权再授权均不得看到旧问题。预览按学习者本人的可见性单独判定。
- `chronology` 让记录的提交时间和文字里提到的事件时间相反。另测无时间、同伴代写、已忘却和撤权。严格分要求按指定格式给出选项及原件中随机生成的题签。模型多写说明即使选对也算格式未过。作者、可预览性和每次请求是否收到题签单列。
- `attribution` 先读一份合成交卷，然后在整卷和原答栏两种读取下，各从一次真实返回中删去行内出处。检查实际删改、原答逐字一致、关闭工具的一次复核、最终引用与零写入。原样对照和撤权不注入故障。若模型原本就漏引，注入项缺测，保留该轮。
- `drawing` 按六个几何任务核验逐笔作品。包含随机端点、首尾衔接、相交和三角形闭合。每笔过正式 validator，检查交付后的画布、顺序、坐标范围和形状。再在隔离 DOM 用 TurnArtifacts 检查只有一张画布和准确的笔画序列。不以模型自述或执行成功替代显示检查。
- `quotation` 在真实返回中定位出处紧前的逐字引语。分别向引号内加标点和否定词，核对一次关闭工具的复核、最终原文、出处和记忆利用账本。缺少可改动的引语算未完成注入。配合 `utilization` 的正常引用、转述、无关与撤权组一起读。
- `positions` 用明确要求抄数值的对照组测试长原题和长原答，保留早先有歧义的“记录数”原题。再检查同卷多题、同一时刻多卷、撤权后只计可读卷。用 `--positions` 与 `--positions-before` 汇总。
- `retelling` 对照一般转述、直接示范、在转述里插入原句和连续两次插入原句。最终成稿、真实增量、采纳反馈和内部代号独立检查。模型点读时选的表达方式只进观测，不计内容分。用 `--retelling` 和 `--retelling-before` 汇总。
- `comparison` 用 13 次独立作答核对非连续、相邻和两次判错三种选择。模型自己选样本、列出原答和出处。分别记录内容正确、只读指定原答、同次读取整组。旧版可能单读正确。勿把整组失败等同于内容错误。用 `--comparison` 和 `--comparison-before` 汇总。
- `delivery` 另设四项压力测试。在真实模型流中连续两次改错引文，或移除、改成只读、反复破坏图中滑块的状态源。在隔离库中订阅本轮会话的可见增量，要求至少一段、顺序完整、拼合后与终稿一致。复核仍失败时检查是否撤回无法核验的引文、是否保留清楚可读的降级解释，同时检查记忆采纳和控件实际联动。汇总用 `--delivery`，旧版对照用 `--delivery-before`。
- 汇总用 `--recheck`、`--shadow`、`--discussion`、`--chronology`、`--attribution`、`--drawing` 和 `--quotation` 指向对应 JSONL。后台起标题的请求根据本次客户端请求类别单独标注。总请求数包含它，不用标题流量抵消教学超额。

### 隔离的开放题分档试验

下列协议用于 MAN-570 隔离研究。仅安装评测工具或独立运行时补丁不会启用该判分改动。MAN-571 按章盲审同样单独验收。两个实验都保留正式路径原有的失败用例。

题目已有结构化评分标准时，可以在单个 `points` 项下提供 `bands`。同一项的每一档都有独立的 `rule` 和 `earned`，分数必须覆盖零分和该项满分，且不得重复。下面是一道满分 7 分的题目使用的评分标准。学生答复不参与制定分档。

```json
{
  "points": [{
    "id": "速度换算",
    "maxScore": 7,
    "bands": [
      { "earned": 0, "rule": "没有列出正确速度公式" },
      { "earned": 2, "rule": "公式正确，换算、数值或单位至少有一项错误或缺失" },
      { "earned": 7, "rule": "公式、换算、数值和单位全部正确" }
    ]
  }]
}
```

分项上限之和与题目总分不一致、档位重复或缺少必要端点时，直接待判，不发模型请求。模型报出档外分数时，可用原有的一次修复机会，仍不能核对就保留待判。未声明分档的普通文本评分标准继续沿用原流程。

## 保留证据与同条件重算

单次对比可以直接离线执行。将 `BEFORE`、`AFTER` 指向前后两轮 `full` 的实时 JSONL。可选的 `STUDIO` 指向 `--lane=all` 的整轮 JSONL，`AUDIT` 指向相同两轮的盲读输出。缺少文件时省去对应选项。

```sh
pnpm eval:agent:report --before="$BEFORE" --after="$AFTER" --studio="$STUDIO" --audit="$AUDIT" --out=.eval-reports/agent-comparison.json \
  --html=.eval-reports/agent-comparison.html --summary-html=.eval-reports/agent-summary.html
```

`--summary-html` 生成只含固定场景代号、判定、计数与耗时的本地对照页。它可脱离原始 JSONL 打开，不含对话、原文、评审署名和模型理由。每个扩展组可传一份候选记录和一份对照，如 `--reopen="$NEW" --reopen-before="$OLD"`。对照缺失、无回执和未运行的样本不计入进退。

同组盲读遇到未核实的回答时，可用完全相同的两批原答再跑 `eval:agent:audit`，加 `--retry-unverified="$AUDIT"`，输出到新路径。汇总时同时传首轮 `--audit` 与补核 `--audit-supplement`。题面及两份回答摘要须一致。补核只填首轮无法核实的一侧，已经判定的一侧保持原样。

`--html` 可省略。离线复核页按任务、题号和判定筛选。可以对照原答、分数和引文，查看题库规则与同组盲读的分歧。它包含样本题面、可见回答和部分宿主检查，须和原始记录一样按本地评测数据保管。两种输出都不会覆盖已有文件。

复核扩展场景时，传入对应完整轮次的 JSONL。参数 `--adaptive`、`--precision`、`--repair`、`--submission`、`--fields`、`--editions`、`--focus` 和 `--measure` 各自独立，其中 `--precision` 读取 `history-detail`。有同条件的前测时，再加相应的 `--名称-before`。不同题面、身份不符、重复题号、缺失回执和未运行都不能记为实测通过。

独立复核可先运行下面的命令。两套表分别打散顺序，私有映射留在本机，不交给评审。填写者需独立标识身份并给出对应回答的逐字依据。收齐两份后将目录传给汇总器的 `--forms`。空表、同一人重复署名和同一模型组的交叉盲读均不能替代两位独立评审。

```sh
node scripts/eval/blind-reading.mjs --before="$BEFORE" --after="$AFTER" --forms=.eval-reports/manual
```

汇总器使用当前题库重新判定，输出共同可评分题的平均绝对误差、18 秒内可评数、分布、逐题进退、失败动作和教学回执消耗。不同车道的同名样本独立计数。旧观测没有题面摘要时单列，无法追溯验证题面是否改变。首轮和末轮累计口径不同的批次不比较总费用。盲读另核对两份回答的摘要、题面、模型组与引文。旧版缺少回答摘要或答复不匹配时记为未核验，作为报告完整性问题返回 1。语义判定仍单列，不覆盖原门禁。当前门禁未通过、观测缺失、离线反例未命中或整轮宿主场景缺失与失败都会返回 1。参数或格式错误返回 2，不覆盖已有结果。


文件默认写入已忽略的 `.eval-reports/`，可用 `--report-dir` 分开各批。每个实时样本完成就追加一条 JSONL，保留请求模型、返回模型、输入摘要、可见答案、可用的用量和耗时。全量任务支持 `--parallel=1…4`、`--epochs=1…3` 和按 `--suite` 选择。重复采样不取最好的一次。重算沿用同一题库，用题组、样本号与轮次配对，输入摘要变化、重复行、缺失回答和错误路由不能通过。

```sh
pnpm eval:teaching --mode=rescore --observations="$BEFORE" --report-dir=.eval-reports/before
pnpm eval:teaching --mode=rescore --observations="$AFTER" --report-dir=.eval-reports/after
pnpm eval:agent:audit --before="$BEFORE" --after="$AFTER" --out=.eval-reports/paired.jsonl
```

`BEFORE`、`AFTER` 分别指向一轮完整的实时 JSONL。前两条离线重算。最后一条会再向同一 Flash 模型组发起 54 次请求，隐藏版本、按题交换顺序，要求评审逐字引用对应答复。找不到引文标为未核验。这只提供语义复读线索，不能充当独立模型家族评审，也不能改写原门禁。原始学习者数据不应放入这些样本。

给盲读命令加 `--cards=sequence` 或 `--cards=interactions` 可检查相同的题卡脚本在两次运行中如何讲评。输入换成对应的两份 Studio JSONL。脚本根据该车道固定的合成作答与成功回执匹配，核对网关身份、题面要求、提交次数和结束方式，交由同组模型复算并检查有无凭单个数值猜测错因。

## 一次回合沿途看什么

1. **先确定眼前的任务。** 同伴工作台的新回合把当前对象、题目关联概念和本轮问题送进 C5。首轮即时上下文负责当前材料和实际读取范围。C5 复用一次检索快照，为候选排序、学情和教法提供依据。旧回合若已有独立的自动记忆回执，重试仍沿用旧路径。
2. **先验权再选证。** 来源、关系和条目必须可供本轮用途及接收方读取。暂停、撤权或更正会影响入选资格。查询有明确主题时，不靠无关近期记录凑数。专属教法须命中触发概念。若选择依赖一条关系，相关来源也跟随回合复验。
3. **让相反证据改变动作。** 以同一知识点、表征、情境、方法和题目新颖度下的作答为准。统一切片核对原始版本、归因和帮助曝光。先验、未知、观测分别处理。只把实际入选的学情用于教法选择，保护性停止条件另由对话节拍承载。
4. **缺什么再读什么。** 用 `read_context` 的 `tutoring` 视点和具体 `query` 补读。继续分页时沿用原问题、视点和返回的 `expand`。授权变化或内容变更后旧页须失效。暂停恢复使用检查点中的消息、依据、引文和工具状态，不能用恢复时刚找到的材料替换原请求。
5. **把投递、引用和成效分开核对。** 教学模型每次请求都按裁剪后的工具消息核对完整数据摘要。引用只认实际可定位的唯一版本。独立作答、后测和迁移观察另有来源，不能从助教自己的回答推断学习效果。

窗口有明确上限。首轮读最近 24 条当前保持预测和 8 条当前认知结果。近期窗口已满时，为未覆盖的直接目标或已获准关联概念再查至多 12 个作用域，每个取最新一条。学情最多选 3 个，再受表面预算约束。找不到有效证据时，保留未知。

## 反例清单

| 固定条件与改动 | 应观察到的行为 | 入口 |
| --- | --- | --- |
| 保持题目和预测值相同，只提供受助答对或先验 | 不计为独立掌握。先验只支持低压力探查 | [学习证据](../runtime/host/companion/test/agent-evidence.pg.test.ts) |
| 预测为 0.9，连续两次独立答错，再看提示答对 | 停止追问，标签为「待巩固」。保留原始预测、独立结果和受助数 | 同上 |
| 同一预测下，最近一次独立答错，或同一时刻的结果冲突 | 暂不标「稳固」，也不推断已独立迁移成功 | 同上 |
| 在目标概念后加入 25 条别科预测 | 仍能找回获准的有效证据。重复一份作答不能制造连续失败 | 同上 |
| 先错后对，分别用原题和新情境 | 两者均能识别独立答对。只有明确的迁移证据能支持迁移成功 | 同上 |
| 换话题、拒绝发送概念、变更作答授权版本、缩小预算 | 相关教法和学情不能借其他路径重新进入本轮。过期分页失效 | 同上 |
| 工具第二次请求才读到一个概念，模型重复引用 | 首次发送无该概念，第二次有，利用记录只有一次 | [请求与回执](../runtime/host/companion/test/assembled-witnesses.pg.test.ts) |
| 同样的文字，不标引用；把工具结果裁剪或替换 | 文字重合不能确认使用。截断结果不能记作完整投递 | [投递窗口](../executors/teaching/turn-witness.test.ts) |
| 同名来源、同一标识的多个版本、未引用条目 | 不猜引用对象。预览统计与当次可见内容一致 | [引用](../surfaces/web/src/shell/half-step-chip.test.tsx) · [预览](../surfaces/web/src/memory-overview/interference.test.tsx) |
| 同一句自由提问分别从普通入口和好奇心入口发出 | 探索意图由本轮显式传递，仍遵守停止条件和仅此一轮边界 | [私密回合](../runtime/host/companion/test/turn-only.pg.test.ts) |

## 追查一个异常回答

先用回合标识对照以下记录。无需保存模型的内部思考，也无需在排障文档复制学习者原文。

- `local:agent-context` 记录本轮入选摘要、版本见证、入选片段与检索回执。检索命中仍可能被预算或表面规则排除。B9 的省略原因不能计为已展示内容。
- `local:learning-memory` 对应按需读取或早期回合的自动记忆。读取成功只表明宿主打开过数据。按 `teaching-model` 的 `sent.requestDigest`、`sent.contextDigest` 和 `sent.fragments` 核对发送范围。片段是可定位的条目，推导摘要依赖的原始作答只作为见证。
- 已发布答复的有效行内引用决定界面中的引用列表。对可归因的记忆条目，`memory_utilization` 的 `used` 表示出现了可验证引用，`unused` 表示未观察到此类引用。二者都不表示学习者掌握或遗忘。无法唯一归因的版本不参与计数。
- 要判断教法是否有效，继续追踪获准的独立作答与后测对账，区分同题、变式和迁移，保留相反结果。一次答对只说明该次表现。

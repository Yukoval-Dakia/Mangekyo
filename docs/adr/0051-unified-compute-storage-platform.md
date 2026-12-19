# ADR-0051　Kagami（镜心）：统一计算与存储平台与去孤岛架构

2026-12-17｜已采纳平台路线（[MAN-637](https://linear.app/yukoval-studios/issue/MAN-637)）。
Owner 裁定该平台及去孤岛架构正式定名为 **Kagami（镜心）**。
契约变更逐阶段评审。本文中的表、接口扩展和性能数值均为目标，生效以各阶段验收为准。

适用范围为单机 PostgreSQL 18 上的学习者账本、命令、增量计算、统一读取与恢复。依据 [PRD](../PRD.md)、[架构规范 §2、§5](../ARCHITECTURE.md)、[ADR-0005](0005-serialized-writes-learner-clock.md)、[ADR-0007](0007-temporal-durable-execution.md)、[ADR-0008](0008-data-lifecycle-and-erasure.md)、[ADR-0013](0013-module-five-primitives-and-host-assembly.md) 和 [ADR-0046](0046-offering-surface-plan.md)。与拟 ADR-0047、0049、0050 约定接缝，不预先批准其独立功能或授权变更。契约清点基线为 `63604993ef43247de36c4e6b56405c97fc41a7e0`。

## 1. 问题与决策

同一份材料、作答、批改和认知判断在今天、课堂、同伴、材料、我以及前后台 Agent 之间反复装配。宿主读取全量记录流后再做关联、权限和排序，造成深档案延迟，也使扫描窗口决定哪些历史证据有资格参与判断。典型反例包括教材货架加载完整记录流、交卷提示读取全局错因再逐题开快照、因 `windowTruncated` 跳过掌握度合成。

Kagami（镜心）采用单一事实账本、八张可重建物理投影和统一的同步撤权屏障，各领域沿用同一套授权与生效协议。
保留 PG18、学习者串行时钟、Temporal 唯一耐久恢复权威、六类逻辑记忆权威和九大平台原语。
放弃按领域建库、独立图数据库、长期缓存整份学习者档案和各宿主自行维护索引的路线。新增成本是写放大、磁盘、回填和代次管理，必须和读取收益一起测量。

### 1.1 权威与所有权

- 领域状态唯一权威为 `facts` 当前头及 `fact_revs` 追加修订。更正、归并、撤销均追加历史。永久删除与授权的不留存销毁按 ADR-0008 优先。禁止将“不可变”解释为永久保留敏感数据。
- `commands/proposals` 记录幂等、采纳、确认和撤销，`derivations.manifest + slot_state` 决定推导生效，`work/work_waits/work_outbox` 和 `effects` 决定执行与费用。授权连续性、独立防复活凭据和删除代次沿用原权威。八表不拥有新业务决策、授权、收费事实或仅存一份的游标。
- 任意一表、全部八表或任一代索引均可丢弃。以仍获准保留的账本、决定、见证及生命周期凭据重建，同一输入版本、用途、接收方和 `asOf` 下，返回相同可见身份、关系、证据和结论。重建不重发通知、不重跑付费效果、不恢复已擦除内容。不能从账本推出的状态先经所属域命令或原执行协议持久化。
- 模块只允许 `facts/` 纯模式与索引字段提取声明、`commands/` 写入意图、`derivers/ + slots/` 推导和采纳、`views/` 只读组合、`blocks/` 呈现。零领域表、零 SQL、零直连、零模型 SDK、零新增第六构件。事实、命令、推导和槽位保持一级装载，私有实现不导出。跨域只用真实公开的事实、槽位、视图及内核和契约包。跨域修改由宿主装配所属域命令，不能从一个域直接改另一个域。
- 内核维护物理表和受控批读。DDL 进入版本迁移，业务 SQL 收口于现有内核允许入口。宿主只装配身份、快照、命令和外部副作用。Python、连接器、模型和 Temporal 各守原执行器边界。禁止在宿主、Web 或 Agent 开第二套图遍历、授权或调度服务。

### 1.2 三种关系不可互代

| 关系 | 记录位置 | 变化语义 |
|---|---|---|
| 语义关系 | 已确认的领域边或显式结构引用投影到 `object_edge` | 表达考查、讲解、纠错、反链等含义。可导航不等于有权读取，不自动构成认知证据 |
| 证据依赖 | `dependency.role=evidence`，由原始见证和 manifest 提取 | 更正、反证、申诉、成员资格和算法变化使相应判断失效或落后 |
| 访问依赖 | `dependency.role=access`，覆盖正文、摘要、计数、排名、外发和衍生成品 | 任何必要来源失权即阻断相关交付。不能沿语义边向邻居传递授权 |

例如撤回一张试卷后，立即屏蔽依赖它的错因提示及教材摘录，保留独立存在的概念、其他试卷和由其他来源独立支持的结论。混合摘要须以剩余合格证据重算后重新发布。

### 1.3 Kagami（镜心）唯一存储/计算/管理平台铁律

[MAN-677](https://linear.app/yukoval-studios/issue/MAN-677) 将以下约束纳入 CI。
存量数据与今后六大支柱、Wave C、Wave D 的所有存储、计算和管理能力都必须通过 Kagami 接入。
禁止各域另建账本、缓存学习者档案、自管持久化或独立维护派生状态。执行器只消费授权切片，结果经内核既有生效协议提交。

`@mangekyo/kernel` 在 Kagami 内统一管理两个层次。

- **不可变权威主账本层**包含 `learners`、`facts`、`fact_revs`、`commands`、`proposals`、
  `derivations`、`slot_state`、`work*`、`effects`、`durable_jobs*`、`agent_checkpoints`、
  `tombstones`、`erasure*`。追加历史、可变工作状态和永久擦除遵守 §1.1 的各自协议。
- **可丢弃投影层**包含 `object_head`、`object_part`、`object_edge`、`evidence_event`、`dependency`、
  `scope_member`、`projection_head`、`change_set`。丢弃后只能按当前权限和有效见证从主账本重建。

P4 将 `record-flow.ts` 的热路径逐项切到有界投影读。P5 拆除 `adjacencyCache` 并将 `working_todo_events`
的独立管理路径迁回内核统一协议。P6 按 §8 清零旧调用、影子双读和过渡例外，保留必要历史与撤权屏障。

`pnpm check:structure` 执行三条语义棘轮。新增能力必须复用平台，既有例外不授予同文件新增旁路的权限。

- `kagamiSingleSchemaOwnership` 硬上限为 0。新建表、临时表和物化视图的语句只准放在内核指定的权威文件中。
  现有 `studio_turn_stream` 仅保留原有 UNLOGGED 传输表，禁止新增同类存储。
  检查覆盖 `SELECT … INTO [TEMP | TEMPORARY] [TABLE]`，并在文件内折叠字面量、常量成员、
  顺序赋值与 `+=`、模板、`concat` 和 `join`。静态 AST 无法确定运行时入参、外部输入或跨函数拼出的
  SQL 全文。评审须追溯这些动态来源，建表权限仍归内核。
- `noAdHocDataCaches` 硬上限为 0。宿主与执行器不得新增模块级可变集合缓存，宿主不得私写本地文件。
  检查模块级容器的重赋值、属性链写入及可变空对象或空数组的导出。导出空常量须用 `as const` 或
  `Object.freeze`。只读常量表、请求内临时集合可用。存量运行态按文件和绑定名登记，音频与清理写入逐调用登记。
- `noBypassKagamiFullScan` 初始上限为 87。宿主有 19 处 `load*RecordFlowSnapshot` 调用和 68 处
  未显式指定 `ids` 或 `limit` 的 `listLiveFactRows` 调用。仅按类型、用途过滤或可选展开仍计为无界。
  显式为 `undefined` 或可能被后续展开覆盖的字段不能作为上界。`limit` 须为有限正数。
  回调、间接调用、透传和再导出同样受检，类型引用与声明本身不计数。
  每次拆除旧路径须同步下调基线。基线不得高于 87 或基准提交的值，即使 ADR 提及该键也不得上调。
  禁止新增或用别名、二次封装规避。

## 2. Kagami（镜心）八张内核物理投影的最小契约

以下给出关系模式和必要的访问方向。每一项均为 PG18 物理表。复用已有事实头、槽位头、检索与 outbox 的原始值，只在投影保留有查询价值的列和定位键。不得另建同名业务写入口。

**公共列约定**　下文 `L` 展开为 `learner_id text NOT NULL`，`B` 为 `build_id bigint NOT NULL`。每表均有 `L, B, extractor_version integer, changed_tick bigint`。所有主键、唯一键、复合索引和跨表连接都带学习者前缀，跨投影连接再限定同一 B。B 是可丢弃的物理构建代，区别于访问代次、工作 generation、逻辑 tick 和算法版本。主键列非空。带问号的列可空，缺失维度以受限键中的显式类型区分。事实 ID、推导 ID、种类及受限键用 text，修订用正 integer，代次和 tick 用非负 bigint，时间用 timestamptz。索引以下用 `I` 表示，唯一索引用 `U` 表示。

事实见证为 `(L,id,rev,access_epoch,mode)`。槽位见证为 `(L,slot_type,slot_key,derivation_id,mode)`。内部定位键使用确定性、无歧义的类型化编码，不以自然语言、内容散列或数组序号充当身份。多态引用须能还原完整键并在同一 L 下批量复核。若为分区或短键做编码，必须证明无碰撞或回查原键。无正文的索引元数据也受用途、暂缓与擦除限制。

### 2.1 `object_head`　对象当前目录

- **主键** `(L,B,object_id)`。列含 `fact_type, kind, subkind, current_rev, access_epoch, lifecycle, sticky, parent_id?, created_tick, due_at?, authority_ref`。来源为事实头及当前修订的纯声明。状态可表示不可用，目录命中本身不构成访问许可。
- **索引** I`(L,B,kind,changed_tick DESC,object_id)`，I`(L,B,parent_id,kind,object_id)`，I`(L,B,due_at,object_id) WHERE due_at IS NOT NULL`。列表仅开目录与允许的摘要，历史修订按见证回账本。

### 2.2 `object_part`　版本内稳定地址

- **主键** `(L,B,object_id,object_rev,part_kind,part_id)`。列含 `access_epoch, parent_part_id?, ordinal, locator, format_version`。块、题位、片段和区域只存原修订内定位信息。正文与二进制留在原件或受控 Blob。不同修订保留同一逻辑 part 身份，删除后重建的新块不得复用旧 ID。
- **索引** I`(L,B,object_id,object_rev,part_kind,ordinal,part_id)`，I`(L,B,object_id,part_kind,part_id,object_rev DESC)`。旧稿没有稳定地址时返回未映射，由所属域补写可重放的映射，禁止按相似文案静默漂移。

### 2.3 `object_edge`　语义关系与双向反链

- **主键** `(L,B,edge_id,edge_rev)`。列含 `relation, from_id, from_rev, from_epoch, from_part?, to_id, to_rev, to_epoch, to_part?, edge_epoch, basis_ref, state, valid_from_tick, valid_to_tick?`。两端分别保留引用模式和可选部件种类。隐式结构边以已存来源身份及稳定关系键重建。显式关系仍以所属域事实为准。
- **索引** I`(L,B,from_id,relation,to_id,edge_id)` 与 I`(L,B,to_id,relation,from_id,edge_id)`，当前边均限定 `valid_to_tick IS NULL`，U`(L,B,edge_id) WHERE valid_to_tick IS NULL`。逐边验证边自身、两端及 basis 后才参与计数、排序和展开。

### 2.4 `evidence_event`　题位级有效证据

- **主键** `(L,B,event_id)`。事件身份由来源类型、事实 ID、修订、访问代次、稳定题位或部件、概念及事件种类确定。列含 `source_id, source_rev, source_epoch, activity_id, item_id, concept_id?, event_kind, occurred_at, order_ref, help_level, independence, grade_ref?, grade_rev?, grade_epoch?, eligible, supersedes_id?, basis_ref`。同一观察的多个来源指针须先还原到原件见证，再归到同一规范观察键，修订替换旧贡献。未定位概念仍保留未归类状态。
- **索引** I`(L,B,concept_id,occurred_at,order_ref,event_id) WHERE eligible`，I`(L,B,activity_id,item_id,event_id)`，I`(L,B,source_id,source_rev,source_epoch,event_id)`，I`(L,B,grade_ref,grade_rev,event_id)`。生效批改、申诉、帮助暴露和订正改变资格。受助、独立、迁移分轨，模型摘要不能增加样本数。相同时间沿用生产算法规定的引用顺序。

### 2.5 `dependency`　输入与输出的正反依赖

- **主键** `(L,B,output_kind,output_key,output_version,input_ordinal,member_ordinal,role)`。列含 `input_kind, input_key, input_version, mode, purpose, input_epoch?, part_id?, scope_id?, watermark?, recipient_scope?, selection_epoch?, basis_ref`。输出版本区分候选、已生效推导与成品修订。输入版本保存事实修订、推导 ID 或范围水位。每个 range 有一条头记录，即使成员为零也登记，另存每个成员见证。序号仅用于还原原始清单。
- **索引** 主键支持输出查输入。反向 I`(L,B,input_kind,input_key,role,output_kind,output_key,output_version)`，I`(L,B,scope_id,watermark,output_key) WHERE scope_id IS NOT NULL`，I`(L,B,input_key,part_id,role,output_key) WHERE part_id IS NOT NULL`。查失效先按稳定输入身份定位，再比较版本、模式和用途，禁止只按新 rev 查旧依赖。候选登记同事务写依赖，保留原始 manifest 作审计基准。

### 2.6 `scope_member`　范围成员资格历史

- **主键** `(L,B,scope_id,slot_type,slot_key,valid_from_tick)`。列含 `valid_to_tick?, eligible, current_id?, eligibility_tick, member_changed_tick, scope_version`。范围身份取规范化的类型、谓词、用途与作用域。区间左闭右开，同一成员不得重叠。缺少 current 的合格成员必须有行。
- **索引** U`(L,B,scope_id,slot_type,slot_key) WHERE valid_to_tick IS NULL`，I`(L,B,scope_id,eligible,changed_tick,slot_key)`，I`(L,B,slot_type,slot_key,scope_id,valid_from_tick)`。只物化声明支持的范围。历史资格无法重建时从可证明的水位启用，较早候选回原 manifest 全量校验或拒绝重算，不补造历史。

### 2.7 `projection_head`　可消费结果与覆盖水位

- **主键** `(L,B,slot_type,slot_key,scope_key)`。列含 `derivation_id?, generation, input_tick, effective_tick?, algorithm_version, schema_version, lifecycle, freshness, coverage, validated_auth_tick, deletion_generation, next_due_at?`。scope_key 隔离用途和实际授权范围。由生效槽位与工作状态重建，值留在原推导。影子结果永不占据生产 current。
- **索引** I`(L,B,slot_type,scope_key,coverage,input_tick,slot_key)`，I`(L,B,derivation_id)`，I`(L,B,next_due_at,slot_type,slot_key) WHERE next_due_at IS NOT NULL`。发布只接受匹配当前工作代次和输入见证的结果。较晚完成的旧任务不得覆盖新头。覆盖度、业务 unknown、工作等待与内容新鲜度分别表达。

### 2.8 `change_set`　可恢复的变化目录

- **主键** `(L,B,tick,ordinal)`。列含 `change_id, source_kind, source_key, change_kind, old_version?, new_version?, old_epoch?, new_epoch?, part_id?, old_purposes?, new_purposes?, scope_key?, generation, deletion_generation, origin_ref`。同 tick 按稳定来源及变更顺序编号。change_id 由原账本记录与变化身份稳定生成，独立于 B。来源变化包含创建、改版、资格变化或撤回定位。对应旧新版本和访问代次按变化种类填写，撤回不得遗漏旧身份。禁止携带正文、任意 diff、凭据或模型上下文。
- **索引** U`(L,B,change_id)`，I`(L,B,source_kind,source_key,tick DESC,ordinal)`，I`(L,B,change_kind,tick,ordinal)`。消费者按 `(tick,ordinal)` 续读，批量提交连续前缀和未解决缺口。仅凭最大 tick 不可越过失败项。投递使用既有 `work_outbox` 和工作代次，禁止第二条事件系统。
- 变更来自允许保留的事实修订、命令回执、槽位生效和生命周期记录。非重建性输入先记录在原权威中。消费进度由原工作回执或生效槽位保存。历史压缩或擦除使某区间无法精确回放时，按安全快照重建有效集合、登记覆盖缺口并重新核验，绝不伪造已调查或复原被删事件。独立防复活凭据始终在八表之外。

### 2.9 逐表责任与降级

P1（MAN-638）在内核一次追加八表、构建代和变化捕获。下表按 L、B 隔离，标明各表从影子转入消费的责任阶段。所有降级路径仍须通过 §3.3。擦除先封锁，再清理各代给出的范围。

| 表 | 权威输入与范围 | 同事务边界 | 重建依据 | 擦除范围 | 未覆盖时回退 | 负责阶段 |
|---|---|---|---|---|---|---|
| object_head | 每个事实头与当前修订 | 版本、访问代次、生命周期 | 重扫有效事实头 | 对象目录和父引用 | 原事实读取 | P2 |
| object_part | 每修订的稳定部件 | 修订切换时标记缺口 | 按原件格式版本重提取 | 各修订定位及父子键 | 受权原件定位或未映射 | P2 |
| object_edge | 关系事实及两端结构引用 | 关闭旧有效区间或标缺口 | 从关系修订复原双向键 | 端点、依据关联边及反链 | 同权原关系视图 | P2 |
| evidence_event | 作答、订正、批改及帮助见证，每个规范观察 | 改判或撤回即阻止旧贡献 | 按见证、题位及顺序重放 | 来源和批改影响的贡献 | 完整合格输入重算 | P2 提取，P4 消费 |
| dependency | 各候选与成品的 manifest | 登记及发布时写完整输入 | 重读原清单与范围头 | 双向键及衍生输出 | 原清单逐源复核 | P3 |
| scope_member | 每个声明范围内的槽位资格 | 资格改变时闭开区间 | 资格记录与可证水位 | 成员历史及相关覆盖 | 清单全验或拒绝 | P3 |
| projection_head | 每用途槽位的生效和工作记录 | 发布 CAS 与覆盖水位 | 重读 current 及工作代次 | 受影响头和缓存 | 原槽位复核或等待 | P3 守卫，P4 消费 |
| change_set | 每笔命令、生命周期和生效变化 | 与账本及 outbox 一起登记 | 依 §2.8 重放或登记缺口 | 来源键与历史关联，不删防复活凭据 | 暂停消费并从安全快照追平 | P1 |

## 3. 写入、读取与失效协议

### 3.1 三个时间层

1. **写入事务**。锁外准备授权意图、版本与依据。短事务内锁学习者，复核规范化命令、expectedRev、访问与删除代次、用途、sticky、来源及工作 generation。原命令写事实并维护小规模直接索引、必要依赖、范围变化、屏障、变更目录和工作交接，全部原子提交。大对象在锁外提取，锁内验证版本并登记未完成覆盖，未追平的索引不能报告完整。沿用 ADR-0005 的 tick 语义，幂等重放、等待登记和纯物理回填不制造学习事实。跨命令批次不得擅自改变时钟、回执或 undo 边界。
2. **后台计算**。同一学习者、投影键、作用域和版本合并需求，保留最高目标 generation。Temporal 调度，PG 工作状态与事务性 outbox 交接。通知只作唤醒提示，掉线可从持久工作恢复。优先保障撤权与擦除，其次前台、必要增量、低优先探索。禁止锁内运行 Python、模型、远端请求、全档案扫描或完整成品生成。
3. **交互读取**。使用受控快照和统一 `bus.query / resolve / mutate`。按当前纸卷、概念、材料、页或目标定位局部集合，批量开见证，先授权再聚合、计数、排名、裁剪和分页。禁止将整份档案传给宿主或模型。无模型、离线或投影落后时仅交付可证明仍有效的部分。

内容、授权、撤权、暂缓、擦除与纠正分别编码。同 tick 多次修改、内容改回、撤权后重授都保留中间信号。仅合并同键待算工作并取最高目标 generation。事务提交前崩溃全部回滚，提交后未唤醒由原 outbox 追赶。消费效果与连续水位原子登记，乱序先记缺口，同号重放按 change_id 去重，外部效果沿用独立幂等回执。旧代结果不得覆盖新代。

### 3.2 统一查询语义

保留现有 FactRef、BusWitness、SlotRef 和句柄。新增结构化查询采用有限的关系方向、锚点、部件、视图、范围和分页参数，拒绝任意 SQL、任意数据库谓词和无界遍历。身份、用途、接收方、会话或回合、隐私、防剧透、外源策略、快照水位及 asOf 全由服务端绑定。游标与句柄绑定同一授权范围、查询和版本，失效后重新申请。时间相关排序和资格明确下一次到期点。

结果沿用 `items/witnesses/expandedWitnesses/handles`，按版本增加 `nextCursor, asOf, coverage, freshness, availableActions` 和槽位依据。完整空集、分页、待计算与远端待验必须可区分。缺证据返回 unknown，缺合格成员返回 Waiting。仅本人获准的管理视图能看到详细拒绝原因。受限接收方不可从计数、空位、排序、摘要、动作、向量近邻或游标推断被拒绝对象的存在。

相同学习者、主体、用途、接收方、快照、时间与查询，五地、前台 Agent 和后台得到相同的候选及证据身份。不同用途必须独立判权。展示和检索可设预算，计算必须覆盖全体合格输入。向量近似召回不能用作精确认知证据或授权判断。

### 3.3 同步撤权屏障与异步清理

- **立即封锁**。保留现有事实 access_epoch 和独立删除凭据。在原账本的学习者控制记录维护单调的 `auth_changed_tick`，首版取学习者级保守水位。用途变化、撤回、重授、暂缓、接收方变更、外源拒绝和删除在同一受控提交中推进屏障并记录待处理工作。授权状态在 PG 之外变化时，最新路由、选择代次及远端授权独立复验，不依赖本地时钟推断远端实时许可。
- **读取证明**。结果的 validated_auth_tick 落后时，证明期间全部变化与传递来源闭包无交集，或按当前权限批量重新核验全部必要见证。无覆盖证明、跨代、缺边、缺成员、旧快照或外源待验均不得放行。验证水位仅可在核验范围、输入版本和最新屏障仍匹配时推进。外发、流式下一批、句柄恢复、候选采纳、离线再交付和写回在不可逆边界前复核最新状态，与撤权串行裁定。旧快照不能授权新发送。
- **传播**。以反向依赖索引分批展开已影响的节点和边，每代去重，重试可续跑。先传播失效并取消旧工作，再补算剩余合格输入。逻辑失效须与原同步传播可观察等价，涵盖多跳后继、空 range 和在途候选。P3 等价证明通过前保留原同步传播。放开后，尚未清空的物理 current 在所有读、采纳和重算入口都必须表现为已失效。普通内容失效也须有同事务变更标记及未处理区间核验，不能只检查权限水位。
- **成本约束**。Δ 为实际受影响的节点、边和成员数量，清理目标为 O(Δ) 次访问，另计索引查找、批次及必要的算法重放。高扇出可触及全部档案，暴露进度与积压。不得把全量重算或远端核实承诺为常数时间。
- **永久擦除**。先登记独立无正文、无内容指纹的防复活凭据，再封锁与销毁。覆盖所有修订、八表全部构建代、索引、检查点、向量、派生载荷、句柄、命令回执、工作与执行历史、对象存储历史版本和受控离线副本。恢复先核对凭据完整区间，无法证明则隔离。重建和重授均不得复活旧候选、旧密钥、旧句柄或历史禁用内容。已外发数据、外部导出和未联网设备的控制边界如实展示。

### 3.4 保留生效协议

- `gather → derive → accept` 保持原始 manifest 和 REPEATABLE READ 语义。事实 pinned 允许普通更正后继续引用原版，仍核对原修订及当前用途、访问代次、暂缓和删除。following 要求当前修订，严格保持原有 scoped purpose 等价条件。槽位 pinned/asof 遇 stale 或 rejected 失效，正常 superseded 使 following 失效、asof 落后。
- range 保存 gather_tick 及实际成员。水位内成员失效或移出使结果失效，水位后新增合格成员使结果 behind，合格但缺 current 的成员进入 Waiting。在学习者锁内复核和登记 observed_change_tick，同事务唤醒，永久失败、撤回或禁用有明确终态。禁止用数量相等替代成员比对。
- **behind 仅表示内容进度落后，绝不放宽访问控制。** behind 不传递，stale 传递。权限失败、来源不可核实或被删时，历史 last_id 同样不得用于交付。新鲜度字段不能覆盖原生命周期、工作状态或证据资格。
- 认知以完整 CanonicalEvidenceSlice、图谱版本、参数和显式 asOf 驱动唯一 `cognition@6.1` Python 实现。先移到后台完整重放，再验证检查点与后缀重放。迟到、更正、撤权从最早受影响事件前恢复，多概念、FIRe 和图谱闭包改变扩大重放范围。无法证明局部独立时回到受控后台完整重放。保留 observed / prior_belief / unknown，传播先验不能冒充独立观察。

### 3.5 去孤岛与有界查询的验收样例

以交卷前提示为首条验收链。冻结卷版和题位 → 批量解析获准概念 → 按概念、题位与错误阶段查生效错因 → 与有效规则和独立证据求交 → 复核来源、接收方和防剧透 → 返回提示。覆盖完整且交集为空可直接结束，目标不超过 3 次数据往返。覆盖不完整时不得声称没有风险。新增同源反证后，失效旧判断、撤回旧交付并重新核验，不得将纠错回执重复计为独立后测。

每个获准对象都能区分已关联、确定来源待解析、歧义待核、缺乏依据、仅保存或受限、外源待验。缺口从目录、关系和工作状态推导，不建业务待办副本。确定性来源由原命令写入，语义归并与新关系遵守三色自治。无概念的材料仍可进入获准的覆盖探索。仅保存对象只向本人提供管理动作。禁止为提高覆盖率强行建边。

## 4. 跨 ADR 的生产接缝

| 责任 | 必须遵守的接缝 |
|---|---|
| ADR-0049 一等错因，P2–P4 首样板 | learner 命令维护 `learner.misconceptionPattern` 及可追溯的 `mergedIntoId`，防环并保护 sticky。现有 `learner.misconception` 留作来源指针。content 扩展 misconception 端点、约束 `addresses_pitfall` 方向和来源，错因与概念归属单独核验。内核投影规范事件，按概念、稳定 patternId 与授权范围生效 `learner.misconceptionState`，供五地与 Agent 共同读取 |
| ADR-0049 兼容与失效 | 旧 signature 只用于旧模型 ID 的显式映射，歧义留待核验。不得修改冻结的 ModelCompetitionOutputV1 或借用其他模式的状态。保留 suspected、active、suppressed_low_load、resolved、relapsed。D212 的 1,459 条旧指针为历史兼容验收样本，按实际授权核对，不当作 D219 规模。旧结晶、旧断言只读迁入，按证据身份去重，无合格支撑即隐藏本体及计数。归并保留许可内历史，擦除优先 |
| ADR-0047 统一编辑器 | 使用 object_part 的稳定分块、原稿 base_rev、版内锚点及来源见证。编辑由原域命令 CAS，冲突保留双方版本。区间无法可靠重定位时标记待核，旧批注不漂移。块级差分只影响确有依赖的派生物，未证明块独立时整件失效。外源只读，本地作品另有身份，个人稿默认 storage |
| ADR-0046 呈递 | 后台研究授权和 teaching 呈递资格分别复核。Offering v1 继续限制直接输入总数 32、拒绝需远端重验的外部原件。超限不得截断见证或经中间摘要洗去依赖。保留曝光租约、目标与意图拒绝、稍后、锁定和撤销 |
| ADR-0008 生命周期 | 普通撤权封锁交付，永久擦除按 §3.3 先保护后清除。仅本轮不得进入后续检索、画像、备课或探索。不留存临时材料不得写入长期投影。本人可管理不授予模型读取权 |

### 4.1 ADR-0050 自主教研的六项前置条件

1. **职责分离**。companion 命令维护 `researchInquiry` 的问题、假设、反证条件、根依据和决策。旧 backlog 继承去重键、已关闭状态与尝试次数，watch 保留对象、事件、到期和一次性结算，白板按问题、发现、冷却、带归属与 CAS 的草稿拆分。复习单继续独立校验附件、后测许可、费用和待办回执。Dreaming 保留 40 次窗口和熔断至等价替代。liveOverlay 保留独立教学提议、冻结作答、sticky 与撤销保护。不得吞并仅限 curiosity 的 `learner.openQuestion`。
2. **外源双水位**。连接器声明按页核实、增量或快照能力，厂商实现限于执行器。ExternalSourceHost 负责选择代次、路由、拒绝、远端重验和删除水位。同步游标仅在整批持久登记后推进，研究覆盖独立按对象版本记录未获准、无变化、已调查、已关联、延后及失败重试。现有 teaching 接收方不得自动升级为 background-research。缺少显式接收方、仅保存、仅能按页核实或离线时按能力关闭相应操作。
3. **共享根预算**。真实需求、独立证据或获准探索配额才可产生预算。按学习者、根依据、日限额和幂等效果键原子预留整数微美元。分支、归并与重试不得凭空增加额度。done 复用，started/unknown 保留占用且不盲重付。spent 由效果账本投影。架构规范中的 P1 后台车道（与迁移阶段 P1 分开）沿用 ≤20% 后台预算约束与前台活跃时 <200 ms 抢占让路，探索比例是可归零的实验参数。
4. **可靠等待**。研究消费 change_set 与覆盖缺口，按去重键合并唤醒，不周期性全库扫描。WAIT 保存类型化谓词、已查版本、期限和观察水位，登记时复核竞态。业务等待不冒充依赖缺失的 work_waits。暂停和节流不得丢变更，撤权、擦除与取消优先。
5. **授权硬门禁**。P3 真实 PG18 竞态及恢复验收通过前，禁止新自主多轮研究访问真实用户材料，包括影子模型外发。通过后仍需逐次核对研究用途、接收方、暂停、暂缓、拒绝、预算和授权代次。只向模型提供当前可读差分，外源内容无授权能力。语义相似不能重开已拒绝意图。调查、准备、展示、打扰分开决策。
6. **协议与成效**。冻结 Flywheel 仅承接可无损表达的旧决策，新增决策留在领域或另行评审。研究假设不得直接升格为错因、目标或计划。点击和采纳只作反馈，成效用独立迁移证据复核，样本不足保持未知。先用隔离、真实执行的成对世界验证，再做明确获准的静默试用。

## 5. 冻结契约与迁移许可

基线 `.swarm-contracts/FROZEN.sha256` 共 29 项。**P0 与 ADR-0049 领域首阶段（MAN-644）全部零变更，清单本身也不改。** P1 迁移先评审 #14。批读复用既有协议，若提前扩展 #28，随该片一并评审重签。

下表逐条列出后续范围。**必签**指本设计选定的迁移或公开协议扩展实际落入该文件时，在同一 PR 完成正式契约评审和重签。**条件**指仅当所述既有文件确需修改时逐项复审、重签。**保持**指本 ADR 不授权修改，扩大范围须先补充相应契约裁决。未变化的文件不得刷新签名。本文不预签任何散列。

| # | 冻结文件 | P0 / 0049 首阶段 | P1 起的处置与理由 |
|---|---|---|---|
| 1 | `kernel/src/wire-contracts.ts` | 不改 | 保持，沿用跨语言桥 |
| 2 | `packages/contracts/wire.ts` | 不改 | 保持，沿用模型输出、三态及证据引用 |
| 3 | `executors/python-deriver/schema.json` | 不改 | 保持，检查点不改变 Python 输入协议 |
| 4 | `executors/python-deriver/schema.ts` | 不改 | 保持，类型与现有 schema 一致 |
| 5 | `executors/python-deriver/schema_validation.py` | 不改 | 保持，继续校验完整输入 |
| 6 | `modules/learner/views/model-competition.ts` | 不改 | 保持，新错因身份映射放在新领域视图 |
| 7 | `modules/learner/slots/model-competition.ts` | 不改 | 保持，复用现有竞争模型生效值 |
| 8 | `kernel/src/presentation-contract.ts` | 不改 | 保持，块地址与展示协议分离 |
| 9 | `packages/contracts/presentation.ts` | 不改 | 保持，不改变 MKX 或 InteractionPrompt |
| 10 | `kernel/src/durable-jobs.ts` | 不改 | 条件，P2–P3 既有工作交接若必须扩展 generation 或恢复信封 |
| 11 | `kernel/src/db/notifications.ts` | 不改 | 保持，沿用 outbox 唤醒，禁止在通知中传变化正文 |
| 12 | `executors/temporal/src/lanes.ts` | 不改 | 保持，沿用三车道 |
| 13 | `executors/temporal/src/worker-loop.ts` | 不改 | 条件，P3 工作能力版本与旧 worker 排空若涉及循环协议 |
| 14 | `kernel/src/schema.ts` | 不改 | **必签**，P1 追加八表和构建代控制迁移，P3 如另增屏障或索引迁移则再次重签 |
| 15 | `kernel/src/retrieval-index.ts` | 不改 | 条件，P3 检索来源与批量权限复验若改现有索引写读 |
| 16 | `kernel/src/retrieval-utilization.ts` | 不改 | 条件，P3 仅限受影响的利用记录或清除函数变更 |
| 17 | `kernel/src/retrieval-tiers.ts` | 不改 | 条件，P3–P4 分层重分类、失效或清除函数确需调整 |
| 18 | `kernel/src/learner-context-contract.ts` | 不改 | 保持，复用 C5 装配桥 |
| 19 | `packages/contracts/learner-context.ts` | 不改 | 保持，覆盖度不扩充上下文块协议 |
| 20 | `kernel/src/faculty-flywheel-contracts.ts` | 不改 | 保持，旧教研握手兼容 |
| 21 | `packages/contracts/faculty-flywheel.ts` | 不改 | 保持，不向旧联合类型强塞 WAIT 或新增枚举 |
| 22 | `executors/agent-platform/prompt-composer.ts` | 不改 | 保持，模型只消费已授权投影 |
| 23 | `runtime/host/core/context.ts` | 不改 | 条件，P5 若装配新平台能力必须调整冻结宿主上下文 |
| 24 | `runtime/host/core/routes.ts` | 不改 | 条件，P5 仅在既有路由无法承接且正式评审新增路由时 |
| 25 | `packages/contracts/recall.ts` | 不改 | 保持，沿用召回回执和降级口径 |
| 26 | `packages/contracts/primitives.ts` | 不改 | 保持，复用 FactRef、SlotRef 和快照，部件地址采用组合 |
| 27 | `packages/contracts/tool-error.ts` | 不改 | 保持，复用现有工具拒绝与错误 |
| 28 | `packages/contracts/pipeline.ts` | 不改 | **必签**，P2–P3 公开结构查询、部件引用、游标、覆盖度和槽位见证的向后兼容扩展 |
| 29 | `kernel/src/pipeline-contracts.ts` | 不改 | 条件，当前纯重导可原样保留，仅桥文件实际变化才重签，底层 #28 单独冻结 |

最小重签面为 #14 和 #28，允许分片，不要求同一次合入。新增 `packages/contracts` 源文件必须同步纳入冻结，签名数随之增加。不得使用未冻结旧文件、重导空壳、旁路初始化或类型断言规避冻结。落地前重新对照当时主线清单，核对调用方、新旧消息互读、拒绝及回退样本。仅更新实际变动目标的 SHA256，提交契约差异、迁移证明和版本协商结果，复跑 `pnpm check:contracts`。禁止借此放宽 `scripts/ratchet-baselines.json`。

### 5.1 在线构建与回退

1. 通过内核迁移锁和连续版本追加 DDL，禁止改写已发布迁移。基线为 v24，实际版本按落地时的 N+1。八表可先建空表，再分片接通。在 learners 上保存启用代、构建代与 auth_changed_tick，构建起点和连续追赶进度由原受控工作元数据保存。物理代丢失可重建，授权与删除凭据不得随构建代切换而回退。
2. 先启用同事务变化捕获，再在一致快照记录起点 W。按学习者及稳定键分批建立影子代，沿 `(tick,ordinal)` 追赶 W 后变化。旧版回填不得覆盖新版或删除标记。捕获必须覆盖所有写者，无法参与的旧 writer/worker 在切换前排空或由最低兼容版本阻断。回填期间照常受撤权屏障约束。
3. 同一快照下按完整参考结果比对，检查无缺口、无越权、无重复，锁内复核最后水位与代次后原子切换。一次请求只能读一代。影子只读比对，不采纳、不触发下游及收费。旧代短期保留至回滚窗口结束，同样接受删除和权限清理。
4. 回滚先停新消费者，切回仍追平且守卫等价的上代或原安全读法。若无法证明有效则返回待更新或关闭交付。禁止倒退 schema 版本、删除原始修订、还原旧权限水位或重新投递已完成效果。旧二进制拒绝较新 schema 时用兼容修复版本前滚。P6 后仅允许回到同协议的已验证构建代。

兼容窗口从追加迁移开始，到所有写者支持捕获、旧任务排空、回填追平、重放及撤权故障演练通过且同权差分零偏差为止。逐入口记录读写版本、最后水位和可切回构建代。P6 确认再无旧二进制、游标和恢复任务依赖旧读法后，删除双轨及临时开关。

## 6. 性能与正确性验收

### 6.1 P0 必交基准

[基准协议、历史观测与实跑记录](../../scripts/acceptance/platform/README.md) 分列 D212、D219 与 R73 D226，另测 667 题、指定词书、今日复习、learner-context 和 workspace/access。P0 先验证可复跑性，同一基准在 P6 验证达标。

- 冻结三档合成长期档案，按每位学习者 10,000 / 50,000 / 200,000 个活跃事实计数。另报修订、边、题位、有效事件、依赖扇出、暂缓、深历史与仅保存比例。固定种子、时区、asOf、查询范围和期望身份，覆盖高度共享来源、空交集、热门概念、迟到订正、历史撤权、外源不可核实和高扇出。
- **D219 是独立的真实重度档案验收组。** 在明确获准的本地隔离环境按真实分布只读采样，记录档案水位、实际规模和同口径结果。写入、永久删除、竞态和故障注入只在受控脱敏副本或等价合成档案进行。不得外发正文、提示词、可复原参数、密钥或原始查询计划。D212 的历史数字不可替代 D219。未取得 D219 结果标为未验收，不能用合成数值代填。
- 固定 PG18、CPU、内存、SSD、连接池、应用版本和后台负载。分别测冷启动、热态空闲、正常后台、并发撤权与重算。标准档每路径每档至少 3 轮，每轮预热 20 次、有效采样 200 次，记录各轮 P50/P95/P99、错误率、超时和最差轮 P95。D219 记录实际样本和受限项，样本不足单列，禁止宣称达标。测量从服务收到请求到响应序列化完成，含排队。远端、模型、导出与首次回填单列总耗时，不从用户感知报告中消失。
- 每请求记录 SQL 语句数、重复模板数、PG 数据往返数、实际访问行与返回行、正文读取字节、连接排队、锁等待与持有、应用及 Python CPU、WAL 和索引体积。仅在受控环境采集脱敏 `EXPLAIN (ANALYZE, BUFFERS)`。报告超时与错误请求，禁止只计算成功快样本。固定局部输入时，扩大无关档案不得引入按全档案增长的扫描或逐项 SQL。
- 基准同时输出完整无截断参考结果。按相同主体、用途、接收方、时点比较候选、版本、顺序、支持与反证、可用动作和拒绝结果。覆盖合法历史 100%，越权、复活、重复可见副作用和重复付费均为 0。数值差分必须在跑测前按字段登记容差，未登记字段精确比较。

### 6.2 热态服务侧 P95 上限

下表是正常后台负载下的验收目标，单位 ms，尚非压测结果。今天和记忆总览覆盖 **45–135 ms** 区间。常规页面固定 30–50 条，常规卷、授权批次和锚点展开数量在 P0 固定。PG 列为每请求数据往返上限，不含连接建立和通用事务控制。SQL 语句逐条另记，禁止把全表扫描藏进单条 SQL。D219 取不小于实测规模的最小标准档对照，超 200k 单列实测与差距，不外推 SLA。

| 路径 | PG 上限 | 10k | 50k | 200k |
|---|---:|---:|---:|---:|
| `/api/today` | 8 | 45 | 75 | 120 |
| `/api/memory/overview` | 8 | 55 | 85 | 135 |
| `pre-submit-pitfalls` | 5 | 25 | 45 | 80 |
| `setTeaching` 普通授权 | 10 | 65 | 110 | 180 |
| `textbooks?shelf=1` | 5 | 25 | 45 | 75 |
| 概念邻域与反链 | 5 | 30 | 55 | 100 |
| 外源本地目录及核验状态 | 5 | 25 | 45 | 90 |
| `memorize/session` | 6 | 40 | 65 | 110 |
| `context-preview` | 7 | 40 | 75 | 125 |
| `pocket-cheatsheet` | 5 | 30 | 55 | 90 |
| `reconcile` | 8 | 60 | 95 | 160 |

普通授权、撤权和擦除屏障须提交即生效。高扇出单独报告封锁延迟与清理完成时间，封锁 P95 目标 ≤200 ms，不能以延后封锁换取达标。普通后台批次持写锁 P95 <10 ms。投影从输入提交至获准可读的 P95 分别为错因、教材摘要、背诵 ≤2 s，普通认知和计划 ≤5 s，低优先检索与关联 ≤30 s。大规模重放报告覆盖、水位、进度与预计追平时间。

## 7. P0 → P6 可独立合入的实施切片

每阶段按 a、b、c、d 顺序拆为独立 PR，前一片通过后再启用下一片。每片只切一处权威入口，先有等价证明再切流。各阶段回退均受 §5.1 限制。P0 只建立对照，P1 优先收回确定性的重复成本，最终延迟目标在相应切读阶段及 P6 验收。

| 阶段 | 最小可合入单元 | 硬验收 | 回退 |
|---|---|---|---|
| P0 建基准 | a 只读分段计量与基准夹具。b 无截断参考重放与 D219 对照报告 | §6.1 三档合成与获准的真实档案分列，十一条路径逐项列 SQL 与延迟、主要耗时分布和覆盖差异。无正文遥测。区分基线和目标 | 关闭计量，保留脱敏基线与参考工具 |
| P1 内核迁移与批读 | a 追加八表迁移、同事务变化捕获、构建代与恢复骨架。b 交卷前按冻结题位和获准概念求交，同快照批量开历史。c 教材货架按页开邻居。d 纸卡锁外生成、锁内复核，授权锁分段计量 | 同权差分零差异，无逐题事务。D212 常规交卷提示 P95 <500 ms、货架 <250 ms，原本超目标十倍的路径至少提速十倍。锁内完整纸卡生成 0 次。按 §5 重签，验证中断恢复与变化保真 | 停影子消费，按路径恢复原有受权读取，保留基准和回归 |
| P2 接入目录 | a 校验捕获覆盖与构建代追赶。b 对象、部件和双向边。c 题位证据及 ADR-0049 身份映射。d 版本化总线查询与影子回填 | 第 513 个概念、第 1025 条边、最近 256 次之外的合格作答可发现。活跃对象覆盖状态 100%，双向查询一致。逐表及整代删除重建同权等价，回填中断和并发更正无漏项 | 停影子、弃未完成代，旧读和同步撤权继续工作 |
| P3 统一授权 | a 依赖双向索引与 scope 资格。b 统一批量复验和事务屏障。c 故障差分后打开异步物理清理 | 真实 PG18 同时验证撤权与读取、重授、候选采纳、模型外发、流式交付、工具恢复和擦除后恢复。暂停 worker 后立即拒绝所有受影响结果，无越权和误复活。1 万及 20 万普通授权达到 §6.2，全部安全否决项为零 | 停异步切流，继续屏障，按原 manifest 同步复核或关闭，排空旧代 |
| P4 错因首样板 | a 错因状态与有效证据投影。b 认知完整重放移出交互。c 检查点差分合格后启用后缀重放。d 今天、记忆、背诵、教材和 C5 逐个切读 | 同 asOf 状态、证据身份和读权一致。迟到、改判、归并、反证、重授及图谱闭包改变通过差分。200k 今天 ≤120 ms、记忆 ≤135 ms，无交互全量 Python 重算。满足 §6.2 刷新预算 | 先关检查点，恢复后台完整重放。坏投影隔离重建，不发布旧权限结果 |
| P5 跨域消费 | a 编辑器、课堂与教材稳定块引用。b 外源能力和双水位。c 研究问题及 WAIT，随后接入 Offering 与五地 | 同权 UI、工具、后台证据身份差异为零。获准变化最终均有处理结果，节流与重启不丢项。无锚点的教材有明确待核状态。独立授权、预算、静默、撤回、拒绝及旧观察器恢复通过。P3 未过不得启用真实自主研究 | 关闭新增研究和主动交付，保留同步封锁、原始作品、问题、处理进度和待审回执 |
| P6 删除旧路 | a 对每处替代入口撤去影子双读。b 删除旧实现及临时开关。c 固化结构与性能回归 | §8 清单清零，三档全部达到 §6.2，D219 对照完成。正常后台下核心读 P95 较空闲恶化 ≤30%，持续负载队列可追平，停止输入后无永久积压。全仓门禁通过 | 使用兼容当前 schema 的已验证版本与安全构建代，必要时隔离重建，不恢复第二套生产权威 |

**每片共同门禁。** 关联对应工单，按 [AGENTS.md](../../AGENTS.md) 执行 `pnpm check:contracts`、
`pnpm build:kernel && pnpm typecheck`、`pnpm check:structure`、`pnpm check:architecture-map`、
`pnpm check:baseline-direction`、`pnpm check:test-budget`、`pnpm test:boundary && pnpm test`。
18 项语义棘轮只准递减，测试层倒置与 HTML 汇点保持零违例。测试占比达到 10% 预警、达到 12% 硬阻断，
保留 Web 交互防盲，禁止 Prompt 措辞断言。

涉及锁、并发、失效、恢复和迁移必须执行真实 PG18 `pnpm test:pg`，不得用跳过或内存数据库代替。保持架构 §2.6 十五条内核不变量。按 ADR-0029 §4 更新迁移计数测试及发布元数据，验证 v1 升级与新建等价、版本连续、重复初始化幂等，另验证本轮前一生产版带数据升级、旧 worker 拒绝和中断续建。性能门禁使用固定机器与可复现负载，单测只验证确定性行为和访问上界。

## 8. Delete-First 退场与长期守卫

P6 删除下列**生产调用链**。保留仍有独立职责的事实、公开入口、权限校验和必要历史解析能力。每项在切换 PR 中列出旧调用者、唯一替代入口、差分与回退凭据。不得长期双跑。

| 退场位置 | 要移除的行为 | 唯一替代 |
|---|---|---|
| `runtime/host/core/record-flow.ts` 及 `knowledge/organizer{,-planning}.ts`、`research/transparency.ts` | 请求时全档案装配、重复拼掌握度、以 windowTruncated 跳过计算 | 受控目录与有效认知、计划、C5 投影。完整档案仅供显式审计、恢复和离线差分 |
| `runtime/host/research/faculty-signals.ts`、`knowledge/misconceptions.ts` | 交卷前全局错因、固定近期窗口、逐题 snapshot、各处即时拼旧结晶与竞争模型 | 冻结题位与获准概念求交，读取唯一错因状态和合格证据 |
| `runtime/host/knowledge/textbook.ts`、`classroom-workbook/memorize.ts` | 为货架、每页邻居、背诵会话重复加载完整学习流 | object_part、按页双向边、到期队列和局部证据 |
| `runtime/host/knowledge/organizer-offline.ts`、`knowledge/iqdb.ts` | 锁内重造纸卡、授权写锁内执行整批概念与边的非必要重建 | 锁外准备，锁内版本、日期、题位、权限、删除水位及幂等复核，锁后合并整理 |
| `modules/content/views/knowledge-graph-overview.ts`、`modules/activity/views/concept-evidence.ts` | 将 512/1024/256 等展示或检索上限用作计算边界 | 可续读的展示与完整合格输入分离，未覆盖即显式报告 |
| `kernel/src/derivations/{manifest-dependents,propagation,revalidate}.ts` | 热路径反复展开 JSON、逐节点后继查询、重复递归打开相同推导 | 正反索引、批量前沿与同快照 DAG 复验，原 manifest 保留为正确性依据 |
| `runtime/host/research/{faculty-orchestrator,faculty-wake}.ts` 及旧维护入口 | 用事件类别代替具体变化、周期性全档案找任务、旧问题队列和新问题重复派发 | 授权后的 change_set、缺口投影、研究问题及 Temporal 唯一交接。旧工作和草稿按 §4.1 排空 |
| 各端临时索引、局部权限缓存、旧增量试验与双读开关 | 依赖缓存放行、宿主独立重算、长期保留两套判断和两套发布 | 总线受控查询、统一屏障、唯一生效槽位。保留故障隔离及受控重建能力 |

在 `docs/ARCHITECTURE.md` §5 九原语地图同提交更新真实入口，覆盖耐久工作、连接器、认知与记忆、GenUI、总线、教研、判分及删除传播。同步维护架构 §2、契约清单、ADR 索引与必要术语。禁止给尚未存在的路径提前挂权威入口。

**完成定义。** 新增一种材料或学习活动只需声明其事实、关系、命令、推导和消费视图。能沿统一引用找到获准来源与有效证据，能解释未关联或待核原因，能在撤权后立即封锁，能从保留账本恢复。不得把关联数量、授权比例、模型调用次数或生成品数量作为成功指标。

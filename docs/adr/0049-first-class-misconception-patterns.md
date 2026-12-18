# ADR-0049：一等错因模式、可重算状态与教材错因关联（首阶段）

2026-12-18｜已采纳（[MAN-644](https://linear.app/yukoval-studios/issue/MAN-644)）。零冻结契约变更；复用 `learner.misconception` 既有来源指针，不改 Python 算法或 `ModelCompetitionOutputV1`。

## 1. 背景与问题

MAN-303 的统一错因读投影把证据、状态与竞争模型压在一次读计算里。它缺少跨读取稳定的错因模式身份，无法表达语义合并重定向、撤回与按来源校准的用途；教师教材块和变式题也无法用受验证的知识边指向错因，更无法沿反链回到原题位、作答、批改与概念。若把模式身份直接塞进旧指针，会在授权升版时重写指针并制造第二份可写状态。

## 2. 决定

### 2.1 模式身份：`learner.misconceptionPattern`

- 新增事实 `learner.misconceptionPattern`，字段为 `conceptId`、规范化 `patternKey`、可选 `errorStage`、去重且带来源类型/题位的 `sourceRefs`、`mergedIntoId` 与 `withdrawn`。稳定身份由 `stableId('misconception', conceptId, patternKey)` 生成，与旧投影组身份一致；`patternKey` 只来自结构化阶段/标签字段，不从文案猜语义。
- `learner.appendMisconception` 在原有证据入口上同时维护模式来源并记录指针的 `patternId`。提交后的练习册保持不可变：纯授权升版不重写旧指针、不新增错因贡献，只校准模式事实用途；重复同源见证按来源身份去重为零新增。
- 新增 `learner.defineMisconceptionPattern`、`learner.mergeMisconceptionPattern`、`learner.withdrawMisconceptionPattern` 三个命令。定义校验概念与来源证据；合并仅限同一概念的有效模式，源模式写入 `mergedIntoId`，保留自身历史来源并沿链由目标承接；撤回写 `withdrawn`。合并防自环/多跳环，撤回或合并后的模式不再产生有效展示。
- 新增命令为破坏性命令：伴侣发起时进入 L2 待审提议，由学习者明确采纳或拒绝；不新增专表或可写投影。

### 2.2 可重算状态：`learner.misconceptionState`

- 新增唯一槽位 `learner.misconceptionState`（`key = patternId`）与推导器 `learner/misconception-state@1`。值为有界状态投影：`patternId/conceptId/patternKey/errorStage/status/confirmed/support/contradict/context/competition/evidenceWatermark`。
- 状态只从有效模式链的 `sourceRefs` 与来源事实重算并去重：练习册/正式批改与即时检查错答支持，订正判对与本人认知反驳为反证，对话及正确检查为上下文；受助通过不被当作独立抑制证据；无锚点整卷追问不产生贡献。支持/反证改变需要对应用途下可重开来源与概念。
- 状态规则沿用既有诚实边界：`suspected → active → suppressed_low_load → resolved / relapsed`；后三种只能由同一模式签名的有效竞争模型观测驱动，不修改冻结 `ModelCompetitionOutputV1`，不借用其他模式状态。旧 signature 只按显式 `competitionSignature` 映射，歧义保持未知。
- 宿主在相关事实变化、暂缓变化及竞争模型槽位发布时于同一写事务同步状态槽位（`runtime/host/core/misconception-state.ts`），记录完整 manifest 并复验；模式合并源、撤回、暂缓、失权或擦除时使旧槽位失效。读取层按当前用途核对 manifest 与证据集，不匹配时回退到受权实时投影，确保不泄漏被撤权/暂缓/擦除的来源身份。

### 2.3 教材与变式关联：`content.knowledgeEdge`

- `content.knowledgeEdge` 接纳 `misconception` 端点及 `addresses_pitfall` 关系：教材块（`chapter` + `blockId`）、题目/变式（`question`）与笔记（`note`）可指向错因模式；旧 `work`/`claim` 目标保持兼容。错因模式端点只能用于该关系。
- 端点验证核对模式结构、概念归属、全部来源见证的类型与当前用途/纯授权延续、合并链同概念/无环/未撤回；拒绝伪造、跨学习者、失效或越权端点。建边只核验来源资格，不授予任何来源用途。
- 边保留冻结见证与历史依据；跟随时点投影沿 `mergedIntoId` 重定向到规范目标，固定版本仍保留原始端点和重定向链。读取、待审预览与采纳共用同一验证；撤回、合并、暂缓或擦除后边与反链一并退出。
- 新增宿主反查 `readMisconceptionPitfallContext`（`runtime/host/knowledge/misconceptions.ts`），按当前用途返回错因关联边及其原题位、学习者作答、批改结果/错因阶段、概念与来源见证。

### 2.4 三色自治、生命周期与兼容

- 默认用途仍为 `{storage}`，教学与后台教研按来源独立授权。已核实且获准的可逆挂接走非破坏性核验命令并保留 `undo_token`；新假设、定义、语义合并与撤回由伴侣发起时走 L2 待审；永久删除继续只接受学习者明确确认的 L3 擦除。
- `memoryHold` 可暂缓模式、来源指针与来源事实，撤权与永久擦除复用既有内核屏障和同事务失效。旧指针、错因结晶与错因断言仅作只读兼容证据，不批量洗库；无合格支撑的组与计数继续隐藏，受助作答不作为独立回验。

## 3. 后果与回退

本阶段只增加领域事实、命令、槽位、推导与只读投影：无新物理表、无漏斗 SQL、无跨模块私有导入，`.swarm-contracts/FROZEN.sha256` 29 项全部不变。实现集中在 `modules/learner/{facts,commands,slots,derivers,views}`、`modules/content/views/{knowledge-edge,question-authoring}.ts`、`runtime/host/{core,research,knowledge}` 与 `modules/activity/views/workspace.ts`。新增状态槽位可由现有事实重建；回退本次提交即可停用新关联与状态同步，既有错因指针与只读投影仍按原契约工作，不需要数据迁移或不可逆回滚。

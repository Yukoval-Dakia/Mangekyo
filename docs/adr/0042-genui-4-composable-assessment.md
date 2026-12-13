# ADR-0042：GenUI 4.0（`mkx`）题目呈现、声明式作答捕获与可组合后端判题协议

2026-12-13 ｜ 已采用（Owner 2026-12-13 批准，Q1=A / Q2=A / Q3=A；在 [ADR-0013](0013-module-five-primitives-and-host-assembly.md)、[ADR-0016](0016-presentation-runtime-and-contracts-slim.md)、[ADR-0037](0037-dangerous-html-ratchet.md)、[ADR-0039](0039-private-construct-implementations.md) 与 [ADR-0041](0041-genui-4-streaming-mkx.md) 之上演进；实码审计基线 `origin/main@ba3ce59e`）

---

## 1. 背景与实码诊断

[ADR-0041](0041-genui-4-streaming-mkx.md)（`MAN-255` 已落地 `packages/presentation-runtime/mkx/` 与 `math-expr.ts`）确立了 `mkx` 在伴学讲解、活讲义与活教材中的演示呈现能力，并显式将正式题目与判分隔离在 `mode="presentation"` 之外。对题库与判分链路的实码审计表明：

1. **底座代数学形态已具备高度可组合性，前期零触碰冻结契约**：
   - `modules/content/views/assessment.ts` 已定义 `AnswerSlot`（`slotId` + `schemaVersion` + `fields: { path: JsonPointer, kind: 'numeric' | 'text' | 'attachment' | 'trace' | 'structured' }[]`）、`AssessmentCriterion`（多输入地址 `inputs`、`evaluator: { id, version }`、`parameters: Json`、`maximum`、`kcLinks`、`interaction: 'conjunctive' | 'compensatory'`）与 `AssessmentRelease`；
   - `modules/activity/views/assessment-values.ts` 已定义完整的 `AssessmentSubmission`、`AssessmentCriterionOutcome`（含 `earned`、`evidence`、`errorStage`、`grader_audit`、`sandboxResult`）与无满分禁 `scored` 硬守卫；
   - 以上文件均不在 `.swarm-contracts/FROZEN.sha256`（29 份冻结文件）内；既有 5 种 `AssessmentAnswerValue['kind']` 已足以编码任意交互作答载荷，Phase A–C 无需修改任何冻结契约或内核 Schema。
2. **现行 4 处结构性缺口阻碍「任意学科题型自由组合」**：
   - **呈现与作答捕获断层**：`QuestionAsset.blocks` 仅支持 `text/formula/table/image/interaction(V1/V2 JSON)`，缺乏轻量化、人类可 Diff 的块级 `mkx` 呈现与受控作答捕获原语；
   - **判题原语缺 4 类正交确定性拼图**：现行 8 个判定器（`frozen-value-match`、`selection-constraint`、`numeric-equivalence/tolerance`、`range-constraint`、`multi-scheme-best`、`topology-equivalence`、`code-test-suite`、`workbook-text-rubric`）尚未覆盖**有序/配对/分组/部分给分多选**、**代数表达式等价**、**有向向量/点/角度/区域几何约束**与**仿真/多槽位数学不变量断言**；
   - **客观题与主观题混排受限**：`modules/activity/views/workbook-grading-rules.ts:61` 的 `bankTextRubric` 硬限制 `item.criteria.length === 1 && item.slots.length === 1`，使同一道大题无法组合确定性标准与开放题量规；
   - **出题一致性缺静态护栏**：尚无跨契约 Linter 校验题目 `mkx` 捕获原语 `bindSlot`/`bindPath` 与 `response_schema` 声明槽位的双向覆盖与类型一致。

**核心目标**：以 **「`mkx` 交互原语 × `AnswerSlot` 槽位声明 × `AssessmentCriterion` 判题原语」** 三维正交组合彻底取代硬编码题型枚举，让 Agent 可自由拼装几乎任意学科题型，同时守死防泄题、`dangerousHtml=0`、零 `eval`、五构件纯函数边界与冻结契约零前期震荡。

---

## 2. 五大核心架构裁决

### 裁决 1：真源、存储与防泄题硬边界（Q1=A 已采纳）
- **事实所有权不变**：
  - `modules/content` 独占题目权威事实（`content.asset` `kind: 'question'`）：题干/插图/交互块（`blocks`）、槽位契约（`response_schema: AnswerSlot[]`）、判题标准（`assessment_contract: AssessmentCriterion[]`，含 `kcLinks` 知识点权重映射与错因诊断规则）、私有参考解/量规块及知识图谱关系边；
  - `modules/activity` 独占发卷（`AssessmentRelease`）、提交（`AssessmentSubmission`）、判分结果（`AssessmentResult`）与学习证据投影；
  - `modules/learner` 继续经 `cognition@6.1` 消费 `AssessmentResult` 与 `kcLinks` / `errorStage`。
- **题目 `mkx` 存储形态（Q1=A）**：
  - 在 `modules/content/views/asset-contract.ts` 的 `TextbookBlockBody` / `BlockBody` 新增一级块类型：
    `{ readonly kind: 'mkx'; readonly source: string; readonly fallback: string; readonly title?: string }`
  - 与 [ADR-0041](0041-genui-4-streaming-mkx.md) Phase 2（`MAN-259` 活教材块级 `mkx`）复用同一块契约，天然支持块级修订与 L2 行内 Diff；`modules/content/views/question-structure.ts` 同步投影 `StructuredMkxBlock`；纯文本摘要与搜索（`backgroundSummary` / `assetSummary`）只消费 `fallback`，不污染索引，题干文字继续留在 `promptBlockId`。
- **服务端防泄题硬边界**：
  - `modules/content/views/asset-display.ts` 的 `publicQuestionBlocks(asset)` 是发往客户端题面的唯一过滤闸门：
    1. `assessment_contract`、`criteria[].parameters`、私有答案/解析/量规块（`privateBlockIdPattern` / `answerLabelPattern` / `rubricLabelPattern`）永不下发给未交卷客户端；
    2. `body.kind === 'mkx'` 在入库（`question-authoring.ts`）与发卷（`projectQuestionPrompt`）双节点强制通过 `validateMkxSource(source, { mode: 'assessment', declaredSlots })`，静态拦截 `assessment_contract`、`expected`、`gradingKey`、`rubric`、`solution`、`answer` 等泄题属性或关键字，任何命中直接拒绝。

### 裁决 2：`mkx` 双模式边界（`mode="presentation"` vs `mode="assessment"`）
- **严格默认隔离**：
  - `mode="presentation"`（[ADR-0041](0041-genui-4-streaming-mkx.md) 默认，面向伴学、讲义、教材）：规则 100% 保持不变——禁止一切作答捕获原语与 `bindSlot`/`bindPath`，保留 `Slider <= 3` 与 `PredictGate skippable`。
  - `mode="assessment"`：仅允许由正式题目壳（`Workbook` / `AssessmentItemShell`）显式挂载，并由外层题目壳独占提交按钮、计时、保管与 `/api/*` 提交编排；`mkx` 内部严禁任何 `<Submit>`、表单动作、HTTP 调用或领域写入，只通过受控视图回调 `onSlotChange(slotId, path, value: AssessmentAnswerValue)` 与外层同步草稿态，交卷/复盘时由外层下发 `readOnly` 锁定态。
  - `mode="assessment"` 下禁止 `<PredictGate>`；单块 `mkx` 仍硬限 `<= 16 KiB`、`dangerousHtml=0`、零外部 URL、零 `eval`。
- **极简正交作答捕获体系（零学科模板、零题型枚举）**：
  - **复用既有交互原语（仅在 `mode="assessment"` 解锁 `bindSlot` + 可选 `bindPath` JSON Pointer，默认 `""`）**：
    - `<Slider bindSlot bindPath>` → `numeric`（带可选 `unit`）
    - `<Toggle bindSlot bindPath>` → `structured`（`{ kind: 'selection', ids }`）或 `text`
    - `<Drag bindSlot bindPath>` → `numeric`（`axis="x|y"` / `mode="angle"`）或 `structured`（`{ kind: 'point', x, y }`）
    - `<Sim bindSlot captureKeys={[...]}>` → `structured`（`{ kind: 'sim-snapshot', inputs, state, elapsedSec }`，仅同步标量/有限数组状态快照，严禁在 iframe 内运行任何判分逻辑）
  - **新增 5 个领域中性捕获原语（仅 `mode="assessment"` 合法，全部 React 原生零 iframe 渲染）**：

| 捕获原语 | 语义与覆盖场景 | 输出 `AssessmentAnswerValue` |
| :--- | :--- | :--- |
| `<ChoiceGroup bindSlot minSelect maxSelect layout="list\|grid\|inline">` + `<Choice value>` | 单选、多选、判断、多维量表、段落词句点选 | `structured`: `{ kind: 'selection', ids: string[] }` |
| `<InputSlot bindSlot inputKind="numeric\|text\|expr\|code" unit placeholder>` | 数值+单位填空、文本填空、公式表达式（宿主 KaTeX 实时预览）、短答、代码补全 | `numeric`（`numeric`）或 `text`（`text/expr/code`） |
| `<OrderList bindSlot>` + `<OrderItem value>` | 排序、证明步骤重排、历史/工艺时序、流程图序 | `structured`: `{ kind: 'order', ids: string[] }` |
| `<MatchBoard bindSlot mode="pair\|group">` + `<MatchItem id side="left\|right\|bucket">` | 左右连线配对、多对一归类、集合/概念分桶 | `structured`: `{ kind: 'pairs', pairs: [string, string][] }` 或 `{ kind: 'groups', groups: Record<string, string[]> }` |
| `<DrawLayer bindSlot tools="point\|vector\|segment\|dashed\|wire\|polygon" maxItems snapGrid>`（嵌入 `<Stage>`） | 受力箭头、光路射线、几何辅助线、电路连线、区域标点 | `structured`: `{ kind: 'diagram', segments }` / `{ kind: 'vectors', vectors }` / `{ kind: 'circuit', components, wires }` / `{ kind: 'points', points }` |

- **无障碍、移动端与降级强制约束**：
  - 全部 5 类捕获原语及 `<Drag>` 均须提供原生 ARIA 角色、键盘完整可操作（`Arrow`/`Space`/`Enter`；`<Drag>` 与 `<DrawLayer>` 提供键盘坐标/节点选择兜底）与 390px 触屏 `>= 44px` 命中热区；
  - `visualMode === 'simple'`、TTS 与纯文本导出走 `stripMkxToFallback`（输出 `fallback` 题面描述 + 外层题目壳的标准无障碍输入兜底），绝不泄露 `mkx` 源码。

### 裁决 3：后端可组合判题原语体系（Q2=A / Q3=A 已采纳）
- **统一架构原则**：单道题由 `AssessmentCriterion[]`（1..16 条独立标准）自由拼装；每条标准独立绑定 `inputs: AssessmentInputAddress[]`、`maximum`、`kcLinks`、`interaction` 并产出独立 `AssessmentCriterionOutcome`（`scored | qualitative | partial | ungradable | unsubmitted`），并**解除 `modules/activity/views/workbook-grading-rules.ts:61` `bankTextRubric` 的单标准/单槽位硬限制**，支持同题混排确定性标准与 `workbook-text-rubric@1` LLM 量规标准。
- **完整判题原语谱系（保留 8 个既有 + 新增 4 个纯函数确定性原语）**：

| 判定器 ID | 状态 | 执行层与边界 | 覆盖能力与分步给分 |
| :--- | :--- | :--- | :--- |
| `frozen-value-match@1` | 既有 | `modules/activity` 纯函数 | 精确值 / 多套等价方案（1–16 套） |
| `selection-constraint@1` | 既有 | `modules/content` 纯函数 | 选区数量约束 / 多槽位交集约束 |
| `numeric-equivalence@1` / `numeric-tolerance@1` | 既有 | `modules/content` 纯函数 | BigInt 精确有理数 + 单位白名单 + 有效数字/小数位双轨（`earned` vs `grader_audit`） |
| `range-constraint@1` | 既有 | `modules/content` 纯函数 | 区间 / 目标±容差 + `partialMargin` 线性部分给分 |
| `multi-scheme-best@1` | 既有 | `modules/content` 纯函数 | 多槽位多解法方案择优（`all` / `proportional`） |
| `topology-equivalence@1` | 既有 | `modules/content` 纯函数 | 无向线段图二分匹配 + 电路图 WL 着色同构（硬顶 100k 步，超限诚实返回 `ungradable`） |
| `code-test-suite@1` | 既有 | `executors/code-sandbox` + `modules/content` 纯投影 | 隔离代码沙箱加权公开/隐藏用例；定性维度恒 `unknown` |
| `workbook-text-rubric@1` | 既有（解绑单标准限制） | `runtime/host` + `executors/teaching` | 开放论述/证明说理 LLM 量规评阅；与同题确定性标准独立并行，不污染客观题得分 |
| **`set-order-relation@1`** | **新增** | `modules/content/views/` 纯函数 | 统一处理**集合多选**（全对 / 漏选半给 / 错选零分 / Jaccard）、**序列排序**（全序 / LCS 或逆序对比例给分）、**配对**（`pairs`）与**分桶归类**（`groups`） |
| **`symbolic-equivalence@1`** | **新增（Q2=A）** | `modules/content/views/` 纯函数（复用 `packages/presentation-runtime/math-expr.ts`） | 确定性多点数值探针（`<=16` 确定性种子采样点 + 避奇点 + 容差）判定代数/三角/物理公式等价；可选形式校验记入 `grader_audit`，不抹杀概念分；零 `eval`；极端高阶符号证明回退 `workbook-text-rubric@1` 或 `code-test-suite@1` |
| **`geometry-vector-constraint@1`** | **新增** | `modules/content/views/` 纯函数 | 点距/在线/多边形区域内、**有向向量**（起点容差、方向角容差、模长比或平行/垂直约束）、光路角度反射定律校验；单标准限 `<=128` 图形对象 |
| **`state-predicate@1`** | **新增（Q3=A）** | `modules/content/views/` 纯函数（复用 `packages/presentation-runtime/math-expr.ts`） | 双模式声明式断言（`<=16` 条断言 × `MAX_STEPS=256`，加权分步给分）：优先 `inputs-only`（服务端独立重算控制变量不变量）；连续动力学场景放行 `sim-snapshot`（服务端校核输入界与守恒量 + 可选 `masteryWeightMode: 'full' \| 'formative-only'`） |

- **确定性错因与错步直出（`diagnosticRules`）**：
  - 允许确定性判定器在服务端私密 `parameters` 中声明可选 `diagnosticRules?: readonly { ruleId, when, errorStage: AssessmentErrorStage, misconceptionTag: string, feedback?: string }[]`（每条标准硬限 `<= 8` 条，绝不下发客户端），命中典型错答直接向 `AssessmentCriterionOutcome` 产出 `errorStage` 与诊断反馈，零 LLM 成本直供 `cognition@6.1`。
- **严格守住五构件与 [ADR-0039](0039-private-construct-implementations.md) 边界**：
  - 所有确定性判定器均为 `modules/content/views/` 下的无状态纯函数（零 DB/SQL/网络/LLM/随机种子，不接收写入回调或 HTTP 上下文），经 `modules/content/package.json` 显式子路径导出供 `modules/activity/views/question-assessment.ts` 调用；
  - 所有算法设显式硬预算上限（单表达式 `256` 步、探针 `16` 点、图形 `128` 项、拓扑 `100k` 步、单槽位作答载荷 `<= 8 KiB`、单题总作答维持 `<= 16 KiB`），超限一律诚实返回 `state: 'ungradable'`。

#### Phase A 判定参数

| 判定器 | 服务端 `parameters` |
| :--- | :--- |
| `set-order-relation@1` | `kind: 'selection' \| 'order' \| 'pairs' \| 'groups'`。 `expected` 对应标识数组、配对数组或分桶对象。 `scoring` 默认 `exact`。多选另支持 `omissions-half`（非空纯子集得半分）和 `jaccard`。排序另支持 `lcs` 和 `inversion`（正确先后关系占完整参考序列的比例）。配对与归类另支持 `proportional`。 |
| `symbolic-equivalence@1` | `expected` 为数学表达式，`variables` 将变量名映射到 `{ min, max }` 探针区间。 `probeCount` 默认 16，可声明 `tolerance`、`relativeTolerance`。参考式只在有限探针处比对，带变量时至少须有 4 个有效探针。可选 `formalExpected` 核对去空白后的表达式写法，结果单独计入 `grader_audit`。 |
| `geometry-vector-constraint@1` | `constraints` 对各输入的点和有向线段分别按提交顺序建立零基索引。 `point-distance` 用 `index/target/tolerance`，`on-line` 用 `index/line/tolerance` 和可选 `segment`，`in-polygon` 用 `index/vertices/tolerance`。 `vector` 用 `index/target/originTolerance/angleToleranceDeg`，可加 `lengthRatio: { min, max }` 和 `relation: 'directed' \| 'parallel' \| 'perpendicular'`。 `reflection` 用 `incoming/outgoing/surface/pointTolerance/angleToleranceDeg`。线段由 `from/to` 指定，点支持 `{ x, y }` 或 `[x, y]`。按通过约束的比例给分。 |
| `state-predicate@1` | `mode: 'inputs-only'` 用 `variables` 按标准输入顺序给数值字段命名。 `mode: 'sim-snapshot'` 则使用 `inputBounds`、`stateFields`、可选 `elapsedBounds` 与必填 `invariants`。状态字段支持 `number`、`boolean` 或固定长度 `{ kind: 'number-array' \| 'boolean-array', length }`，数组元素以 `变量名_索引` 引用。守恒量 `invariants` 必须全部通过才批改 `assertions`，二者合计最多 16 条。每条为 `{ expression, weight? }`，表达式返回 0 或 1，权重默认为 1。 `masteryWeightMode: 'formative-only'` 仍保留卷面得分，但排除于认知证据。 |

`diagnosticRules[].when` 使用 `{ answers: AssessmentAnswerValue[] }`，按当前标准的 `inputs` 顺序精确匹配已核验的作答值。存在得分损失时采用首条匹配规则。字节预算以各作答值的 UTF-8 JSON 长度累计。同一槽位的各路径共享 8 KiB 上限，各槽位共享 16 KiB 单题上限。

### 裁决 4：防作弊、安全与跨契约 Linter 护栏
1. **渲染安全零退步**：`mode="assessment"` 继续强制 [ADR-0037](0037-dangerous-html-ratchet.md) `dangerousHtml = 0`、`htmlSinkWrites = 0`（零新增白名单）、零外部 URL、零 `eval` / `new Function`；客户端永不执行任何判定器、永不信任客户端上报的 `earned` / `matched` / `errorStage`。
2. **跨契约槽位一致性 Linter（`validateMkxAssessmentBindings`）**：
   - 在 AI 出题（`question-authoring` / `save_question`）与入库校验节点强制执行双向核验：
     - **悬空绑定拦截**：`mkx` 中任意 `bindSlot` + `bindPath` 必须在 `response_schema` 中有对应 `(slotId, path)` 声明，且捕获原语产出 `AnswerKind` 与 `field.kind` 严格一致；
     - **孤儿槽位拦截**：`response_schema` 中每个非 `attachment` 槽位字段必须在 `mkx` 中被至少一个捕获原语绑定（除非显式标记由宿主标准文本框兜底），彻底杜绝「画了交互没绑槽位」或「前端不可达导致永远 `unsubmitted`」；
     - **判题输入闭环**：延续 `assessment.ts:114` 校验，确保每条 `AssessmentCriterion.inputs` 均指向已声明且前端可达的 `(slotId, path)`。
3. **`<Sim>` 防篡改诚实分级（Q3=A）**：
   - `state-predicate@1` 优先使用 `inputs-only` 模式——服务端直接以学习者提交的控制变量经 `math-expr.ts` 独立重算物理/数学不变量，100% 免疫客户端篡改；
   - 仅当连续 ODE/碰撞/波动仿真必须依赖客户端积分终态时使用 `sim-snapshot` 模式，服务端仍强制校验输入范围、快照字段类型与可复算守恒量，并通过可选 `masteryWeightMode: 'full' | 'formative-only'` 控制掌握度计权。

### 裁决 5：分期落地路线与协同（零阻塞 GenUI 4.0 Phase 1–2）

| 阶段 | 依赖关系 | 范围与建议负责组 | 冻结契约影响 |
| :--- | :--- | :--- | :--- |
| **Phase A（纯后端可组合判题原语）** | **零阻塞**（可立即与 `MAN-256/257` 并行） | **开发组 C**：新增 `set-order-relation@1`、`symbolic-equivalence@1`、`geometry-vector-constraint@1`、`state-predicate@1`（纯函数落 `modules/content/views/` + 接入 `modules/activity/views/question-assessment.ts`）；解绑 `bankTextRubric` 单标准限制；支持可选 `diagnosticRules`；全量单测与预算超限 `ungradable` 测试 | **0 触碰** `.swarm-contracts/FROZEN.sha256` |
| **Phase B（`mkx` `mode="assessment"` 协议 + 题目块存储 + 5 捕获原语）** | 依赖 **`MAN-256`**（Web `MkxBlock` 基础渲染）与 **Phase A** | **开发组 B + C**：`packages/presentation-runtime/mkx/` 扩 `mode: 'assessment'` 与 `validateMkxAssessmentBindings`；`modules/content` 新增块类型 `kind: 'mkx'`、`publicQuestionBlocks` 防泄题校验与 `StructuredMkxBlock`；`surfaces/web/src/presentation/mkx/` 实现 5 捕获原语 + `bindSlot` 受控接线到 `Workbook` 题目壳（含无障碍/键盘/`simple` 降级） | **0 触碰** `.swarm-contracts/FROZEN.sha256` |
| **Phase C（`<Sim>` 仿真题闭环 + Agent 出题技能接入）** | 依赖 **`MAN-258`**（`<Sim>` Canvas2D 沙箱）与 **Phase B** | **开发组 B + C**：打通 `<Sim bindSlot captureKeys>` → `state-predicate@1` 闭环；升级 `question-author-skill` / `question-verifier-skill` 支持输出「`mkx` 题面 + `slots` + 可组合 `criteria`」并跑过双向 Linter；更新 `docs/ARCHITECTURE.md §5 #6` | **0 触碰** `.swarm-contracts/FROZEN.sha256` |
| **Phase D（随 `MAN-260` 统一契约收口）** | 并入 **`MAN-260`**（GenUI 4.0 Phase 3） | **开发组 C + 架构治理者**：若跨包稳定后需将 `MkxAssessmentSlotBinding` / `MkxDocument` 提升至 `packages/contracts/presentation.ts`，随 `MAN-260` 一次性正式评审重签 `.swarm-contracts/FROZEN.sha256`，不单独制造契约震荡 | 随 `MAN-260` 一次性重签 |

---

## 3. 回退与兼容机制

- 既有 GenUI 3.7 `interaction`（V1/V2）题块与 8 个既有判定器保持 100% 向前兼容，零存量题目数据迁移风险；
- 新增 `mode="assessment"` 与 4 个确定性判定器均按版本号（`@1`）独立注册，出题侧以灰度开关控制，异常时可一键回退既有题型出题路径，已入库 `mkx` 题块天然可按 `fallback` + 宿主标准输入兜底作答。

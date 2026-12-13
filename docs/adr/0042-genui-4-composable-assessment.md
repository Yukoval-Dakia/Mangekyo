# ADR-0042：GenUI 4.0（`mkx`）题目呈现、声明式作答捕获与可组合后端判题协议

2026-12-13 ｜ 已采用（Owner 2026-12-13 批准 Q1=A / Q3=A，并于 2026-12-13 修订 Q2 与裁决 3/4/5：抛弃纯 TS 硬判数学等价，升级为「离散直判 + Fast-Pass 升格 + 带隔离 Python 验算的名师阅卷 Agent」；在 [ADR-0013](0013-module-five-primitives-and-host-assembly.md)、[ADR-0016](0016-presentation-runtime-and-contracts-slim.md)、[ADR-0037](0037-dangerous-html-ratchet.md)、[ADR-0039](0039-private-construct-implementations.md) 与 [ADR-0041](0041-genui-4-streaming-mkx.md) 之上演进；实码审计基线 `origin/main@c24eca6f`）

---

## 1. 背景与实码诊断

[ADR-0041](0041-genui-4-streaming-mkx.md)（`MAN-255` 已落地 `packages/presentation-runtime/mkx/` 与 `math-expr.ts`）确立了 `mkx` 在伴学讲解、活讲义与活教材中的演示呈现能力，并显式将正式题目与判分隔离在 `mode="presentation"` 之外。对题库、判分链路与体验实测的审计表明：

1. **底座代数学形态已具备高度可组合性，前期零触碰冻结契约**：
   - `modules/content/views/assessment.ts` 已定义 `AnswerSlot`（`slotId` + `schemaVersion` + `fields: { path: JsonPointer, kind: 'numeric' | 'text' | 'attachment' | 'trace' | 'structured' }[]`）、`AssessmentCriterion`（多输入地址 `inputs`、`evaluator: { id, version }`、`parameters: Json`、`maximum`、`kcLinks`、`interaction: 'conjunctive' | 'compensatory'`）与 `AssessmentRelease`；
   - `modules/activity/views/assessment-values.ts` 已定义完整的 `AssessmentSubmission`、`AssessmentCriterionOutcome`（含 `earned`、`evidence`、`errorStage`、`grader_audit`、`sandboxResult`）与无满分禁 `scored` 硬守卫；
   - 以上文件均不在 `.swarm-contracts/FROZEN.sha256`（29 份冻结文件）内；既有 5 种 `AssessmentAnswerValue['kind']` 已足以编码任意交互作答载荷，Phase A–C 无需修改任何冻结契约或内核 Schema。
2. **现行 5 处结构性缺口阻碍「任意学科题型自由组合 + 名师级零误杀批改」**：
   - **呈现与作答捕获断层**：`QuestionAsset.blocks` 仅支持 `text/formula/table/image/interaction(V1/V2 JSON)`，缺乏轻量化、人类可 Diff 的块级 `mkx` 呈现与受控作答捕获原语；
   - **自由表达题硬判误杀**：对代数表达式、数值+单位、受力/几何矢量图与多槽位物理状态等学生表达高度自由的题，若用僵化纯规则（含纯 TS 符号等价探针）一刀切判 0 分，极易误杀换字母、等价变形、换算单位、无计算器合理估算或带错数延续正确推导的作答，迫使学生反复触发申诉；
   - **阅卷 Agent 能力与可靠性未拉满**：现行 `executors/teaching/skills/assessment-skill.ts` 既未挂载隔离 Python 验算工具，又在 `parseAssessmentOutput` 中把结构化 `checks[]` 压扁成纯文本丢弃、且 `input.answer.includes(item.quote)` 严格子串校验会因单个空格或标点差异将整题退化为 `pending`；`runtime/host/classroom-workbook/workbook-assessment.ts` 亦未传入完整交互图数据与学段/考纲约束；
   - **客观题与主观题混排受限**：`modules/activity/views/workbook-grading-rules.ts:61` 的 `bankTextRubric` 硬限制 `item.criteria.length === 1 && item.slots.length === 1`，使同一道大题无法组合离散确定性标准、Fast-Pass 升格标准与开放论述量规；
   - **出题一致性缺静态护栏**：尚无跨契约 Linter 校验题目 `mkx` 捕获原语 `bindSlot`/`bindPath` 与 `response_schema` 声明槽位的双向覆盖与类型一致。

**核心目标**：以 **「`mkx` 交互原语 × `AnswerSlot` 槽位声明 × 两层协同判题协议（离散直判 + Fast-Pass 无感升格给带 Python 验算的名师阅卷 Agent）」** 彻底取代硬编码题型枚举与僵化硬判，把「一键申诉重判」退回极少触发的最后兜底，同时守死防泄题、`dangerousHtml=0`、零 `eval`、五构件纯函数边界与冻结契约零前期震荡。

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

### 裁决 3：两层协同判题协议与一等公民名师阅卷引擎（2026-12-13 Owner 修订，Q3=A 保留，Q2 废止纯 TS 符号硬判）
- **核心架构原则：彻底抛弃「硬判数学等价一刀切判错」**：
  - 单道题由 `AssessmentCriterion[]`（1..16 条独立标准）自由拼装；每条标准独立绑定 `inputs: AssessmentInputAddress[]`、`maximum`、`kcLinks`、`interaction` 并产出独立 `AssessmentCriterionOutcome`，并**解除 `modules/activity/views/workbook-grading-rules.ts:61` `bankTextRubric` 的单标准/单槽位硬限制**，支持同题混排离散直判、Fast-Pass 升格与开放量规标准。
  - 全部判题标准按表达自由度严格分为 **两层**：
    1. **第一层（纯确定性直判，0ms / 0 误杀）**：**仅**负责真正离散、无歧义的题型与标准——单选/多选/集合、排序/配对/归类（`set-order-relation@1`）、离散拓扑/电路连线（`topology-equivalence@1`）、代码沙箱测试集（`code-test-suite@1`）及纯离散选项/枚举的 `selection-constraint@1` / `frozen-value-match@1`。命中即直接落定得分与错因，无需模型往返。
    2. **第二层（Fast-Pass 快速满分 + 未命中无感升格给带 Python 验算的名师阅卷 Agent）**：针对表达式/公式、数值+单位、几何/受力矢量图、多槽位物理状态/仿真等学生表达高度自由的标准，纯确定性判定器**只做 Fast-Pass（命中标准即 0 成本直接给满分）**；一旦未命中（换字母、不同化简形态、单位换算、无计算器合理估算、画图略偏但物理关系对、或前步算错后续原理正确），**严禁武断直接判 0 分误杀**，而是返回明确的无副作用升格信号（例如 `escalate` 标记，由宿主 `runtime/host/classroom-workbook/workbook-assessment.ts` 无感交由带隔离 Python 验算的阅卷 Agent 接管复核）。
       - **废止原 Q2 方案 A**：不再建设纯 TS 符号等价判定器 `symbolic-equivalence@1` 去定生死；公式/表达式类标准若配置纯字面/标准值 Fast-Pass 仅作 0 成本满分捷径，未命中一律升格至带隔离 Python 的阅卷 Agent 客观验算；
       - **无模型环境诚实降级**：仅当当前环境没有任何可用模型评阅路由时，才诚实保留 `pending` / `ungradable` 并明确提示原因，绝不靠脆弱硬规则强判 0 分。

- **两层判题原语谱系**：

| 判定器 ID | 层级与定位 | 执行层与边界 | 覆盖能力与未命中策略 |
| :--- | :--- | :--- | :--- |
| `selection-constraint@1` / `frozen-value-match@1` | **第一层 · 离散直判** | `modules/content` / `modules/activity` 纯函数 | 纯离散选项/数量/交集/枚举精确匹配，直接定分 |
| **`set-order-relation@1`** | **第一层 · 离散直判（新增）** | `modules/content/views/` 纯函数 | 统一处理**集合多选**（全对 / 漏选半给 / 错选零分 / Jaccard）、**序列排序**（全序 / LCS 或逆序对比例给分）、**配对**（`pairs`）与**分桶归类**（`groups`），直接定分 |
| `topology-equivalence@1` | **第一层 · 离散直判（既有）** | `modules/content/views/` 纯函数 | 离散电路图 WL 着色同构与严格线段匹配（硬顶 100k 步，超限诚实返回 `ungradable`） |
| `code-test-suite@1` | **第一层 · 沙箱直判（既有）** | `executors/code-sandbox` + `modules/content` 纯投影 | 隔离代码沙箱加权公开/隐藏用例；定性维度恒 `unknown` |
| `numeric-equivalence@1` / `numeric-tolerance@1` / `range-constraint@1` / `multi-scheme-best@1` | **第二层 · Fast-Pass**（改造升级） | `modules/content/views/` 纯函数 → 未命中升格至 `runtime/host` 阅卷 Agent | 命中预期数值/容差/范围/方案即 **0ms 满分直通**（保留 `grader_audit` 精度核验）；未命中时返回 `escalate` 信号交由名师阅卷 Agent 结合 Python 验算复核换算、估算与过程分（无模型路由时诚实降级） |
| **`geometry-vector-constraint@1`** | **第二层 · Fast-Pass（新增）** | `modules/content/views/` 纯函数 → 未命中升格至 `runtime/host` 阅卷 Agent | 点距/区域、有向向量（起点/方向角/模长比/平行垂直）、光路角度反射定律快速满分核验（限 `<=128` 图形对象）；未命中即 `escalate` 交阅卷 Agent 核验物理/几何关系（避免作图微偏误杀） |
| **`state-predicate@1`** | **第二层 · Fast-Pass（新增，Q3=A）** | `modules/content/views/` 纯函数（复用 `math-expr.ts`）→ 未命中升格至 `runtime/host` 阅卷 Agent | 双模式声明式断言（`<=16` 条 × `MAX_STEPS=256`）：优先 `inputs-only`（服务端重算控制变量不变量）；连续动力学放行 `sim-snapshot`（服务端校核守恒量 + 可选 `masteryWeightMode`）。命中即满分直通，未命中即 `escalate` 复核 |
| **`workbook-text-rubric@1`（一等公民名师阅卷引擎）** | **第二层 · 语义与计算权威（重构升级）** | `runtime/host/classroom-workbook/workbook-assessment.ts` + `executors/teaching/skills/assessment-skill.ts` | 承接全部开放论述/证明说理、公式推导、以及所有第二层 Fast-Pass 未命中升格标准；解绑单标准/单槽位限制，与第一层离散标准同题并行共存 |

- **一等公民名师阅卷引擎硬规范（重构 `assessment-skill.ts` + `workbook-assessment.ts`）**：
  1. **给足完整上下文**：每次调用必须传入完整题干（含共用材料）、标准答案/参考推导、得分要点（rubric）、学段与考纲约束（如「无计算器要求」）、以及学生完整作答与结构化交互图/槽位数据（含 Fast-Pass 未命中诊断上下文）。
  2. **鼓励按需调用隔离 Python 验算**：向 `assessment-skill` 挂载既有隔离 Python 计算沙箱工具；遇到代数等价、换元、单位换算、方程变形、数值估算或前步带错数继续推导时，优先调用隔离 Python 客观验算，**既不靠 LLM 心算瞎蒙，也不靠纯 TS 死规则硬判**。
  3. **三条名师阅卷铁律（强制写入 `assessment-skill` 指令与单测验收）**：
     - **铁律 1 · 同解异构一律满分**：等价变形、换字母/换元、单位换算、不同化简形态只要逻辑严密即给满分；
     - **铁律 2 · 过程分不连坐（Error Carried Forward）**：前步计算或抄录出错但后续物理/数学原理与推导过程正确时，照常给后续步骤过程分，并精准标定首个错步（`errorStage` + `stepRef`）；
     - **铁律 3 · 学科事实高于坏 rubric（自修题库而非推给学生申诉）**：当识别到题干缺失必要常数（如无计算器考纲未给 $\lg$ 值）或 rubric 与题干矛盾（如验证性实验错写成探究性实验量规）时，公正按学科规范给分，并在后台静默产出一条结构化**题库质量修补信号**交教研团异步自修。
  4. **工程可靠性硬要求**：
     - **结构化 `checks[]` 全链路透传**：`Assessment` 与正式批改结果必须正式保留并透传结构化分项 `checks[]`（`criterion / status / earned / possible / stepRef / reference / quote`），**严禁再压扁成纯文本丢弃**，直接驱动前端逐项得分明细与 `modules/activity/views/workbook-derivation.ts` 精准分步复盘；
     - **`quote` 归一化容错**：`assessment-skill.ts` 摒弃脆弱的 `input.answer.includes(item.quote)` 严格子串校验，改为 **NFKC + 空白折叠 + 中英文标点归一化** 容错匹配并配合局部回退，彻底消灭因单个空格或标点差异导致的整题退化 `pending`；
     - **交卷默认自动批改 + 申诉退回兜底**：交卷后在已授权评阅路由下默认自动触发整卷批改（本机零费路由零费用弹窗），彻底解决判分准确度与流畅度，「一键申诉重判」退回极少触发的最后兜底，严禁当作判分偷懒的逃生口。

- **确定性错因直出与五构件纯函数边界（[ADR-0039](0039-private-construct-implementations.md)）**：
  - 第一层离散判定器与第二层 Fast-Pass 判定器均为 `modules/content/views/` 下的无状态纯函数（零 DB/SQL/网络/LLM/随机种子，不接收写入回调或 HTTP 上下文），可带可选服务端私密 `diagnosticRules`（`<=8` 条/标准）与显式计算预算硬顶；
  - 一切 LLM 调优与隔离 Python 验算严格留在 `executors/teaching` + `executors/code-sandbox` + `runtime/host/classroom-workbook/`，绝不泄漏进 `modules/*`。

#### Phase A1 判定参数

| 判定器 | 服务端 `parameters` |
| :--- | :--- |
| `set-order-relation@1` | `kind: 'selection' \| 'order' \| 'pairs' \| 'groups'`。 `expected` 对应标识数组、配对数组或分桶对象。 `scoring` 默认 `exact`。多选另支持 `omissions-half`（非空纯子集得半分）和 `jaccard`。排序另支持 `lcs` 和 `inversion`（正确先后关系占完整参考序列的比例）。配对与归类另支持 `proportional`。 |
| `symbolic-equivalence@1` | 字面满分捷径。 `expected` 为参考表达式，比较时仅去除首尾空白。 可选 `formalExpected` 单独记录 `grader_audit`。原参数格式仍接受变量区间、容差和最多 16 个探针的声明。表达式只做有界语法检查，无采样求值。 |
| `geometry-vector-constraint@1` | `constraints` 对各输入的点和有向线段分别按提交顺序建立零基索引。 `point-distance` 用 `index/target/tolerance`，`on-line` 用 `index/line/tolerance` 和可选 `segment`，`in-polygon` 用 `index/vertices/tolerance`。 `vector` 用 `index/target/originTolerance/angleToleranceDeg`，可加 `lengthRatio: { min, max }` 和 `relation: 'directed' \| 'parallel' \| 'perpendicular'`。 `reflection` 用 `incoming/outgoing/surface/pointTolerance/angleToleranceDeg`。线段由 `from/to` 指定，点支持 `{ x, y }` 或 `[x, y]`。所有约束通过时满分。 |
| `state-predicate@1` | `mode: 'inputs-only'` 用 `variables` 按标准输入顺序给数值字段命名。 `mode: 'sim-snapshot'` 则使用 `inputBounds`、`stateFields`、可选 `elapsedBounds` 与必填 `invariants`。状态字段支持 `number`、`boolean` 或固定长度 `{ kind: 'number-array' \| 'boolean-array', length }`，数组元素以 `变量名_索引` 引用。守恒量 `invariants` 必须全部通过才批改 `assertions`，二者合计最多 16 条。每条为 `{ expression, weight? }`，表达式须返回 0 或 1。全部断言通过时满分，保留原权重字段校验。 `masteryWeightMode: 'formative-only'` 仍保留卷面得分，但排除于认知证据。 |

`diagnosticRules[].when` 使用 `{ answers: AssessmentAnswerValue[] }`，按当前标准的 `inputs` 顺序精确匹配已核验的作答值。离散直判损失得分或 Fast-Pass 未命中时采用首条匹配规则。字节预算以各作答值的 UTF-8 JSON 长度累计。同一槽位的各路径共享 8 KiB 上限，各槽位共享 16 KiB 单题上限。

Fast-Pass 未命中时，内容视图返回 `state: 'escalate'`。活动视图以 `state: 'pending'` 保存`escalation.reason: 'fast-pass-miss'`，并按需保存服务端诊断。宿主通过 `workbookCriterionReview` 识别开放量规与需升格的标准。原有范围 `partialMargin` 和多方案权重继续接受校验，低于满分的结果统一进入复核。

### 裁决 4：防作弊、安全与跨契约 Linter 护栏
1. **渲染安全零退步**：`mode="assessment"` 继续强制 [ADR-0037](0037-dangerous-html-ratchet.md) `dangerousHtml = 0`、`htmlSinkWrites = 0`（零新增白名单）、零外部 URL、零 `eval` / `new Function`；客户端永不执行任何判定器、永不信任客户端上报的 `earned` / `matched` / `errorStage` / `checks`。
2. **升格与沙箱安全边界**：
   - 第二层 Fast-Pass 纯函数仅允许在服务端产出「满分直通」或无副作用 `escalate` 信号；宿主仅在已验证提交版本与授权路由后启动阅卷 Agent；
   - 阅卷 Agent 调用 Python 验算强制走隔离计算沙箱（零宿主网络/文件系统访问），严禁把学生作答拼接进未隔离进程或 `eval`；
   - 铁律 3 产出的后台题库质量修补信号仅作为教研团异步维护线索（遵循三色自治黄灯/受控命令），**严禁**在批改流程或只读视图中直接静默覆写已冻结题目事实。
3. **跨契约槽位一致性 Linter（`validateMkxAssessmentBindings`）**：
   - 在 AI 出题（`question-authoring` / `save_question`）与入库校验节点强制执行双向核验：
     - **悬空绑定拦截**：`mkx` 中任意 `bindSlot` + `bindPath` 必须在 `response_schema` 中有对应 `(slotId, path)` 声明，且捕获原语产出 `AnswerKind` 与 `field.kind` 严格一致；
     - **孤儿槽位拦截**：`response_schema` 中每个非 `attachment` 槽位字段必须在 `mkx` 中被至少一个捕获原语绑定（除非显式标记由宿主标准文本框兜底），彻底杜绝「画了交互没绑槽位」或「前端不可达导致永远 `unsubmitted`」；
     - **判题输入闭环**：延续 `assessment.ts:114` 校验，确保每条 `AssessmentCriterion.inputs` 均指向已声明且前端可达的 `(slotId, path)`。
4. **`<Sim>` 防篡改诚实分级（Q3=A）**：
   - `state-predicate@1` 优先使用 `inputs-only` 模式——服务端直接以学习者提交的控制变量经 `math-expr.ts` 独立重算物理/数学不变量；
   - 仅当连续 ODE/碰撞/波动仿真必须依赖客户端积分终态时使用 `sim-snapshot` 模式，服务端仍强制校验输入范围、快照字段类型与可复算守恒量，并通过可选 `masteryWeightMode: 'full' | 'formative-only'` 控制掌握度计权。

### 裁决 5：分期落地路线与协同（零阻塞 GenUI 4.0 Phase 1–2）

| 阶段 | 依赖关系 | 范围与建议负责组 | 冻结契约影响 |
| :--- | :--- | :--- | :--- |
| **Phase A1（纯后端离散直判 + Fast-Pass 升格原语）** | **零阻塞**（可立即与 `MAN-256/257` 并行） | **开发组 C**：新增第一层离散直判 `set-order-relation@1`；新增第二层 Fast-Pass 原语 `geometry-vector-constraint@1` / `state-predicate@1` 并将数值/范围/多方案判定器升级为「命中满分直通 + 未命中返回 `escalate` 升格信号」（**不再建设纯 TS 符号硬判 `symbolic-equivalence@1`**）；解绑 `bankTextRubric` 单标准/单槽位限制；支持服务端 `diagnosticRules`；全量单测与超限 `ungradable` 覆盖 | **0 触碰** `.swarm-contracts/FROZEN.sha256` |
| **Phase A2（一等公民名师阅卷引擎重构）** | **零阻塞**（可与 Phase A1 并行或紧接） | **开发组 C**：重构 `executors/teaching/skills/assessment-skill.ts` 与 `runtime/host/classroom-workbook/workbook-assessment.ts`——传入完整题干/参考解/考纲约束/交互图数据、挂载隔离 Python 验算工具、落实三条名师阅卷铁律（同解异构满分 / ECF 过程分不连坐 / 学科事实高于坏 rubric + 静默题库修补信号）、全链路保留并透传结构化 `checks[]` 至前端与 `workbook-derivation.ts`、`quote` 改为 NFKC+空白/标点归一化容错、已授权路由交卷默认自动触发整卷批改（本机零费零弹窗） | **0 触碰** `.swarm-contracts/FROZEN.sha256` |
| **Phase B（`mkx` `mode="assessment"` 协议 + 题目块存储 + 5 捕获原语）** | 依赖 **`MAN-256`**（Web `MkxBlock` 基础渲染）与 **Phase A1** | **开发组 B + C**：`packages/presentation-runtime/mkx/` 扩 `mode: 'assessment'` 与 `validateMkxAssessmentBindings`；`modules/content` 新增块类型 `kind: 'mkx'`、`publicQuestionBlocks` 防泄题校验与 `StructuredMkxBlock`；`surfaces/web/src/presentation/mkx/` 实现 5 捕获原语 + `bindSlot` 受控接线到 `Workbook` 题目壳（含无障碍/键盘/`simple` 降级与 `checks[]` 逐项得分展示） | **0 触碰** `.swarm-contracts/FROZEN.sha256` |
| **Phase C（`<Sim>` 仿真题闭环 + Agent 出题技能接入）** | 依赖 **`MAN-258`**（`<Sim>` Canvas2D 沙箱）与 **Phase A2 + B** | **开发组 B + C**：打通 `<Sim bindSlot captureKeys>` → `state-predicate@1` Fast-Pass / 阅卷 Agent 闭环；升级 `question-author-skill` / `question-verifier-skill` 支持输出「`mkx` 题面 + `slots` + 两层可组合 `criteria`」并跑过双向 Linter；更新 `docs/ARCHITECTURE.md §5 #6` | **0 触碰** `.swarm-contracts/FROZEN.sha256` |
| **Phase D（随 `MAN-260` 统一契约收口）** | 并入 **`MAN-260`**（GenUI 4.0 Phase 3） | **开发组 C + 架构治理者**：若跨包稳定后需将 `MkxAssessmentSlotBinding` / `MkxDocument` / `checks[]` 跨包契约提升至 `packages/contracts/`，随 `MAN-260` 一次性正式评审重签 `.swarm-contracts/FROZEN.sha256`，不单独制造契约震荡 | 随 `MAN-260` 一次性重签 |

---

## 3. 回退与兼容机制

- 既有 GenUI 3.7 `interaction`（V1/V2）题块与既有判定器保持 100% 向前兼容，零存量题目数据迁移风险；
- 新增 `mode="assessment"`、Fast-Pass 升格与名师阅卷引擎均按版本号与路由能力渐进启用；无可用模型评阅路由时，第一层离散题继续 0ms 精确判分，第二层未命中标准诚实降级为 `pending` / `ungradable` 并提示，绝不静默误杀；已入库 `mkx` 题块天然可按 `fallback` + 宿主标准输入兜底作答。

---

## 4. 2026-12-13 Owner 修订记录

- **修订动因**：Owner 审阅体验组实测后确立核心原则——「『一键申诉重判』不是开发的逃生口，必须彻底解决判分问题；目前做法偏死板，尤其是硬判数学等价其实效果不好。」
- **废止的初版裁决**：废止初版 Q2 方案 A 中「以纯 TS 多点数值探针判定器 `symbolic-equivalence@1` 直接判定代数/公式对错」的设计；不再允许第二层自由表达题在规则未命中时直接武断判 0 分。
- **确立的新架构基线**：
  1. 判分全面确立「**第一层纯确定性离散直判 + 第二层 Fast-Pass 满分直通与未命中无感升格给带隔离 Python 验算的名师阅卷 Agent**」两层协同架构；
  2. 将 `executors/teaching/skills/assessment-skill.ts` 与 `runtime/host/classroom-workbook/workbook-assessment.ts` 升级为一等公民名师阅卷引擎，硬性落实三条阅卷铁律（同解异构满分、ECF 过程分不连坐、学科事实高于坏 rubric 并静默上报教研团自修）、结构化 `checks[]` 全链路透传、`quote` NFKC/空白/标点归一化容错与已授权路由交卷自动批改；
  3. Phase A 拆清为 **Phase A1（离散直判 + Fast-Pass 升格原语）** 与 **Phase A2（一等公民名师阅卷引擎重构）**，两者均零阻塞且零触碰 `.swarm-contracts/FROZEN.sha256`。

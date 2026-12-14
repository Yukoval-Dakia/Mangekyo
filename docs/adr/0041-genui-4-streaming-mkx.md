# ADR-0041：GenUI 4.0 流式类 JSX（`mkx`）呈现协议、三层原语与边界规范

2026-12-13 ｜ 已采用（Owner 2026-12-13 批准；在 [ADR-0016](0016-presentation-runtime-and-contracts-slim.md)、[ADR-0037](0037-dangerous-html-ratchet.md)、[ADR-0039](0039-private-construct-implementations.md) 与 [ADR-0040](0040-advisory-package-line-budgets.md) 之上演进；实码审计基线 `origin/main@d2e35c97`；研究来源：外部研究组第 24 期深研报告）

---

## 1. 背景与实码诊断

当前 GenUI 3.7 在实码中存在 4 个结构性瓶颈：

1. **Tool Call 往返延迟与正文/图解双脑缝合**：`executors/teaching/skills/companion-skill.ts` 与 `teaching-skills.ts` 要求模型先发 `mount_artifact` 工具调用传完整 `InteractiveArtifactV2` JSON，落盘回传 `mountId` 后再发起第二轮写正文并插 `[[artifact:<id>]]`，经 `packages/presentation-runtime/interleave.ts` 缝合；流式阶段只能用 `streaming.ts`（`parsePartialJsonObject`）修补残缺 JSON 字符串并丢弃 `script`，一旦嵌套字符串引号或双反斜杠转义错位即整块退化。
2. **三向符号联动（Brushing）三套割裂语法**：正文 `<span data-sym="Fn">`（经 `surfaces/shared/presentation/page-doc-state.ts` 转写为 `#mk-sym-*`）、公式 `\htmlData{sym=Fn}{F_N}`（双反斜杠易翻车）与画布 `data-sym` + `MangekyoCanvas.highlightSym/syncSymValue` 三处口径分离。
3. **NativeKit 与 Sandboxed Iframe 二元割裂**：`surfaces/web/src/presentation/NativeKit.tsx` 仅支持 8 类固定结构；自由实验装置被迫启动 `/sandbox/micro-canvas` iframe（`runtime/host/core/http-kit.ts`），承担 `shell-ready → mount → ready` 握手开销与异步 `mangekyo:math` 往返，并迫使 `micro-canvas-kit.ts` 与 `http-kit.ts` 长期滞留在 `ADR-0037` `htmlSinkWrites` 唯二白名单。
4. **可审阅性与活教材 Diff 负担**：嵌套 JSON 字符串内的 HTML/CSS/SVG/JS 对人类审阅与活教材 L2 行内 Diff 极不友好。

**演进目标**：引入围栏式流式类 JSX 协议（`mkx`）+ 强约束 M3E 语义 Token 词表（宿主 React 原生零 iframe 渲染，覆盖任意声明式 SVG 与直操拖拽）+ 极薄隔离 `<Sim>` Canvas2D 沙箱（承接 60fps 连续物理仿真与交互小游戏），实现 **零 Tool Call 往返、零学科模板硬编码、零外部依赖、`dangerousHtml=0` 与 `htmlSinkWrites` 只缩不增**。

---

## 2. 架构裁决（D1–D7）

### D1：Markdown 混排定界语法（采纳方案 A）
- 模型在单轮自然回复的 Markdown 流中直接输出 ```` ```mkx id="..." title="..." fallback="..." ```` 围栏块，写到哪画到哪，彻底取代伴学概念图解的 `mount_artifact` + `[[artifact:<id>]]` 双轮往返。
- Markdown 正文**禁止**任意裸 JSX 标签直接混排（免疫理科正文 `a < b`、`x < 0`、`List<T>` 冲突）；正文仅额外放行两个严格白名单符号原语：
  - `<Sym id="[A-Za-z0-9_.:-]{1,64}">标签文本</Sym>`
  - `<SymVal id="[A-Za-z0-9_.:-]{1,64}" fallback="默认值" />`
  - 底层在 `surfaces/shared/presentation/page-doc-state.ts` 扩展现有 `transformSymSpansToMarkdown`，同时完整向下兼容历史 `<span data-sym>` / `<span data-sym-value>`；其余一切原始 HTML 继续被 `react-markdown skipHtml` 丢弃。
- **降级与纯文本消费强制规范**：`packages/presentation-runtime/mkx/` 必须提供 `stripMkxToFallback(markdown)` 与 `splitMkxSegments(markdown, { streaming })`；在 `visualMode === 'simple'`、TTS 朗读（`CompanionThreadParts.tsx` `SpeechReadAloudButton`）、Markdown 导出与搜索摘要中统一替换为 `fallback` 人话摘要，**绝不泄露原始 `mkx` 源码**。

### D2：Layer 3A 反应式表达式求值边界与单源归位（采纳方案 A + 分层纠偏）
- `<State>` / `<Derive>` 与 SVG 动态属性/文本插值全部走**零 `eval`、零 `new Function` 的有界纯 AST 求值器**，支持算术、幂、三角/对数、比较与三元条件 `a ? b : c`、`clamp/lerp/hypot/min/max/round/sign`，强约束：单表达式 `<= 2048` 字符、解析深度 `<= 64`、AST 求值步数 `<= 256`、变量表原型隔离（`Object.create(null)` + 拦截 `__proto__/constructor/prototype`）。
- **实码分层纠偏（严守 `ADR-0016`）**：现行 `math-expr.ts`（144L）位于 `surfaces/shared/presentation/math-expr.ts`，而 `packages/presentation-runtime/` **严禁**反向导入 `surfaces/shared/`（`scripts/check-structure.mjs` 硬阻断）。Phase 1 将其整体升格至 `packages/presentation-runtime/math-expr.ts` 并扩展为上述统一有界求值器，同时**删除** `surfaces/shared/presentation/math-expr.ts`（零转发空壳，改为从 `@mangekyo/presentation-runtime` 导入），使 `PlotNodeV2` 与 `mkx` 共享单一真源。

### D3：Layer 3B `<Sim>` 连续动力学仿真与小游戏沙箱载体（采纳方案 A · 一期）
- 凡需 60fps 连续时间积分（ODE / Verlet / 刚体碰撞 / 粒子热运动 / 波动方程）、有环电路/逻辑门实时求解或交互式小游戏循环的场景，统一使用 `<Sim width height fps controls bind={[...]}>`（直接写未转义纯 JS，告别 JSON 字符串双反斜杠）。
- **一期复用既有 opaque-origin `/sandbox/micro-canvas` iframe**：
  - 沿用 `runtime/host/core/http-kit.ts` 既有的 `microCanvasShellCsp`（`default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'`）与 nonce 校验 `postMessage` 桥，新增极简 `mangekyo:sim` 协议；
  - 仅暴露单一受控 `<canvas>` 2D 上下文与冻结对象 `mk`（`{ ctx, width, height, state, setState, pointer, sym, theme }`），**禁止 `<Sim>` 协议写入任意 `innerHTML` / DOM 节点**；
  - 执行安全红线：脚本硬限 `<= 16KB`，沿用 `packages/presentation-runtime/normalize.ts` 的 `hasForbiddenCanvasCode` 阻断网络/存储/`eval`/`Function`/`window.top`，并强制帧耗时看门狗（连续 10 帧 `> 50ms` 自动暂停并提示）；
  - 协议限定为纯三回调（`onReset(s, sim)` / `onStep(dt, s, sim)` / `onDraw(ctx, s, sim, theme)`），不暴露 DOM API，为远期无缝迁移至 Web Worker + `OffscreenCanvas` 保留平滑演进界面。

### D4：持久化、`@calc_*` 权威算力与判分隔离（采纳方案 A）
- 对话中内联 `mkx` 随回合消息文本持久化；活教材按段落块存 `mkx` 源文本（直接享受 L2 行内 Diff 审阅能力）。
- `PageDocStateStore`（`surfaces/shared/presentation/page-doc-state.ts`）死守**纯视图态、零 PG 领域写入**。
- 涉及 `@calc_*` Python 权威计算（`modules/activity/commands/record-calc-artifact.ts`）或正规做题/服务端判分（`assessment_contract`、`modules/activity`），继续走既有受控工具与独立题块契约，**严禁**混入 `mkx` 演示面。

### D5：冻结契约 `packages/contracts/presentation.ts` 变更节奏（采纳方案 B）
- **Phase 0–2 零触碰冻结契约**：不修改 `.swarm-contracts/FROZEN.sha256` 中的 `packages/contracts/presentation.ts` 与 `kernel/src/presentation-contract.ts`；全部 `mkx` 纯运行时独立放在 `packages/presentation-runtime/mkx/`，Web 渲染独立放在 `surfaces/web/src/presentation/mkx/`，与现行 GenUI 3.7 `InteractiveArtifactV2` 零耦合共存。
- Phase 3（MAN-260）将 `MkxDocument` 版本契约合入 `packages/contracts/presentation.ts`，仅重签该文件的冻结哈希。

### D6：统一符号联动与 KaTeX 安全渲染边界（治理补充）
- `<Formula expr="..." syms={{ Fn: "F_N", theta: "\\theta" }} />` 及行内简写宏 `\sym{Fn}{F_N}` 必须在渲染前经 `sanitizeSymKey` 校验键名，再安全展开为受 `surfaces/web/src/presentation/math-options.ts`（`trustSymHtmlData`、`maxSize: 10`、`throwOnError: false`）放行的 `\htmlData{sym=<id>}{<body>}`；
- 宿主直走现有 `MathText`（`remark-math` + `rehype-katex` React VDOM），**零 `dangerouslySetInnerHTML`、零异步 `mangekyo:math` 往返**。

### D7：流式引用清洗与回复体积护栏（治理补充）
- **流式 `[` 误截断防护**：实码核查发现 `executors/teaching/skills/companion-skill.ts:177` 当前调用 `stripIncompleteCiteSuffix`（未跳过代码块），在流式输出 ```` ```mkx ```` 数组属性（如 `origin={[40, 190]}` 或 `snap={[[...]]}`）尾部暂态 `[` 时会产生误截。Phase 1 须切换为同文件已提供的 `stripPendingCiteTail`（`packages/presentation-runtime/inline-citations.ts:88`，经 `mapOutsideCodeSpans` 跳过围栏代码块）。
- **单块与单轮体积护栏**：单块 `mkx` 硬限 `<= 16KB`、单轮 Phase 1 限 `<= 2` 块、单块 `<Slider>` 硬限 `<= 3` 个；`companion-skill.ts:202` 现行 `12_000` 字符上限在 Phase 1 维持不变（Phase 2 引入 `<Sim>` 后若实测长回复逼近上限，再依实测数据单独决策）。

---

## 3. 三层原语词表与硬边界规范

整套对模型暴露的 `mkx` 能力说明书硬限 **<= 1,200 tokens**（与现行 `GENUI_CAPABILITY_REFERENCE` 持平）：

| 层级 | 运行位置 | 原语集合（全部领域中性，零学科模板） | 强制护栏 |
| :--- | :--- | :--- | :--- |
| **Layer 1：M3E 语义 Token & 控件原子** | 宿主 React 树（0 iframe） | **Token**：`tone`（`primary\|accent\|warn\|positive\|negative\|muted`）、`surface`（`flat\|low\|card\|stage`）、`gap/pad`（`xs\|sm\|md\|lg`）、`ratio`（`1:1\|3:2\|2:1\|1:2`，`<=560px` 自动单栏）<br>**15 原子**：`Stack / Row / Split / Grid / Card / Callout / Fold / Tabs+Tab / Stepper+Step / Compare / Timeline / Metric / Slider / Toggle / Preset / PredictGate / Formula` | 零手写色值/像素/CSS；单块 `<=3` `<Slider>`；`<PredictGate>` 强制 `skippable`；静态 Linter 拦截伪选择题/表单提交与 `assessment_contract` |
| **Layer 2：统一符号联动** | 宿主 React 树 + `PageDocStateStore` | 正文 `<Sym>` / `<SymVal>`；公式 `<Formula syms>` / `\sym{id}{body}`；任意 Layer 1/3 原语 `sym="..."` 属性 | 键名强制 `SYM_KEY_RE`；纯视图态零 PG 写入；不给普通陈述句滥加标注 |
| **Layer 3A：声明式 SVG + 直操 + 轻状态** | 宿主 React 树（0 iframe） | `Stage / Group / Line / Arrow / Rect / Circle / Ellipse / Path / Polygon / Arc / Label / Axes / Curve` + `<Drag axis\|mode="angle"\|mode="onPath" bounds snap>` + `<State>` / `<Derive>` | 100% React `createElement` + 属性白名单；禁外部 URL（`src/href/xlink:href/url(...)` 仅允 `#mk-*` 与 `var(--*)`）；`<Path d>` 流式安全截尾防畸变；`<Stage viewBox>` 首帧锁 `aspect-ratio` 反 CLS |
| **Layer 3B：连续动力学仿真与小游戏** | 隔离 `/sandbox/micro-canvas` iframe | `<Sim width height fps controls bind>`（纯 `onReset / onStep / onDraw` 三回调 + Canvas2D） | 闭合 `</Sim>` 后才启动（流式期骨架占位）；零 `innerHTML`；`hasForbiddenCanvasCode` + `<=16KB` + 帧耗时看门狗；nonce 校验 `postMessage` 仅同步原始值状态 |

---

## 4. 包拓扑与 Anti-Goodhart Gate v2 合规矩阵

| 门禁 / 约束 | GenUI 4.0 合规要求 |
| :--- | :--- |
| **包依赖拓扑（`ADR-0016`）** | `packages/presentation-runtime/mkx/*` 与 `math-expr.ts` **零第三方外部依赖、零 `node:*`、零 `process.env`/网络/DOM 全局对象**，仅依赖 `@mangekyo/contracts` 与包内相对路径；`kernel/` 仍严禁依赖 `@mangekyo/presentation-runtime`。 |
| **危险 HTML 零容忍（`ADR-0037`）** | `dangerousHtml = 0`、`htmlSinkWrites = 0`；**严禁**新增任何 `htmlSinkWrites` 白名单文件；`<Sim>` 仅操作受控 `<canvas>`，并在 Phase 3 退役 `micro_canvas` 后将 `micro-canvas-kit.ts` 移出白名单。 |
| **单文件上限与拆薄（`ADR-0039/0040`）** | 按单一职责拆分文件，杜绝巨石：`packages/presentation-runtime/mkx/` 拆分为 `parser.ts` / `svg-path.ts` / `validator.ts` / `fallback.ts` / `index.ts`（配合顶层 `math-expr.ts`），`surfaces/web/src/presentation/mkx/` 拆分为 `MkxBlock.tsx` / `MkxLayout.tsx` / `MkxStage.tsx` / `MkxDrag.tsx` / `MkxSimFrame.tsx`，单文件严格受 `singleFileMax` / `surfacesWebFileMax` 硬阻断约束。 |
| **平台原语地图（`check:architecture-map`）** | Phase 1/2 落地同提交更新 `docs/ARCHITECTURE.md §5 #6`（统一 GenUI 呈现桥），纳入所有新增权威入口文件。 |
| **测试健康度（`ADR-0029`）** | `packages/presentation-runtime/mkx/*.test.ts` 覆盖流式半截标签/属性、SVG `d` 截断、表达式越界/原型污染、Pedagogy/Security Linter、fallback 剥离；Web 侧覆盖 `<MkxBlock>` 三向联动、390px 响应式、`<Drag>` 磁吸与 `simple` 模式降级。 |

---

## 5. 分期灰度路线与量化退出门控

- **Phase 0（本 ADR 拍板入库）**：合入 `docs/adr/0041-genui-4-streaming-mkx.md`（同步更新 `AGENTS.md` 现行 ADR 计数与 `docs/ARCHITECTURE.md` 索引）；冻结契约与生产源码 0 改动。
- **Phase 1（单点试点：`同伴` 纯概念答疑 · Layer 1 + 2 + 3A）**：
  - 仅在 `同伴` `presentationOnly` 路径灰度开启 ```` ```mkx ```` 直出（历史回合、`mount_artifact`、`@calc_*` 与正式题完整保留 V2）；
  - **退出门控（须实测达标后才进 Phase 2）**：端到端首帧图解延迟（TTFV）较 V2 实测下降、单次图解输出 Token 实测下降、流式解析 0 崩溃/0 源码碎片闪现、390px 移动端 0 溢出、TTS 与 `visualMode === 'simple'` 100% 优雅降级为 `fallback`、`pnpm test:golden` 全绿。
- **Phase 2（`<Sim>` 仿真层 + `课堂` 活讲义 / `活教材` 接入）**：
  - 在 `/sandbox/micro-canvas` 新增纯 `<canvas>` `mangekyo:sim` 协议；接入 `课堂` 活讲义与 `活教材` 块级 `mkx` 源文本（接入 L2 行内 Diff）。
- **Phase 3（MAN-260，ADR-0044 Phase 3A 已落地）**
  - `MkxDocument` 固定 `protocol: 'mkx'` 与 `version: 1`，解析、校验和 Web 共用契约。存量围栏仍按原始文本读取，无需重写。
  - 删除 `streaming.ts`、`interleave.ts`、`micro-canvas-kit.ts` 与旧 iframe，收缩 ADR-0037 白名单。
    `InteractiveArtifactV2` 仅供历史回看。旧锚点不参与排版，按保存顺序附卡，画布仅显示标签与摘要。保留独立 `Sim` 沙箱。

---

## 6. 回退机制

- Phase 3 起同伴概念图解默认直出。设置 `MANGEKYO_COMPANION_MKX=0` 可回退到纯文，受控 V1 工具独立保留。
  如需恢复 Phase 2 行为，整体回滚 MAN-260（含冻结哈希与白名单），不迁移或重写已保存的教材、对话和题目。
- 已持久化的 `mkx` 围栏在纯文本/老端/关闭渲染时天然降级为围栏首行 `fallback` 摘要，无需数据迁移或破坏既有事实表。

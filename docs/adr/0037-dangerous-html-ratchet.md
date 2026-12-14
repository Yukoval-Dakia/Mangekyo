# ADR-0037：GenUI 危险 HTML 零棘轮

2026-12-11 · 已采用 · `MAN-174` P3（承接 [ADR-0032](0032-man-204-baseline-gate-hardening.md) 的新增键审计，沿用 [ADR-0034](0034-web-transport-gate.md) 的零基线登记方式）

## 背景

教材公式块与阅读脉络（TOC）公式标题原先各自调用 `katex.renderToString`，再把结果通过 `dangerouslySetInnerHTML` 注入。两处输出与 `MathText`（`remark-math` + `rehype-katex`）同源，却绕开了 GenUI 的呈现路径：引用、符号联动、`data-sym` 与统一 KaTeX 配置都无法生效，也为后续原始 HTML 注入留下第二写入口。

`pnpm check:structure` 的语义棘轮此前只覆盖 Web 传输、宿主深引等结构面，没有机械约束 `dangerouslySetInnerHTML`。首版 AST 规则只识别 JSX 属性、对象字面量属性与属性读取，`el['dangerouslySetInnerHTML']`、计算属性名与 shorthand 仍可零成本绕过。生产真实汇点还藏在字符串脚本里：`packages/presentation-runtime/micro-canvas-kit.ts` 与 `runtime/host/core/http-kit.ts` 的 `innerHTML` 赋值，AST 规则天生看不到。仅靠评审无法阻止新的原始 HTML 注入出现。

## 决定

语义棘轮 `dangerousHtml` 上限 `0`。`scripts/check-structure.mjs` 用 TypeScript AST 扫描全层生产 TS/TSX（含 `surfaces/web`），命中以下静态用法各计一次：

1. JSX 属性 `dangerouslySetInnerHTML`；
2. 对象字面量属性 `dangerouslySetInnerHTML`（标识符、字符串字面量与无替换模板名）；
3. 属性读取 `.dangerouslySetInnerHTML`；
4. 计算属性名 `{ ['dangerouslySetInnerHTML']: ... }`（`ComputedPropertyName`，MAN-237）；
5. shorthand `{ dangerouslySetInnerHTML }`（`ShorthandPropertyAssignment`，MAN-237）；
6. 元素访问 `el['dangerouslySetInnerHTML']`（`ElementAccessExpression`，MAN-237）。

另新增文本级语义棘轮 `htmlSinkWrites`，上限 `0`（MAN-237）。它按生产源文本匹配 `innerHTML`、`outerHTML`、`insertAdjacentHTML`、`document.write` 与 `createContextualFragment`，覆盖 AST 看不到的字符串脚本。MAN-237 最初将白名单精确到两个文件：`packages/presentation-runtime/micro-canvas-kit.ts` 与 `runtime/host/core/http-kit.ts`；不做目录级放行。

测试、fixture 与生成物沿用 `isSourceFile` / `isWebSourceFile` 的生产口径排除。动态拼装的属性名、`spread` props 与运行期计算超出 AST 检查范围，由 `htmlSinkWrites` 的文本匹配兜底能看见的静态字符串写法。

配套改动：

- 教材公式块改走 `<MathText text={\`$$\n${latex}\n$$\`} />`，TOC 公式标题改走 `<MathText text={\`$${title}$\`} />`；`MathText` 的 `rehype-katex` 增加 `maxSize: 10`，与被删除的两处 `katex.renderToString` 参数对齐。
- 等价性测试以同一 KaTeX 版本的 `renderToString` 输出为基准；React 序列化仅去掉 `style` 末尾分号，其余 DOM 结构逐字一致。
- 基线文件新增 `dangerousHtml: 0` 与 `htmlSinkWrites: 0`；本 ADR 即 ADR-0032 要求的 `added` 数字叶说明。未上调任何既有行数桶或语义棘轮。
- MAN-237 只扩门禁，未修改渲染代码，也未触碰 `MicroCanvasFrame`。

## 后果

- 新增 `dangerouslySetInnerHTML`（含 computed、shorthand、element access）会直接使 `pnpm check:structure` 失败，并报告文件、行号与棘轮名。
- 任何白名单外的 `innerHTML` 等文本汇点同样会失败。新增白名单必须先审阅并在本 ADR 记录，不能按目录或前缀放行。
- MAN-260 删除 `MicroCanvasFrame.tsx` 和 `packages/presentation-runtime/micro-canvas-kit.ts`，并彻底剥离 `runtime/host/core/http-kit.ts` 内的旧 V2 原始 HTML 引导（沙箱仅引导 `Sim`，零 `innerHTML` 写入）。v0.19.0 发版前收口已将 `HTML_SINK_WRITE_ALLOWLIST` **彻底清空至零白名单**（原 `micro-canvas-kit.ts` 与 `runtime/host/core/http-kit.ts` 均已移出，全仓生产源码零豁免），结构测试断言两处旧路径重新出现写入时均必须失败。
- 公式与富文本的既定方向仍是 `MathText`（KaTeX）或 `ArtifactView`；需要原始 HTML 时先扩展这些路径，而不是在页面内另开注入点。
- 本棘轮为 Shrink-Only 注册表的一员，后续只能维持 `0`，不得上调；删除该键会在 `check:baseline-direction` 中作为 `removed` 变更再次要求 ADR 覆盖。
- 已知范围外问题：`surfaces/web/src/textbook/ExamMinefieldPanel.tsx` 使用单行 `$$...$$` 包裹纯 LaTeX，`remark-math` 不按 display math 解析，会残留 `$` 字符。本 ADR 不修改该处，另行处理。

## MAN-235 补充决议

正文和微画布共用 KaTeX 的大小限制与属性校验，仅接受键名、键值均合规的 `data-sym` 和 `data-sym-value`。画布中的普通公式保留原生 MathML。带 `\htmlData` 的公式使用 HTML 与 MathML 双输出，保留逐符号联动和无障碍文本。沙箱只引入移除字体下载规则的布局样式。静态预渲染和动态消息共用渲染器，异常时将原文转义。沙箱与消息校验继续生效。

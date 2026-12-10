# ADR-0037：GenUI 单一真相的 `dangerousHtml` 零棘轮

2026-12-11 · 已采用 · `MAN-174` P3（承接 [ADR-0032](0032-man-204-baseline-gate-hardening.md) 的新增键审计，沿用 [ADR-0034](0034-web-transport-gate.md) 的零基线登记方式）

## 背景

教材公式块与阅读脉络（TOC）公式标题原先各自调用 `katex.renderToString`，再把结果通过 `dangerouslySetInnerHTML` 注入。两处输出与 `MathText`（`remark-math` + `rehype-katex`）同源，却绕开了 GenUI 的唯一呈现路径：引用、符号联动、`data-sym` 与统一 KaTeX 配置都无法生效，也为后续原始 HTML 注入留下第二写入口。

`pnpm check:structure` 的语义棘轮此前只覆盖 Web 传输、宿主深引等结构面，没有机械约束 `dangerouslySetInnerHTML`。仅靠评审无法阻止第三处原始 HTML 注入出现。

## 决定

新增语义棘轮 `semanticRatchets.dangerousHtml`，上限 `0`。`scripts/check-structure.mjs` 用 TypeScript AST 扫描全层生产 TS/TSX（含 `surfaces/web`），命中以下三类静态用法各计一次：

1. JSX 属性 `dangerouslySetInnerHTML`；
2. 对象字面量属性 `dangerouslySetInnerHTML`；
3. 属性读取 `.dangerouslySetInnerHTML`。

测试、fixture 与生成物沿用 `isSourceFile` / `isWebSourceFile` 的生产口径排除。动态拼装的属性名、`spread` props 与运行期计算超出静态检查范围，不属于本棘轮。

配套改动：

- 教材公式块改走 `<MathText text={\`$$\n${latex}\n$$\`} />`，TOC 公式标题改走 `<MathText text={\`$${title}$\`} />`；`MathText` 的 `rehype-katex` 增加 `maxSize: 10`，与被删除的两处 `katex.renderToString` 参数对齐。
- 等价性测试以同一 KaTeX 版本的 `renderToString` 输出为基准；React 序列化仅去掉 `style` 末尾分号，其余 DOM 结构逐字一致。
- 基线文件新增 `dangerousHtml: 0`；本 ADR 即 ADR-0032 要求的 `added` 数字叶说明。未上调任何既有行数桶或语义棘轮。

## 后果

- 新增 `dangerouslySetInnerHTML` 会直接使 `pnpm check:structure` 失败，并报告文件、行号与棘轮名。
- 公式与富文本必须走 `MathText`（KaTeX）或 `ArtifactView` 单一真相路径；需要原始 HTML 时先扩展该路径，而不是在页面内另开注入点。
- 本棘轮为 Shrink-Only 注册表的一员，后续只能维持 `0`，不得上调；删除该键会在 `check:baseline-direction` 中作为 `removed` 变更再次要求 ADR 覆盖。
- 已知范围外问题：`surfaces/web/src/textbook/ExamMinefieldPanel.tsx` 使用单行 `$$...$$` 包裹纯 LaTeX，`remark-math` 不按 display math 解析，会残留 `$` 字符。本 ADR 不修改该处，另行处理。

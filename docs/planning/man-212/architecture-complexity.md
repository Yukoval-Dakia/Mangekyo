# MAN-91 / MAN-212 宿主与领域视图第三轮验收

接续[第二轮](architecture-slim.md)，基点为主线 `436e4011`。本轮跟踪上次留下的 128 个自身圈复杂度达到 30 的函数。比较相同的 441 个生产文件，新增的辅助函数、匿名回调和局部闭包逐个计数。

| 范围 | 文件 | 生产行 | 净行差 | 函数总数 | 分支计数 | McCabe ≥ 30 | 最高 McCabe |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 宿主 | 112 | 39377 → 39468 | +91 | 5419 → 5570 | 11696 → 11463 | 52 → 0 | 63 → 29 |
| 六模块视图 | 329 | 52224 → 52083 | −141 | 6704 → 6852 | 19798 → 19219 | 76 → 0 | 62 → 29 |
| 合计 | 441 | 91601 → 91551 | −50 | 12123 → 12422 | 31494 → 30682 | 128 → 0 | 63 → 29 |

本轮生产代码和回归测试截至 `3a3b4a72`。宿主增加 91 行，六模块视图减少 141 行，净减 50 行。本轮多了 299 个函数，分支计数减少 812。恰好 29 分的函数由 15 个降至 10 个。这里的分支计数为逐函数 McCabe 减 1 后求和，扣除每个函数自带的起始分，包含仓库脚本计入的逻辑运算符。

按同一文件集单独运行 Biome 认知复杂度检查，最高分从 146 降至 49，至少 50 分的函数从 90 个降至 0 个。超过 15 的告警从 716 处降至 642 处，仍有 173 处至少 30 分。两个指标的定义见[复杂度基线](../2026-12-09-complexity-baseline.md)，均用于手工分析，未改变 CI 或发版门禁。

## 行为核对

- [复习入口](../../../runtime/host/classroom-workbook/test/memorize.test.ts)和[今天](../../../runtime/host/knowledge/test/today-projection.test.ts)共用题源核验。试卷允许教学、题源仅允许保存时，旧版会把 `apple` 排进前三，挤掉学习者传入的 `circulation`。修复后前三个词来自可教学的材料、题干和学习者输入，分别是 `antidote`、`cherry` 和 `circulation`（不限定内部顺序）。
- [评估槽位](../../../runtime/host/core/workbook-assessment-read.ts)改为单次扫描。相同修订保持原顺序，选中后核验失败不能回退到更早的评分。对照基点做了 7,500 组槽位和 34,560 组[附件授权](../../../runtime/host/core/reading.ts)的内存差分，结果一致。这是一次性模拟输入检查。
- [命题依据](../../../modules/learner/views/authoring-basis.test.ts)、[先前接触](../../../modules/learner/question-selection.test.ts)、[题族折叠](../../../modules/content/archetype-folding-edge.test.ts)和[实体解析](../../../modules/content/entity-resolver.test.ts)覆盖拒绝、撤权、排序及歧义边界。[工作区回放](../../../runtime/host/companion/test/workspace-agent-replay.test.ts)覆盖重放时的访问校验。
- 移除同伴模块已无消费者的旧研究请求、概览投影和复习单辅助导出。核对 TypeScript 引用和脚本调用，保留教材、纸卷验收仍使用的入口。冻结清单、29 个指纹对应的文件、行数基线及旧上下文契约保持不变。

## 复算

在两个版本分别运行以下命令。仅计入宿主与六模块视图的生产 TypeScript，过滤规则沿用[热点报告](../../../scripts/hotspot-report.mjs)。

```sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { collectFunctionComplexity } from './scripts/hotspot-report.mjs';

const paths = execFileSync('git', ['ls-files', 'runtime/host', 'modules'], { encoding: 'utf8' })
  .trim().split('\n')
  .filter(p => /^(runtime\/host|modules\/[^/]+\/views)\/.*\.ts$/.test(p))
  .filter(p => !/(^|\/)(tests?|__tests__|fixtures)(\/|$)|\.(test|spec|contract|d)\.ts$/.test(p));
for (const prefix of ['runtime/', 'modules/']) {
  const files = paths.filter(p => p.startsWith(prefix));
  let lines = 0;
  const scores = files.flatMap(p => {
    const source = readFileSync(p, 'utf8');
    lines += source.split('\n').length - Number(source.endsWith('\n'));
    return collectFunctionComplexity(source, p).map(f => f.complexity);
  });
  console.log(prefix, {
    files: files.length, lines, functions: scores.length, max: Math.max(...scores),
    high: scores.filter(x => x >= 30).length, decisions: scores.reduce((s, x) => s + x - 1, 0),
  });
}
JS
```

将上述 `paths` 数组作为路径参数传给 `pnpm exec biome lint --only=complexity/noExcessiveCognitiveComplexity --max-diagnostics=none --reporter=json`，只计该规则的诊断。

## 本地验证

- 契约、内核构建、全仓和 Web 类型、`pnpm exec tsc --noEmit`、结构、架构地图 165 条路径、基线方向、测试预算、包边界和 Web 生产构建通过。
- `pnpm test` 通过 371 个文件、1,984 条用例。黄金回归单独复跑 9 条，不与全套相加。
- 独立 PostgreSQL 18 上 `MANGEKYO_PG_WORKERS=1 pnpm test:pg` 通过 65 个文件、203 条用例。多组检查并行时，[四页本地交入及重放](../../../runtime/host/companion/test/intake-vision.pg.test.ts)曾超过 20 秒，同文件清理超时。基点与当前版本分别单跑都通过了 6 条，最终串行全量复跑也通过。未放宽时间限制。
- 基点与本轮对照了 3,492 组判分、归档及逐题用时输入、3,500 组记忆图遍历和 67,200 组上下文截断输入，比较返回和异常，结果一致。一次性合成差分不计入测试总数。
- 纸卷本地验收使用固定识别响应。未访问 TEST，未跑真实外部模型、远程提示或浏览器验收，没有测量真实学习历史下的延迟和峰值内存。

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const jargon = [
  '按评分标准批改', '评分标准批改', '评分标准题', '模板槽位', '槽位', '索引载荷', '防复活凭据', '撤回凭据',
  '冻结评分标准', '上游原件或派生来源', '备用路由', '路由变更', '世代 #', '独立加密临时载荷', '视觉识别路由',
  '独立验算', '评估方式与客观边界', '量规', '记录缺口', '保持 unknown', '可核验硬核查',
];
const forbidden = new RegExp(jargon.join('|'));

// 只解析命中候选词的文件。跳过注释、标识符和用于翻译历史报错的正则。
it.each(['surfaces/web/src', 'runtime/host'])('MAN-275 %s 的提示、标签和报错用学习者能理解的说法', dir => {
  const hits = [];
  const files = readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter(path => /\.tsx?$/.test(path) && !/(^|\/)(?:__tests__|test|node_modules|dist)\/|\.(?:test|spec|d)\./.test(path));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const path = join(dir, file);
    const source = readFileSync(join(root, path), 'utf8');
    if (!forbidden.test(source)) continue;
    const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
    function inspect(node) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
        const term = forbidden.exec(node.text)?.[0];
        if (term) hits.push(`${path}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1} ${term}`);
      }
      ts.forEachChild(node, inspect);
    }
    inspect(tree);
  }
  expect(hits).toEqual([]);
});

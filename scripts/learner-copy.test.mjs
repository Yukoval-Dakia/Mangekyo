import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const { it } = process.env.VITEST ? await import('vitest') : await import('node:test');

const root = fileURLToPath(new URL('../', import.meta.url));
const roots = ['surfaces/web/src', 'runtime/host', 'modules', 'surfaces/shared', 'executors/teaching'];
const loopback = /\b(?:127(?:\.\d{1,3}){3}|0\.0\.0\.0|localhost)\b|(?<![:\da-f])::1(?![:\da-f])/i;

// 事实类型可出现在协议、比较和映射键中，不能用作标签或默认文案。
function isFactTypeUse(node) {
  if (!ts.isStringLiteralLike(node) || !/^(?:(?:activity|capture)\.)?intakeDocument$/.test(node.text)) return false;
  const parent = node.parent;
  if (ts.isLiteralTypeNode(parent) || ts.isCaseClause(parent)) return true;
  if (ts.isPropertyAssignment(parent)) return parent.name === node || /^(?:factType|type)$/.test(parent.name.getText());
  if (ts.isVariableDeclaration(parent)) return /Type$/.test(parent.name.getText());
  if (ts.isBinaryExpression(parent)) {
    return [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(parent.operatorToken.kind);
  }
  return ts.isArrayLiteralExpression(parent) && node.text.includes('.') &&
    parent.elements.every(item => ts.isIdentifier(item) || (ts.isStringLiteral(item) && /^[a-z]+\.\w+$/.test(item.text)));
}

it('MAN-313 保留事实类型声明和映射键，拦截标签、默认值与提示中的内部类型名', () => {
  const tree = ts.createSourceFile('copy.tsx', `
    type Doc = 'activity.intakeDocument';
    const labels = { 'capture.intakeDocument': '原件', intakeDocument: '原件' };
    const label = labels[type] ?? 'intakeDocument';
    const badge = { label: 'activity.intakeDocument' };
    const hint = <span>依据 intakeDocument</span>;
  `, ts.ScriptTarget.Latest, true);
  const hits = [];
  function inspect(node) {
    if ((ts.isStringLiteralLike(node) || ts.isJsxText(node)) && node.text.includes('intakeDocument') && !isFactTypeUse(node)) {
      hits.push(node.text);
    }
    ts.forEachChild(node, inspect);
  }
  inspect(tree);
  assert.deepEqual(hits, ['intakeDocument', 'activity.intakeDocument', '依据 intakeDocument']);
});

// 只解析命中候选词的文件。跳过注释、标识符和用于翻译历史报错的正则。
function checkLearnerCopy(dir) {
  const hits = [];
  const general = /intakeDocument/;
  // 记忆预览按字数展示。模型用量明细仍需要准确的计费单位。
  const memory = new RegExp(general.source + '|\\btokens?\\b', 'i');
  const files = readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter(path => /\.tsx?$/.test(path) && !/(^|\/)(?:__tests__|test|node_modules|dist)\/|\.(?:test|spec|d)\./.test(path));
  assert.ok(files.length > 0, dir);
  for (const file of files) {
    const path = join(dir, file);
    const forbidden = path.includes('/memory-overview/') ? memory : general;
    const source = readFileSync(join(root, path), 'utf8');
    const intake = path === 'runtime/host/core/intake.ts' || path === 'surfaces/web/src/intake.tsx';
    if (!intake && !forbidden.test(source) && !loopback.test(source)) continue;
    const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    function inspect(node) {
      if (intake && ts.isTemplateExpression(node) && node.templateSpans.some(span =>
        ts.isPropertyAccessExpression(span.expression) && span.expression.name.text === 'hostname')) {
        hits.push(`${path} 识别提示不能直接拼接未经处理的主机名`);
      }
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
        const pageCopy = ts.isJsxText(node) || ts.isJsxAttribute(node.parent) || /[\u4e00-\u9fff]/.test(node.text);
        const checkAddress = intake || (dir.startsWith('surfaces/') && pageCopy);
        const term = forbidden.exec(node.text)?.[0] ?? (checkAddress ? loopback.exec(node.text)?.[0] : undefined);
        if (term && !isFactTypeUse(node)) hits.push(`${path}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1} ${term}`);
      }
      ts.forEachChild(node, inspect);
    }
    inspect(tree);
  }
  assert.deepEqual(hits, []);
}

for (const dir of roots) {
  it(`${dir} 的文案不得暴露内部类型、记忆用量或本机地址`, () => checkLearnerCopy(dir));
}

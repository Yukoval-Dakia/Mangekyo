import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const { it } = process.env.VITEST ? await import('vitest') : await import('node:test');

const root = fileURLToPath(new URL('../', import.meta.url));
const jargon = [
  '按评分标准批改', '评分标准题', '模板槽位', '槽位', '索引载荷', '防复活凭据', '撤回凭据',
  '冻结评分标准', '上游原件或派生来源', '备用路由', '路由变更', '世代 #', '独立加密临时载荷', '视觉识别路由',
  '独立验算', '评估方式与客观边界', '量规', '记录缺口', '保持 unknown', '可核验硬核查',
];
const secondPass = [
  '尚待核对', '尚未独立验证', '尚无足够独立证据', '独立作答掌握度依据', '暂无依据记录', '尚无依据记录', '来源溯源与证据记录',
  '当前生效画像预览', '玻璃盒透视', '学习表面', '表面生效透视', '带入区块', '新鲜原件直读', '三泳道', '巩固未追平直读原件',
  '红笔锚点', '分层红笔', '最高杠杆', '每轮红笔硬顶', '草稿仅自己可见', '点击发送会使用所选模型', '按普通对话处理',
  '泊入', '核销', '静默清零', '高效甜点边缘', '已妥善收口',
  '完整抽取', '抽取失败', '已抽取文字', '部分抽取', '自动抽取到文字', '自动抽取文字', '后台可用你保存的更正文字', '允许后台使用更正文字',
];
const thirdPass = ['防剧透隔离', '右侧透镜', '已会块', '未学块', '请求标识', '评分标准批改'];
const fourthPass = ['学情与对账', '盲审草稿', '未闭环错因', '阶段错因'];
const fifthPass = [
  '查看溯源', '独立盲解', '独立双解', '独立验算：', '已通过独立验算', '尚未执行独立验算',
  '已用 Python 验算', 'Python 验算(?:通过|未完成|结果为假)',
];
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
  const firstPass = dir === 'surfaces/web/src' || dir === 'runtime/host' ? jargon : [];
  // 教学执行器的模型指令和检索词不属于页面文案。
  const sixthPass = dir === 'executors/teaching' ? [] : ['溯源'];
  const terms = [...firstPass, ...secondPass, ...thirdPass, ...fourthPass, ...fifthPass, ...sixthPass, 'intakeDocument'];
  const general = new RegExp(terms.join('|'));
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
      // 历史工具检索词只用于匹配输入，不会作为提示显示。
      if (path === 'executors/teaching/learning-tools.ts' && ts.isVariableDeclaration(node) &&
        node.name.getText(tree) === 'residentTaskHints') return;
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
  it(`MAN-275 / MAN-281 / MAN-292 / MAN-314 / MAN-324 / MAN-329 ${dir} 的提示、标签和报错用学习者能理解的说法`, () => checkLearnerCopy(dir));
}

it('MAN-304 内置学科包的图解、追问与纯文本降级使用学习者能理解的说法', () => {
  const packs = join(root, 'executors/teaching/packs');
  const forbidden = new RegExp([...jargon, ...secondPass, ...thirdPass, ...fourthPass, ...fifthPass, 'intakeDocument'].join('|'));
  for (const id of readdirSync(packs)) {
    const source = readFileSync(join(packs, id, 'mangekyo-pack.yaml'), 'utf8');
    assert.doesNotMatch(source, forbidden, id);
    assert.doesNotMatch(source, loopback, id);
  }
});

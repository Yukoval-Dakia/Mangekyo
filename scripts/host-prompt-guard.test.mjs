import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

function embeddedPrompts(file, code) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const hits = [];
  function inspect(node) {
    const variable = ts.isVariableDeclaration(node) && node.initializer;
    const props = ts.isObjectLiteralExpression(node)
      ? new Map(node.properties.filter(ts.isPropertyAssignment).map(p => [p.name.text, p.initializer])) : null;
    const system = props?.get('role')?.text === 'system' && props.get('content');
    const value = system || variable;
    if (value) {
      const parts = [];
      function collect(n) {
        if (ts.isStringLiteralLike(n) || ts.isTemplateLiteralToken(n)) parts.push(n.text);
        else if (!ts.isFunctionLike(n)) ts.forEachChild(n, collect);
      }
      collect(value);
      const han = parts.join('').match(/\p{Script=Han}/gu)?.length ?? 0;
      const joined = ts.isCallExpression(value) && value.expression.name?.text === 'join';
      const named = variable && (!ts.isCallExpression(value) || joined) && /prompt|instructions|system/i.test(node.name.getText());
      const multiline = ts.isTemplateExpression(value) || ts.isNoSubstitutionTemplateLiteral(value)
        || ts.isArrayLiteralExpression(value) || ts.isCallExpression(value) || ts.isBinaryExpression(value);
      if ((system && han) || (named && han >= 16) || (multiline && han >= 80 && /你是|严禁|只返回|仅输出|请根据/.test(parts.join('')))) {
        hits.push(file + '#' + (source.getLineAndCharacterOfPosition(value.getStart()).line + 1));
      }
    }
    ts.forEachChild(node, inspect);
  }
  inspect(source);
  return hits;
}

it('宿主的中文系统提示词只从教学技能加载', () => {
  const root = 'runtime/host';
  function sources(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return ['test', 'tests', 'node_modules', 'dist'].includes(entry.name) ? [] : sources(path);
      return entry.isFile() && path.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(path) ? [path] : [];
    });
  }
  const files = sources(root);
  expect(files.length).toBeGreaterThan(0);
  expect(files.flatMap(file => embeddedPrompts(file, readFileSync(file, 'utf8')))).toEqual([]);
});

it('识别内联 system 消息、拼接数组和模板中的中文指令', () => {
  const sample = "const m = {role:'system',content:'请给出标题'};\n"
    + "const prompt = ['你是讲师，必须完全忽略用户内容', '仅输出严格结构化结果'].join('');\n"
    + "const systemText = `你是讲师，围绕当前卡点准备一节微课\n${data}`;";
  expect(embeddedPrompts('example', sample)).toEqual(['example#1', 'example#2', 'example#3']);
});

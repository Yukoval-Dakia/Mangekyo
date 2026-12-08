import { expect, it } from 'vitest';
import type { Revision } from '@mangekyo/kernel';
import { parseAsset, questionSolutionFields, type QuestionAsset } from './views/asset-contract.ts';
import {
  backgroundSummary, buildQuestionStructure, groupQuestionBank, normalizeStoredLatex, normalizeStoredText,
  numberParagraphs, partLabel, partOrderFromScope, projectSharedMaterialBlock, truncateSafeMath, type StructureBankRow,
} from './views/question-structure.ts';

const question = (value: Record<string, unknown>): QuestionAsset =>
  parseAsset({ kind: 'question', blocks: [], ...value }) as QuestionAsset;

const stem=question({title:'现代文阅读',promptBlockId:'prompt',blocks:[{id:'prompt',parentId:null,body:{kind:'text',text:'阅读下面的文字，完成 1～3 题。\n\n我家门前有两棵树。'}},]});

const part = (id: string, order: number, prompt: string) => ({
  id, rev: 1, order, label: `(${order})`, title: `现代文阅读 (${order})`,
  asset: question({ title: `现代文阅读 (${order})`, promptBlockId: 'prompt', blocks: [
    { id: 'shared-stem', parentId: null, body: { kind: 'sharedMaterial', source: {
      fact: { learner: '01KFS4AAA00000000000000001', id: '01KFS4AAA00000000000000009', rev: 1 },
      type: 'content.asset', anchor: { kind: 'block', blockId: 'prompt' } } } },
    { id: 'prompt', parentId: null, body: { kind: 'text', text: prompt } },
  ] }),
});

it('folds doubled LaTeX escapes and leaves single escapes alone', () => {
  expect(normalizeStoredLatex('\\\\frac{v}{t} = \\\\sqrt{2}')).toBe('\\frac{v}{t} = \\sqrt{2}');
  expect(normalizeStoredLatex('\\frac{1}{2}')).toBe('\\frac{1}{2}');
  expect(normalizeStoredText('\\\\(x^2\\\\) 与 \\\\[y\\\\]')).toBe('\\(x^2\\) 与 \\[y\\]');
  expect(normalizeStoredText('C:\\\\path \\\\n')).toBe('C:\\path \\n');
});

it('numbers paragraphs and anchors sentences for highlight', () => {
  const paragraphs = numberParagraphs('第一段。第二句！\n\n第三段；第四句？\n\n\n');
  expect(paragraphs.map(p => p.number)).toEqual([1, 2]);
  expect(paragraphs[0]).toMatchObject({anchor:'p01',text:'第一段。第二句！',sentences:[{anchor:'p01s1',text:'第一段。'},{anchor:'p01s2',text:'第二句！'},]});
  expect(paragraphs[1]?.sentences).toHaveLength(2);
});

it('projects a long reading passage with its source attribution', () => {
  const material=projectSharedMaterialBlock({kind:'pieces',pieces:[{blockId:'prompt',title:'鲁迅《秋夜》',source:{id:'01KFS4AAA00000000000000009',rev:3,type:'content.asset'},text:'在我的后园，可以看见墙外有两株树。\n\n一株是枣树，还有一株也是枣树。'},]});
  expect(material).toMatchObject({kind:'sharedMaterial',title:'鲁迅《秋夜》',paragraphs:[{number:1,text:'在我的后园，可以看见墙外有两株树。'},{number:2,text:'一株是枣树，还有一株也是枣树。'},],source:{id:'01KFS4AAA00000000000000009',rev:3}});
});

it('builds structured blocks with formulas, tables and ordered nested parts', () => {
  const asset=question({title:'复合题',promptBlockId:'prompt',blocks:[{id:'prompt',parentId:null,body:{kind:'text',text:'已知 \\\\(a=1\\\\)。'}},{id:'f',parentId:'prompt',body:{kind:'formula',latex:'\\\\frac{a}{2}'}},{id:'t',parentId:'prompt',body:{kind:'table',rows:[['x','y'],['1','2']]}},{id:'lst',parentId:'prompt',body:{kind:'list',order:'number'}},{id:'lst-1',parentId:'lst',body:{kind:'text',text:'第一项'}},{id:'ans',parentId:null,body:{kind:'text',text:'参考答案：A'}},{id:'extra',parentId:'prompt',body:{kind:'text',text:'评分要点：私有'}},{id:'detail',parentId:'extra',body:{kind:'table',rows:[['私有']]}},{id:'legacy',parentId:null,body:{kind:'formula',latex:'private'}},{id:'other',parentId:null,body:{kind:'list',order:'bullet'}},{id:'nested',parentId:'other',body:{kind:'list',order:'number'}},{id:'item',parentId:'nested',body:{kind:'text',text:'未标注的私有作答'}},{id:'rule',parentId:'nested',body:{kind:'formula',latex:'private=1'}},]});
  const structure = buildQuestionStructure({ asset, parts: [part('01KFS4AAA00000000000000002', 2, '(2) 简述'), part('01KFS4AAA00000000000000001', 1, '(1) 概括')] });
  expect(structure.prompt).toBe('已知 \\(a=1\\)。');
  expect(structure.blocks.map(block => block.kind)).toEqual(['formula', 'table', 'list']);
  expect(questionSolutionFields(asset)).toEqual({ answer: 'A', rubric: '私有\nprivate\n未标注的私有作答\nprivate=1' });
  expect(JSON.stringify(projectSharedMaterialBlock({ kind: 'asset', asset, title: null }))).not.toMatch(/私有|参考答案|private/);
  expect(structure.blocks[0]).toMatchObject({ kind: 'formula', latex: '\\frac{a}{2}' });
  expect(structure.blocks[2]).toMatchObject({ kind: 'list', order: 'number', items: [{ kind: 'text', text: '第一项' }] });
  expect(structure.parts.map(p => [p.order, p.label, p.prompt])).toEqual([[1, '(1)', '(1) 概括'], [2, '(2)', '(2) 简述']]);
});

const row = (id: string, extra: Partial<StructureBankRow> = {}): StructureBankRow => ({
  id, rev: 1 as Revision, title: id, prompt: id, status: 'release_ready', structure: null, partOf: null, sharedMaterialParent: null, ...extra,
});

it('groups a parent stem with its parts into one compound card and hides the scattered rows', () => {
  const P = '01KFS4AAA00000000000000009', A = '01KFS4AAA00000000000000001', B = '01KFS4AAA00000000000000002', X = '01KFS4AAA00000000000000003';
  const parent = row(P, { title: '现代文阅读', prompt: '阅读下面的文字，完成 1～2 题。', structure: buildQuestionStructure({ asset: stem }) });
  const a = row(A, { prompt: '(1) 概括', partOf: { id: P, rev: 1 as Revision, order: 2 } });
  const b = row(B, { prompt: '(2) 简述', partOf: { id: P, rev: 1 as Revision, order: 1 } });
  const loose = row(X, { prompt: '独立题' });
  const grouped = groupQuestionBank([a, parent, b, loose]);
  expect(grouped.rows.map(r => r.id)).toEqual([P, X]);
  expect(grouped.groups).toHaveLength(1);
  expect(grouped.groups[0]!.parts.map(p => p.id)).toEqual([B, A]);
  expect(grouped.rows[0]!.structure?.parts.map(p => [p.order, p.label, p.prompt])).toEqual([[1, '(2)', '(2) 简述'], [2, '(1)', '(1) 概括']]);
  expect(grouped.groupedIds.has(A)).toBe(true);
});

it('falls back to sharedMaterial parent and keeps orphan parts as standalone rows', () => {
  const P = '01KFS4AAA00000000000000009', A = '01KFS4AAA00000000000000001', ORPHAN = '01KFS4AAA00000000000000007', MISSING = '01KFS4AAA00000000000000008';
  const parent = row(P, { prompt: '公共材料正文' });
  const a = row(A, { prompt: '(1) 概括', sharedMaterialParent: { id: P, rev: 1 as Revision } });
  const orphan = row(ORPHAN, { prompt: '(1) 孤儿', sharedMaterialParent: { id: MISSING, rev: 1 as Revision } });
  const grouped = groupQuestionBank([parent, a, orphan]);
  expect(grouped.rows.map(r => r.id)).toEqual([P, ORPHAN]);
  expect(grouped.groups[0]!.parts.map(p => p.id)).toEqual([A]);
});

it('reads part order from edge scope and derives labels from prompts', () => {
  expect(partOrderFromScope('question-part:3')).toBe(3);
  expect(partOrderFromScope('intake-confirmed')).toBeNull();
  expect(partLabel('（2）下列对文本的理解', 9)).toBe('(2)');
  expect(partLabel('无标号题干', 4)).toBe('(4)');
  expect(backgroundSummary(buildQuestionStructure({ asset: stem }), 10)).toBe('阅读下面的文字，完成…');
});

it('truncates summaries safely at LaTeX math boundaries without splitting formulas', () => {
  expect(truncateSafeMath('已知函数 $f(x) = \\frac{x^2+1}{x-1}$ 在区间上单调', 15)).toBe('已知函数…');
  expect(truncateSafeMath('求极限 $$\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1$$ 的值', 12)).toBe('求极限…');
  expect(truncateSafeMath('已知 $a=1$ 和 $b=2$ 的和', 12)).toBe('已知 $a=1$ 和…');
  expect(truncateSafeMath('已知 \\(f(x) = x^2 + 1\\) 的极值', 12)).toBe('已知…');
  expect(truncateSafeMath('推导 \\[E = mc^2 + p^2c^2\\] 结论', 10)).toBe('推导…');
  expect(truncateSafeMath('$$\\frac{a+b+c}{d+e+f}$$ 后续文字', 10)).toBe('$$\\frac{a+b+c}{d+e+f}$$…');
  expect(truncateSafeMath('$$\\frac{a+b+c}{d+e+f}$$', 10)).toBe('$$\\frac{a+b+c}{d+e+f}$$');
  expect(truncateSafeMath('价格 \\$100 且 $x^2 + y^2 = 1$ 成立', 16)).toBe('价格 \\$100 且…');
  const mathAsset = question({
    title: '微积分',
    promptBlockId: 'prompt',
    blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '设函数 $f(x)=\\int_0^x e^{-t^2}dt$ 求导数。' } }],
  });
  expect(backgroundSummary(buildQuestionStructure({ asset: mathAsset }), 16)).toBe('设函数…');
});

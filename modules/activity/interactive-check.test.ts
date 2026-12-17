import { expect, it } from 'vitest';
import { stableId, type FactSnapshot } from '@mangekyo/kernel';
import { evaluateResponse, interactiveCheck, interactiveEvents, parseLearnerPrompt } from './views/interactive-check.ts';

const slot = { slotId: 'x', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] };
const answer = (value: string) => [{ slotId: 'x', path: '', value: { kind: 'text', value } }];
const prompt = {
  fallback: '二加二等于几？', intent: 'micro_check', slots: [slot],
  promptMkx: '<InputSlot bindSlot="x" inputKind="text" placeholder="二加二等于几？"/>',
  check: { evaluator: 'discrete', criteria: answer('四') },
};
const concept = stableId('concept', 'addition');
const checkId = stableId('interactive', 'addition');
const check = {
  checkId, turnId: stableId('turn', 'addition'), promptSummary: prompt.fallback, intent: prompt.intent,
  response: { answers: answer('四') }, conceptIds: [concept], occurredAt: '2026-12-07T08:00:00Z', outcome: 'correct',
};
function events(changes: object) {
  const value = interactiveCheck({ ...check, ...changes });
  return interactiveEvents({ value, ref: { id: checkId, rev: 1 } } as unknown as FactSnapshot);
}

it('MAN-566 只补齐无单位控件的私有数值判据，不改学习者提交', () => {
  const criteria = [{ slotId: 'x', path: '', value: { kind: 'numeric', value: 4 } }];
  const draft = { ...prompt, promptMkx: '<Stack><Card>二加二等于几？</Card><InputSlot bindSlot="x" inputKind="numeric"/></Stack>',
    slots: [{ ...slot, fields: [{ path: '', kind: 'numeric' }] }], check: { evaluator: 'discrete', criteria } };
  const parsed = parseLearnerPrompt(draft);
  const answers = [{ ...criteria[0], value: { ...criteria[0]!.value, unit: null } }];
  expect(evaluateResponse(parsed, { answers }).outcome).toBe('correct');
  expect(() => evaluateResponse(parsed, { answers: criteria })).toThrow();
  const measured = { ...draft, promptMkx: draft.promptMkx.replace('<InputSlot ', '<InputSlot unit="m" ') };
  expect(() => parseLearnerPrompt(measured)).toThrow();
  const withUnit = (unit: string) => [{ ...criteria[0], value: { kind: 'numeric', value: 4, unit } }];
  expect(() => parseLearnerPrompt({ ...measured, check: { evaluator: 'discrete', criteria: withUnit('cm') } })).toThrow();
  const card = parseLearnerPrompt({ ...measured, check: { evaluator: 'discrete', criteria: withUnit('m') } });
  expect(evaluateResponse(card, { answers: withUnit('m') }).outcome).toBe('correct');
  expect(evaluateResponse(card, { answers: withUnit('cm') }).outcome).toBe('incorrect');
  expect(() => parseLearnerPrompt({ ...draft, check: { evaluator: 'discrete', criteria: [] } })).toThrow();
});

it('MAN-376 回执只接受与结构化已选项逐项对应的纯文本，提交方不能自填标签', () => {
  const value = { kind: 'structured', value: { kind: 'selection', ids: ['b'] } };
  const response = { answers: [{ slotId: 's', path: '', value }] };
  for (const answerLabels of [[], [[]], [['否', '是']], [['<Formula/>']], [['答案：否']], [{ id: 'b' }]]) {
    expect(() => interactiveCheck({ ...check, response, answerLabels })).toThrow();
  }
  expect(() => evaluateResponse(parseLearnerPrompt(prompt), { ...check.response, answerLabels: [['否']] })).toThrow();
});

it('默认有辅助，信心自评、无判分和跳过不进入认知观测', () => {
  expect(events({})).toMatchObject([{
    method: 'interactive_check', concept_ids: [concept], help_level: 'hinted', attribution_status: 'single_kc_fallback',
  }]);
  expect(events({ intent: 'self_check' })).toEqual([]);
  expect(events({ outcome: 'unknown' })).toEqual([]);
  expect(events({ outcome: 'skipped', response: { skipped: true } })).toEqual([]);
  expect(() => events({ evidenceTier: 'independent_witnessed' })).toThrow();
  expect(events({ intent: 'diagnose', evidenceTier: 'independent_witnessed' })[0]?.help_level).toBe('independent');
});

it('限制字节、槽位、知识点、泄题与外链，不能声明无法填写的字段或指定证据层级', () => {
  for (const prefix of ['追'.repeat(2731), '<Submit/>', 'https://example.com', '答案：四']) {
    expect(() => parseLearnerPrompt({ ...prompt, promptMkx: prefix + prompt.promptMkx }), prefix).toThrow();
  }
  const extra = Array.from({ length: 4 }, (_, i) => ({ ...slot, slotId: 's' + i }));
  for (const changes of [
    { conceptIds: [...extra.map(s => stableId('concept', s.slotId)), concept] },
    { slots: [slot, ...extra] }, { slots: [slot, extra[0]] }, { evidenceTier: 'independent_witnessed' },
    { fallback: '<Submit/>' }, { fallback: '$<Submit/>$' }, { fallback: 'https://example.com' },
  ]) expect(() => parseLearnerPrompt({ ...prompt, ...changes })).toThrow();
});

it('作答必须完全匹配槽位，禁止越权跳过，快速核验未命中只返回未知', () => {
  const required = parseLearnerPrompt({ ...prompt, skippable: false });
  for (const input of [{ skipped: true }, { answers: [] }, { answers: answer('四'), evidenceTier: 'independent_witnessed' },
    { answers: [{ ...answer('四')[0], slotId: 'y' }] }, { answers: [...answer('四'), ...answer('五')] }]) {
    expect(() => evaluateResponse(required, input)).toThrow();
  }
  expect(evaluateResponse(required, { answers: answer('五') }).outcome).toBe('incorrect');
  const fast = parseLearnerPrompt({ ...prompt, check: { ...prompt.check, evaluator: 'fast_pass' } });
  expect(evaluateResponse(fast, { answers: answer('四') }).outcome).toBe('correct');
  expect(evaluateResponse(fast, { answers: answer('五') }).outcome).toBe('unknown');
});

it('MAN-368 仅从可见题干生成摘要，保留给定关系和参照，不取独立补述或隐藏内容', () => {
  const given = '已知两条线段等长，左端点为 O (30,50)。';
  const task = '过 O 作一条垂线，依次输入起点和终点。';
  const promptMkx = `<Stack><Card title="${given}">${task}</Card><Card visible={0}>隐藏文本</Card>
    <Stage><Point x={30} y={50}/><DrawLayer bindSlot="x" tools="segment"/></Stage></Stack>`;
  const input = { promptMkx, slots: [{ ...slot, fields: [{ path: '', kind: 'structured' }] }], intent: 'probe' };
  for (const fallback of [undefined, '终点取 (30,80)。']) {
    expect(parseLearnerPrompt({ ...input, fallback }).fallback).toBe(given + ' ' + task);
  }
  const bare = '<InputSlot bindSlot="x" inputKind="text"/>';
  expect(() => parseLearnerPrompt({ ...prompt, promptMkx: bare })).toThrow();
  const hidden = '<InputSlot bindSlot="x" inputKind="text" placeholder="求值 $\\phantom{42}$"/>';
  expect(() => parseLearnerPrompt({ ...prompt, promptMkx: hidden })).toThrow(expect.objectContaining({ issue: 'stem' }));
  for (const prefix of [given, `<Repeat var="i" count={1}><Card>${given}</Card></Repeat>`]) {
    const promptMkx = prefix + `<Card>${task}</Card>` + bare;
    expect(() => parseLearnerPrompt({ ...prompt, promptMkx })).toThrow(expect.objectContaining({ issue: 'stem' }));
  }
});

it.each([
  ['计算 $2^{3}$。求满足 $x<5$ 的整数。', '计算 $2^{3}$。求满足 $x<5$ 的整数。'],
  ['<Callout title="$\\sqrt{9}$">计算 $$\\frac{2}{4}$$，保留 5%。</Callout>', '$\\sqrt{9}$ 计算 $$\\frac{2}{4}$$，保留 5%。'],
  ['计算下式的值。<Formula expr="2^3"/>写出理由。', '计算下式的值。 $2^3$ 写出理由。'],
  ['已知半径为 <Metric value="5" unit="cm"/>，求直径。', '已知半径为 5 cm，求直径。'],
  ['<Metric label="长度" value="8" unit="m" delta="+2">隐藏</Metric><Metric visible={0} value="99"/>求原长。', '长度 8 m +2 求原长。'],
  ['<Fold summary="半径 5 cm"><Metric value="10"/></Fold>求直径。', '半径 5 cm 求直径。'],
  ['<Repeat var="i" count={2}><Stage><Point x={i} y={5}/></Stage></Repeat>说明理由。', '说明理由。'],
  ['化简 <Formula visible={1} expr="\\frac{2}{4}"/>', '化简 $\\frac{2}{4}$'],
  ['已知 <Sym id="r">半径</Sym> 为 5 cm。<Card visible={0}>{n}</Card>求直径。', '已知 半径 为 5 cm。 求直径。'],
  ['由 :mark[O]{kind=key} 画出两个力。:note[向上、向下各画一支等长箭头。]', '由 O 画出两个力。'],
])('MAN-368 常显内容可挂起、恢复并记入回执：%s', (stem, expected) => {
  const promptMkx = `<Stack><Card>${stem}</Card><InputSlot bindSlot="x" inputKind="text"/></Stack>`;
  const input = { ...prompt, promptMkx };
  const { fallback } = parseLearnerPrompt(input);
  expect(fallback).toBe(expected);
  expect(parseLearnerPrompt(input, fallback).fallback).toBe(expected);
  expect(interactiveCheck({ ...check, promptSummary: fallback }).promptSummary).toBe(expected);
});

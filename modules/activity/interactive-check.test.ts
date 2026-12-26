import { expect, it } from 'vitest';
import { factId, stableId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import {
  evaluateResponse, interactiveCheck, interactiveEvents, parseLearnerPrompt,
} from './views/interactive-check.ts';
import { projectSurfaceTargetedActions, projectTargetedActionLedger } from './views/targeted-action.ts';
import type { TargetedAction } from './views/targeted-action-values.ts';

const slot = { slotId: 'x', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] };
const answer = (value: string) => [{ slotId: 'x', path: '', value: { kind: 'text', value } }];
const prompt = {
  fallback: '二加二等于几？', intent: 'micro_check', slots: [slot],
  promptMkx: '<InputSlot bindSlot="x" inputKind="text" placeholder="二加二等于几？"/>',
  check: { evaluator: 'discrete', criteria: answer('四') },
};
const numeric = (value: string | number, unit?: string | null, slotId = 'answer') => [{
  slotId, path: '', value: { kind: 'numeric', value, ...(unit !== undefined && { unit }) },
}];
const grade = (card: ReturnType<typeof parseLearnerPrompt>, answers: unknown) =>
  evaluateResponse(card, { answers }).outcome;
const concept = stableId('concept', 'addition');
const checkId = stableId('interactive', 'addition');
const check = {
  checkId, turnId: stableId('turn', 'addition'), promptSummary: prompt.fallback, intent: prompt.intent,
  response: { answers: answer('四') }, conceptIds: [concept], occurredAt: '2026-12-07T08:00:00Z', outcome: 'correct',
};
const events = (changes: object) => interactiveEvents({
  value: interactiveCheck({ ...check, ...changes }), ref: { id: checkId, rev: 1 },
} as unknown as FactSnapshot);

it('MAN-566 只补齐无单位控件的私有数值判据，不改学习者提交', () => {
  const criteria = numeric(4, undefined, 'x');
  const card = (criteria: unknown, unit = '') => parseLearnerPrompt({
    ...prompt, check: { evaluator: 'discrete', criteria },
    slots: [{ ...slot, fields: [{ path: '', kind: 'numeric' }] }],
    promptMkx: `<Stack><Card>二加二等于几？</Card><InputSlot bindSlot="x" inputKind="numeric"${unit}/></Stack>`,
  });
  const parsed = card(criteria);
  expect(parsed.check.criteria).toEqual(numeric(4, null, 'x'));
  expect(grade(parsed, numeric(4, null, 'x'))).toBe('correct');
  expect(() => grade(parsed, criteria)).toThrow();
  const measured = ' unit="m"';
  const cm = numeric(4, 'cm', 'x'), m = numeric(4, 'm', 'x');
  for (const [bad, unit] of [[criteria, measured], [cm, measured], [[], '']] as const)
    expect(() => card(bad, unit), JSON.stringify(bad)).toThrow(expect.objectContaining({ issue: 'check' }));
  const meters = card(m, measured);
  expect(grade(meters, m)).toBe('correct');
  expect(grade(meters, cm)).toBe('incorrect');
});

it('MAN-376 回执只接受与结构化已选项逐项对应的纯文本，提交方不能自填标签', () => {
  const response = {
    answers: [{ slotId: 's', path: '', value: { kind: 'structured', value: { kind: 'selection', ids: ['b'] } } }],
  };
  for (const answerLabels of [[], [[]], [['否', '是']], [['<Formula/>']], [['答案：否']], [{ id: 'b' }]]) {
    expect(() => interactiveCheck({ ...check, response, answerLabels }), JSON.stringify(answerLabels)).toThrow();
  }
  expect(() => evaluateResponse(parseLearnerPrompt(prompt), { ...check.response, answerLabels: [['否']] })).toThrow();
});

it('默认有辅助，信心自评、无判分和跳过不进入认知观测', () => {
  expect(events({})).toMatchObject([{
    method: 'interactive_check', concept_ids: [concept], help_level: 'hinted', attribution_status: 'single_kc_fallback',
  }]);
  for (const c of [
    { intent: 'self_check' }, { outcome: 'unknown' }, { outcome: 'skipped', response: { skipped: true } },
  ]) expect(events(c), JSON.stringify(c)).toEqual([]);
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
  ]) expect(() => parseLearnerPrompt({ ...prompt, ...changes }), JSON.stringify(changes)).toThrow();
});

it('作答必须完全匹配槽位，禁止越权跳过，快速核验未命中只返回未知', () => {
  const required = parseLearnerPrompt({ ...prompt, skippable: false });
  for (const input of [
    { skipped: true }, { answers: [] }, { answers: answer('四'), evidenceTier: 'independent_witnessed' },
    { answers: [{ ...answer('四')[0], slotId: 'y' }] }, { answers: [...answer('四'), ...answer('五')] },
  ]) expect(() => evaluateResponse(required, input), JSON.stringify(input)).toThrow();
  expect(grade(required, answer('五'))).toBe('incorrect');
  const fast = parseLearnerPrompt({ ...prompt, check: { ...prompt.check, evaluator: 'fast_pass' } });
  expect(grade(fast, answer('四'))).toBe('correct');
  expect(grade(fast, answer('五'))).toBe('unknown');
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
  for (const badMkx of [
    '<InputSlot bindSlot="x" inputKind="text" placeholder="求值 $\\phantom{42}$"/>',
    `${given}<Card>${task}</Card>${bare}`,
    `<Repeat var="i" count={1}><Card>${given}</Card></Repeat><Card>${task}</Card>${bare}`,
  ]) {
    expect(() => parseLearnerPrompt({ ...prompt, promptMkx: badMkx }))
      .toThrow(expect.objectContaining({ issue: 'stem' }));
  }
});

it.each([
  ['计算 $2^{3}$。求满足 $x<5$ 的整数。', '计算 $2^{3}$。求满足 $x<5$ 的整数。'],
  ['<Callout title="$\\sqrt{9}$">计算 $$\\frac{2}{4}$$，保留 5%。</Callout>', '$\\sqrt{9}$ 计算 $$\\frac{2}{4}$$，保留 5%。'],
  ['计算下式的值。<Formula expr="2^3"/>写出理由。', '计算下式的值。 $2^3$ 写出理由。'],
  ['已知半径为 <Metric value="5" unit="cm"/>，求直径。', '已知半径为 5 cm，求直径。'],
  ['<Metric label="长度" value="8" unit="m" delta="+2">隐藏</Metric><Metric visible={0} value="99"/>求原长。',
    '长度 8 m +2 求原长。'],
  ['<Fold summary="半径 5 cm"><Metric value="10"/></Fold>求直径。', '半径 5 cm 求直径。'],
  ['<Repeat var="i" count={2}><Stage><Point x={i} y={5}/></Stage></Repeat>说明理由。', '说明理由。'],
  ['化简 <Formula visible={1} expr="\\frac{2}{4}"/>', '化简 $\\frac{2}{4}$'],
  ['已知 <Sym id="r">半径</Sym> 为 5 cm。<Card visible={0}>{n}</Card>求直径。', '已知 半径 为 5 cm。 求直径。'],
  ['由 :mark[O]{kind=key} 画出两个力。:note[向上、向下各画一支等长箭头。]', '由 O 画出两个力。'],
])('MAN-368 常显内容可挂起、恢复并记入回执：%s', (stem, expected) => {
  const input = {
    ...prompt, promptMkx: `<Stack><Card>${stem}</Card><InputSlot bindSlot="x" inputKind="text"/></Stack>`,
  };
  const { fallback } = parseLearnerPrompt(input);
  expect([fallback, parseLearnerPrompt(input, fallback).fallback,
    interactiveCheck({ ...check, promptSummary: fallback }).promptSummary]).toEqual([expected, expected, expected]);
});

const choice = {
  kind: 'single_choice', prompt: '题', intent: 'probe', options: [{ id: 'a', label: '1' }, { id: 'b', label: '2' }],
};
it('MAN-633 轻量单选停问不记分且拒绝无效选项', () => {
  const sc = parseLearnerPrompt({
    ...choice, prompt: '下列哪个数是质数？', intent: 'micro_check',
    options: [{ id: 'a', label: '4' }, { id: 'b', label: '5' }, { id: 'c', label: '9' }],
    expectedOptionId: 'b', skippable: false,
  });
  const pick = (ids: string[]) => [
    { slotId: 'choice', path: '', value: { kind: 'structured', value: { kind: 'selection', ids } } },
  ];
  expect(grade(sc, pick(['b']))).toBe('correct');
  expect(grade(sc, pick(['a']))).toBe('incorrect');
  for (const bad of [{ answers: pick(['a', 'b']) }, { answers: pick(['z']) }, { skipped: true }]) {
    expect(() => evaluateResponse(sc, bad)).toThrow();
  }
  const stopped = evaluateResponse(sc, { stopped: true });
  expect(stopped).toEqual({ response: { skipped: true, stopped: true }, outcome: 'skipped' });
  expect(events({ outcome: 'skipped', response: stopped.response })).toEqual([]);
  expect(() => parseLearnerPrompt({ ...choice, promptMkx: '<Card>x</Card>' })).toThrow();
});

it('MAN-633 数值检查点只允许兼容的单位、量纲和容差', () => {
  const quantity = (prompt: string, unit: string, expectedValue: number, extra: object) =>
    parseLearnerPrompt({ kind: 'numeric_with_unit', intent: 'micro_check', prompt, unit, expectedValue, ...extra });
  const nu = quantity('物体 2 秒移动 10 米，求速度。', 'm/s', 5, { acceptedUnits: ['m/s', 'm·s^-1'], tolerance: 0.1 });
  const scaled = quantity('1 米等于多少厘米？', 'cm', 1, { acceptedUnits: ['cm', 'm'], expectedUnit: 'm' });
  const speed = quantity('求速度', 'm/s', 10, { acceptedUnits: ['m/s', 'km/h', 'm·s⁻¹'] });
  for (const [card, val, unit, expected] of [
    [nu, '10/2', 'm/s', 'correct'], [nu, 5.05, 'm·s^-1', 'correct'],
    [nu, 5.2, 'm/s', 'incorrect'], [nu, 5, 'km/h', 'incorrect'],
    [scaled, 100, 'cm', 'correct'], [scaled, 1, 'm', 'correct'],
    [scaled, 100, 'm', 'incorrect'], [scaled, 1, 'cm', 'incorrect'],
    [speed, 36, 'km/h', 'correct'], [speed, 10, 'km/h', 'incorrect'], [speed, 10, 'm·s⁻¹', 'correct'],
  ] as const) expect(grade(card, numeric(val, unit)), `${val} ${unit}`).toBe(expected);
  expect(() => grade(nu, numeric(5))).toThrow();
  for (const [unit, extra] of [
    ['m', { acceptedUnits: ['m', 's'] }], ['m', { expectedUnit: 'kg' }], ['foo', { acceptedUnits: ['foo', 'bar'] }],
  ] as const) expect(() => quantity('换算', unit, 1, extra), JSON.stringify(extra)).toThrow();
  expect(() => parseLearnerPrompt({
    promptMkx: scaled.promptMkx, slots: scaled.slots, intent: 'micro_check',
    check: { evaluator: 'discrete', criteria: scaled.check.criteria, acceptedUnits: ['m', 'km'] },
  })).toThrow(expect.objectContaining({ issue: 'check' }));
  for (const badSlot of [
    { ...choice, slotId: true },
    { kind: 'numeric_with_unit', prompt: '题', slotId: null, unit: 'm', intent: 'probe' },
  ]) expect(() => parseLearnerPrompt(badSlot)).toThrow(expect.objectContaining({ issue: 'slots' }));
});

it('MAN-633 靶向行动五阶段分账（准备/发放/作答/批改/订正）与原表面回读', () => {
  const id = (key: string) => factId(stableId('ta-' + key));
  const paperId = id('paper'), attemptId = id('att'), issuedPaperId = id('issued');
  const rev1 = 1 as Revision;
  const rev2 = 2 as Revision;
  const ep1 = '1' as Tick;
  const base: TargetedAction = {
    version: 1, kind: 'micro_paper', stage: 'candidate', title: '二次函数靶向微卷',
    anchor: {
      paperId, paperRev: rev1, paperAccessEpoch: ep1, attemptId, attemptRev: rev1, attemptAccessEpoch: ep1,
      itemId: 'q1', conceptIds: [],
      surface: { kind: 'paper', id: paperId, rev: rev1, itemId: 'q1', href: `/papers/${paperId}` },
    },
    items: [{ questionId: id('q1'), rev: rev1, accessEpoch: ep1, relation: 'same_concept' }],
    issuance: null, basis: [{ id: paperId, rev: rev1, accessEpoch: ep1, type: 'activity.workbookPaper' }],
    createdAt: '2026-12-20T00:00:00.000Z',
  };
  const issuedAction: TargetedAction = {
    ...base, stage: 'issued',
    issuance: { kind: 'paper', paperId: issuedPaperId, paperRev: rev1, issuedAt: '2026-12-20T00:01:00.000Z',
      href: `/papers/${issuedPaperId}` },
  };
  const mkAtt = (result: 'pending' | 'incorrect') => [{
    attemptId: id('a2'), attemptRev: rev1, submittedAt: '2026-12-20T00:02:00.000Z',
    outcomes: [{ itemId: 'q1', result }],
  }];
  const mkCorr = (k: string, correctedAt: string) =>
    [{ correctionId: factId(stableId(k)), attemptId: id('a2'), itemId: 'q1', correctedAt }];
  const project = (patch: Partial<Parameters<typeof projectTargetedActionLedger>[0]>) => projectTargetedActionLedger({
    candidateId: id('cand'), candidateRev: rev2, action: issuedAction,
    issuedValid: true, attempts: [], corrections: [], ...patch,
  });
  const graded = { attempts: mkAtt('incorrect') };
  const corrected = project({ ...graded, corrections: mkCorr('ta-c1', '2026-12-20T00:03:00.000Z') });
  const stages = [
    ['candidate', project({ candidateRev: rev1, action: base, issuedValid: false })],
    ['issued', project({})], ['answered', project({ attempts: mkAtt('pending') })],
    ['graded', project(graded)], ['corrected', corrected],
  ] as const;
  const flags = ['prepared', 'issued', 'answered', 'graded', 'corrected'];
  stages.forEach(([stage, ledger], index) => {
    const accounting = Object.fromEntries(flags.map((key, i) => [key, i <= index]));
    expect(ledger, stage).toMatchObject({ stage, accounting });
  });
  const early = project({ corrections: mkCorr('ta-c0', '2026-12-20T00:01:30.000Z') });
  expect(early).toMatchObject({ stage: 'issued', accounting: { corrected: false }, corrections: [] });
  const surface = (rev: Revision) => projectSurfaceTargetedActions([corrected], { ...base.anchor.surface, rev });
  expect(surface(rev1)).toEqual([corrected]);
  expect(surface(rev2)).toEqual([]);
});

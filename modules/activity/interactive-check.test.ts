import { expect, it } from 'vitest';
import { factId, stableId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { evaluateResponse, interactiveCheck, interactiveEvents, parseLearnerPrompt } from './views/interactive-check.ts';
import { projectSurfaceTargetedActions, projectTargetedActionLedger } from './views/targeted-action.ts';
import type { TargetedAction } from './views/targeted-action-values.ts';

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

it('MAN-633 轻量单选与带单位数值走统一检查点校验，停问不记分且兼容无单位', () => {
  const sc = parseLearnerPrompt({
    kind: 'single_choice',
    prompt: '下列哪个数是质数？',
    options: [{ id: 'a', label: '4' }, { id: 'b', label: '5' }, { id: 'c', label: '9' }],
    intent: 'micro_check',
    expectedOptionId: 'b',
    skippable: false,
  });
  const pick = (ids: string[]) => [
    { slotId: 'choice', path: '', value: { kind: 'structured', value: { kind: 'selection', ids } } },
  ];
  expect(evaluateResponse(sc, { answers: pick(['b']) }).outcome).toBe('correct');
  expect(evaluateResponse(sc, { answers: pick(['a']) }).outcome).toBe('incorrect');
  expect(() => evaluateResponse(sc, { answers: pick(['a', 'b']) })).toThrow();
  expect(() => evaluateResponse(sc, { answers: pick(['z']) })).toThrow();
  expect(() => evaluateResponse(sc, { skipped: true })).toThrow();
  const stopped = evaluateResponse(sc, { stopped: true });
  expect(stopped).toEqual({ response: { skipped: true, stopped: true }, outcome: 'skipped' });
  expect(events({ outcome: 'skipped', response: stopped.response })).toEqual([]);
  expect(() => parseLearnerPrompt({
    kind: 'single_choice', prompt: '题',
    options: [{ id: 'a', label: '1' }, { id: 'b', label: '2' }],
    intent: 'probe', promptMkx: '<Card>x</Card>',
  })).toThrow();

  const nu = parseLearnerPrompt({
    kind: 'numeric_with_unit',
    prompt: '物体 2 秒移动 10 米，求速度。',
    unit: 'm/s',
    acceptedUnits: ['m/s', 'm·s^-1'],
    expectedValue: 5,
    tolerance: 0.1,
    intent: 'micro_check',
  });
  const numAns = (value: number | string, unit?: string | null) => [{
    slotId: 'answer', path: '',
    value: unit === undefined ? { kind: 'numeric', value } : { kind: 'numeric', value, unit },
  }];
  expect(evaluateResponse(nu, { answers: numAns('10/2', 'm/s') }).outcome).toBe('correct');
  expect(evaluateResponse(nu, { answers: numAns(5.05, 'm·s^-1') }).outcome).toBe('correct');
  expect(evaluateResponse(nu, { answers: numAns(5.2, 'm/s') }).outcome).toBe('incorrect');
  expect(evaluateResponse(nu, { answers: numAns(5, 'km/h') }).outcome).toBe('incorrect');
  expect(() => evaluateResponse(nu, { answers: numAns(5) })).toThrow();

  // C3: scaled unit conversion & cross-dimension rejection.
  const scaled = parseLearnerPrompt({
    kind: 'numeric_with_unit', prompt: '1 米等于多少厘米？', unit: 'cm',
    acceptedUnits: ['cm', 'm'], expectedValue: 1, expectedUnit: 'm', intent: 'micro_check',
  });
  expect(evaluateResponse(scaled, { answers: numAns(100, 'cm') }).outcome).toBe('correct');
  expect(evaluateResponse(scaled, { answers: numAns(1, 'm') }).outcome).toBe('correct');
  expect(evaluateResponse(scaled, { answers: numAns(100, 'm') }).outcome).toBe('incorrect');
  expect(evaluateResponse(scaled, { answers: numAns(1, 'cm') }).outcome).toBe('incorrect');
  const speed = parseLearnerPrompt({
    kind: 'numeric_with_unit', prompt: '求速度', unit: 'm/s',
    acceptedUnits: ['m/s', 'km/h', 'm·s⁻¹'], expectedValue: 10, intent: 'micro_check',
  });
  expect(evaluateResponse(speed, { answers: numAns(36, 'km/h') }).outcome).toBe('correct');
  expect(evaluateResponse(speed, { answers: numAns(10, 'km/h') }).outcome).toBe('incorrect');
  expect(evaluateResponse(speed, { answers: numAns(10, 'm·s⁻¹') }).outcome).toBe('correct');
  for (const badUnits of [
    { unit: 'm', acceptedUnits: ['m', 's'], expectedValue: 1 },
    { unit: 'm', expectedUnit: 'kg', expectedValue: 1 },
    { unit: 'foo', acceptedUnits: ['foo', 'bar'], expectedValue: 1 },
  ]) {
    expect(() => parseLearnerPrompt({
      kind: 'numeric_with_unit', prompt: '换算', intent: 'micro_check', ...badUnits,
    })).toThrow();
  }
  expect(() => parseLearnerPrompt({
    promptMkx: scaled.promptMkx, slots: scaled.slots, intent: 'micro_check',
    check: { evaluator: 'discrete', criteria: scaled.check.criteria, acceptedUnits: ['m', 'km'] },
  })).toThrow(expect.objectContaining({ issue: 'check' }));
  for (const badSlot of [
    { kind: 'single_choice', prompt: '题', slotId: true, intent: 'probe',
      options: [{ id: 'a', label: '1' }, { id: 'b', label: '2' }] },
    { kind: 'numeric_with_unit', prompt: '题', slotId: null, unit: 'm', intent: 'probe' },
  ]) expect(() => parseLearnerPrompt(badSlot)).toThrow(expect.objectContaining({ issue: 'slots' }));
});

it('MAN-633 靶向行动五阶段分账（准备/发放/作答/批改/订正）与原表面回读', () => {
  const paperId = factId(stableId('ta-paper'));
  const attemptId = factId(stableId('ta-att'));
  const candId = factId(stableId('ta-cand'));
  const issuedPaperId = factId(stableId('ta-issued'));
  const a2 = factId(stableId('ta-a2'));
  const base: TargetedAction = {
    version: 1, kind: 'micro_paper', stage: 'candidate', title: '二次函数靶向微卷',
    anchor: {
      paperId, paperRev: 1 as Revision, paperAccessEpoch: '1' as Tick,
      attemptId, attemptRev: 1 as Revision, attemptAccessEpoch: '1' as Tick,
      itemId: 'q1', conceptIds: [],
      surface: { kind: 'paper', id: paperId, rev: 1 as Revision, itemId: 'q1', href: `/papers/${paperId}` },
    },
    items: [{
      questionId: factId(stableId('ta-q1')), rev: 1 as Revision,
      accessEpoch: '1' as Tick, relation: 'same_concept',
    }],
    issuance: null,
    basis: [{ id: paperId, rev: 1 as Revision, accessEpoch: '1' as Tick, type: 'activity.workbookPaper' }],
    createdAt: '2026-12-20T00:00:00.000Z',
  };
  const cand = projectTargetedActionLedger({
    candidateId: candId, candidateRev: 1 as Revision, action: base,
    issuedValid: false, attempts: [], corrections: [],
  });
  expect(cand.accounting).toEqual({
    prepared: true, issued: false, answered: false, graded: false, corrected: false,
  });
  expect(cand.stage).toBe('candidate');

  const issuedAction: TargetedAction = {
    ...base, stage: 'issued',
    issuance: {
      kind: 'paper', paperId: issuedPaperId, paperRev: 1 as Revision,
      issuedAt: '2026-12-20T00:01:00.000Z', href: `/papers/${issuedPaperId}`,
    },
  };
  const issued = projectTargetedActionLedger({
    candidateId: candId, candidateRev: 2 as Revision, action: issuedAction,
    issuedValid: true, attempts: [], corrections: [],
  });
  expect(issued.stage).toBe('issued');
  const pending = projectTargetedActionLedger({
    candidateId: candId, candidateRev: 2 as Revision, action: issuedAction, issuedValid: true,
    attempts: [{
      attemptId: a2, attemptRev: 1 as Revision, submittedAt: '2026-12-20T00:02:00.000Z',
      outcomes: [{ itemId: 'q1', result: 'pending' }],
    }],
    corrections: [],
  });
  expect(pending.stage).toBe('answered');
  expect(pending.accounting).toMatchObject({ issued: true, answered: true, graded: false, corrected: false });
  const ungradedWithCorr = projectTargetedActionLedger({
    candidateId: candId, candidateRev: 2 as Revision, action: issuedAction, issuedValid: true,
    attempts: [],
    corrections: [{
      correctionId: factId(stableId('ta-c0')), attemptId: a2, itemId: 'q1',
      correctedAt: '2026-12-20T00:01:30.000Z',
    }],
  });
  expect(ungradedWithCorr.stage).toBe('issued');
  expect(ungradedWithCorr.accounting.corrected).toBe(false);
  expect(ungradedWithCorr.corrections).toEqual([]);
  const corrected = projectTargetedActionLedger({
    candidateId: candId, candidateRev: 2 as Revision, action: issuedAction, issuedValid: true,
    attempts: [{
      attemptId: a2, attemptRev: 1 as Revision, submittedAt: '2026-12-20T00:02:00.000Z',
      outcomes: [{ itemId: 'q1', result: 'incorrect' }],
    }],
    corrections: [{
      correctionId: factId(stableId('ta-c1')), attemptId: a2, itemId: 'q1',
      correctedAt: '2026-12-20T00:03:00.000Z',
    }],
  });
  expect(corrected.stage).toBe('corrected');
  expect(corrected.accounting).toEqual({
    prepared: true, issued: true, answered: true, graded: true, corrected: true,
  });
  expect(projectSurfaceTargetedActions([corrected], {
    kind: 'paper', id: paperId, rev: 1 as Revision, itemId: 'q1',
  })).toHaveLength(1);
  expect(projectSurfaceTargetedActions([corrected], {
    kind: 'paper', id: paperId, rev: 2 as Revision, itemId: 'q1',
  })).toHaveLength(0);
});

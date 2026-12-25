import { expect, it, vi } from 'vitest';
import { createToolResultArchive, validateToolSpecArgs, type PendingTurn } from '@mangekyo/executor-agent-platform';
import { createSessionCompactionPrewarmer } from '@mangekyo/teaching/session-compaction-cache';
import { type Db, stableId } from '@mangekyo/kernel/host-api';
import { evaluateResponse, parseLearnerPrompt } from '@mangekyo/module-activity/views/interactive-check';
import { blindChoice, learnerInteraction, witnessedColdProbe } from '../interactions.ts';
import { readableAnswers } from '../readable-answers.ts';
import { createBackgroundCompactionDispatch } from '../teach.ts';

it('冷测只接受服务端检查点所见的首轮唯一调用，有讲解、前置工具或压缩历史即降级', () => {
  const cold = (state: object, position = 0) => witnessedColdProbe({ position, state: {
    round: 0, toolCallCount: 1, messages: [{ role: 'user', content: '考考我' }, { role: 'assistant', content: '' }], ...state,
  } } as unknown as PendingTurn);
  expect(cold({})).toBe(true);
  expect(cold({}, 1)).toBe(false);
  for (const state of [{ round: 1 }, { toolCallCount: 2 }, { compaction: {} }, { lastText: '先看提示' },
    { messages: [{ role: 'assistant', content: '先看提示' }] },
    { messages: [{ role: 'tool', content: '答案' }, { role: 'assistant', content: '' }] }]) {
    expect(cold(state)).toBe(false);
  }
});

const db = { snapshot: (_scope: unknown, run: (tx: object) => unknown) => run({}) } as Db;
const turn = stableId('man-345');
it('绑定盲选只公开原题和候选方法，逐题允许跳过', () => {
  const pair = ['a', 'b'].map(id => ({
    questionId: stableId(id), questionRev: 2, conceptId: stableId('c', id), purpose: ['teaching'],
    prompt: '题干' + id, chapterTitle: '隐藏章', strategy: '方法' + id,
    discriminator: { term: '判据', before: '旧', change: '新', after: ['甲', '乙'] },
  }));
  for (const [i, q] of pair.entries()) {
    const prompt = parseLearnerPrompt(blindChoice(pair, i, turn));
    expect(prompt).toMatchObject({ intent: 'discriminate', skippable: true, conceptIds: [q.conceptId] });
    expect(prompt.fallback).toContain(q.prompt);
    expect(prompt.promptMkx + prompt.fallback).not.toMatch(/隐藏章|判据/);
    expect(evaluateResponse(prompt, { skipped: true }).outcome).toBe('skipped');
  }
});
const interaction = () => learnerInteraction(db, turn, turn, false, false);
const context = { round: 0, step: 1, callId: 'ask', priorRead: Promise.resolve(), archive: createToolResultArchive() };
const slots = (path?: unknown, kind = 'text') => [{ slotId: 's', fields: [{ kind, ...(path !== undefined && { path }) }] }];
const value = { kind: 'text', value: '私有样本' };
const args = {
  promptMkx: '<Stack>请给出一个例子。<InputSlot bindSlot="s" inputKind="text"/></Stack>', fallback: '请给出一个例子。',
  intent: 'micro_check', slots: slots(), check: { evaluator: 'discrete', criteria: [{ slotId: 's', value }] },
};
function assertErrorContent(result: unknown, expected: object, forbidden: string | RegExp) {
  if (typeof result === 'string' || !result || typeof result !== 'object' || !('content' in result))
    throw Error('Expected tool error content');
  const content = String((result as { content: unknown }).content);
  expect(JSON.parse(content)).toMatchObject(expected);
  if (typeof forbidden === 'string') expect(content).not.toContain(forbidden);
  else expect(content).not.toMatch(forbidden);
  return { isError: (result as { isError?: boolean }).isError, content, parsed: JSON.parse(content) };
}

it('MAN-345 工具示例可直接调用，省略路径和版本时保存规范检查点，不改写原参数', async () => {
  const agent = interaction(), { tool } = agent;
  const examples = tool.description.split('\n').filter(line => line.startsWith('{'));
  expect([tool.maxCallsPerTurn, examples.length > 0]).toEqual([2, true]);
  for (const line of examples) {
    const example = JSON.parse(line);
    expect(validateToolSpecArgs(tool, example)).toBeNull();
    expect(await tool.execute(example, context)).toMatchObject({ kind: 'suspended', checkpoint: example });
  }
  const original = structuredClone(args);
  const poisoned = await tool.execute({ ...args, fallback: '额外结论' }, context);
  expect([JSON.stringify(poisoned).includes('额外结论'), validateToolSpecArgs(tool, args)]).toEqual([false, null]);
  expect(await tool.execute({ ...args, promptSummary: '私有样本' }, context)).toMatchObject({ isError: true });
  expect(poisoned).toMatchObject({ kind: 'suspended', checkpoint: { promptSummary: args.fallback } });
  agent.bindState(() => ({ round: 1 }));
  const answers = [{ slotId: 's', path: '', value }], { fallback, ...input } = args;
  const canonical = {
    ...input, slots: [{ ...slots('')[0], schemaVersion: '1' }], check: { ...args.check, criteria: answers },
  };
  expect(await tool.execute(args, context)).toEqual(expect.objectContaining({
    kind: 'suspended', checkpoint: { prompt: { ...canonical, promptSummary: fallback }, turnState: { round: 1 } },
  }));
  expect([args, evaluateResponse(parseLearnerPrompt(canonical), { answers }).outcome]).toEqual([original, 'correct']);
});

it('MAN-368 挂起保留常显公式，条件分支和动态源码不能补进公开摘要', async () => {
  const { tool } = interaction();
  const ask = (expr: string) => tool.execute({
    intent: 'micro_check', slots: slots('', 'numeric'),
    promptMkx: `<Stack><Card>计算下式的值。</Card><Formula expr="${expr}"/>` +
      '<Formula visible={0} expr="8"/><InputSlot bindSlot="s" inputKind="numeric"/></Stack>',
  }, context);
  expect(await ask('2^3')).toMatchObject({ kind: 'suspended', checkpoint: { promptSummary: '计算下式的值。 $2^3$' } });
  for (const expr of ['{{PRIVATE_EXPR}}', 'x={PRIVATE_EXPR}', '2%PRIVATE_EXPR', '\\phantom{PRIVATE_EXPR}'])
    assertErrorContent(await ask(expr), { code: 'invalid_args', field: 'promptMkx' }, 'PRIVATE_EXPR');
});

it('MAN-368 行内数学不能通过精简题干或回执公开隐藏参数', async () => {
  const { tool } = interaction();
  for (const source of [
    '<Card>求值 $\\phantom{42}$。</Card>', '<Card title="计算 $$\\hphantom{42}$$">写出结果。</Card>',
    '<Card>:mark[$\\color{white}{42}$]{kind=key}求值。</Card>',
    '<Card>求值。<Metric value="$1%42$"/></Card>', '<Card subtitle="$\\frac{1}{\\phantom{42}}$">求值。</Card>',
  ]) {
    const promptMkx = '<Stack>' + source + '<InputSlot bindSlot="s" inputKind="text"/></Stack>';
    const input = { promptMkx, intent: args.intent, slots: [{ ...slots('')[0], schemaVersion: '1' }] };
    expect(() => parseLearnerPrompt(input)).toThrow(expect.objectContaining({ issue: 'stem' }));
    assertErrorContent(await tool.execute(input, context), { code: 'invalid_args', field: 'promptMkx' }, '42');
  }
});

it('MAN-368 非常显的题干条件不能静默丢失，改写为已知值后恢复挂起', async () => {
  const { tool } = interaction();
  const ask = (card: string) => tool.execute({
    ...args, promptMkx: `<Stack>${card}<InputSlot bindSlot="s" inputKind="text"/></Stack>`,
  }, context);
  for (const card of [
    '<Repeat var="i" count={1}><Card>已知半径为 5 cm。</Card></Repeat><Card>求直径。</Card>',
    '<Repeat var="i" count={2}><Row><Repeat var="j" count={1}>PRIVATE_RADIUS</Repeat></Row></Repeat><Card>求直径。</Card>',
    '<Tabs><Tab label="条件"><Card>PRIVATE_RADIUS</Card></Tab></Tabs><Card>求直径。</Card>',
    '<Card visible={1+1}>PRIVATE_RADIUS</Card><Card>求直径。</Card>',
    '<Card>已知半径为 {2+3} cm，求直径。</Card>', '<Card title={PRIVATE_RADIUS}>求直径。</Card>',
    '<Card subtitle="半径 {PRIVATE_RADIUS} cm">求直径。</Card>',
    '<Card>已知半径为 <SymVal id="PRIVATE_RADIUS"/> cm，求直径。</Card>',
    '<Card>半径 <Metric value={PRIVATE_RADIUS} unit="cm"/>，求直径。</Card>',
    '<Card>半径 <Metric value="5" unit="{PRIVATE_RADIUS}"/>，求直径。</Card>',
    '<Card>半径 <Metric value="5.432" precision={1}/>，求直径。</Card>',
  ]) assertErrorContent(await ask(card), { code: 'invalid_args', field: 'promptMkx' }, /PRIVATE_RADIUS|2\+3|私有样本/);
  const stem = '已知半径为 5 cm，求直径。';
  const drawing = '<Stage><Repeat var="i" count={3}><Point x={i*10} y={5}/></Repeat></Stage>';
  expect(await ask(`<Card>${stem}</Card>${drawing}`)).toMatchObject({ kind: 'suspended', checkpoint: { promptSummary: stem } });
});

it('显式 bindPath 与字段和核验严格匹配，保留 RFC 6901 转义', async () => {
  const path = '/a~1b/~0', check = { evaluator: 'discrete', criteria: [{ slotId: 's', path, value }] };
  const promptMkx = '<Stack>请给出一个例子。<InputSlot bindSlot="s" bindPath="/a~1b/~0" inputKind="text"/></Stack>';
  expect(await interaction().tool.execute({ ...args, promptMkx, check, slots: slots(path) }, context))
    .toMatchObject({ kind: 'suspended', checkpoint: { slots: slots(path), check } });
});

it.each([
  [{ slots: slots('value') }, 'slots[].fields[].path', /path: "".*JSON Pointer/],
  [{ slots: slots('/bad~2') }, 'slots[].fields[].path', /JSON Pointer/],
  [{ slots: slots(null) }, 'slots[].fields[].path', /JSON Pointer/],
  [{ slots: slots('/value') }, 'slots', /bindPath.*path: ""/],
  [{ slots: slots('', 'numeric') }, 'slots', /bindSlot.*kind/],
  [{ slots: [...slots(), { slotId: 'x', fields: [{ kind: 'text' }] }] }, 'slots', /bindPath/],
  [{ check: { ...args.check, criteria: [{ slotId: 's', path: 'value', value }] } }, 'check.criteria[].path', /JSON Pointer/],
  [{ check: { ...args.check, criteria: [{ slotId: 's', path: '/x', value }] } }, 'check', /criteria.*path/],
  [{ check: { evaluator: 'none', criteria: [{ slotId: 's', path: '/x', value }] } }, 'check', /criteria.*path/],
  [{ promptMkx: '<InputSlot bindSlot="s" inputKind="私有样本"/>' }, 'promptMkx', /属性/],
  [{ promptMkx: '<InputSlot' }, 'promptMkx', /闭合/],
  [{ promptMkx: '答案：私有样本' + args.promptMkx }, 'promptMkx', /移除答案/],
  [{ fallback: '<Card>私有样本</Card>' }, 'fallback', /纯文本/],
  [{ conceptIds: ['私有样本'] }, 'conceptIds', /授权.*暂缓.*省略/],
] as const)('MAN-345 只给出可修复的脱敏提示 %#', async (changes, field, hint) => {
  const { isError } = assertErrorContent(
    await interaction().tool.execute({ ...args, ...changes }, context),
    { ok: false, code: 'invalid_args', field, message: expect.stringMatching(hint) }, '私有样本',
  );
  expect(isError).toBe(true);
});

it('MAN-367 仅暴露枚举修复，伪造标签、属性和超限输入沿用通用诊断', async () => {
  const { tool } = interaction();
  async function reject(source: string) {
    const promptMkx = '<Stack>PRIVATE_STEM' + source + args.promptMkx + '</Stack>';
    const { isError, parsed } = assertErrorContent(
      await tool.execute({ ...args, promptMkx, fallback: 'PRIVATE_TASK' }, context),
      { ok: false, code: 'invalid_args', field: 'promptMkx', message: expect.any(String) },
      /PRIVATE_|私有样本|criteria|discrete|stack|\.ts:\d+/i,
    );
    expect([isError, Object.keys(parsed).sort()]).toEqual([true, ['code', 'field', 'message', 'ok']]);
    return parsed.message as string;
  }
  const generic = await reject('<Unknown/>');
  for (const source of [
    '<PRIVATE_Tag stroke="ink"/>', '<Line PRIVATE_Attr="ink"/>', '<Stack stroke="ink"/>',
    '追'.repeat(2731) + '<Line stroke="ink"/>',
  ]) expect(await reject(source)).toBe(generic);
  const color = await reject('<Line stroke="PRIVATE_RED"/>');
  expect(color).not.toBe(generic);
  expect([await reject('<Line stroke={PRIVATE_EXPR}/>'), await reject('<Line stroke="ink"/>')]).toEqual([color, color]);
  expect(await reject('<Circle fill="PRIVATE_RED"/>')).toMatch(/\bCircle\b.*\bfill\b/);
  expect(await reject('<Line stroke="https://PRIVATE_URL"/>')).toBe(await reject('答案：私有样本'));
});

it('挂起期间的内部错误不回显原文，也不误导模型修改参数', async () => {
  const agent = interaction();
  agent.bindState(() => { throw Error('私有样本'); });
  assertErrorContent(await agent.tool.execute(args, context), { ok: false, code: 'execution_failed' }, '私有样本');
});

it('MAN-396 多选、排序与缺题签向续讲暴露可见短句与位次，区分隐藏内部 ID 且不污染历史回执', () => {
  const source = `<Stack>
    <Card>选出正确项并排序。</Card>
    <State name="k" initial={2} />
    <ChoiceGroup bindSlot="s" bindPath="/mc">
      <Choice value="a">重力竖直向下</Choice>
      <Choice value="b">支持力竖直向上</Choice>
      <Choice value="c">水平方向有摩擦力</Choice>
      <Choice value="d">合力为零</Choice>
    </ChoiceGroup>
    <OrderList bindSlot="s" bindPath="/ord">
      <OrderItem value="A">DNA 解旋</OrderItem>
      <OrderItem value="B">RNA 聚合酶结合</OrderItem>
      <OrderItem value="C">合成 mRNA</OrderItem>
      <OrderItem value="D">核糖体翻译</OrderItem>
    </OrderList>
    <ChoiceGroup bindSlot="s" bindPath="/lettered" maxSelect="1">
      <Choice value="A">A. 速度增大，加速度不变</Choice>
      <Choice value="B">B. 速度不变，加速度增大</Choice>
    </ChoiceGroup>
    <ChoiceGroup bindSlot="s" bindPath="/unsafe">
      <Choice value="dyn"><Formula expr="v={{k}}" /></Choice>
      <Choice value="note_only">:note[仅批注]</Choice>
    </ChoiceGroup>
  </Stack>`;
  const result = readableAnswers(source, [
    { slotId: 's', path: '/mc', value: { kind: 'structured', value: { kind: 'selection', ids: ['d', 'a', 'b'] } } },
    { slotId: 's', path: '/ord', value: { kind: 'structured', value: { kind: 'order', ids: ['C', 'B', 'A', 'D'] } } },
    { slotId: 's', path: '/lettered', value: { kind: 'structured', value: { kind: 'selection', ids: ['A'] } } },
    {
      slotId: 's', path: '/unsafe',
      value: { kind: 'structured', value: { kind: 'selection', ids: ['dyn', 'note_only'] } },
    },
  ]);
  expect(result.hasHiddenOptionIds).toBe(true);
  expect(result.agent[0]).toMatchObject({
    control: 'ChoiceGroup',
    internalIdsShownToLearner: false,
    selected: [
      { id: 'd', position: 4, positionLabel: '第 4 项', learnerLabel: '合力为零' },
      { id: 'a', position: 1, positionLabel: '第 1 项', learnerLabel: '重力竖直向下' },
      { id: 'b', position: 2, positionLabel: '第 2 项', learnerLabel: '支持力竖直向上' },
    ],
    unselected: [
      { id: 'c', position: 3, positionLabel: '第 3 项', learnerLabel: '水平方向有摩擦力' },
    ],
    learnerVisible: {
      selected: ['第 4 项「合力为零」', '第 1 项「重力竖直向下」', '第 2 项「支持力竖直向上」'],
      unselected: ['第 3 项「水平方向有摩擦力」'],
    },
  });
  expect(result.agent[1]).toMatchObject({
    control: 'OrderList',
    internalIdsShownToLearner: false,
    ordered: [
      { id: 'C', step: 1, stepLabel: '第 1 位', initialPosition: 3, learnerLabel: '合成 mRNA' },
      { id: 'B', step: 2, stepLabel: '第 2 位', initialPosition: 2, learnerLabel: 'RNA 聚合酶结合' },
      { id: 'A', step: 3, stepLabel: '第 3 位', initialPosition: 1, learnerLabel: 'DNA 解旋' },
      { id: 'D', step: 4, stepLabel: '第 4 位', initialPosition: 4, learnerLabel: '核糖体翻译' },
    ],
    learnerVisible: {
      ordered: ['1. 合成 mRNA', '2. RNA 聚合酶结合', '3. DNA 解旋', '4. 核糖体翻译'],
    },
  });
  // Preserve explicit option letters verbatim without regex stripping.
  expect(result.agent[2]).toMatchObject({
    selected: [{ id: 'A', position: 1, learnerLabel: 'A. 速度增大，加速度不变' }],
    unselected: [{ id: 'B', position: 2, learnerLabel: 'B. 速度不变，加速度增大' }],
  });
  // Missing safe labels never guess text or fall back to hidden internal IDs.
  expect(result.agent[3]).toMatchObject({
    selected: [
      { id: 'dyn', position: 1, positionLabel: '第 1 项', learnerLabel: null },
      { id: 'note_only', position: 2, positionLabel: '第 2 项', learnerLabel: null },
    ],
    learnerVisible: { selected: ['第 1 项', '第 2 项'], unselected: [] },
  });
  // Persisted answerLabels keep only verified selected labels and never leak unselected distractors.
  expect(result.answerLabels).toEqual([
    ['合力为零', '重力竖直向下', '支持力竖直向上'],
    ['合成 mRNA', 'RNA 聚合酶结合', 'DNA 解旋', '核糖体翻译'],
    ['A. 速度增大，加速度不变'],
    null,
  ]);
});

it('后台预压缩宿主守卫在暂停、撤权或取消时立即失效并阻断外发', async () => {
  const prewarmer = createSessionCompactionPrewarmer();
  const seed = (sessionId: string) => prewarmer.schedule({
    learnerScope: 'l1', sessionId, anchorTurnId: 't1', authFingerprint: 'fp',
    compactedThroughTurnId: 't0', messages: [{ role: 'user', content: 'q' }],
    maxSummaryTokens: 128, compactor: async () => 'ok',
  });
  let verdict: 'ok' | 'paused' | 'denied' = 'ok', cancelled = false;
  const dispatch = createBackgroundCompactionDispatch({
    sessionId: 's1', learnerScope: 'l1', prewarmer,
    isCancelled: () => cancelled, authorize: async () => verdict,
  });
  const send = vi.fn(async () => 'sent');
  expect(await dispatch(send)).toBe('sent');
  seed('s1'); seed('s2'); verdict = 'denied';
  await expect(dispatch(send)).rejects.toThrow();
  expect(prewarmer.size()).toBe(1);
  seed('s1'); verdict = 'paused';
  await expect(dispatch(send)).rejects.toThrow();
  expect(prewarmer.size()).toBe(0);
  seed('s1'); verdict = 'ok'; cancelled = true;
  await expect(dispatch(send)).rejects.toThrow();
  expect([prewarmer.size(), send.mock.calls.length]).toEqual([0, 1]);
});

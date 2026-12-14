import { afterAll, expect, it, vi } from 'vitest';
import { createToolResultArchive, validateToolSpecArgs, type PendingTurn } from '@mangekyo/executor-agent-platform';
import { type Db, stableId } from '@mangekyo/kernel/host-api';
import { evaluateResponse, parseLearnerPrompt } from '@mangekyo/module-activity/views/interactive-check';
import { learnerInteraction, witnessedColdProbe } from '../interactions.ts';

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

vi.hoisted(() => vi.stubEnv('MANGEKYO_PACK_DISCIPLINE', 'academic-paper-reading'));
afterAll(() => vi.unstubAllEnvs());

const db = { snapshot: (_scope: unknown, run: (tx: object) => unknown) => run({}) } as Db;
const turn = stableId('man-345');
const interaction = () => learnerInteraction(db, turn, turn, false, false);
const context = { round: 0, step: 1, callId: 'ask', priorRead: Promise.resolve(), archive: createToolResultArchive() };
const slots = (path?: unknown, kind = 'text') => [{ slotId: 's', fields: [{ kind, ...(path !== undefined && { path }) }] }];
const value = { kind: 'text', value: '私有样本' };
const args = {
  promptMkx: '<Stack>请给出一个例子。<InputSlot bindSlot="s" inputKind="text"/></Stack>', fallback: '请给出一个例子。', intent: 'micro_check',
  slots: slots(), check: { evaluator: 'discrete', criteria: [{ slotId: 's', value }] },
};

it('MAN-345 工具示例可直接调用，省略路径和版本时保存规范检查点，不改写原参数', async () => {
  const agent = interaction();
  const { tool } = agent;
  expect(tool.maxCallsPerTurn).toBe(2);
  const examples = tool.description.split('\n').filter(line => line.startsWith('{'));
  expect(examples.length).toBeGreaterThan(0);
  for (const line of examples) {
    const example = JSON.parse(line);
    expect(validateToolSpecArgs(tool, example)).toBeNull();
    expect(await tool.execute(example, context)).toMatchObject({ kind: 'suspended', checkpoint: example });
  }
  const original = structuredClone(args);
  const poisoned = await tool.execute({ ...args, fallback: '额外结论' }, context);
  expect(JSON.stringify(poisoned)).not.toContain('额外结论');
  expect(await tool.execute({ ...args, promptSummary: '私有样本' }, context)).toMatchObject({ isError: true });
  expect(poisoned).toMatchObject({ kind: 'suspended', checkpoint: { promptSummary: args.fallback } });
  expect(validateToolSpecArgs(tool, args)).toBeNull();
  agent.bindState(() => ({ round: 1 }));
  const answers = [{ slotId: 's', path: '', value }];
  const { fallback, ...input } = args;
  const canonical = { ...input, slots: [{ ...slots('')[0], schemaVersion: '1' }], check: { ...args.check, criteria: answers } };
  expect(await tool.execute(args, context)).toEqual(expect.objectContaining({
    kind: 'suspended', checkpoint: { prompt: { ...canonical, promptSummary: fallback }, turnState: { round: 1 } },
  }));
  expect(args).toEqual(original);
  expect(evaluateResponse(parseLearnerPrompt(canonical), { answers }).outcome).toBe('correct');
});

it('MAN-368 挂起保留常显公式，条件分支和动态源码不能补进公开摘要', async () => {
  const { tool } = interaction();
  const ask = (expr: string) => tool.execute({
    intent: 'micro_check', slots: slots('', 'numeric'),
    promptMkx: `<Stack><Card>计算下式的值。</Card><Formula expr="${expr}"/>` +
      '<Formula visible={0} expr="8"/><InputSlot bindSlot="s" inputKind="numeric"/></Stack>',
  }, context);
  expect(await ask('2^3')).toMatchObject({ kind: 'suspended', checkpoint: { promptSummary: '计算下式的值。 $2^3$' } });
  for (const expr of ['{{PRIVATE_EXPR}}', 'x={PRIVATE_EXPR}', '2%PRIVATE_EXPR', '\\phantom{PRIVATE_EXPR}']) {
    const result = await ask(expr);
    if (typeof result === 'string' || !('content' in result)) throw Error('Expected invalid_args');
    expect(JSON.parse(result.content)).toMatchObject({ code: 'invalid_args', field: 'promptMkx' });
    expect(result.content).not.toContain('PRIVATE_EXPR');
  }
});

it('MAN-368 行内数学不能通过精简题干或回执公开隐藏参数', async () => {
  const { tool } = interaction();
  for (const source of [
    '<Card>求值 $\\phantom{42}$。</Card>',
    '<Card title="计算 $$\\hphantom{42}$$">写出结果。</Card>',
    '<Card>:mark[$\\color{white}{42}$]{kind=key}求值。</Card>',
    '<Card>求值。<Metric value="$1%42$"/></Card>',
    '<Card subtitle="$\\frac{1}{\\phantom{42}}$">求值。</Card>',
  ]) {
    const promptMkx = '<Stack>' + source + '<InputSlot bindSlot="s" inputKind="text"/></Stack>';
    const input = { promptMkx, intent: args.intent, slots: [{ ...slots('')[0], schemaVersion: '1' }] };
    expect(() => parseLearnerPrompt(input)).toThrow(expect.objectContaining({ issue: 'stem' }));
    const result = await tool.execute(input, context);
    if (typeof result === 'string' || !('content' in result)) throw Error('Expected invalid_args');
    expect(JSON.parse(result.content)).toMatchObject({ code: 'invalid_args', field: 'promptMkx' });
    expect(result.content).not.toContain('42');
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
    '<Card>已知半径为 {2+3} cm，求直径。</Card>',
    '<Card title={PRIVATE_RADIUS}>求直径。</Card>',
    '<Card subtitle="半径 {PRIVATE_RADIUS} cm">求直径。</Card>',
    '<Card>已知半径为 <SymVal id="PRIVATE_RADIUS"/> cm，求直径。</Card>',
    '<Card>半径 <Metric value={PRIVATE_RADIUS} unit="cm"/>，求直径。</Card>',
    '<Card>半径 <Metric value="5" unit="{PRIVATE_RADIUS}"/>，求直径。</Card>',
    '<Card>半径 <Metric value="5.432" precision={1}/>，求直径。</Card>',
  ]) {
    const result = await ask(card);
    if (typeof result === 'string' || !('content' in result)) throw Error('Expected invalid_args');
    expect(JSON.parse(result.content)).toMatchObject({ code: 'invalid_args', field: 'promptMkx' });
    expect(result.content).not.toMatch(/PRIVATE_RADIUS|2\+3|私有样本/);
  }
  const stem = '已知半径为 5 cm，求直径。';
  const drawing = '<Stage><Repeat var="i" count={3}><Point x={i*10} y={5}/></Repeat></Stage>';
  expect(await ask(`<Card>${stem}</Card>${drawing}`)).toMatchObject({ kind: 'suspended', checkpoint: { promptSummary: stem } });
});

it('显式 bindPath 与字段和核验严格匹配，保留 RFC 6901 转义', async () => {
  const path = '/a~1b/~0';
  const promptMkx = '<Stack>请给出一个例子。<InputSlot bindSlot="s" bindPath="/a~1b/~0" inputKind="text"/></Stack>';
  const check = { evaluator: 'discrete', criteria: [{ slotId: 's', path, value }] };
  const result = await interaction().tool.execute({ ...args, promptMkx, check, slots: slots(path) }, context);
  expect(result).toMatchObject({ kind: 'suspended', checkpoint: { slots: slots(path), check } });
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
  [{ promptMkx: '@pack/私有样本' }, 'promptMkx', /未找到/],
  [{ promptMkx: '@pack/academic-paper-reading/claim-probe' }, 'check', /不可自带 check/],
] as const)('MAN-345 只给出可修复的脱敏提示 %#', async (changes, field, hint) => {
  const result = await interaction().tool.execute({ ...args, ...changes }, context);
  if (typeof result === 'string' || !('content' in result)) throw Error('Expected invalid_args');
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content)).toMatchObject({ ok: false, code: 'invalid_args', field, message: expect.stringMatching(hint) });
  expect(result.content).not.toContain('私有样本');
});

it('MAN-367 仅暴露枚举修复，伪造标签、属性和超限输入沿用通用诊断', async () => {
  const { tool } = interaction();
  async function reject(source: string) {
    const promptMkx = '<Stack>PRIVATE_STEM' + source + args.promptMkx + '</Stack>';
    const result = await tool.execute({ ...args, promptMkx, fallback: 'PRIVATE_TASK' }, context);
    if (typeof result === 'string' || !('content' in result)) throw Error('Expected invalid_args');
    expect(result.isError).toBe(true);
    expect(result.content).not.toMatch(/PRIVATE_|私有样本|criteria|discrete|stack|\.ts:\d+/i);
    const error = JSON.parse(result.content);
    expect(error).toEqual({ ok: false, code: 'invalid_args', field: 'promptMkx', message: expect.any(String) });
    return error.message as string;
  }
  const generic = await reject('<Unknown/>');
  for (const source of [
    '<PRIVATE_Tag stroke="ink"/>', '<Line PRIVATE_Attr="ink"/>', '<Stack stroke="ink"/>',
    '追'.repeat(2731) + '<Line stroke="ink"/>',
  ]) expect(await reject(source)).toBe(generic);
  const color = await reject('<Line stroke="PRIVATE_RED"/>');
  expect(color).not.toBe(generic);
  expect(await reject('<Line stroke={PRIVATE_EXPR}/>')).toBe(color);
  expect(await reject('<Line stroke="ink"/>')).toBe(color);
  expect(await reject('<Circle fill="PRIVATE_RED"/>')).toMatch(/\bCircle\b.*\bfill\b/);
  expect(await reject('<Line stroke="https://PRIVATE_URL"/>')).toBe(await reject('答案：私有样本'));
});

it('挂起期间的内部错误不回显原文，也不误导模型修改参数', async () => {
  const agent = interaction();
  agent.bindState(() => { throw Error('私有样本'); });
  const result = await agent.tool.execute(args, context);
  if (typeof result === 'string' || !('content' in result)) throw Error('Expected execution_failed');
  expect(JSON.parse(result.content)).toMatchObject({ ok: false, code: 'execution_failed' });
  expect(result.content).not.toContain('私有样本');
});

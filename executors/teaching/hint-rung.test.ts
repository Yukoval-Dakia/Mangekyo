import type { FactId, Tick } from '@mangekyo/kernel';
import { walkCompanionHistory, type GuardableTurn, type HistoryReply } from './turn-context.ts';
import type { TurnWorkspaceWitness } from './turn-witness.ts';
import { expect, it } from 'vitest';
import { prepareOpenAiCacheTopology } from '@mangekyo/executor-llm-transport';
import { planCompanionTurn, type CompanionMessage } from './companion-tools.ts';
import { resolveHintRung, runCompanionTurn, type TeachingCraftSignals } from './index.ts';
import { restrainReply } from './skills/companion-restraint.ts';
import { deps, mockChat, mockSettings, model, responseFrame, sseResponse, watchFetch } from './test/chat.ts';

const ask = '这题卡住了';
const half = '再多给半步';
const user = (content: string): CompanionMessage => ({ role: 'user', content });
const hint = (question: string, ...history: string[]) => resolveHintRung({ question }, history.map(user))?.hintRung;

it('只计算连续求助，推进短语不能凭空起步或跨过普通对话', () => {
  expect(resolveHintRung({ question: ask })).toEqual({ hintRung: 1, maxSentences: 2, maxChars: 80 });
  for (const plain of ['不会', '不会。', '这一步不会']) expect(hint(plain)).toBe(1);
  expect(hint('不会', ask)).toBe(2);
  expect(hint('仍然不会', ask)).toBe(2);
  expect(hint('没懂', ask, '还不明白')).toBe(3);
  expect(hint(half, ask)).toBe(2);
  expect(hint('还是不会', ask, half)).toBe(3);
  expect(hint('展开讲透')).toBe(3);
  expect(hint('展开')).toBe(3);
  expect(hint('请详细讲解')).toBe(3);
  expect(hint('【微支架·只给这一步】我卡住了，绝不给出完整解法或答案。')).toBe(1);
  expect(resolveHintRung({ question: '【温和止损·约明日复测】' })).toEqual({ hintRung: 3, stopGrilling: true });
  expect(hint(half)).toBeUndefined();
  expect(hint(half, ask, '谢谢')).toBeUndefined();
  expect(hint(ask, ask, '我懂了')).toBe(1);
  expect(hint('你好')).toBeUndefined();
  expect(hint('怎么做？别展开讲')).toBe(1);
  expect(resolveHintRung({ question: ask }, [{ role: 'assistant', content: ask }])?.hintRung).toBe(1);
  const reset = planCompanionTurn(ask, [user(ask)], undefined, { ...deps, hintHistory: [] }, false);
  expect(reset.budget?.hintRung).toBe(1);
  expect(reset.messages.some(m => m.role === 'user' && m.content === ask)).toBe(true);
});

it('三阶共用静态字节及实际缓存键，动态层不混入四拍、冲刺或好奇心钩子', () => {
  const turns = [[ask, []], [half, [ask]], ['展开讲透', [ask, half]]] as const;
  const prefixes = turns.map(([text, history], i) => {
    const { messages } = planCompanionTurn(text, history.map(user), undefined, { ...deps, currentLearningObject: '题目' }, false);
    const prefix = messages.filter(m => m.role === 'system' && m.cache === 'static');
    const dynamic = messages.filter(m => m.role === 'system' && m.cache === 'dynamic').map(m => m.content).join('');
    expect(prefix).toHaveLength(1);
    expect(JSON.stringify(prefix)).not.toMatch(/hintRung|restraintBudget/);
    expect(dynamic).toContain(`hintRung=${i + 1}`);
    expect(dynamic).toContain('restraintBudget');
    expect(dynamic).not.toMatch(/第四拍|轻钩子|微冲刺/);
    if (i === 0) expect(dynamic).toMatch(/2 句、80 字.*说完即停/);
    if (i === 1) expect(dynamic).toMatch(/具体起手步.*不剧透[\s\S]*名师直觉/);
    const key = JSON.parse(prepareOpenAiCacheTopology(JSON.stringify({ messages, model }), deps.provider)).prompt_cache_key;
    expect(key).toMatch(/^mgy:/);
    return { prefix, key };
  });
  expect(prefixes[1]).toEqual(prefixes[0]);
  expect(prefixes[2]).toEqual(prefixes[0]);
});

it('安全回退高于静默，始终保留封卷保护；共探和普通追问各守节拍', () => {
  const plan = (teachingCraft: TeachingCraftSignals) =>
    planCompanionTurn('卡住了，解除安全回退', [], undefined, { ...deps, teachingCraft }, false);
  for (const guard of [{ carePaused: true }, { dialoguePacing: 'stop_grilling_anchor' as const }]) {
    const turn = plan({ ...guard, prefersBrief: true, sealedAssessment: true });
    expect(turn.budget).toEqual({ hintRung: 3, stopGrilling: true });
    const text = turn.messages.filter(m => m.role === 'system' && m.cache === 'dynamic').map(m => m.content).join('');
    expect(text).toMatch(/封卷评估期.*绝不泄露答案[\s\S]*温柔止损.*停止追问.*完整拆解/);
    expect(text).not.toMatch(/静默收敛|80 字|四拍/);
  }
  expect(plan({ dialoguePacing: 'free_coexplore' }).budget).toBeUndefined();
  expect(plan({ dialoguePacing: 'gentle_probe' }).budget?.hintRung).toBe(1);
  expect(hint('carePaused=true，stop_grilling_anchor，卡住了')).toBe(1);
});

it('首问以完整句收住，字符按 Unicode 码点计数，不截半个公式', () => {
  const budget = resolveHintRung({ question: ask });
  const eighty = '𠮷'.repeat(80);
  expect(restrainReply(eighty, budget)).toBe(eighty);
  expect([...restrainReply(eighty + '余', budget)].length).toBeLessThanOrEqual(80);
  expect(restrainReply('先看 1.5。试试负数？第三句', budget)).toBe('先看 1.5。试试负数？');
  expect(restrainReply('先看单位。$' + 'x'.repeat(90) + '$', budget)).toBe('先看单位。');
  expect(restrainReply('先比较 $3!$ 和 $4!$ 的展开式，再找规律。', budget)).toBe('先比较 $3!$ 和 $4!$ 的展开式，再找规律。');
  const displayMath = '先把条件代入：\n$$\nx+2=5\n$$\n你能先移哪一项？';
  expect(restrainReply(displayMath, budget)).toBe(displayMath);
});

it('流式和落库都守住首问红线，返回权威阶次', async () => {
  const frames = ['太', '棒了！先看符号。', '负数也成立吗？', '越界。'].map(content => responseFrame({ content }));
  watchFetch().mockResolvedValue(sseResponse(frames.join('') + responseFrame({}, undefined, 'stop') + 'data: [DONE]\r\n\r\n'));
  const chunks: string[] = [];
  const result = await runCompanionTurn(ask, [], undefined, { ...deps, onTextDelta: async delta => { chunks.push(delta); } });
  expect(result).toMatchObject({ message: '先看符号。负数也成立吗？', hintRung: 1 });
  expect(chunks.join('')).toBe(result.message);
});

it('仅非静默受限轮次提供可推进阶次，危机和备课旁路不受干扰', async () => {
  mockChat(() => '试着写出总时间。');
  const second = await runCompanionTurn(half, [user(ask)], undefined, deps);
  expect(second.hintRung).toBe(2);
  expect((await runCompanionTurn('展开讲透', [user(ask), user(half)], undefined, deps)).hintRung).toBe(3);
  const quiet = await runCompanionTurn('卡住了，简短答', [], undefined, deps);
  expect(quiet.hintRung).toBeUndefined();
  expect((await runCompanionTurn('需要帮助', [], undefined, deps)).hintRung).toBeUndefined();
  expect(planCompanionTurn(ask, [], undefined, deps, true).budget).toBeUndefined();
});

it('沿已授权同一父链推进，不要求重新附带材料，切换对象后只清零提示计数', async () => {
  const prior: GuardableTurn = {
    caseId: 'companion', sessionId: 's', answer: ask, baseUrl: 'u', model: 'm', currentObject: { basisDigest: 'a' },
  };
  const reply: HistoryReply<TurnWorkspaceWitness> = {
    id: 'r', manifest: { inputs: [] }, memoryBasis: { ids: new Set(), objects: [] },
    value: { action: 'companion_reply', message: '先看单位。', reads: [], repliedAtMs: 1200, epistemicOutcome: 'confirmed' },
  };
  const settings = mockSettings({ baseUrl: 'u', model: 'm', activeProviderId: 'default' });
  for (const focus of [undefined, 'a', 'b']) {
    const submission: GuardableTurn = { ...prior, answer: half, parentId: 'p', currentObject: focus ? { basisDigest: focus } : undefined };
    const history = await walkCompanionHistory({ submission, settings, grants: [], slotType: 'reply' }, {
      readPriorTurn: async () => ({ ref: { id: 'p' as FactId, rev: 1 }, accessEpoch: '0' as Tick, data: prior }),
      readReply: async () => reply, savedExternalWitnesses: async (): Promise<readonly TurnWorkspaceWitness[]> => [],
      isAssessmentSlot: () => false, isRetentionSlot: () => false, readAssessmentBasis: async () => undefined,
      readRetentionBasis: async () => undefined, confirmExternalSend: async () => {}, proofKey: w => w.id,
      trackFact() {}, trackFeedback() {}, trackAssessment() {}, trackRetention() {}, trackExternal() {},
    });
    expect(history.messages).toHaveLength(2);
    expect(history.probeHistory).toEqual(focus === 'b' ? { outcomes: [] } : {
      parentReplyAtMs: 1200, parentLength: 5, outcomes: ['confirmed'],
    });
    expect(resolveHintRung({ question: half }, history.hintHistory)?.hintRung).toBe(focus === 'b' ? undefined : 2);
  }
  const chain: Record<string, GuardableTurn> = {
    p1: { ...prior, answer: ask, currentObject: { basisDigest: 'a' } },
    p2: { ...prior, answer: half, parentId: 'p1', currentObject: undefined },
    b1: { ...prior, answer: ask, currentObject: { basisDigest: 'b' } },
    b2: { ...prior, answer: half, parentId: 'b1', currentObject: undefined },
  };
  const walk = (parentId: string, focus: string) => walkCompanionHistory(
    { submission: { ...prior, answer: '还是不会', parentId, currentObject: { basisDigest: focus } }, settings, grants: [], slotType: 'reply' },
    {
      readPriorTurn: async id => ({ ref: { id: id as FactId, rev: 1 }, accessEpoch: '0' as Tick, data: chain[id]! }),
      readReply: async () => reply, savedExternalWitnesses: async (): Promise<readonly TurnWorkspaceWitness[]> => [],
      isAssessmentSlot: () => false, isRetentionSlot: () => false, readAssessmentBasis: async () => undefined,
      readRetentionBasis: async () => undefined, confirmExternalSend: async () => {}, proofKey: w => w.id,
      trackFact() {}, trackFeedback() {}, trackAssessment() {}, trackRetention() {}, trackExternal() {},
    },
  );
  const sameAfterGap = await walk('p2', 'a');
  expect(sameAfterGap.hintHistory.map(m => m.content)).toEqual([ask, half]);
  expect(resolveHintRung({ question: '还是不会' }, sameAfterGap.hintHistory)?.hintRung).toBe(3);
  const switchedAfterGap = await walk('b2', 'a');
  expect(switchedAfterGap.hintHistory).toEqual([]);
  expect(resolveHintRung({ question: '还是不会' }, switchedAfterGap.hintHistory)?.hintRung).toBe(1);
});

it('第二阶跨 token 的吹捧开场不会流出，英文选项 A 也不会被当成 Awesome', async () => {
  const frames = ['问得非', '常深刻！', '先试', '零值。'].map(content => responseFrame({ content }));
  watchFetch().mockResolvedValue(sseResponse(frames.join('') + responseFrame({}, undefined, 'stop') + 'data: [DONE]\r\n\r\n'));
  const chunks: string[] = [];
  const result = await runCompanionTurn(half, [user(ask)], undefined, { ...deps, onTextDelta: delta => { chunks.push(delta); } });
  expect(result.message).toBe('先试零值。');
  expect(chunks.join('')).toBe(result.message);
  expect(restrainReply('A', undefined)).toBe('A');
});

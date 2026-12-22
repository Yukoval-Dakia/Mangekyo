import { expect, it, vi } from 'vitest';
import type { FactId, Tick } from '@mangekyo/kernel';
import type { ContextCompactor } from '@mangekyo/executor-agent-platform';
import { carePauseSignal } from './crisis-support.ts';
import { createTurnWitnessLedger, exposeRecalledItems, type TurnWorkspaceWitness } from './turn-witness.ts';
import { checkQuotations, recalledEvidence } from './recall-evidence.ts';
import { lessonFocus, lessonQuotations, quoteLessonReply } from './skills/lesson-reading.ts';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { invalidateSessionCompaction, scheduleBackgroundSessionCompaction } from './session-compaction-cache.ts';
import {
  sessionCompactionAuthFingerprint, walkCompanionHistory,
  type GuardableTurn, type HistoryReply, type SessionCompactionCheckpoint,
} from './turn-context.ts';
import { deps, mockChat, mockSettings, stubCompanionPorts } from './test/chat.ts';

it('MAN-674 only sent primary memory text is eligible for citation', () => {
  const item = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 1, epoch: '0', type: 'companion.memoryAssertion' };
  const other = { ...item, id: '01ARZ3NDEKTSV4RRFFQ69G5FAW' };
  const evidence = recalledEvidence('turn');
  exposeRecalledItems({
    memory: [
      { ...item, assertion: { text: 'primary' }, sources: [other] },
      { ...other, rev: 2, text: 'other' },
    ],
  }, [item, other], evidence.deliver);
  expect(evidence.settle(`“primary”[[cite:${item.id}]]`, [])).toEqual([
    { ...item, quotation: { text: 'primary', start: 1, end: 8 } },
  ]);
  expect(evidence.settle(`“other”[[cite:${item.id}]]`, [])).toEqual([item]);
});

it('MAN-569 lesson copy tokens stay field/turn bound and experiments reopen same view', async () => {
  const source = { teachBack: '1.2e-6 米。', diagram: 'initial_definition', excerpt: 'script' }, result = lessonQuotations(source, 'first'), quotes = result.quotes, token = [...quotes.keys()][0]!;
  expect([quoteLessonReply(token.slice(0, -1), quotes), quoteLessonReply(token, quotes), quoteLessonReply(token, lessonQuotations(source, 'next').quotes)]).toEqual(['', source.teachBack, '']);
  const data = { diagram: 'initial_definition', excerpt: 'axis', blockId: 'v', handoutRev: 4 }, trial = { vary: 'hours', at: [1, 3] }, measurements = { vary: 'hours', rows: [{ value: 1 }] }, args = { ref: 'v', rev: 4, ...trial };
  const read = async (load: Parameters<typeof lessonFocus>[0]) => JSON.parse((await (await lessonFocus(load)).read!.execute(args)).content);
  expect([await read(async () => ({ ...data, measurements })), await read(async next => next ? { ...data, measurements, handoutRev: 5 } : { ...data, measurements })]).toEqual([{ hypothetical: true, measurements }, { available: false }]);
});

it('MAN-568 a linked method name may be quoted but earns no step credit even if the step contains it', () => {
  const w = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 2, epoch: '3', type: 'learner.playbook' };
  const evidence = recalledEvidence('turn'), message = '「Pair terms」[[cite:' + w.id + ']]';
  const source = new Map([[w.id, ['Match each pair once.']]]);
  expect(checkQuotations(message, source, new Map([[w.id, 'Pair terms']])).inaccurate.size).toBe(0);
  expect(checkQuotations(message, source, new Map([['other', 'Pair terms']])).inaccurate.has(w.id)).toBe(true);
  evidence.deliver(w, ['Pair terms by sign.'], 'Pair terms');
  expect(evidence.settle(message, [w])[0]?.quotation).toBeUndefined();
  expect(evidence.settle(message.replace('terms', 'terms by sign.'), [w])[0]?.quotation?.text).toBe('Pair terms by sign.');
});

it('MAN-203 only a complete admitted packet in this request counts after checkpoint and compaction', () => {
  const root = { id: 'target', rev: 2, epoch: '3', type: 'activity.workspaceEntry' };
  const sibling = { ...root, id: 'other' };
  const bundle = { intent: 'tutoring', data: { keypoints: [{ keypoints: [
    { lane: 'soft', factRef: root, text: 'primary' }, { lane: 'hard', factRef: sibling, text: 'secondary' },
  ] }] } };
  const open = () => createTurnWitnessLedger({
    slotType: 'turn', toInput: () => { throw Error('unexpected input'); }, proofKey: w => w.id, canonicalKey: JSON.stringify,
  });
  const first = open();
  first.trackMemory({ context: JSON.stringify(bundle), receipt: { digest: 'page', basis: [], sent: [root, sibling] } });
  const resumed = open();
  resumed.restoreMemoryReads(JSON.parse(JSON.stringify(first.memoryReads())));
  resumed.trackContext({ digest: 'first', refs: [], fragments: [], recalledIds: [] });
  const content = JSON.stringify({ ok: true, data: bundle });
  const tool = { role: 'tool' as const, tool_call_id: 'context', content };
  const request = {
    purpose: 'teaching', providerId: 'local', protocol: 'openai', workspaceRevision: '1',
    step: { index: 2, provider: 'local', model: 'test', requestDigest: 'second' },
  };
  const expose = vi.fn();
  expect(resumed.prepareMemorySend([tool, tool])).toEqual({
    excerpts: new Map([[root.id, ['primary']]]), uses: new Map(), titles: new Map(),
  });
  expect(resumed.buildMemorySend(request)?.fragments).toEqual([root, sibling]);
  resumed.exposeDeliveredRead(content, expose);
  expect(expose.mock.calls).toEqual([[root, ['primary']]]);
  for (const window of [[], [{ ...tool, content: content.slice(0, -3) }], [{ ...tool, is_error: true }],
    [{ ...tool, content: content.replace('target', 'substitute') }]]) {
    expect(resumed.prepareMemorySend(window)).toBeUndefined();
    expect(resumed.buildMemorySend(request)?.fragments).toEqual([]);
    resumed.exposeDeliveredRead(content, expose);
  }
  expect(expose).toHaveBeenCalledTimes(1);
});

const compactGrant = { id: 'mcp1', url: 'https://mcp.test', allowedTools: ['read'] };
const ulid = (n: string) => `01ARZ3NDEKTSV4RRFFQ69G5FA${n}`;
const mkLedger = () => createTurnWitnessLedger({
  slotType: 'reply', toInput: () => { throw Error('x'); }, proofKey: w => w.id, canonicalKey: JSON.stringify,
});
type TestTurn = Omit<GuardableTurn, 'currentObject'>;
const makeHistoryFixture = (
  sid: string, settings: ReturnType<typeof mockSettings>, pad: number,
  extraT1: Partial<TestTurn> = {}, t1Val: Partial<HistoryReply<TurnWorkspaceWitness>['value']> = {},
  t4Ckpt?: SessionCompactionCheckpoint,
) => {
  const body = (tag: string) => `${tag} ${'z'.repeat(pad)}`;
  const turn = (answer: string, parentId?: string, extra: Partial<TestTurn> = {}): TestTurn => ({
    caseId: 'companion', sessionId: sid, answer, parentId, baseUrl: settings.baseUrl, model: settings.model,
    workspaceRevision: 'rev-2', mcpGrants: [compactGrant], mcpRevision: 'mr-2', ...extra,
  });
  const mkReply = (id: string, message: string, extra: Partial<HistoryReply<TurnWorkspaceWitness>['value']> = {}) => ({
    id, manifest: { inputs: [] }, memoryBasis: { ids: new Set<string>(), objects: [] },
    value: { action: 'companion_reply', message, learningMemoryDigest: 'd-2', reads: [], ...extra },
  });
  const turns: Record<string, TestTurn> = {
    t1: turn(body('secret-t1'), undefined, extraT1), t2: turn(body('turn-t2'), 't1'),
    t3: turn(body('turn-t3'), 't2'), t4: turn(body('turn-t4'), 't3'), t5: turn('now', 't4'),
  };
  const replies: Record<string, HistoryReply<TurnWorkspaceWitness>> = {
    t1: mkReply(ulid('1'), body('ans-t1'), t1Val), t2: mkReply(ulid('2'), body('ans-t2')),
    t3: mkReply(ulid('3'), body('ans-t3')),
    t4: mkReply(ulid('4'), body('ans-t4'), t4Ckpt ? { contextCompaction: t4Ckpt } : {}),
  };
  const tracked: string[] = [], noop = vi.fn();
  const reader = {
    readPriorTurn: async (id: string) =>
      ({ ref: { id: id as FactId, rev: 1 }, accessEpoch: '0' as Tick, data: turns[id]! }),
    readReply: async (id: string) => replies[id], savedExternalWitnesses: async () => [],
    isAssessmentSlot: () => false, isRetentionSlot: () => false, confirmExternalSend: async () => undefined,
    readAssessmentBasis: async () => undefined, readRetentionBasis: async () => undefined,
    proofKey: (w: TurnWorkspaceWitness) => w.id, trackFact: (id: string) => tracked.push(id),
    trackAssessment: noop, trackRetention: noop, trackExternal: noop, trackFeedback: noop,
  };
  return { body, turn, mkReply, turns, replies, tracked, reader };
};

it('reuses verified session compaction on overflow and discards checkpoints across privacy cuts', async () => {
  const settings = mockSettings({
    baseUrl: 'u', model: 'm', activeProviderId: 'default',
    capabilities: { contextWindow: 4_096, maxOutputTokens: 1_024, autoCompactTokenLimit: 900 },
  });
  const runWalk = async (pad: number, ckpt?: SessionCompactionCheckpoint,
    cut?: 'workspace' | 'mcp' | 'digest' | 'care' | 'memory') => {
    const extraT1 = cut === 'workspace' ? { workspaceRevision: 'rev-1' } : cut === 'mcp' ? { mcpRevision: 'mr-1' } : {};
    const t1Val: Partial<HistoryReply<TurnWorkspaceWitness>['value']> = cut === 'digest'
      ? { learningMemoryDigest: 'd-1' }
      : cut === 'care' ? { carePause: carePauseSignal } : cut === 'memory' ? { memoryManagement: true } : {};
    const f = makeHistoryFixture('s', settings, pad, extraT1, t1Val, ckpt);
    const res = await walkCompanionHistory(
      { submission: f.turns.t5!, settings, grants: [compactGrant], learningMemoryDigest: 'd-2', slotType: 'reply' },
      f.reader,
    );
    res.retain.forEach(fn => fn());
    return { res, tracked: f.tracked };
  };
  const ckptT2: SessionCompactionCheckpoint = { summary: 'SUM-T2', compactedThroughTurnId: 't2', strategy: 'llm' };
  const ckptT1: SessionCompactionCheckpoint = { summary: 'SUM-T1', compactedThroughTurnId: 't1', strategy: 'llm' };
  const [under, reused, delta] = await Promise.all([runWalk(10), runWalk(320, ckptT2), runWalk(320, ckptT1)]);
  expect([under.res.messages.length, under.res.overflowMessages.length, under.res.reusedCompaction,
    reused.res.reusedCompaction, reused.res.overflowMessages, reused.res.messages.length, reused.tracked]).toEqual([
    8, 0, undefined, ckptT2, [], 4, ['t4', 't3', 't2', 't1'],
  ]);
  expect([delta.res.reusedCompaction, delta.res.priorCompaction, delta.res.overflowThroughTurnId,
    delta.res.overflowMessages.map(m => m.content.slice(0, 7))]).toEqual([
    undefined, ckptT1, 't2', ['turn-t2', 'ans-t2 '],
  ]);
  for (const cut of ['workspace', 'mcp', 'digest', 'care', 'memory'] as const) {
    const b = await runWalk(320, ckptT2, cut);
    expect([b.res.reusedCompaction, b.res.priorCompaction, b.tracked.includes('t1'),
      JSON.stringify(b.res.overflowMessages).includes('secret-t1')]).toEqual([undefined, undefined, false, false]);
  }
});

it('prewarms cross-turn session compaction in background, hits at 0ms, and fails closed on auth/care/dispatch', async () => {
  const settings = mockSettings({
    activeProviderId: 'default',
    capabilities: { contextWindow: 32_000, maxOutputTokens: 2_048, autoCompactTokenLimit: 900 },
  });
  const sid = 'bg-prewarm-hit';
  invalidateSessionCompaction(sid);
  const f = makeHistoryFixture(sid, settings, 320);
  delete f.replies.t4;
  let releaseBg!: (v: string) => void;
  const bgSpy = vi.fn(() => new Promise<string>(resolve => { releaseBg = resolve; }));
  mockChat(() => f.body('a4'));
  const ports = stubCompanionPorts();
  const openWorkspace = () => ({ ...ports.openWorkspace(), publishedFormalArtifact: () => false });
  const fb4 = await executeCompanionTurn({
    slotKey: 't4', slotType: 'reply', submission: f.turns.t4!, learningV1: false, settings, grants: [compactGrant],
    mcpServers: [], onProgress: async () => {}, runEffect: deps.runEffect, ledger: mkLedger(),
    backgroundCompactor: bgSpy,
  }, {
    ...ports, openWorkspace, withHistoryRead: fn => fn(f.reader),
    loadLearningMemory: async () => ({
      context: 'mem', bundle: { data: {}, omitted: [] }, receipt: { digest: 'd-2', basis: [], sent: [] },
    }),
  });
  expect([bgSpy.mock.calls.length, fb4.message?.startsWith('a4')]).toEqual([1, true]);
  const ckpt4 = fb4.contextCompaction ? { contextCompaction: fb4.contextCompaction } : {};
  f.replies.t4 = f.mkReply(ulid('4'), fb4.message!, ckpt4);
  releaseBg('BG-SUMMARY-T2');
  await Promise.resolve();
  const hit5 = await walkCompanionHistory(
    { submission: f.turns.t5!, settings, grants: [compactGrant], learningMemoryDigest: 'd-2', slotType: 'reply' },
    f.reader,
  );
  expect([hit5.prewarmedHit, hit5.overflowMessages.length, hit5.reusedCompaction]).toEqual([
    true, 0, { summary: '[Committed context summary]\nBG-SUMMARY-T2', compactedThroughTurnId: 't2', strategy: 'llm' },
  ]);

  const failSid = 'bg-prewarm-failclosed';
  const f2 = makeHistoryFixture(failSid, settings, 320);
  const fp = sessionCompactionAuthFingerprint({
    submission: f2.turns.t4!, settings, grants: [compactGrant], learningMemoryDigest: 'd-2', memoryId: 'm1', preference: 'p1',
  });
  const seed = (spy: ContextCompactor) => scheduleBackgroundSessionCompaction({
    sessionId: failSid, anchorTurnId: 't4', authFingerprint: fp, compactedThroughTurnId: 't2',
    messages: [{ role: 'user', content: f2.turns.t1!.answer! }, { role: 'assistant', content: f2.replies.t1!.value.message },
      { role: 'user', content: f2.turns.t2!.answer! }, { role: 'assistant', content: f2.replies.t2!.value.message }],
    maxSummaryTokens: 256, compactor: spy,
  });
  const dedupSpy = vi.fn(async () => 'CACHED');
  seed(dedupSpy); seed(dedupSpy);
  expect(dedupSpy).toHaveBeenCalledTimes(1);
  const walkF2 = (extra: Partial<GuardableTurn>) => walkCompanionHistory(
    { submission: { ...f2.turns.t5!, ...extra }, settings, grants: [compactGrant], learningMemoryDigest: 'd-2',
      memoryId: 'm1', preference: 'p1', slotType: 'reply' },
    f2.reader,
  );
  const missAuth = await walkF2({ workspaceRevision: 'rev-3' });
  const missRevert = await walkF2({ workspaceRevision: 'rev-2' });
  seed(vi.fn(async () => 'CARE-CACHED'));
  await executeCompanionTurn({
    slotKey: 't5', slotType: 'reply', submission: f2.turn('需要帮助', 't4'), learningV1: false, settings,
    grants: [compactGrant], mcpServers: [], onProgress: async () => {}, runEffect: deps.runEffect, ledger: mkLedger(),
  }, ports);
  const missCare = await walkF2({ workspaceRevision: 'rev-2' });
  expect([missAuth.prewarmedHit, missRevert.prewarmedHit, missCare.prewarmedHit])
    .toEqual([undefined, undefined, undefined]);

  const bgTransport = vi.fn(async () => ({ model: settings.model, content: 'SHOULD-NOT-RUN' }));
  invalidateSessionCompaction(sid);
  await executeCompanionTurn({
    slotKey: 't4', slotType: 'reply', submission: f.turns.t4!, learningV1: false, settings, grants: [compactGrant],
    mcpServers: [], onProgress: async () => {}, runEffect: deps.runEffect, ledger: mkLedger(),
    requireDispatch: true, backgroundTransport: bgTransport,
  }, { ...ports, openWorkspace, withHistoryRead: fn => fn(f.reader) });
  await Promise.resolve();
  expect(bgTransport).not.toHaveBeenCalled();
});

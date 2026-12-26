import { expect, it, vi } from 'vitest';
import type { ContextCompactor } from '@mangekyo/executor-agent-platform';
import { carePauseSignal } from './crisis-support.ts';
import { exposeRecalledItems } from './turn-witness.ts';
import { checkQuotations, recalledEvidence } from './recall-evidence.ts';
import { lessonFocus, lessonQuotations, quoteLessonReply } from './skills/lesson-reading.ts';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { createSessionCompactionPrewarmer } from './session-compaction-cache.ts';
import { teachingEffectStep } from './effect-step.ts';
import {
  prepareTeachingTurn, sessionCompactionAuthFingerprint, walkCompanionHistory,
  type SessionCompactionCheckpoint,
} from './turn-context.ts';
import { ChangedEvidence, WorkspaceAccessClosed } from './turn-errors.ts';
import { submissionAttribution } from './submission-attribution.ts';
import {
  conversation, deps, mockChat, mockSettings, stubCompanionPorts, turnLedger, type ReplyValue, type TestTurn,
} from './test/chat.ts';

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
  const source = { teachBack: '1.2e-6 米。', diagram: 'initial_definition', excerpt: 'script' };
  const { quotes } = lessonQuotations(source, 'first');
  const token = [...quotes.keys()][0]!;
  expect(quoteLessonReply(token.slice(0, -1), quotes)).toBe('');
  expect(quoteLessonReply(token, quotes)).toBe(source.teachBack);
  expect(quoteLessonReply(token, lessonQuotations(source, 'next').quotes)).toBe('');
  const measurements = { vary: 'hours', rows: [{ value: 1 }] };
  const data = { diagram: source.diagram, excerpt: 'axis', blockId: 'v', handoutRev: 4, measurements };
  const read = async (rev: number) => {
    const focus = await lessonFocus(async next => next ? { ...data, handoutRev: rev } : data);
    return JSON.parse((await focus.read!.execute({ ref: 'v', rev: 4, vary: 'hours', at: [1, 3] })).content);
  };
  expect(await read(4)).toEqual({ hypothetical: true, measurements });
  expect(await read(5)).toEqual({ available: false });
});

it('MAN-516 attributes only visible raw submissions with a matching revision', () => {
  const id = ulid('V'), answer = '我把加速度写成了速度，最终得到每秒六米';
  const item = { id, rev: 3, kind: 'attempt', scope: 'submission_only', lens: 'raw', ok: true, answer };
  const content = JSON.stringify({ ok: true, data: { items: [item] } });
  const tool = { role: 'tool' as const, name: 'open_learning', tool_call_id: 'a', content };
  const check = (rev: number, ids = [id]) => submissionAttribution([tool], new Set(ids), [{ id, rev }], []);
  expect(check(3)?.(answer)).toEqual([id]);
  expect(check(3)?.(answer + '[[cite:' + id + ']]')).toEqual([]);
  expect(check(2)).toBeUndefined();
  expect(check(3, [])).toBeUndefined();
});

it('MAN-568 a linked method name may be quoted but earns no step credit even if the step contains it', () => {
  const w = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 2, epoch: '3', type: 'learner.playbook' };
  const evidence = recalledEvidence('turn'), message = '「Pair terms」[[cite:' + w.id + ']]';
  const source = new Map([[w.id, ['Match each pair once.']]]);
  expect(checkQuotations(message, source, new Map([[w.id, 'Pair terms']])).inaccurate.size).toBe(0);
  expect(checkQuotations(message, source, new Map([['other', 'Pair terms']])).inaccurate.has(w.id)).toBe(true);
  evidence.deliver(w, ['Pair terms by sign.'], 'Pair terms');
  expect(evidence.settle(message, [w])[0]?.quotation).toBeUndefined();
  const full = message.replace('terms', 'terms by sign.');
  expect(evidence.settle(full, [w])[0]?.quotation?.text).toBe('Pair terms by sign.');
});

it('MAN-203 only a complete admitted packet in this request counts after checkpoint and compaction', () => {
  const root = { id: 'target', rev: 2, epoch: '3', type: 'activity.workspaceEntry' };
  const sibling = { ...root, id: 'other' };
  const bundle = { intent: 'tutoring', data: { keypoints: [{ keypoints: [
    { lane: 'soft', factRef: root, text: 'primary' }, { lane: 'hard', factRef: sibling, text: 'secondary' },
  ] }] } };
  const first = turnLedger('turn');
  first.trackMemory({ context: JSON.stringify(bundle), receipt: { digest: 'page', basis: [], sent: [root, sibling] } });
  const resumed = turnLedger('turn');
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
const makeHistoryFixture = (
  sid: string, settings: ReturnType<typeof mockSettings>, pad = 320,
  extraT1: Partial<TestTurn> = {}, t1Val: ReplyValue = {}, t4Ckpt?: SessionCompactionCheckpoint,
) => {
  const body = (tag: string) => `${tag} ${'z'.repeat(pad)}`;
  const history = conversation(sid, settings);
  const shared = { workspaceRevision: 'rev-2', mcpGrants: [compactGrant], mcpRevision: 'mr-2' };
  const learningMemoryDigest = 'd-2';
  for (const id of ['t1', 't2', 't3', 't4']) {
    const tag = id === 't1' ? 'secret-t1' : 'turn-' + id;
    history.ask(id, body(tag), id === 't1' ? { ...shared, ...extraT1 } : shared);
    history.reply(id, ulid(id[1]!), body('ans-' + id), {
      learningMemoryDigest, ...(id === 't1' && t1Val), ...(id === 't4' && t4Ckpt && { contextCompaction: t4Ckpt }),
    });
  }
  const submission = history.ask('t5', 'now', shared);
  return { ...history, body, context: { submission, settings, grants: [compactGrant], learningMemoryDigest } };
};

it('reuses verified session compaction on overflow and discards checkpoints across privacy cuts', async () => {
  const settings = mockSettings({
    baseUrl: 'u', model: 'm', activeProviderId: 'default',
    capabilities: { contextWindow: 4_096, maxOutputTokens: 1_024, autoCompactTokenLimit: 900 },
  });
  const runWalk = async (pad: number, checkpoint?: SessionCompactionCheckpoint,
    turn: Partial<TestTurn> = {}, reply: ReplyValue = {}) => {
    const f = makeHistoryFixture('s', settings, pad, turn, reply, checkpoint);
    const res = await walkCompanionHistory({ ...f.context, slotType: 'reply' }, f.reader);
    res.retain.forEach(fn => fn());
    return { res, tracked: f.reader.trackFact.mock.calls.map(([id]) => id) };
  };
  const ckptT2: SessionCompactionCheckpoint = {
    summary: 'SUM-T2', compactedThroughTurnId: 't2', strategy: 'llm',
    authFingerprint: sessionCompactionAuthFingerprint(makeHistoryFixture('s', settings).context),
  };
  const ckptT1 = { ...ckptT2, summary: 'SUM-T1', compactedThroughTurnId: 't1' };
  const [under, reused, delta] = await Promise.all([runWalk(10), runWalk(320, ckptT2), runWalk(320, ckptT1)]);
  expect([under.res.messages.length, under.res.overflowMessages.length, under.res.reusedCompaction,
    reused.res.reusedCompaction, reused.res.overflowMessages, reused.res.messages.length, reused.tracked]).toEqual([
    8, 0, undefined, ckptT2, [], 4, ['t4', 't3', 't2', 't1'],
  ]);
  expect([delta.res.reusedCompaction, delta.res.priorCompaction, delta.res.overflowThroughTurnId,
    delta.res.overflowMessages.map(m => m.content.slice(0, 7))]).toEqual([
    undefined, ckptT1, 't2', ['turn-t2', 'ans-t2 '],
  ]);
  for (const [cut, turn, reply] of [
    ['workspace', { workspaceRevision: 'rev-1' }, {}],
    ['mcp', { mcpRevision: 'mr-1' }, {}],
    ['digest', {}, { learningMemoryDigest: 'd-1' }],
    ['care', {}, { carePause: carePauseSignal }],
    ['memory', {}, { memoryManagement: true }],
    ['deleted memo', {}, { reads: [{ id: 'm1', title: '本人保存的同伴备忘', text: '旧备忘' }] }],
  ] satisfies [string, Partial<TestTurn>, ReplyValue][]) {
    const { res, tracked } = await runWalk(320, ckptT2, turn, reply);
    expect(res.reusedCompaction, cut).toBeUndefined();
    expect(res.priorCompaction, cut).toBeUndefined();
    expect(tracked, cut).not.toContain('t1');
    expect(JSON.stringify([...res.messages, ...res.overflowMessages]), cut).not.toContain('secret-t1');
    if (cut === 'deleted memo') expect(res.cutOccurred).toBe(true);
  }
  const { authFingerprint: _omit, ...legacy } = ckptT2;
  for (const stale of [legacy, { ...ckptT2, authFingerprint: 'wrong-fp' }]) {
    const { res } = await runWalk(320, stale as SessionCompactionCheckpoint);
    expect(res.reusedCompaction).toBeUndefined();
  }
});

it('prewarms cross-turn compaction with explicit coordinator, dispatch guard, and race-free invalidation', async () => {
  const settings = mockSettings({
    activeProviderId: 'default',
    capabilities: { contextWindow: 32_000, maxOutputTokens: 2_048, autoCompactTokenLimit: 900 },
  });
  const prewarmer = createSessionCompactionPrewarmer();
  const f = makeHistoryFixture('bg-prewarm-hit', settings);
  delete f.replies.t4;
  const background = Promise.withResolvers<string>();
  const bgSpy = vi.fn(() => background.promise);
  const fetchSpy = mockChat(() => f.body('a4'));
  const memPort = async () => ({
    context: 'mem', bundle: { data: {}, omitted: [] }, receipt: { digest: 'd-2', basis: [], sent: [] },
  });
  const basePorts = {
    ...stubCompanionPorts(false), loadLearningMemory: memPort,
    withHistoryRead: <T>(fn: (r: typeof f.reader) => Promise<T>) => fn(f.reader),
  };
  const baseTurn = {
    slotKey: 't4', slotType: 'reply', submission: f.turns.t4!, learningV1: false, settings, grants: [compactGrant],
    mcpServers: [], onProgress: async () => {}, runEffect: deps.runEffect, learnerScope: 'learner-a',
  };
  const fb4 = await executeCompanionTurn(
    { ...baseTurn, ledger: turnLedger(), prewarmCoordinator: prewarmer, backgroundCompactor: bgSpy }, basePorts,
  );
  expect([bgSpy.mock.calls.length, fb4.message?.startsWith('a4')]).toEqual([1, true]);
  const ck4 = fb4.contextCompaction ? { contextCompaction: fb4.contextCompaction } : {};
  f.reply('t4', ulid('4'), fb4.message!, { learningMemoryDigest: 'd-2', ...ck4 });
  background.resolve('BG-SUMMARY-T2');
  await Promise.resolve();
  const fpA = sessionCompactionAuthFingerprint({ ...f.context, learnerScope: 'learner-a' });
  const walk5 = (learnerScope: string) =>
    walkCompanionHistory({ ...f.context, learnerScope, slotType: 'reply', prewarmer }, f.reader);
  const [missOther, hit5] = [await walk5('learner-b'), await walk5('learner-a')];
  const exp5 = {
    summary: '[Committed context summary]\nBG-SUMMARY-T2',
    compactedThroughTurnId: 't2', strategy: 'llm', authFingerprint: fpA,
  };
  expect([missOther.prewarmedHit, hit5.prewarmedHit, hit5.overflowMessages.length, hit5.reusedCompaction])
    .toEqual([undefined, true, 0, exp5]);

  const failSid = 'bg-prewarm-failclosed';
  const f2 = makeHistoryFixture(failSid, settings);
  const scope = { ...f2.context, learnerScope: 'learner-a', memoryId: 'm1', preference: 'p1' };
  const key = {
    learnerScope: scope.learnerScope, sessionId: failSid, anchorTurnId: 't4', compactedThroughTurnId: 't2',
    authFingerprint: sessionCompactionAuthFingerprint({ ...scope, submission: f2.turns.t4! }),
  };
  const messages = ['t1', 't2'].flatMap(id => [
    { role: 'user' as const, content: f2.turns[id]!.answer! },
    { role: 'assistant' as const, content: f2.replies[id]!.value.message },
  ]);
  const seed = (compactor: ContextCompactor) =>
    prewarmer.schedule({ ...key, messages, maxSummaryTokens: 256, compactor });
  const race = Promise.withResolvers<string>();
  const raceSpy = vi.fn<ContextCompactor>(() => race.promise);
  seed(raceSpy);
  seed(raceSpy);
  expect(raceSpy).toHaveBeenCalledOnce();
  const pendingTake = prewarmer.take({ ...key, overflowMessages: messages });
  prewarmer.invalidate(failSid, 'learner-a');
  race.resolve('LEAK');
  expect(await pendingTake).toBeNull();
  expect(raceSpy.mock.calls[0]![3]?.aborted).toBe(true);

  seed(async () => 'THROW');
  await expect(walkCompanionHistory({ ...scope, slotType: 'reply', prewarmer }, {
    ...f2.reader, readPriorTurn: async () => { throw new ChangedEvidence(); },
  })).rejects.toThrow(ChangedEvidence);
  expect(prewarmer.size()).toBe(0);

  seed(async () => 'WS-CLOSED');
  await expect(prepareTeachingTurn({
    submission: f2.turns.t5!, deriver: 'm', methodName: 'm', learningToolsMethod: 'l',
    prewarmer, learnerScope: 'learner-a',
  }, {
    loadPriorTurn: async () => ({ data: f2.turns.t1!, teaching: true }),
    requiresAccountConfirmation: () => false, resolveTask: () => 't', checkAttachmentCurrent: async () => true,
    loadSettings: async () => settings, workspaceRouteRevision: async () => undefined,
  })).rejects.toThrow(WorkspaceAccessClosed);
  expect(prewarmer.size()).toBe(0);

  let modelEffects = 0;
  fetchSpy.mockClear();
  await executeCompanionTurn({
    ...baseTurn, ledger: turnLedger(), prewarmCoordinator: prewarmer,
    runEffect: (step, invoke) => (
      !step.provider.startsWith('turn:') && !step.provider.startsWith('tool:') && (modelEffects += 1),
      deps.runEffect(step, invoke)
    ),
  }, basePorts);
  await Promise.resolve();
  expect(modelEffects).toBeGreaterThan(0);
  expect([fetchSpy.mock.calls.length, prewarmer.size()]).toEqual([modelEffects, 0]);

  const bgTransport = vi.fn(async () => ({ model: settings.model, content: 'NO' }));
  await executeCompanionTurn({
    ...baseTurn, ledger: turnLedger(), prewarmCoordinator: prewarmer,
    requireDispatch: true, backgroundTransport: bgTransport,
  }, basePorts);
  await Promise.resolve();
  expect(bgTransport).not.toHaveBeenCalled();

  let stepDispatches = 0;
  mockChat((_b, round) => (round === 0 ? 'LLM-STEP-COMPACTED' : 'final-answer'));
  const effectRun: typeof deps.runEffect = (step, invoke) => {
    const rec = teachingEffectStep(step, invoke, {});
    return rec.invoke(`req-${step.index}`, fn => (stepDispatches += 1, fn())).then(r => rec.reply(r));
  };
  const fb5 = await executeCompanionTurn({
    ...baseTurn, slotKey: 't5', submission: f.turns.t5!, ledger: turnLedger(),
    runEffect: effectRun, requireDispatch: true,
  }, basePorts);
  const c5 = fb5.contextCompaction;
  expect([stepDispatches, c5?.strategy, c5?.summary.includes('LLM-STEP-COMPACTED')]).toEqual([2, 'llm', true]);
});

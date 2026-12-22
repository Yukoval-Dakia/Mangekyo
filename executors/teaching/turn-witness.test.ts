import { expect, it, vi } from 'vitest';
import type { FactId, Tick } from '@mangekyo/kernel';
import { carePauseSignal } from './crisis-support.ts';
import { createTurnWitnessLedger, exposeRecalledItems, type TurnWorkspaceWitness } from './turn-witness.ts';
import { checkQuotations, recalledEvidence } from './recall-evidence.ts';
import { lessonFocus, lessonQuotations, quoteLessonReply } from './skills/lesson-reading.ts';
import { walkCompanionHistory, type GuardableTurn, type HistoryReply, type SessionCompactionCheckpoint } from './turn-context.ts';
import { mockSettings } from './test/chat.ts';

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

it('reuses verified session compaction on overflow and discards checkpoints across privacy cuts', async () => {
  const settings = mockSettings({
    baseUrl: 'u', model: 'm', activeProviderId: 'default',
    capabilities: { contextWindow: 4_096, maxOutputTokens: 1_024, autoCompactTokenLimit: 900 },
  });
  const grant = { id: 'mcp1', url: 'https://mcp.test', allowedTools: ['read'] };
  const runWalk = async (pad: number, ckpt?: SessionCompactionCheckpoint,
    cut?: 'workspace' | 'mcp' | 'digest' | 'care' | 'memory') => {
    const body = (tag: string) => `${tag} ${'z'.repeat(pad)}`;
    const turn = (answer: string, parentId?: string, extra: Partial<GuardableTurn> = {}): GuardableTurn => ({
      caseId: 'companion', sessionId: 's', answer, parentId, baseUrl: 'u', model: 'm',
      workspaceRevision: 'rev-2', mcpGrants: [grant], mcpRevision: 'mr-2', ...extra,
    });
    const turns: Record<string, GuardableTurn> = {
      t1: turn(body('secret-t1'), undefined,
        cut === 'workspace' ? { workspaceRevision: 'rev-1' } : cut === 'mcp' ? { mcpRevision: 'mr-1' } : {}),
      t2: turn(body('turn-t2'), 't1'), t3: turn(body('turn-t3'), 't2'),
      t4: turn(body('turn-t4'), 't3'), t5: turn('now', 't4'),
    };
    const mk = (id: string, msg: string, extra: Partial<HistoryReply<TurnWorkspaceWitness>['value']> = {}) => ({
      id, manifest: { inputs: [] }, memoryBasis: { ids: new Set<string>(), objects: [] },
      value: { action: 'companion_reply', message: msg, learningMemoryDigest: 'd-2', reads: [], ...extra },
    });
    const t1Val: Partial<HistoryReply<TurnWorkspaceWitness>['value']> = cut === 'digest'
      ? { learningMemoryDigest: 'd-1' }
      : cut === 'care' ? { carePause: carePauseSignal } : cut === 'memory' ? { memoryManagement: true } : {};
    const replies: Record<string, HistoryReply<TurnWorkspaceWitness>> = {
      t1: mk('r1', body('ans-t1'), t1Val), t2: mk('r2', body('ans-t2')), t3: mk('r3', body('ans-t3')),
      t4: mk('r4', body('ans-t4'), ckpt ? { contextCompaction: ckpt } : {}),
    };
    const tracked: string[] = [], noop = vi.fn();
    const res = await walkCompanionHistory(
      { submission: turns.t5!, settings, grants: [grant], learningMemoryDigest: 'd-2', slotType: 'reply' },
      {
        readPriorTurn: async id => ({ ref: { id: id as FactId, rev: 1 }, accessEpoch: '0' as Tick, data: turns[id]! }),
        readReply: async id => replies[id], savedExternalWitnesses: async () => [],
        isAssessmentSlot: () => false, isRetentionSlot: () => false, confirmExternalSend: async () => undefined,
        readAssessmentBasis: async () => undefined, readRetentionBasis: async () => undefined,
        proofKey: w => w.id, trackFact: id => tracked.push(id),
        trackAssessment: noop, trackRetention: noop, trackExternal: noop, trackFeedback: noop,
      },
    );
    res.retain.forEach(fn => fn());
    return { res, tracked };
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

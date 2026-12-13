import { expect, it, vi } from 'vitest';
import { defineModule, factId, stableId, type FactSnapshot, type Json, type Revision, type Tick } from '@mangekyo/kernel';
import type { Db, DurableJobManager, LoadedModule, ReadTransaction } from '@mangekyo/kernel/host-api';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { FACULTY_CHILD_JOB_KIND } from '@mangekyo/temporal';
import { studioLearner } from '../../core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../../core/record-flow.ts';
import { createModelCompetitionScheduler, dispatchFacultySignals } from '../faculty-signals.ts';
import { gatherCompressionCandidates, openKnowledgeMaintenance } from '../research-maintenance.ts';

vi.mock('@mangekyo/kernel/host-api', async importOriginal => ({
  ...await importOriginal<typeof import('@mangekyo/kernel/host-api')>(),
  listLiveFactRows: async () => [],
}));
vi.mock('../../knowledge/memory-holds.ts', () => ({ listMemoryHolds: async () => new Set() }));
vi.mock('../../core/record-flow.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../core/record-flow.ts')>(),
  loadAuthorizedRecordFlowSnapshot: vi.fn(),
}));

const db = { snapshot: (scope, read) => read(scope as ReadTransaction) } as Db;
const emptyModule = (name: string): LoadedModule => ({
  definition: defineModule({ name }), facts: new Map(), commands: new Map(), slots: new Map(), derivers: new Map(),
});

it('合并事件时保留已排队的目标，撤回不重置等待，停止后取消模型竞争', () => {
  vi.useFakeTimers();
  const scheduleTrigger = vi.fn();
  const maintenance = openKnowledgeMaintenance(db, {
    activity: emptyModule('activity'), content: emptyModule('content'), carePause: { paused: async () => false }, scheduleTrigger,
  });
  const scheduler = createModelCompetitionScheduler(db);
  const attempt = [{ kind: 'create', factType: 'activity.workbookAttempt' }];
  const revoked = [{ kind: 'retract', factType: 'activity.workbookAttempt' }];
  try {
    expect(maintenance.notifyFactsChanged([{ kind: 'create', factType: 'activity.studyGoal' }])).toBe('goal_established');
    expect(maintenance.notifyFactsChanged(attempt)).toBe('paper_submitted');
    vi.advanceTimersByTime(1_999);
    expect(maintenance.notifyFactsChanged(revoked)).toBeNull();
    expect(scheduleTrigger).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(scheduleTrigger).toHaveBeenCalledExactlyOnceWith('goal_established');
    expect(scheduler.notifyFactsChanged(revoked)).toBe(false);
    expect(scheduler.notifyFactsChanged(attempt)).toBe(true);
    scheduler.stop();
    expect(scheduler.notifyFactsChanged(attempt)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    scheduler.stop();
    maintenance.dispose();
    vi.useRealTimers();
  }
});

it('保留笔记排序、授权、盲审与去重键，拒绝急救卡后才派发再解读', async () => {
  const snapshots = new Map<string, FactSnapshot>();
  const insert = (name: string, type: string, value: Json, purpose = ['background-research']) => {
    const id = factId(stableId('maintenance-triggers', name));
    snapshots.set(id, { type, value, purpose, ref: { id, rev: 1 as Revision, learner: studioLearner }, accessEpoch: '2' as Tick });
    return id;
  };
  const target = insert('target', 'content.asset', { title: '导数' });
  const source = { id: target };
  insert('revoked', 'activity.organizerNote', { source }, ['storage']);
  const notes = [3, 1, 2].map(n => insert('note' + n, 'activity.organizerNote', { source, markdown: String(n) }));
  for (const n of [1, 2, 3]) {
    insert('attempt' + n, 'activity.workbookAttempt', { feedback: [{ result: 'incorrect', errorStage: 'strategy' }] });
  }
  const [card] = gatherCompressionCandidates(snapshots, 'background-research', new Set([notes[0]!]));
  expect(card).toMatchObject({ noteIds: [...notes].sort(), sticky: true });
  vi.mocked(loadAuthorizedRecordFlowSnapshot).mockResolvedValue({
    snap: { ...indexRecordFlowSnapshot([], []), workbookEvidence: new Map() }, snapshots,
  });
  const start = vi.fn(async () => ({}));
  const jobs = { start, list: async () => [] } as unknown as DurableJobManager;
  const dispatch = (dismissedKeys: string[]) => dispatchFacultySignals({
    db, jobs, dismissedKeys, cruiseKey: 'cruise', inquiryBacklog: [], budgetUsd: 0, zeroCostOnly: true,
    signal: new AbortController().signal, allowLlmDispatch: true, emit: async () => undefined,
  });
  const cardKey = `lm-concept:${target}`;
  expect((await dispatch([])).livingMineDispatched).toBe(1);
  expect(start).toHaveBeenLastCalledWith(FACULTY_CHILD_JOB_KIND, expect.objectContaining({
    requestId: stableId('faculty-lm', cardKey), scopeKey: `living_mine:concept:${target}`, targetArtifactId: target,
    livingMineKind: 'emergency_card', needsBlindReview: true, zeroCostOnly: true, budgetUsd: 0,
  }));
  const patternKey = 'lm-error-stage:strategy';
  expect((await dispatch([cardKey])).livingMineDispatched).toBe(1);
  expect(start).toHaveBeenLastCalledWith(FACULTY_CHILD_JOB_KIND, expect.objectContaining({
    requestId: stableId('faculty-lm', patternKey), scopeKey: 'living_mine:error-stage:strategy',
    livingMineKind: 'reinterpretation', needsBlindReview: false,
  }));
  expect((await dispatch([cardKey, patternKey])).livingMineDispatched).toBe(0);
  expect(start).toHaveBeenCalledTimes(2);
});

it('维护候选按本地顺序排列同量目标和笔记，保留教材原创保护、摘要截断及用途筛选', () => {
  const snapshots = new Map<string, { ref: { id: string; rev: number }; type: string; value: Json; purpose: string[] }>();
  const add = (id: string, type: string, value: Json, purpose = ['teaching']) =>
    snapshots.set(id, { ref: { id, rev: 1 }, type, value, purpose });
  add('a', 'content.textbookPage', { title: '原稿' });
  add('Z', 'content.textbookPage', { title: '伴生', tags: ['studio:companion-generated'] });
  for (const id of ['Z', 'a', 'concept', 'short']) {
    const source = { id };
    const labels = id === 'short' ? ['Z', 'a'] : ['Z', 'a', 'c', 'e', 'b'];
    for (const label of labels) add(id + label, 'activity.organizerNote', { source, markdown: label.repeat(250) }, ['all']);
    add(id + '-hidden', 'activity.organizerNote', { source }, ['storage']);
  }
  const cards = gatherCompressionCandidates(snapshots, 'teaching', new Set(['Z']));
  const compare = (a: string, b: string) => a.localeCompare(b);
  expect(cards.map(c => c.candidateKey)).toEqual(['chapter:Z', 'chapter:a', 'concept:concept'].sort(compare));
  const labels = ['Z', 'a', 'c', 'e', 'b'].sort(compare);
  expect(cards.find(c => c.targetId === 'a')).toMatchObject({
    targetTitle: '原稿', recommendedArtifact: 'emergency_card', sticky: false, hasUserAuthoredPage: true,
    noteIds: labels.map(label => 'a' + label), noteSummaries: labels.map(label => label.repeat(240)),
  });
  expect(cards.find(c => c.targetId === 'Z')).toMatchObject({ hasUserAuthoredPage: false, sticky: true });
  expect(cards.find(c => c.targetId === 'concept')).toMatchObject({ targetTitle: 'concept', recommendedArtifact: 'decision_tree' });
  expect(gatherCompressionCandidates(snapshots, 'teaching', new Set(), 2).at(-1)?.targetId).toBe('short');
});

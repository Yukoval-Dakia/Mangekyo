import { expect, it, vi } from 'vitest';
import { factId, stableId, type FactSnapshot, type LiveFactRow, type ReadTransaction, type Revision, type Tick } from '@mangekyo/kernel/host-api';
import { workbookAttemptType, workbookGradingVersion } from '@mangekyo/module-activity/views/workbook-values';
import { RequestError } from '../../core/endpoint-kit.ts';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import type { SourceTrack } from '../../knowledge/source-read.ts';
import { studioLearner } from '../../core/identity.ts';
import { readLearningSdk } from '../learning-sdk.ts';

const id = (key: string) => factId(stableId('learning-sdk', key));
const concept = id('concept');
const questions = [id('first'), id('second'), id('third')];
const rev = 1 as Revision;
const tick = '8' as Tick;

const row = (key: string, type: string, data: unknown): LiveFactRow => ({
  id: factId(key), currentRev: rev, type, data, accessEpoch: tick, createdTick: tick, changedTick: tick, purpose: ['teaching'],
});
const edges = questions.map((question, index) => row(id('edge-' + index), knowledgeEdgeType, {
  kind: 'targets_concept', from: { sourceUse: { id: question, rev } }, to: { kind: 'concept', sourceUse: { id: concept, rev } },
}));

const asOf = '2026-12-01T00:00:00.000Z';
const items = ['q1', 'q2', 'q3'];
const attempt = {
  paperId: id('paper'), paperRev: 1, gradingVersion: workbookGradingVersion, requestId: 'learning-sdk-attempt', submittedAt: asOf,
  paper: {
    title: '试卷', materialId: null, savedAt: asOf,
    questions: items.map(key => ({ id: key, kind: 'numeric', prompt: key, answer: 5, tolerance: 0, unit: null, explanation: null })),
  },
  answers: { q1: '5', q2: '5', q3: '5' },
  feedback: items.map(questionId => ({
    questionId, result: 'correct', answer: '5', expected: { kind: 'numeric', value: 5, tolerance: 0 }, explanation: null,
  })),
  effectiveDurationMs: 1000,
  pacing: { version: 1, items: [{ questionId: 'q1', effectiveDurationMs: 0, skipped: false, returned: false }] },
};

vi.mock('@mangekyo/kernel/host-api', async load => ({
  ...await load<object>(),
  listLiveFactRows: async (_tx: ReadTransaction, { types }: { types: string[] }) => {
    if (types.includes(workbookAttemptType)) return [row(id('attempt'), workbookAttemptType, attempt)];
    if (types.includes(knowledgeEdgeType)) return edges;
    if (types.includes(workspaceEntryType)) return questions.map(q => row(q, workspaceEntryType, { kind: 'question' }));
    return [];
  },
  listRevisionProvenance: async () => [{ id: id('attempt'), tick }],
  snapshotFactReaders: () => () => ({
    preloadFollowing: async () => {},
    fact: async () => ({
      ref: { learner: studioLearner, id: id('attempt'), rev }, type: workbookAttemptType, value: attempt,
      accessEpoch: tick, purpose: ['teaching'],
    }),
  }),
}));
vi.mock('../../knowledge/workspace-read.ts', async load => ({ ...await load<object>(), readWorkspaceAppealGrades: async () => new Map() }));
vi.mock('@mangekyo/module-activity/views/learning-attempt-read', () => ({ readActivitySubmissionBirth: async () => ({ tick }) }));
vi.mock('../../knowledge/posttest-reads.ts', async load => ({
  ...await load<object>(),
  studioWorkbookEvidence: () => ({
    openRetentionTarget: async (_tx: ReadTransaction, _reader: unknown, _paper: string, key: string) => key,
    readWorkbookEvidence: async (_tx: ReadTransaction, _reader: unknown, key: string) => {
      if (key === 'q2') throw new RequestError(409, '依据已变更');
      return {
        recordedAt: key === 'q3' ? '9' : tick, process: { helpLevel: 'independent' }, duration: 1000,
        observation: { submittedAt: asOf, result: 'correct', scoreNorm: 0 },
      };
    },
    readItemDimensions: async () => [concept],
  }),
}));
vi.mock('@mangekyo/module-activity/views/evidence-read', async load => ({
  ...await load<object>(), workbookAnswerDisplayCandidates: async () => [],
}));
vi.mock('../../knowledge/source-read.ts', async load => ({
  ...await load<object>(),
  openWorkbookQuestionSources: async () => ({ paper: attempt.paper }),
  resolveSource: async (_tx: ReadTransaction, key: string, { track }: { track: SourceTrack }) => {
    if (key !== concept && !questions.includes(factId(key))) return;
    const kind = key === concept ? 'concept' : 'question';
    const value = { kind, title: key, body: '题面', answer: '隐藏', basis: [] };
    const fact: FactSnapshot = { ref: { learner: studioLearner, id: factId(key), rev }, type: workspaceEntryType, value, accessEpoch: tick, purpose: ['teaching'] };
    track(fact, 'pinned');
    return { kind, title: key, rev, sourceRef: { fact: { ...fact.ref, type: fact.type } } };
  },
  openKnowledgeEdge: async (_tx: ReadTransaction, key: string) => {
    const index = edges.findIndex(e => e.id === key);
    return {
      value: { kind: 'targets_concept' }, from: { kind: 'question', id: questions[index], rev: index === 1 ? 2 : rev },
      to: { kind: 'concept', id: concept, rev }, opened: [],
    };
  },
}));

function read(args: Record<string, unknown>, seen: string[]) {
  return readLearningSdk({} as ReadTransaction, { method: 'questions', args }, {
    maySend: () => true, track: fact => seen.push(fact.ref.id), trackRetention: vi.fn(),
    known: key => key === id('revoked'), turn: id('turn'), trackNegative: vi.fn(),
  }, asOf, tick);
}

it('rechecks the actual edge revision and records eligible witnesses before filtering or truncating', async () => {
  const seen: string[] = [];
  const result = await read({ kc_ids: [concept], limit: 1 }, seen);
  expect(result).toMatchObject({ value: {
    coverage: 'unknown', truncated: true,
    items: [{ id: questions[0], prompt: '题面', kc_ids: [concept], answer_exposed: null }],
  } });
  expect(seen).toEqual([questions[0], questions[2], concept]);
  seen.length = 0;
  expect(await read({ kc_ids: [concept], answer_exposed: false }, seen)).toMatchObject({
    value: { coverage: 'unknown', truncated: false, items: [] },
  });
  expect(seen).toEqual([questions[0], questions[2], concept]);
});

it('distinguishes known revoked concepts from missing ones without publishing partial witnesses', async () => {
  const seen: string[] = [];
  expect(await read({ kc_ids: [concept, id('revoked')] }, seen)).toMatchObject({ code: 'access_revoked' });
  expect(await read({ kc_ids: [id('missing')] }, seen)).toMatchObject({ code: 'not_found', field: 'kc_ids' });
  expect(seen).toEqual([]);
});

it('keeps zero pacing and score while distinguishing missing witnesses from evidence outside the cutoff', async () => {
  const result = await readLearningSdk({} as ReadTransaction, { method: 'evidence_slice', args: {} }, {
    maySend: () => true, track: vi.fn(), trackRetention: vi.fn(), known: () => false, turn: id('turn'), trackNegative: vi.fn(),
  }, asOf, tick);
  expect(result).toMatchObject({ value: {
    events: [{ item_id: 'q1', effective_duration_ms: 0, score_norm: 0 }],
    omissions: [
      { item_id: 'q2', reason: 'unavailable-process-witness' },
      { item_id: 'q3', reason: 'outside-evidence-window' },
    ],
  } });
});

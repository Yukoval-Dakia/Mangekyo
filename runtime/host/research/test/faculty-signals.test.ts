import { expect, it } from 'vitest';
import { factId, openDurableJobs, type Revision } from '@mangekyo/kernel/host-api';
import { workbookAttemptType, workbookGradingVersion } from '@mangekyo/module-activity/views/workbook-values';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { createModelCompetitionScheduler, createStudioPreSubmitAuthority, dispatchFacultySignals } from '../faculty-signals.ts';

const id = (name: string) => factId(stableId('faculty-signals', name));
const date = '2026-12-01T00:00:00.000Z';
const items = ['q1', 'q2', 'q3'];
const attempt = {
  paperId: id('previous'), requestId: 'req-previous', submittedAt: date, gradingVersion: workbookGradingVersion,
  paper: {
    title: '旧卷', materialId: null, savedAt: date,
    questions: items.map(key => ({ id: key, kind: 'exact', prompt: key, answers: ['a'], selfCheck: false, explanation: null })),
  },
  answers: { q1: 'b', q2: 'b', q3: 'b' },
  feedback: items.map((questionId, index) => ({
    questionId, result: 'incorrect', answer: 'b', expected: { kind: 'exact', values: ['a'] },
    explanation: null, errorStage: index === 1 ? 'invalid' : 'modeling',
  })).reverse(),
};

it('keeps rule priority and raw item stages in paper order, excluding unavailable and revoked evidence', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const authority = createStudioPreSubmitAuthority(db);
    const scope = { learner: studioLearner, purpose: 'teaching', recipient: 'learner' };
    const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
    const purpose = ['storage', 'teaching'];
    const concept = id('concept');
    const sticky = { sticky: true, authority: 'directive', valid_until: null, error_stage: 'reading', conceptIds: [concept] };
    const observation = {
      version: 2, kind: 'observation', belief: { forgotten: false }, evidence_refs: [{}],
      errorStage: 'strategy', links: [{ kind: 'concept', id: concept }],
    };
    await write([
      { kind: 'create', id: id('rule'), factType: claimType, data: sticky, purpose },
      { kind: 'create', id: id('private'), factType: claimType, data: sticky, purpose: ['storage'] },
      { kind: 'create', id: id('habit'), factType: memoryAssertionType, data: observation, purpose },
      { kind: 'create', id: id('unsupported'), factType: memoryAssertionType, data: { ...observation, evidence_refs: [] }, purpose },
      { kind: 'create', id: id('attempt'), factType: workbookAttemptType, data: attempt, purpose },
    ], 1);
    const rules = () => host.snapshot(tx => authority.loadRules!(tx, scope, id('current')));
    const history = (paper = 'current') => host.snapshot(tx => authority.loadHistory!(tx, scope, id(paper)));
    expect(await rules()).toEqual([
      { kind: 'sticky', id: id('rule'), errorStage: 'reading', conceptIds: [concept] },
      { kind: 'metacognitive_habit', stage: 'supported', id: id('habit'), errorStage: 'strategy', conceptIds: [concept] },
    ]);
    const submission = await host.snapshot(tx => host.read(tx, 'teaching').fact(id('attempt'), { mode: 'following' }));
    expect(await history()).toEqual(['q1', 'q3'].map(itemId => ({
      itemId, submission: { ...submission.ref, type: workbookAttemptType, accessEpoch: submission.accessEpoch, mode: 'following' },
    })));
    expect(await history('previous')).toEqual([]);
    await write([
      { kind: 'set_purpose', id: id('attempt'), expectedRev: submission.ref.rev, purpose: ['storage'] },
      { kind: 'set_purpose', id: id('rule'), expectedRev: 1 as Revision, purpose: ['storage'] },
      { kind: 'retract', id: id('habit'), expectedRev: 1 as Revision },
    ], 2);
    expect(await history()).toEqual([]);
    expect(await rules()).toEqual([]);
  }, { postgres: false });
}, 20_000);

it('deduplicates concept edges and keeps the first eligible spot while preparing the weak topic once', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const purpose = ['storage', 'background-research'];
    const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
    const questionId = id('source');
    const conceptId = id('target');
    const questions = attempt.paper.questions.map((q, i) => i ? q : { ...q, sourceQuestionRef: { id: questionId, rev: 1 } });
    const edge = {
      kind: 'targets_concept', from: { sourceUse: { id: questionId } }, to: { sourceUse: { id: conceptId } },
    };
    await write([
      { kind: 'create', id: questionId, factType: 'content.asset', purpose, data: {
        kind: 'question', title: '判断', promptBlockId: 'prompt',
        blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '判断正误' } }],
      } },
      ...['edge-a', 'edge-b'].map(key => ({ kind: 'create' as const, id: id(key), factType: 'content.knowledgeEdge', purpose, data: edge })),
      ...['first', 'second'].map(key => ({
        kind: 'create' as const, id: id(key), factType: workbookAttemptType, purpose,
        data: { ...attempt, requestId: id(key), paper: { ...attempt.paper, questions } },
      })),
    ], 1);
    const scheduler = createModelCompetitionScheduler(db);
    const jobs = openDurableJobs(db, {
      learner: studioLearner,
      handlers: { classroom_prep: { run: async () => ({}) }, adversarial_activity: { run: async () => ({}) } },
    });
    try {
      expect(await scheduler.runNow()).toEqual([conceptId]);
      const dispatch = () => dispatchFacultySignals({
        db, jobs, signal: new AbortController().signal, cruiseKey: 'offline', inquiryBacklog: [], emit: async () => ({}),
        dismissedKeys: [`adv-spot-${id('first')}-${questionId}`], allowLlmDispatch: true, budgetUsd: 1, zeroCostOnly: false,
      });
      expect(await dispatch()).toMatchObject({ classroomPrepDispatched: 1, adversarialDispatched: 1 });
      expect(await jobs.list({ kind: 'adversarial_activity' })).toMatchObject([{
        input: { kind: 'spot_the_flaw', attemptId: id('second'), questionId },
      }]);
      expect(await jobs.list({ kind: 'classroom_prep' })).toMatchObject([{ input: { topic: '旧卷', budgetUsd: 0.25 } }]);
      expect(await dispatch()).toMatchObject({ classroomPrepDispatched: 0, adversarialDispatched: 0 });
    } finally {
      scheduler.stop();
      jobs.stop();
    }
  }, { postgres: false });
}, 20_000);

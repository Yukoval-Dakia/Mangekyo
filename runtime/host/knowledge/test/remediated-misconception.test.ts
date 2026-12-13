import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { collectGraphConceptSources } from '@mangekyo/module-learner/views/record-flow';
import { projectGraphAndBankCandidates } from '@mangekyo/module-plan/views/graph-candidates';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { loadRecordFlowSnapshot } from '../../core/record-flow.ts';
import { openTransparency } from '../../research/transparency.ts';

it('MAN-311 同题订正后，今天与我的概念卡共用独立作答证据，并如实保留先错后对', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const modules = await loadStudioTestModules('activity', 'content');
    const { send } = studioTestCommands(db, modules, 'man-311', 'storage');
    const id = (key: string) => factId(stableId('man-311', key));
    const concept = id('concept');
    const paperId = id('paper');
    await send('activity.saveWorkspaceEntry', 'source', {
      id: id('note'), entry: { kind: 'page', title: '实验笔记', body: '实验步骤', tags: [], links: [] }, basis: [],
    }, 'teaching');
    await send('content.createKnowledgeEntity', 'concept', {
      id: concept, purpose: 'teaching',
      entity: { kind: 'concept', canonicalName: '对照实验', aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: id('note'), rev: 1, accessEpoch: '0' }] },
    }, 'teaching');
    await send('activity.saveWorkbookPaper', 'paper', {
      id: paperId, data: {
        title: '生物小测', materialId: null, savedAt: '2026-11-21T09:00:00.000Z',
        questions: [{ id: 'q1', kind: 'exact', prompt: '实验方法', answers: ['对照'], explanation: null, conceptIds: [concept] }],
      },
    });
    const scope = { kind: 'question', paper: { id: paperId, rev: 1 }, items: ['q1'] };
    await send('activity.recordWorkbookPresentation', 'permit', { id: id('permit'), data: { ...scope, phase: 'permit' } });
    await send('activity.recordWorkbookPresentation', 'display', {
      id: id('display'), data: { ...scope, phase: 'displayed', permit: id('permit') },
    });
    const submit = (n: number, q1: string) => send('activity.submitWorkbookAttempt', `attempt-${n}`, {
      id: id(`attempt-${n}`), data: {
        paperId, requestId: `man311-attempt-${n}`, submittedAt: `2026-11-2${n}T10:00:00.000Z`, answers: { q1 },
      },
    });
    const overview = openTransparency(db);
    const thread = async () => (await overview.memoryOverview()).memoryNetwork.threads.find(t => t.conceptId === concept);
    await submit(1, '观察');
    expect((await thread())?.statusText).toBe('近期独立作答仍出错，需要巩固。');
    await submit(2, '对照');
    expect(await thread()).toMatchObject({
      statusText: '订正后已经做对了，再练一次会更稳。', misconceptions: [],
      attempts: [{ ordinal: 1, verdict: 'incorrect' }, { ordinal: 2, verdict: 'correct' }],
    });
    const snap = await studioHost(db).snapshot(tx => loadRecordFlowSnapshot(tx));
    const sources = collectGraphConceptSources(snap);
    expect(sources).toMatchObject([{ errorStageCount: 0, remediated: true }]);
    expect(snap.workbookEvidence?.size).toBe(1);
    expect(snap.unassistedRetries).toEqual(new Set([`${id('attempt-2')}:1:q1`]));
    expect(projectGraphAndBankCandidates(sources, [])[0]?.reason).toContain('订正后已经做对了');
    await submit(3, '观察');
    expect((await thread())?.statusText).toBe('近期独立作答仍出错，需要巩固。');
    const solution = { ...scope, kind: 'solution', submission: { id: id('attempt-3'), rev: 1 } };
    await send('activity.recordWorkbookPresentation', 'answer-permit', {
      id: id('answer-permit'), data: { ...solution, phase: 'permit' },
    });
    await send('activity.recordWorkbookPresentation', 'answer', {
      id: id('answer'), data: { ...solution, phase: 'displayed', permit: id('answer-permit') },
    });
    await submit(4, '对照');
    expect((await thread())?.statusText).toBe('近期独立作答仍出错，需要巩固。');
  }, { postgres: false });
});

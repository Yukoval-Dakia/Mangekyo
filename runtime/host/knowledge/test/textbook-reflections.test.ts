import { expect, it } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner as learner, studioModule } from '../../core/identity.ts';
import { openTextbook } from '../textbook.ts';
import { readWarmStartAnchor } from '../textbook-reflections.ts';
import { buildLongBreakReentryPlan } from '@mangekyo/module-plan/views/exam-pacing-and-reentry';

it('MAN-152 按实际授权回读订正与同伴原话，拒绝、钉入及撤权跨教材修订生效', async () => {
  await withLearnerDatabase(learner, async db => {
    const hooks = createStudioCommandHooks();
    const content = await studioModule('content');
    const textbook = openTextbook(db, content, hooks);
    const handle = studioHost(db).boundHandler([await studioModule('activity'), content], hooks);
    const { id } = await textbook.create({
      learner, requestId: 'reflections-page', clientEditSeq: 1, purpose: ['storage', 'teaching'],
      page: { title: '动量守恒', blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: '系统总动量守恒' } }] },
    });
    const concept = await textbook.linkConcept({
      learner, id, requestId: 'reflections-concept', title: '动量守恒', blockId: 'a',
    });
    const conceptId = concept.id;
    const get = async () => {
      const view = await textbook.get({ learner, id });
      if (view.kind !== 'textbook' || !view.reflections) throw new Error('教材读取失败');
      return view.reflections;
    };
    const plan = buildLongBreakReentryPlan({
      inactiveDays: 14, concepts: [{ conceptId, title: '动量守恒', retentionProbability: 0.1 }],
    });
    const warm = () => studioHost(db).snapshot(tx => readWarmStartAnchor(tx, async () => {}, plan));
    expect(await warm()).toEqual({ kind: 'core', pageId: id, blockId: 'a', minutes: 2, conceptId });
    const question = '原来系统选好后，只看外力。';
    const turn = factId(stableId('reflections-turn'));
    const now = new Date().toISOString();
    await handle({
      type: 'activity.submitTurn', purpose: 'teaching', requestId: 'reflections-turn',
      input: { id: turn, data: {
        caseId: 'companion', sessionId: turn, parentId: null, answer: '引文\n\n' + question,
        model: 'test', baseUrl: 'https://example.invalid',
        textbookAsk: {
          kind: 'text_ask', purpose: 'learning', pageId: id, rev: 1, blockId: 'a', accessEpoch: '0', occurredAt: now, question,
        },
      } },
    });
    const paperId = factId(stableId('reflections-paper'));
    const attempt = factId(stableId('reflections-attempt'));
    const correction = factId(stableId('reflections-correction'));
    const note = '把两个物体看成整体，再检查外力。';
    const share = (target: string, expectedRev: number, enabled: boolean) => handle({
      type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: `share-${target}-${expectedRev}`,
      input: { id: target, expectedRev, enabled },
    });
    await handle({
      type: 'activity.saveWorkbookPaper', purpose: 'storage', requestId: 'reflections-paper',
      input: { id: paperId, data: {
        title: '守恒练习', savedAt: now,
        questions: [{ id: 'q1', kind: 'exact', prompt: '是否守恒', answers: ['是'], explanation: '看外力', conceptIds: [conceptId] }],
      } },
    });
    await share(paperId, 1, true);
    await handle({
      type: 'activity.submitWorkbookAttempt', purpose: 'storage', requestId: 'reflections-attempt',
      input: { id: attempt, data: { paperId, requestId: 'reflections-attempt-01', submittedAt: now, answers: { q1: '否' } } },
    });
    await share(attempt, 1, true);
    await handle({
      type: 'activity.recordWorkbookCorrection', purpose: 'storage', requestId: 'reflections-correction',
      input: { id: correction, data: { paperId, note, attempt: { id: attempt, rev: 2 }, itemId: 'q1', correctedAnswer: '是' } },
    });
    expect((await get()).pending.map(item => item.thoughtPin)).toEqual([question]);
    await share(correction, 1, true);
    const { pending } = await get();
    expect(pending.map(item => item.thoughtPin)).toEqual([note, question]);
    const decide = (index: number, decision: string, rev: number, seq: number) => {
      const { sourceId, sourceRev, accessEpoch, kind, blockId } = pending[index]!;
      return textbook.revise({
        learner, id, expectedRev: rev, clientEditSeq: seq, requestId: 'reflections-' + seq,
        edits: [{ kind, sourceId, sourceRev, accessEpoch, decision, blockId, conceptId }],
      });
    };
    await decide(1, 'dismiss', 1, 2);
    expect((await get()).pending.map(item => item.thoughtPin)).toEqual([note]);
    await decide(0, 'accept', 2, 3);
    expect(await get()).toMatchObject({ pending: [], pinned: [{ sticky: true, thoughtPin: note }] });
    expect(await warm()).toMatchObject({ kind: 'thoughtPin' });
    await share(correction, 2, false);
    expect(await get()).toEqual({ pending: [], pinned: [] });
    expect(await warm()).toMatchObject({ kind: 'core' });
    await expect(decide(0, 'accept', 3, 4)).rejects.toThrow();
  }, { postgres: false });
}, 30_000);

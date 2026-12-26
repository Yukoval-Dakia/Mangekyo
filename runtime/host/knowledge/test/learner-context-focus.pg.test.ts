import { expect } from 'vitest';
import { factId, listLiveFactRows } from '@mangekyo/kernel/host-api';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import {
  conceptAsset, displayPaperItems, knowledgeEdge, lockedWrite, seedFactRows, seedStudioFact,
  simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioHost } from '../../core/identity.ts';
import { readCurrentLearningObject } from '../current-learning-object.ts';
import { createLearnerContextAssembler, studioJitCounter } from '../learner-context.ts';

const id = (key: string) => factId(stableId('focus-lc', key));

studioPgTest('MAN-475 首轮上下文只收集局部重做已选题位的概念', async db => {
  const [activity, content] = await loadStudioTestModules('activity', 'content');
  const workbook = openWorkbook(db, activity);
  const host = studioHost(db);
  const { send } = studioTestCommands(db, [activity, content], 'focus-lc', 'teaching');
  const grant = ['storage', 'teaching'];
  const items = [
    { concept: id('c1'), source: id('s1'), prompt: '题一', answer: '1' },
    { concept: id('c2'), source: id('s2'), prompt: '题二', answer: '2' },
  ];
  await lockedWrite(db, (tx, tick) => seedFactRows(tx, tick, items.map(({ concept }) =>
    [concept, 'content.asset', conceptAsset('概念' + concept, { basis: [] }), grant] as const)));
  for (const { source, prompt, answer } of items) {
    const asset = simpleQuestionAsset(prompt);
    asset.blocks.push({ id: 'answer', parentId: null, body: { kind: 'text', text: answer } });
    await send('content.saveQuestion', source, { id: source, purpose: 'teaching', asset });
  }
  await lockedWrite(db, (tx, tick) => seedFactRows(tx, tick, items.map(({ concept, source }) => [
    id('edge-' + source), 'content.knowledgeEdge',
    knowledgeEdge('targets_concept', 'question', source, 'concept', concept, { scope: '考查' }), grant,
  ] as const)));
  const paper = await workbook.save({
    requestId: 'focus-lc-paper', title: '卷', questions: items.map(({ prompt, answer, source }) => ({
      kind: 'exact', prompt, answers: [answer], selfCheck: false, sourceQuestionRef: { id: source, rev: 1 },
    })),
  });
  await displayPaperItems(workbook, factId(paper.id), 1, ['q1', 'q2']);
  const submitted = await workbook.submit(paper.id, {
    requestId: 'focus-lc-redo', paperRev: 1, focusIds: ['q2'], answers: { q2: '2' }, effectiveDurationMs: 1000,
  });
  const attemptId = factId(submitted.attempts[0]!.id);
  await workbook.setTeaching(paper.id, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  const attemptRev = await host.snapshot(async tx =>
    (await listLiveFactRows(tx, { ids: [attemptId] }))[0]!.currentRev as number);
  const selection = { kind: 'attempt' as const, id: attemptId, rev: attemptRev };
  const current = await host.snapshot(tx => readCurrentLearningObject(tx, selection, () => true));
  expect(current).toBeDefined();
  const settings = {
    activeProviderId: 'p', model: 'm', protocol: 'openai' as const, baseUrl: 'https://example.test/v1',
  };
  const turn = stableId('focus-lc-turn');
  const submission = studyTurn({
    sessionId: turn, caseId: 'companion', parentId: null, answer: '复盘',
    model: 'm', baseUrl: 'https://example.test/v1', allowBackgroundUnderstanding: true,
    currentObject: { ...selection, basisDigest: current!.basisDigest },
  });
  await lockedWrite(db, (tx, tick) => seedStudioFact(
    tx, tick, turn, 'activity.studyTurn', { ...submission, submittedAtMs: Date.now() }, grant,
  ));
  const jit = await host.snapshot(tx => createLearnerContextAssembler(tx).firstTurn({
    turn, submission, settings, counter: studioJitCounter([], settings)!, maySend: () => true,
  }));
  expect(jit?.concepts).toContain(id('c2'));
  expect(jit?.concepts).not.toContain(id('c1'));
});

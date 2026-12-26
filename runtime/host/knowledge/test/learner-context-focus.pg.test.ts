import { expect } from 'vitest';
import { factId, listLiveFactRows, type FactId } from '@mangekyo/kernel/host-api';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import {
  displayPaperItems, seedStudioFact, simpleQuestionAsset, studioPgTest,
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
  const c1 = id('c1'), c2 = id('c2'), s1 = id('s1'), s2 = id('s2');
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const concept of [c1, c2]) await seedStudioFact(tx, tick, concept, 'content.asset', {
      kind: 'concept', title: '概念' + concept, blocks: [], basis: [],
    }, ['storage', 'teaching']);
  }));
  for (const [source, prompt] of [[s1, '题一'], [s2, '题二']] as const) {
    const asset = simpleQuestionAsset(prompt);
    asset.blocks.push({ id: 'answer', parentId: null, body: { kind: 'text', text: source === s1 ? '1' : '2' } });
    await send('content.saveQuestion', source, { id: source, purpose: 'teaching', asset });
  }
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const [concept, source] of [[c1, s1], [c2, s2]] as const) {
      const from = { id: source, rev: 1, accessEpoch: '0' }, to = { id: concept, rev: 1, accessEpoch: '0' };
      await seedStudioFact(tx, tick, id('edge-' + source), 'content.knowledgeEdge', {
        kind: 'targets_concept', from: { kind: 'question', sourceUse: from },
        to: { kind: 'concept', sourceUse: to }, sourceUses: [from, to], scope: '考查',
      }, ['storage', 'teaching']);
    }
  }));
  const paper = await workbook.save({
    requestId: 'focus-lc-paper', title: '卷', questions: [
      { kind: 'exact', prompt: '题一', answers: ['1'], selfCheck: false, sourceQuestionRef: { id: s1, rev: 1 } },
      { kind: 'exact', prompt: '题二', answers: ['2'], selfCheck: false, sourceQuestionRef: { id: s2, rev: 1 } },
    ],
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
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(
    tx, tick, turn, 'activity.studyTurn', { ...submission, submittedAtMs: Date.now() }, ['storage', 'teaching'],
  )));
  const jit = await host.snapshot(tx => createLearnerContextAssembler(tx).firstTurn({
    turn, submission, settings, counter: studioJitCounter([], settings)!, maySend: () => true,
  }));
  expect(jit?.concepts).toContain(c2 as FactId);
  expect(jit?.concepts).not.toContain(c1 as FactId);
});

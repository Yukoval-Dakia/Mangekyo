import { expect, it, vi } from 'vitest';
import { createCommandReadContext } from '../../../../kernel/src/commands/reads.ts';
import { commandId, factId, learnerId, type Revision } from '../../../../kernel/src/declarations/ids.ts';
import { newUlid } from '../../../../kernel/src/work/identity.ts';
import { runEffect } from '../../../../kernel/src/work/effects.ts';
import { loadStudioTestModule } from './modules.ts';
import { mergeLayeredSource } from '../../../../modules/capture/views/extraction.ts';
import { sourceEnvelope, sourceBlocks } from '../../../../modules/capture/views/source.ts';
import { workbookAttempt } from '../../../../modules/activity/views/workbook-values.ts';
import { planTodayDeriver, type TodayInput, type TodayPlan } from '@mangekyo/module-plan/views/today';
import { examPocketNotes, reviewEvidence } from '../../knowledge/organizer.ts';
import {
  buildCommuteAudioBriefing, buildPocketCheatSheetData,
} from '@mangekyo/module-plan/views/offline-deliverables';
import { buildAuthoredQuestionCommands } from '../../knowledge/authoring.ts';
import { loadedDeriver } from '../../core/identity.ts';
import { mergePackCandidatesWithCompletion } from '@mangekyo/module-plan/views/organizer-slice';
import { composeMemorizeSession, projectVocabDeckPractice } from '@mangekyo/module-plan/views/vocab-deck-practice';
import { follow, gradeSurvivesFailure, rejectedOldCandidate, unavailableMethod, withPrdKernel } from '../../../../kernel/test/prd-counterexamples.ts';
// PGlite setup is slower under the full-suite worker pool than in isolation (MAN-196 move).
vi.setConfig({ testTimeout: 20_000 });
it('PRD §9.1 rejects an old candidate after correction', () =>
  withPrdKernel(context => rejectedOldCandidate(context, false)));
it('PRD §9.4 witnesses the last gather read and rejects after its correction', () =>
  withPrdKernel(context => rejectedOldCandidate(context, true)));
it('PRD §9.7 keeps grading after mastery fails', () => withPrdKernel(gradeSurvivesFailure));
it('PRD §9.9 keeps a readable outcome when the last method is disabled', () => withPrdKernel(unavailableMethod));

it('PRD §9.6 distinguishes command replay from two identical real answers', async () => {
  const activity = await loadStudioTestModule('activity');
  await withPrdKernel(async ({ send, snapshot }) => {
    const paperId = factId(newUlid());
    const now = '2026-11-29T00:00:00.000Z';
    await send('activity.saveWorkbookPaper', { id: paperId, data: { title: '小测', materialId: null, savedAt: now,
      questions: [{ id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null, explanation: null }] } });
    const [a, b] = [factId(newUlid()), factId(newUlid())];
    const identity = commandId(newUlid());
    const submit = (id: typeof a, key: string, command?: typeof identity) =>
      send('activity.submitWorkbookAttempt', { id, data: { paperId, requestId: key, submittedAt: now, answers: { q1: '2' } } }, command);
    const first = await submit(a, 'first-answer', identity);
    expect(await submit(a, 'first-answer', identity)).toEqual(first);
    expect((await submit(b, 'second-answer')).wrote[0]?.id).toBe(b);
    const saved = await snapshot(tx => Promise.all([a, b].map(id => createCommandReadContext(tx, 'storage').fact(id, follow))));
    expect(saved.map(fact => fact.ref.rev)).toEqual([1, 1]);
    expect(saved.map(fact => fact.type)).toEqual(['activity.workbookAttempt', 'activity.workbookAttempt']);
    const attempts = saved.map(fact => workbookAttempt(fact.value));
    expect(attempts.map(attempt => attempt.answers)).toEqual([{ q1: 2 }, { q1: 2 }]);
  }, { modules: [activity] });
});

it('MAN-378/526 考前只取同概念提醒，观测状态独立保留', () => {
  const input = {
    day: '2026-12-07', examTaperTopics: { pocketTopics: ['甲', '乙', '丙'], pocketConceptIds: ['a', 'b', 'c'] },
    mistakeCrystals: [{ factId: 'x', conceptId: 'x', conceptTitle: '甲', rule: '无关' }],
  };
  expect(examPocketNotes(input)).toHaveLength(1);
  input.mistakeCrystals.push({ factId: 'y', conceptId: 'b', conceptTitle: '乙', rule: '同位角' });
  expect(examPocketNotes(input).map(i => i.title)).toEqual(['乙']);
  const plan = { ...input, ownWordsByConcept: { a: '本人口诀', c: '第三口诀' } };
  const items = examPocketNotes(plan);
  expect(items).toEqual(buildPocketCheatSheetData(plan).panels[2].items);
  const audio = buildCommuteAudioBriefing(plan).segments.filter(s => s.retrievalCue);
  expect(audio.map(s => [s.conceptId, s.retrievalCue!.pauseSec])).toEqual([['a', 4], ['b', 4], ['c', 4]]);
  expect(audio[0]!.retrievalCue!.revealText).toContain(plan.ownWordsByConcept.a);
  const narration = audio.flatMap(s => [s.spokenText, s.retrievalCue!.narrationText]).join();
  expect(narration).not.toContain(plan.ownWordsByConcept.a);
  expect([
    items.map(item => item.title),
    reviewEvidence({ independentCount: 0, status: 'unknown' }),
    reviewEvidence({ independentCount: 1, status: 'unknown' }),
    reviewEvidence({ independentCount: 1, status: 'weak' }),
  ]).toEqual([['甲', '乙', '丙'], { state: 'unknown' }, { state: 'observed' },
    { state: 'observed', condition: 'shaky' }]);
});

it('PRD §9.10 retains Today and judgments when its model effects fail', () =>
  withPrdKernel(async ({ learner, database, prepare, grade, readCurrent }) => {
    const now = '2026-11-29T00:00:00.000Z';
    expect(await (await prepare(grade.type, () => ({ score: 1 }))).submit()).toMatchObject({ kind: 'effective' });
    for (const label of ['assessment', 'planning', 'teaching']) {
      const req = { learner, ownerKind: 'session' as const, ownerId: newUlid(), stepKey: 'once', label, input: null };
      expect((await runEffect(database, req, async () => { throw new Error('provider unreachable'); })).kind).toBe('unknown');
    }
    const plan = await loadStudioTestModule('plan');
    const scheduler = loadedDeriver<unknown, TodayInput, TodayPlan>(plan, `${planTodayDeriver}@1`, 'plan.today');
    const result = await scheduler.derive({
      now, timeZone: 'UTC', constraints: { budget_min: 15, locks: [], deadlines: [] }, includeBuiltinPacks: false,
      candidates: mergePackCandidatesWithCompletion(new Set(), now.slice(0, 10)),
    });
    if (result.kind !== 'value') throw new Error('今天没有返回排程');
    expect([
      (await readCurrent(grade.type))?.snapshot.outcome, result.value.items.length > 0,
      result.value.items[0]?.candidate.open?.kind,
    ]).toEqual([{ kind: 'value', value: { score: 1 } }, true, 'pack']);
  }));

it('PRD §9.5 keeps lost provider results unknown and replays without a second charge', () =>
  withPrdKernel(async ({ learner, database }) => {
    const request = { learner, ownerKind: 'session', ownerId: newUlid(), stepKey: 'once', label: 'model', input: null } as const;
    const charges: string[] = [];
    const send = async (id: string) => { charges.push(id); throw new Error('connection lost after charge'); };
    const first = await runEffect(database, request, send);
    expect([first, await runEffect(database, request, send), charges.length])
      .toEqual([{ kind: 'unknown', providerEffectId: charges[0] }, first, 1]);
  }));

it('PRD §9.8 keeps a learner correction and exposes a re-extraction difference as a proposal', async () => {
  const capture = await loadStudioTestModule('capture');
  await withPrdKernel(async ({ learner, send, snapshot }) => {
    const id = factId(newUlid());
    const at = '2026-11-29T00:00:00.000Z';
    const block = { id: 'line', parentId: null, body: { kind: 'capture', layer: 'material', status: 'known',
      crop_ref: { original: 0, page: 1, bbox: [0.1, 0.2, 0.8, 0.9] }, text: '识别文字' } };
    await send('capture.ingest', { id, purpose: ['storage', 'teaching'], envelope: {
      kind: 'photo', occurredAt: at, recordedAt: at, retentionPolicy: 'retained',
      originals: [{ name: 'page.jpg', blobRef: 'fixture', mediaType: 'image/jpeg', size: 100, sha256: 'a'.repeat(64) }],
      unit: { kind: 'capture', title: '原件', blocks: [] },
    } }, undefined, 'companion');
    await send('capture.applyExtraction', { target: { id, rev: 1 }, blocks: [block] }, undefined, 'companion');
    await send('capture.correctExtraction', { target: { id, rev: 2 }, blockId: 'line', text: '本人识别' });
    const read = () => snapshot(tx => createCommandReadContext(tx, 'teaching').fact(id, follow));
    const before = await read();
    const next = { ...block, body: { ...block.body, text: '重新识别' } };
    const originals = sourceEnvelope(before.value).originals;
    const merged = mergeLayeredSource(before, { kind: 'value', value: {
      basis: { target: { id, rev: 3 as Revision }, learner, accessEpoch: before.accessEpoch, modelMethod: 'fixture' },
      originals, blocks: sourceBlocks([next], 'photo', originals),
    } });
    expect(merged.differences).toMatchObject([{ blockId: 'line', candidate: { text: '重新识别' } }]);
    const receipt = await send('capture.proposeExtraction', { target: { id, rev: 3 }, blocks: [next] }, undefined, 'companion');
    expect(receipt).toMatchObject({ state: 'proposed', wrote: [] });
    expect(await read()).toEqual(before);
    expect(merged.source.unit.blocks[0]?.body).toMatchObject({ text: '本人识别', sticky: true });
  }, { modules: [capture] });
});

it('MAN-620 背诵卡型前后一致且出题最终门禁对缺失 completeness 严格 fail-closed', async () => {
  const rows = ([
    ['antidisestablishmentarianism', 'en', '长词', 'vocab', 'imported'],
    ['Quo vadis?', 'en', '问句', 'vocab', 'imported'],
    ['欧拉恒等式', 'zh', '$e^{i\\pi}+1=0$\n$=0$', 'vocab', 'imported'],
    ['牛顿第二定律', 'zh', '$F=ma$', 'formula', 'imported'],
    ['易错结论', 'zh', '先判条件', 'fact', 'personal'],
  ] as const).map(([head, lang, gloss, kind, origin], i) => ({ key: `k${i}`, head, lang, gloss, kind, origin }));
  expect(composeMemorizeSession(rows, new Map(), '2026-01-01', 8).map(c => c.mode))
    .toEqual(['recognize', 'recognize', 'recognize', 'recall', 'recall']);
  const vocabInQa = [1, 2, 3].map(i => ({
    key: `v${i}`, head: `w${i}`, lang: 'en' as const, origin: 'imported', kind: 'vocab' as const,
    deckKind: 'qa' as const, deckTitle: '误标卡包',
  }));
  expect(projectVocabDeckPractice({ words: vocabInQa, contextHits: [], day: '2026-01-01' })?.topic).toBe('词汇记忆');
  const ok = { answerable: true, requiresDiagram: false, referents: [] };
  const dual = { status: 'verified', method: 'dual_solve' };
  const learner = learnerId(newUlid()), req = { requestId: 'r1', mode: 'concept_gap' as const, witnesses: [], learner };
  const basePart = { label: '(1)', prompt: '求 x+1', answer: '3', explanation: '代入' };
  const badDrafts = [
    { prompt: '已知 x=2，求 x+1。', answer: '3', explanation: '代入', verification: dual },
    { prompt: '已知 x=2。', answer: '3', explanation: '代入', completeness: ok, parts: [basePart] },
    { prompt: '已知 x=2。', answer: '3', explanation: '代入', parts: [{ ...basePart, completeness: ok }] },
    {
      prompt: '已知 x=2。', answer: '3', explanation: '代入',
      completeness: { answerable: false, requiresDiagram: false, referents: [] },
      parts: [{ ...basePart, completeness: ok }],
    },
  ];
  for (const draft of badDrafts) {
    await expect(buildAuthoredQuestionCommands({ ...req, drafts: [draft] })).rejects.toMatchObject({ status: 422 });
  }
  const good = await buildAuthoredQuestionCommands({
    ...req, drafts: [{
      prompt: '已知 x=2。', answer: '3', explanation: '代入', completeness: ok,
      parts: [{ ...basePart, completeness: { ...ok, sharedStemQuotes: ['已知 x=2。'] } }],
    }],
  });
  expect(good.questions).toHaveLength(1);
});

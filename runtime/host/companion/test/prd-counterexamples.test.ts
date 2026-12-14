import { expect, it, vi } from 'vitest';
import { createCommandReadContext } from '../../../../kernel/src/commands/reads.ts';
import { commandId, factId, type Revision } from '../../../../kernel/src/declarations/ids.ts';
import { newUlid } from '../../../../kernel/src/work/identity.ts';
import { runEffect } from '../../../../kernel/src/work/effects.ts';
import { loadStudioTestModule } from './modules.ts';
import { mergeLayeredSource } from '../../../../modules/capture/views/extraction.ts';
import { sourceEnvelope, sourceBlocks } from '../../../../modules/capture/views/source.ts';
import { workbookAttempt } from '../../../../modules/activity/views/workbook-values.ts';
import { planTodayDeriver, type TodayInput, type TodayPlan } from '@mangekyo/module-plan/views/today';
import { examPocketNotes, reviewEvidence } from '../../knowledge/organizer.ts';
import { loadedDeriver } from '../../core/identity.ts';
import { mergePackCandidatesWithCompletion } from '@mangekyo/module-plan/views/organizer-slice';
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

it('MAN-378 三条错因不挤掉考前防雷主题', () => {
  const mistakeCrystals = ['a', 'b', 'c'].map(rule => ({ factId: rule, rule }));
  const items = examPocketNotes({ day: '2026-12-07', mistakeCrystals, examTaperTopics: { pocketTopics: ['平行'] } });
  expect(items).toHaveLength(3);
  expect(items.map(item => item.title)).toContain('平行');
});

it('MAN-378 独立作答覆盖不完整时保留观测，不推断掌握或薄弱', () => {
  expect(reviewEvidence({ independentCount: 0, status: 'unknown' })).toEqual({ state: 'unknown' });
  expect(reviewEvidence({ independentCount: 1, status: 'unknown' })).toEqual({ state: 'observed' });
  expect(reviewEvidence({ independentCount: 1, status: 'weak' })).toEqual({ state: 'observed', condition: 'shaky' });
});

it('PRD §9.10 retains Today and judgments when its model effects fail', () =>
  withPrdKernel(async ({ learner, database, prepare, grade, readCurrent }) => {
    const now = '2026-11-29T00:00:00.000Z';
    const gradeCandidate = await prepare(grade.type, () => ({ score: 1 }));
    expect(await gradeCandidate.submit()).toMatchObject({ kind: 'effective' });
    for (const label of ['assessment', 'planning', 'teaching']) {
      const unavailable = await runEffect(database, { learner, ownerKind: 'session', ownerId: newUlid(), stepKey: 'once', label, input: null },
        async () => { throw new Error('provider unreachable'); });
      expect(unavailable.kind).toBe('unknown');
    }
    const judgment = await readCurrent(grade.type);
    expect(judgment?.snapshot.outcome).toEqual({ kind: 'value', value: { score: 1 } });
    const plan = await loadStudioTestModule('plan');
    const scheduler = loadedDeriver<unknown, TodayInput, TodayPlan>(plan, `${planTodayDeriver}@1`, 'plan.today');
    const result = await scheduler.derive({
      now, timeZone: 'UTC', constraints: { budget_min: 15, locks: [], deadlines: [] }, includeBuiltinPacks: false,
      candidates: mergePackCandidatesWithCompletion(new Set(), now.slice(0, 10)),
    });
    if (result.kind !== 'value') throw new Error('今天没有返回排程');
    const today = result.value;
    expect(today.items.length).toBeGreaterThan(0);
    expect(today.items[0]?.candidate.open?.kind).toBe('pack');
  }));

it('PRD §9.5 keeps lost provider results unknown and replays without a second charge', () =>
  withPrdKernel(async ({ learner, database }) => {
    const request = { learner, ownerKind: 'session', ownerId: newUlid(), stepKey: 'once', label: 'model', input: null } as const;
    const charges: string[] = [];
    const send = async (providerEffectId: string) => {
      charges.push(providerEffectId);
      throw new Error('connection lost after charge');
    };
    const first = await runEffect(database, request, send);
    expect(first).toEqual({ kind: 'unknown', providerEffectId: charges[0] });
    expect(await runEffect(database, request, send)).toEqual(first);
    expect(charges).toHaveLength(1);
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

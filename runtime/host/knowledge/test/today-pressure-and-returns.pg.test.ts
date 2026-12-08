import { expect } from 'vitest';
import { materialType } from '../../../../modules/content/views/text-material.ts';
import { captureIntakeCommand, retainedWithoutExtraction } from '../../../../modules/capture/views/intake-document.ts';
import { setWorkspaceTeachingCommand } from '../../../../modules/activity/workspace-values.ts';
import { stableId } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { openOrganizer } from '../organizer.ts';

studioPgTest('Today keeps manual work and opens only the latest returned paper and its authorized correction', async db => {
  const [activity, plan, capture, content] = await loadStudioTestModules('activity', 'plan', 'capture', 'content');
  const hooks = { onFactsChanged: async () => {} };
  const { send } = studioTestCommands(db, [activity, plan, capture, content], 'today-return', 'storage', {
    hooks, crossModuleWrites: { [captureIntakeCommand]: { create: [materialType] } },
  });
  let now = '2026-12-09T10:00:00Z';
  const organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => now);
  const today = (reducedPressure = '0') => organizer.today(new URLSearchParams({ timeZone: 'UTC', reducedPressure }));
  for (const date of ['2026-12-01', '2026-12-06']) {
    await organizer.rule({ requestId: 'exam-' + date, expectedRev: null, data: { kind: 'exam', date, scope: [], weights: [] } });
  }

  async function returnPaper(key: string, savedAt: string, purposePreset: 'save_only' | 'learning') {
    const materialId = stableId('material', key);
    const paperId = stableId('workbook', key);
    const attemptId = stableId('attempt', key);
    const title = '【考后封存】' + key;
    await send(captureIntakeCommand, 'capture-' + key, {
      materialId, intakeId: stableId('intake-document', materialId), title, savedAt, purposePreset,
      original: { name: 'paper.png', mediaType: 'image/png', size: 64, sha256: 'a'.repeat(64) },
      extraction: retainedWithoutExtraction,
    });
    await send('activity.saveWorkbookPaper', 'paper-' + key, { id: paperId, data: { materialId, title, savedAt,
      questions: [{ id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null, explanation: null }] } });
    await send(setWorkspaceTeachingCommand, 'authorize-' + key, { id: paperId, expectedRev: 1, enabled: true });
    await send('activity.submitWorkbookAttempt', 'attempt-' + key, { id: attemptId, data: {
      paperId, requestId: 'attempt-' + key, submittedAt: savedAt, answers: { q1: '9' },
    } });
    return { materialId, paperId, attemptId };
  }

  await returnPaper('old', '2026-12-02T12:00:00.000Z', 'learning');
  const current = await returnPaper('current', '2026-12-08T11:00:00.000Z', 'learning');
  const regular = await today();
  const calmer = await today('1');
  expect(regular.items.length).toBeGreaterThan(0);
  expect(calmer).toMatchObject({ items: [], manualItems: regular.items, protectedItems: regular.protectedItems });
  expect(calmer.postExamAutopsy).toMatchObject({
    state: 'window', examDate: '2026-12-06', returnedCount: 1,
    originalHref: '/materials/saved/' + current.materialId,
    correction: { href: '/papers/' + current.paperId + '?from=%2Ftoday&attempt=' + current.attemptId + '&item=q1' },
  });

  const sealed = await returnPaper('sealed', '2026-12-08T13:00:00.000Z', 'save_only');
  expect((await today()).postExamAutopsy).toMatchObject({
    state: 'window', returnedCount: 2, originalHref: '/materials/saved/' + sealed.materialId, correction: null,
  });
  now = '2026-12-11T10:00:00Z';
  expect((await today()).postExamAutopsy).toMatchObject({ state: 'archived', correction: null });
});

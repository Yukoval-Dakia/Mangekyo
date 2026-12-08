import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { captureSourceCommand } from '../../../../modules/capture/source.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { extractRecentSchoolIngests, openStrategicAlignment } from '../strategic-alignment.ts';

it('serializes strategic patches, rejects stale revisions and undoes through the committed receipt', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const first = openStrategicAlignment(db);
    const second = openStrategicAlignment(db);
    await Promise.all([
      first.saveTriage({ scopeId: 'math', tier: 'focus' }),
      second.saveTriage({ scopeId: 'chemistry', tier: 'focus' }),
    ]);
    expect((await first.getAlignment()).triagePolicy.entries.map(row => row.scopeId).sort()).toEqual(['chemistry', 'math']);
    const saved = await first.saveCampaign({ phase: 'shield', expectedRev: null });
    await expect(second.saveCampaign({ phase: 'reset', expectedRev: null })).rejects.toMatchObject({ status: 409 });
    const later = await second.saveCampaign({ phase: 'reset', expectedRev: 1 });
    const undo = (undoToken: string) => openStrategicAlignment(db).saveCampaign({ action: 'undo', undoToken });
    if (!('undoToken' in saved) || typeof saved.undoToken !== 'string' ||
        !('undoToken' in later) || typeof later.undoToken !== 'string') throw new Error('Missing strategic undo receipt');
    await expect(undo(saved.undoToken)).rejects.toMatchObject({ status: 409 });
    expect((await undo(later.undoToken)).campaignArc.phase).toBe('shield');
    expect((await db.query("SELECT type FROM commands WHERE type LIKE 'plan.%' ORDER BY tick DESC LIMIT 1")).rows)
      .toEqual([{ type: 'plan.undoStrategicAlignment' }]);
  }, { postgres: Boolean(testDatabaseUrl) });
});

it('detects SchoolPulse high-frequency chapters from real capture.source and workbookAttempt facts without double-counting', async () => {
  const deduped = extractRecentSchoolIngests([
    { id: 'mat-1', type: 'activity.textMaterial', data: { title: '数列', savedAt: '2026-05-08T08:00:00.000Z' } },
    {
      id: 'paper-1',
      type: 'activity.workbookPaper',
      data: { title: '数列', materialId: 'mat-1', savedAt: '2026-05-08T08:01:00.000Z', questions: [{ id: 'q1' }] },
    },
    {
      id: 'att-1',
      type: 'activity.workbookAttempt',
      data: {
        paperId: 'paper-1',
        submittedAt: '2026-05-08T09:00:00.000Z',
        paper: { title: '数列', materialId: 'mat-1', questions: [{ id: 'q1' }] },
      },
    },
  ]);
  expect(deduped).toHaveLength(1);
  expect(deduped[0]).toMatchObject({ id: 'att-1', chapterId: '数列', sourceKind: 'paper', itemCount: 1 });

  await withLearnerDatabase(studioLearner, async db => {
    const [activity, capture] = await loadStudioTestModules('activity', 'capture');
    const { send } = studioTestCommands(db, [activity, capture], 'school-pulse', 'storage');
    const sourceId1 = stableId('src', 'seq-1');
    const paperId = stableId('paper', 'seq-1');
    const attemptId = stableId('attempt', 'seq-1');

    await send(captureSourceCommand, 'ingest-seq-1', {
      id: sourceId1,
      purpose: ['storage'],
      envelope: {
        kind: 'text',
        occurredAt: '2026-05-08T09:00:00.000Z',
        recordedAt: '2026-05-08T09:00:00.000Z',
        retentionPolicy: 'retained',
        originals: [],
        unit: { kind: 'capture', title: '数列', blocks: [] },
      },
    });
    await send('activity.saveWorkbookPaper', 'save-paper-seq', {
      id: paperId,
      data: {
        materialId: null,
        title: '数列',
        savedAt: '2026-05-09T08:00:00.000Z',
        questions: [{ id: 'q1', kind: 'numeric', prompt: '1+2=?', answer: 3, tolerance: 0, unit: null, explanation: null }],
      },
    });
    await send('activity.submitWorkbookAttempt', 'submit-attempt-seq', {
      id: attemptId,
      data: { paperId, requestId: 'req-seq-attempt-1', submittedAt: '2026-05-09T10:00:00.000Z', answers: { q1: '3' } },
    });

    const service = openStrategicAlignment(db, { now: () => '2026-05-10T12:00:00.000Z' });
    const snap = await service.getAlignment();
    expect(snap.schoolPulse.activeChapterId).toBe('数列');
    expect(snap.schoolPulse.autoRelievedChapterIds).toEqual(['数列']);
    expect(snap.schoolPulse.relievedChapters[0]?.hitsLast5d).toBe(2);
  }, { postgres: Boolean(testDatabaseUrl) });
});

it('commits real policy/phase state changes on action=decide and atomically reverts both decision and state on undo', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const service = openStrategicAlignment(db, { now: () => '2026-06-08T09:00:00.000Z' });
    await service.saveCampaign({
      exams: [{ ref: 'final-1', date: '2026-06-20', title: '期末大考', major: true }],
      weeklyAvailableHours: 4,
      weeksRemaining: 2,
    });
    await service.saveTriage({ subjectId: 'math', label: '数学', posture: 'attack', requiredHours: 10 });
    await service.saveTriage({ subjectId: 'bio', label: '生物', posture: 'attack', requiredHours: 10 });

    const before = await service.getAlignment();
    expect(before.capacityLedger.status).toBe('overbooked');
    expect(before.alignmentBrief?.inflection).toBe('capacity_bankruptcy');
    const brief = before.alignmentBrief!;
    const optA = brief.actions.find(a => a.id === 'optionA')!;

    const decided = await service.saveCampaign({ action: 'decide', briefId: brief.id, decision: optA.id });
    if (!('undoToken' in decided) || typeof decided.undoToken !== 'string') throw new Error('Missing decide undo receipt');
    const targetAfter = decided.capacityLedger.subjectSummaries.find(s => s.subjectId === optA.payload.subjectId);
    expect(targetAfter?.posture).toBe(optA.payload.posture);
    expect(decided.capacityLedger.status).toBe('healthy');
    expect(decided.alignmentBrief?.id).not.toBe(brief.id);

    const undone = await service.saveCampaign({ action: 'undo', undoToken: decided.undoToken });
    const targetReverted = undone.capacityLedger.subjectSummaries.find(s => s.subjectId === optA.payload.subjectId);
    expect(targetReverted?.posture).toBe('attack');
    expect(undone.capacityLedger.status).toBe('overbooked');
    expect(undone.alignmentBrief?.id).toBe(brief.id);

    const phaseDecided = await service.saveCampaign({
      action: 'decide',
      briefId: 'align:d14_converge:final-1',
      decision: 'confirm-converge',
      phase: 'converge',
    });
    expect(phaseDecided.campaignArc.phase).toBe('converge');
    expect(phaseDecided.campaignArc.source).toBe('manual');
  }, { postgres: Boolean(testDatabaseUrl) });
});

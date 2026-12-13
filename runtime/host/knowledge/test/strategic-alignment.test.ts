import { expect, it } from 'vitest';
import { factId, type Revision } from '../../../../kernel/src/declarations/ids.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { captureSourceCommand } from '@mangekyo/module-capture/views/source';
import { completeVisionExtraction, captureIntakeCommand } from '@mangekyo/module-capture/views/intake-document';
import { parseStructuredPaperOcr } from '@mangekyo/module-capture/views/vision-paper-ocr';
import { applySchoolPulseRelief } from '@mangekyo/module-plan/views/school-pulse';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { seedDerivationSlot, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openPacketTriageService } from '../packet-triage.ts';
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

it('MAN-312 数字卷和重复提交不计入校内进度，关联的纸卷原件只计一次', () => {
  const savedAt = '2026-05-08T08:00:00.000Z';
  const paper = { title: '数列模拟卷', materialId: 'mat-1', savedAt, questions: Array(12).fill({}) };
  const rows = [
    { id: 'mat-1', type: 'activity.textMaterial', data: { title: paper.title, savedAt } },
    { id: 'paper-1', type: 'activity.workbookPaper', data: paper },
    ...['a1', 'a2'].map(id => ({
      id, type: 'activity.workbookAttempt', data: { paperId: 'paper-1', submittedAt: savedAt, paper },
    })),
  ];
  expect(extractRecentSchoolIngests(rows)).toEqual([]);
  const scan = {
    id: 'scan', type: 'activity.intakeDocument', data: {
      materialId: 'mat-1', original: { mediaType: 'application/pdf' },
      extraction: { drafts: { schoolScene: 'exam_paper', chapterId: '数列', questions: [{}] } },
    },
  };
  expect(extractRecentSchoolIngests([...rows, scan])).toEqual([
    { id: 'mat-1', chapterId: '数列', chapterLabel: paper.title, ingestedAt: savedAt, sourceKind: 'paper', itemCount: 1 },
  ]);
});

it('MAN-312 文本、普通 PDF 和线上答卷附件不能凭标题或文件格式触发减负', () => {
  const recordedAt = '2026-05-08T09:00:00.000Z';
  const unit = { title: '数列模拟卷', blocks: [] };
  const capture = { recordedAt, unit, originals: [{ mediaType: 'image/jpeg' }] };
  expect(extractRecentSchoolIngests([
    { id: 'text', type: 'capture.source', data: { kind: 'text', recordedAt, unit, originals: [] } },
    { id: 'attachment', type: 'capture.source', data: { ...capture, kind: 'photo', workbookAttachment: { paperId: 'p' } } },
    { id: 'pdf', type: 'capture.source', data: {
      kind: 'pdf', recordedAt, unit: { title: '读书摘记', blocks: [] }, originals: [{ mediaType: 'application/pdf' }],
    } },
    { id: 'notes', type: 'activity.intakeDocument', data: {
      title: '数列模拟卷', savedAt: recordedAt, original: { mediaType: 'text/plain' },
    } },
  ])).toEqual([]);
});

it('MAN-312 线上交两次卷不减负，同章纸卷回传达到阈值后才减负', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, capture] = await loadStudioTestModules('activity', 'capture');
    const { send } = studioTestCommands(db, [activity, capture], 'school-pulse', 'storage');
    const paperId = stableId('paper', 'seq-1');
    const service = openStrategicAlignment(db, { now: () => '2026-05-10T12:00:00.000Z' });
    await send('activity.saveWorkbookPaper', 'save-paper-seq', {
      id: paperId,
      data: {
        materialId: null,
        title: '数列',
        savedAt: '2026-05-09T08:00:00.000Z',
        questions: [{ id: 'q1', kind: 'numeric', prompt: '1+2=?', answer: 3, tolerance: 0, unit: null, explanation: null }],
      },
    });
    for (const n of [1, 2]) {
      await send('activity.submitWorkbookAttempt', 'submit-seq-' + n, {
        id: stableId('attempt', 'seq-' + n),
        data: { paperId, requestId: 'req-seq-' + n, submittedAt: '2026-05-09T10:00:00.000Z', answers: { q1: '3' } },
      });
    }
    const digital = await service.getAlignment();
    expect(digital.schoolPulse).toMatchObject({ activeChapterId: null, autoRelievedChapterIds: [], relievedChapters: [] });
    expect(applySchoolPulseRelief([{ id: 'extra', chapterId: '数列' }], digital.schoolPulse).kept).toHaveLength(1);

    for (const n of [1, 2]) {
      const id = stableId('src', 'seq-' + n);
      await send(captureSourceCommand, 'return-seq-' + n, {
        id, purpose: ['storage'],
        envelope: {
          kind: 'paper-return', occurredAt: null, recordedAt: '2026-05-09T11:00:00.000Z', retentionPolicy: 'retained',
          originals: [{ name: 'seq.jpg', mediaType: 'image/jpeg', size: 2048, sha256: String(n).repeat(64), blobRef: id }],
          unit: { kind: 'capture', title: '数列', blocks: [] },
        },
      });
      if (n === 1) expect((await service.getAlignment()).schoolPulse.relievedChapters).toEqual([]);
    }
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

it('MAN-59 板书、作业单和目录照片驱动校内减负、先修铺路和纸质划题路线', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [capture, content] = await loadStudioTestModules('capture', 'content');
    const { send } = studioTestCommands(db, [capture, content], 'photo-pulse', 'storage', {
      crossModuleWrites: { [captureIntakeCommand]: { create: ['activity.textMaterial'] } },
    });
    const orig = (name: string, fill: string) => ({ name, mediaType: 'image/jpeg', size: 2048, sha256: fill.repeat(64) });

    // 1. Photograph textbook TOC (syllabus_toc) -> populates chapterSequence
    const tocOcr = parseStructuredPaperOcr({
      version: 'vision-paper-ocr-v1', paperTitle: '高二数学目录', schoolScene: 'syllabus_toc',
      chapterSequence: [
        { id: '函数基础', title: '第1章 函数基础' },
        { id: '数列', title: '第2章 数列' },
        { id: '导数及其应用', title: '第3章 导数及其应用' },
      ],
      questions: [], freeformText: null, warnings: [],
    });
    await send(captureIntakeCommand, 'photo-toc', {
      materialId: stableId('mat', 'toc'), intakeId: stableId('intake', 'toc'),
      title: '高二数学目录', savedAt: '2026-05-07T08:00:00.000Z', requestedExtraction: 'vision_llm',
      original: orig('toc.jpg', '1'), extraction: completeVisionExtraction(tocOcr, 1),
    });

    // 2. Photograph classroom blackboard (blackboard) on 数列
    const boardOcr = parseStructuredPaperOcr({
      version: 'vision-paper-ocr-v1', paperTitle: '数学课堂板书', schoolScene: 'blackboard',
      chapterId: '数列', chapterTitle: '第2章 数列',
      questions: [], freeformText: '等差数列通项与前 n 项和推导', warnings: [],
    });
    await send(captureIntakeCommand, 'photo-board', {
      materialId: stableId('mat', 'board'), intakeId: stableId('intake', 'board'),
      title: '数学课堂板书', savedAt: '2026-05-08T10:00:00.000Z', requestedExtraction: 'vision_llm',
      original: orig('board.jpg', '2'), extraction: completeVisionExtraction(boardOcr, 1),
    });

    // 3. Photograph homework_sheet on 数列 with P32 第 1、2、4 题
    const hwMatId = stableId('mat', 'hw');
    const hwOcr = parseStructuredPaperOcr({
      version: 'vision-paper-ocr-v1', paperTitle: '数列晚自习作业单', schoolScene: 'homework_sheet',
      chapterId: '数列', chapterTitle: '第2章 数列',
      paperPageRoute: [{ pageNumber: 32, items: ['1', '2', '4'], note: '必做' }],
      questions: [
        { number: '1', questionType: 'calculation', stem: '求等差数列第 5 项', conceptTags: ['等差数列通项'] },
        { number: '2', questionType: 'calculation', stem: '用错位相减求数列前 n 项和', conceptTags: ['错位相减'] },
        {
          number: '4', questionType: 'calculation', stem: '裂项相消求分式数列和', conceptTags: ['裂项相消'],
          redInk: { verdict: 'wrong', marks: ['×'], correction: '注意系数 1/2', score: '0' },
        },
      ],
      freeformText: null, warnings: [],
    });
    await send(captureIntakeCommand, 'photo-hw', {
      materialId: hwMatId, intakeId: stableId('intake', 'hw'),
      title: '数列晚自习作业单', savedAt: '2026-05-09T18:00:00.000Z', requestedExtraction: 'vision_llm',
      original: orig('hw.jpg', '3'), extraction: completeVisionExtraction(hwOcr, 1),
    });

    // 4. Seed real observed learner cognition@6.1 mastery: 函数基础 weak, 错位相减 weak, 等差数列通项 steady (92%)
    const basisId = factId(stableId('m59', 'att-basis'));
    await studioHost(db).lockedTx(tx =>
      tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, basisId, 'activity.workbookAttempt', {
          paperId: stableId('m59', 'p1'), submittedAt: '2026-05-01T08:00:00.000Z', feedback: [],
        }, ['storage', 'teaching']);
        await seedDerivationSlot(tx, tick, {
          id: stableId('m59', 'cog-slot'), slotType: 'learner.cognition', slotKey: 'global',
          deriver: 'learner/cognition@6.1', pending: 'none',
          value: {
            kind: 'value',
            value: {
              method_version: 'cognition@6.1',
              beliefs_v2: [
                { kc_id: '函数基础', state: 'observed', r_now: 0.34, control_state: { n_indep: 3 } },
                { kc_id: '错位相减', state: 'observed', r_now: 0.42, control_state: { n_indep: 2 } },
                { kc_id: '等差数列通项', state: 'observed', r_now: 0.92, control_state: { n_indep: 4 } },
              ],
            },
          },
          manifest: {
            version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
            inputs: [{ kind: 'fact', id: basisId, rev: 1 as Revision, accessEpoch: '0', mode: 'following' }],
          },
        });
      }),
    );

    const service = openStrategicAlignment(db, { now: () => '2026-05-10T12:00:00.000Z' });
    const snap = await service.getAlignment();

    // SchoolPulse activeChapterId, relievedChapters (matching applySchoolPulseRelief), nextChapterId, lookaheadPaving
    expect(snap.schoolPulse.activeChapterId).toBe('数列');
    expect(snap.schoolPulse.autoRelievedChapterIds).toEqual(['数列']);
    expect(snap.schoolPulse.relievedChapters[0]?.hitsLast5d).toBeGreaterThanOrEqual(2);
    const relieved = applySchoolPulseRelief(
      [{ id: 'extra-seq', chapterId: '数列', kind: 'review' }, { id: 'hw-seq', chapterId: '数列', kind: 'schoolwork' }],
      snap.schoolPulse,
    );
    expect(relieved.relieved.map(i => i.id)).toEqual(['extra-seq']);
    expect(relieved.kept.map(i => i.id)).toEqual(['hw-seq']);
    expect(snap.schoolPulse.nextChapterId).toBe('导数及其应用');
    expect(snap.schoolPulse.lookaheadPaving).toMatchObject([
      { conceptId: '函数基础', upcomingChapterId: '导数及其应用', leadWindow: '48h_to_7d' },
    ]);

    // Paper page routes projected onto both top-level snapshot & schoolPulse
    expect(snap.paperPageRoutes).toHaveLength(1);
    expect(snap.schoolPulse.paperPageRoutes).toEqual(snap.paperPageRoutes);
    expect(snap.paperPageRoutes[0]).toMatchObject({
      materialId: hwMatId, pageNumber: 32, mustDoItems: ['2', '4'], skippedItems: ['1'],
      summary: 'P32: 做 第2、4题（跳过 第1题）',
    });

    // PacketTriage service also emits formatted paperRouteSummary grouped by pageNumber
    const triageSvc = openPacketTriageService({ db, now: () => '2026-05-10T12:00:00.000Z' });
    const triaged = await triageSvc.triagePacket({
      packetId: hwMatId, title: '数列晚自习作业单',
      items: [
        { id: 'q1', pageNumber: 32, numberLabel: '第1题', stem: '求等差数列第 5 项', kcIds: ['等差数列通项'] },
        { id: 'q2', pageNumber: 32, numberLabel: '第2题', stem: '错位相减求和', kcIds: ['错位相减'] },
        { id: 'q4', pageNumber: 32, numberLabel: '第4题', stem: '裂项相消求和', faultPatternMatched: true },
      ],
      kcMastery: {
        '等差数列通项': { kcId: '等差数列通项', state: 'observed', r_now: 0.92, n_indep: 4 },
        '错位相减': { kcId: '错位相减', state: 'observed', r_now: 0.42, n_indep: 2 },
      },
    });
    expect(triaged?.paperRouteSummary).toBe('P32: 做 第2、4题（跳过 第1题）');
  }, { postgres: Boolean(testDatabaseUrl) });
});

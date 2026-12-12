import { expect, it } from 'vitest';
import { factId, type Revision, type Tick } from '@mangekyo/kernel/host-api';
import type { LoadedModule } from '../../../../kernel/src/loader.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { workbookPaperType, workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import alignAppealGradeCmd from '../../../../modules/learner/commands/align-workbook-appeal-grade-purpose.ts';
import resolveAppealCmd from '../../../../modules/learner/commands/resolve-workbook-appeal.ts';
import submitAppealCmd from '../../../../modules/learner/commands/submit-workbook-appeal.ts';
import workbookAppealGradeFact from '../../../../modules/learner/facts/workbook-appeal-grade.ts';
import workbookGradeAppealFact from '../../../../modules/learner/facts/workbook-grade-appeal.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { loadPaperHintsAndTakeaways, openTakeaway } from '../takeaway.ts';
import { openWorkbookAppealHost } from '../workbook-appeal.ts';
import { openWorkbook } from '../workbook.ts';

const appealLearnerModule: LoadedModule = {
  definition: { name: 'learner', version: '1', owns: [], reads: [], slots: [] } as unknown as LoadedModule['definition'],
  facts: new Map<string, Record<string, unknown>>([
    [workbookGradeAppealFact.type, workbookGradeAppealFact as unknown as Record<string, unknown>],
    [workbookAppealGradeFact.type, workbookAppealGradeFact as unknown as Record<string, unknown>],
  ]),
  commands: new Map<string, Record<string, unknown>>([
    [submitAppealCmd.type, submitAppealCmd as unknown as Record<string, unknown>],
    [resolveAppealCmd.type, resolveAppealCmd as unknown as Record<string, unknown>],
    [alignAppealGradeCmd.type, alignAppealGradeCmd as unknown as Record<string, unknown>],
  ]),
  derivers: new Map(),
  slots: new Map(),
};

it('isolates takeaways across A/B papers with same itemId q1, allows subjective takeaways, and populates compare fields', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const activity = await studioModule('activity');
    const host = studioHost(db);
    const workbook = openWorkbook(db, activity, { onResearchFactsChanged: async () => {} });
    const takeaways = openTakeaway(db, activity);

    const paperA = await workbook.save({
      requestId: 'man54-paper-a',
      title: 'A 卷',
      questions: [
        { id: 'q1', kind: 'exact', prompt: 'A卷第1题：重力方向？', answers: ['竖直向下'] },
        { id: 'q2', kind: 'rubric', prompt: 'A卷第2题：推导动量守恒', rubric: '写出受力与冲量', rubricVersion: workbookRubricVersion },
      ],
    });
    const paperB = await workbook.save({
      requestId: 'man54-paper-b',
      title: 'B 卷',
      questions: [{ id: 'q1', kind: 'exact', prompt: 'B卷第1题：光速约多少？', answers: ['3e8'] }],
    });

    const attA1 = (await workbook.submit(paperA.id, { requestId: 'man54-att-a1', answers: { q1: '向下', q2: '合外力为零' } })).attempts[0]!;
    const attB1 = (await workbook.submit(paperB.id, { requestId: 'man54-att-b1', answers: { q1: '2e8' } })).attempts[0]!;

    await takeaways.mutate(paperA.id, attA1.id, 'save', { requestId: 'man54-tk-a1', attemptRev: 1, itemId: 'q1', text: 'A卷记：写竖直向下' });
    await takeaways.mutate(paperA.id, attA1.id, 'save', { requestId: 'man54-tk-sub', attemptRev: 1, itemId: 'q2', text: '主观题先声明系统' });

    const hintsA = await host.snapshot(tx => loadPaperHintsAndTakeaways(tx, factId(paperA.id), paperA.questions));
    const hintsB = await host.snapshot(tx => loadPaperHintsAndTakeaways(tx, factId(paperB.id), paperB.questions));
    expect(hintsA.l0Sources.q1).toMatchObject({ sourcePaperId: paperA.id, sourceAttempt: { id: attA1.id, rev: 1 }, sourceItemId: 'q1' });
    expect(hintsB.l0Sources.q1).toBeUndefined();

    const reviewB = await takeaways.read(paperB.id, attB1.id, 'q1') as Record<string, unknown>;
    expect(reviewB.text).toBeUndefined();
    expect(reviewB.submittedAt).toBe(attB1.submittedAt);

    const reviewSub = await takeaways.read(paperA.id, attA1.id, 'q2') as Record<string, unknown>;
    expect(reviewSub).toMatchObject({ itemId: 'q2', text: '主观题先声明系统', submittedAt: attA1.submittedAt });
    expect(typeof reviewSub.takeawaySavedAt).toBe('string');

    const attA2 = (await workbook.submit(paperA.id, { requestId: 'man54-att-a2', answers: { q1: '水平', q2: '再写一次' } })).attempts[0]!;
    const reviewA2 = await takeaways.read(paperA.id, attA2.id, 'q1') as Record<string, unknown>;
    expect(reviewA2).toMatchObject({
      itemId: 'q1',
      result: 'incorrect',
      text: 'A卷记：写竖直向下',
      submittedAt: attA2.submittedAt,
    });
    expect(typeof reviewA2.takeawaySavedAt).toBe('string');

    const sharedSourceId = factId(stableId('man54-shared-q'));
    await host.lockedTx(tx =>
      tx.withLearnerWrite(tick =>
        seedStudioFact(
          tx,
          tick,
          sharedSourceId,
          workspaceEntryType,
          { kind: 'question', title: '同源题', body: '牛顿第一定律作者', answer: '牛顿', tags: [], links: [], basis: [] },
          ['storage', 'teaching'],
        ),
      ),
    );
    const paperC1 = await workbook.save({
      requestId: 'man54-paper-c1',
      title: '同源卷1',
      questions: [{ id: 'q1', kind: 'exact', prompt: '牛顿第一定律作者', answers: ['牛顿'], sourceQuestionRef: { id: sharedSourceId, rev: 1 } }],
    });
    const paperC2 = await workbook.save({
      requestId: 'man54-paper-c2',
      title: '同源卷2',
      questions: [
        { id: 'q1', kind: 'exact', prompt: '无关占位题', answers: ['无关'] },
        { id: 'q2', kind: 'exact', prompt: '牛顿第一定律作者', answers: ['牛顿'], sourceQuestionRef: { id: sharedSourceId, rev: 1 } },
      ],
    });
    const attC1 = (await workbook.submit(paperC1.id, { requestId: 'man54-att-c1', answers: { q1: '伽利略' } })).attempts[0]!;
    await takeaways.mutate(paperC1.id, attC1.id, 'save', { requestId: 'man54-tk-c1', attemptRev: 1, itemId: 'q1', text: '看清第一定律作者' });
    const hintsC2 = await host.snapshot(tx => loadPaperHintsAndTakeaways(tx, factId(paperC2.id), paperC2.questions));
    expect(hintsC2.l0Sources.q1).toBeUndefined();
    expect(hintsC2.l0Sources.q2).toMatchObject({ sourcePaperId: paperC1.id, sourceAttempt: { id: attC1.id, rev: 1 }, sourceItemId: 'q1' });
  }, { postgres: false });
}, 25_000);

it('resolves deterministic appeals offline without LLM and runs public-only code samples', async () => {
  const cfg = openStudioTestConfig('mangekyo-man54-appeal-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
  try {
    await withLearnerDatabase(studioLearner, async db => {
      const activity = await studioModule('activity');
      const workbook = openWorkbook(db, activity, { onResearchFactsChanged: async () => {} });
      const seenCaseIds: string[] = [];
      const appealHost = openWorkbookAppealHost(db, undefined, {
        learnerModule: appealLearnerModule,
        runCodeSandbox: async req => {
          seenCaseIds.push(...req.cases.map(c => c.caseId));
          return {
            executorKind: 'isolated-code-sandbox',
            language: req.language,
            results: req.cases.map(c => ({ caseId: c.caseId, status: 'passed', actualOutput: '6', stderr: '' })),
          };
        },
      });

      const paper = await workbook.save({
        requestId: 'man54-offline-appeal-paper',
        title: '离线申诉卷',
        questions: [
          { id: 'q1', kind: 'numeric', prompt: '2 + 3 = ?', answer: 5, tolerance: 0, unit: null },
          { id: 'q2', kind: 'rubric', prompt: '解释惯性', rubric: '提到质量', rubricVersion: workbookRubricVersion },
        ],
      });
      const att = (await workbook.submit(paper.id, { requestId: 'man54-offline-att', answers: { q1: '9', q2: '因为运动' } })).attempts[0]!;

      const det = await appealHost.write(paper.id, att.id, { itemId: 'q1', reason: '请按冻结答案核对' }, 'req-appeal-det', '0', 'appeal');
      expect(det).toMatchObject({
        status: 'resolved',
        resolution: { outcome: 'upheld', verdict: 'incorrect', model: 'frozen-workbook-rules' },
      });
      expect(await appealHost.reevaluate(paper.id, att.id, 'q1', '0')).toEqual(det);
      expect((await workbook.get(paper.id)).attempts[0]?.rev).toBe(att.rev);

      const sub = await appealHost.write(paper.id, att.id, { itemId: 'q2', reason: '请复核主观分' }, 'req-appeal-sub', '0', 'appeal');
      expect(sub).toMatchObject({ status: 'pending' });
      expect((await appealHost.get(paper.id, att.id)).appeals).toEqual({ q1: det, q2: expect.objectContaining({ status: 'pending' }) });

      const codePaperId = factId(stableId('man54-code-paper'));
      const codeAssetId = factId(stableId('man54-code-asset'));
      const codePaper = {
        title: '代码试跑卷',
        materialId: null,
        savedAt: '2026-12-01T00:00:00.000Z',
        questions: [{
          id: 'q1', kind: 'bank', prompt: '求和', sourceQuestionRef: { id: codeAssetId, rev: 1 },
          sourceAccessEpoch: '0', sourceBasis: [], verification: {}, sharedMaterials: [], explanation: null,
        }],
        assessmentRelease: {
          releaseRef: { id: codePaperId, rev: 1 as Revision },
          items: [{
            itemId: 'q1',
            slots: [{ slotId: 'code', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
            criteria: [{
              criterionId: 'tests',
              inputs: [{ slotId: 'code', path: '' }],
              maximum: 4,
              missingEvidence: 'insufficient-evidence',
              evaluator: { id: 'code-test-suite', version: '1' },
              source: { kind: 'product-rubric', ref: { id: codeAssetId, rev: 1 } },
              parameters: {
                language: 'python',
                limits: { timeoutMs: 2000, memoryMb: 64, maxOutputBytes: 2048 },
                cases: [
                  { caseId: 'pub-1', input: '3\n', expectedOutput: '6', weight: 1 },
                  { caseId: 'hid-1', input: '5\n', expectedOutput: '15', weight: 1, hidden: true },
                ],
              },
            }],
          }],
        },
      };
      await studioHost(db).lockedTx(tx =>
        tx.withLearnerWrite(tick => seedStudioFact(tx, tick, codePaperId, workbookPaperType, codePaper, ['storage', 'teaching'])),
      );
      const sampleRes = await appealHost.runPublicSample(codePaperId, 'q1', { answer: 'print(6)' });
      expect(sampleRes).toMatchObject({ available: true, publicCaseCount: 1 });
      expect(seenCaseIds).toEqual(['pub-1']);
      expect(JSON.stringify(sampleRes)).not.toContain('hid-1');
    }, { postgres: false });
  } finally {
    cfg.close();
  }
}, 25_000);

it('enriches workbook.review() entries with recurringErrorCluster across distinct papers', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const activity = await studioModule('activity');
    const conceptId = factId(stableId('man54-concept'));
    const q1Src = factId(stableId('man54-src-1'));
    const q2Src = factId(stableId('man54-src-2'));
    await studioHost(db).lockedTx(tx =>
      tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, conceptId, 'content.asset', { kind: 'concept', canonicalName: '牛顿第二定律' }, ['storage', 'teaching']);
        await seedStudioFact(tx, tick, q1Src, 'content.asset', { kind: 'question', prompt: '题1' }, ['storage', 'teaching']);
        await seedStudioFact(tx, tick, q2Src, 'content.asset', { kind: 'question', prompt: '题2' }, ['storage', 'teaching']);
      }),
    );

    const w = (id: string, type: string, mode: 'following' | 'pinned' = 'following') => ({
      learner: studioLearner, id: factId(id), rev: 1 as Revision, accessEpoch: '0' as Tick, type, mode,
    });
    const baseWb = openWorkbook(db, activity, { onResearchFactsChanged: async () => {} });
    const p1 = await baseWb.save({
      requestId: 'man54-rev-p1', title: '第一次错题卷',
      questions: [{ id: 'q1', kind: 'numeric', prompt: '1+1=?', answer: 2, tolerance: 0 }],
    });
    const p2 = await baseWb.save({
      requestId: 'man54-rev-p2', title: '第二次错题卷',
      questions: [{ id: 'q1', kind: 'numeric', prompt: '2+2=?', answer: 4, tolerance: 0 }],
    });
    const a1 = (await baseWb.submit(p1.id, { requestId: 'man54-rev-a1', answers: { q1: '9' } })).attempts[0]!;
    const a2 = (await baseWb.submit(p2.id, { requestId: 'man54-rev-a2', answers: { q1: '9' } })).attempts[0]!;

    const wb = openWorkbook(db, activity, {
      onResearchFactsChanged: async () => {},
      preSubmit: {
        purpose: 'storage',
        openItem: async (_scope, item) => {
          const isFirst = item.submission.id === a1.id;
          const paperId = isFirst ? p1.id : p2.id;
          const srcId = isFirst ? q1Src : q2Src;
          const at = isFirst ? '2026-11-01T08:00:00.000Z' : '2026-11-05T08:00:00.000Z';
          const subW = item.submission;
          return {
            submission: subW,
            itemId: 'q1',
            activity: w(paperId, 'activity.workbookPaper'),
            source: { ref: w(srcId, 'content.asset', 'pinned'), itemId: 'question' },
            grade: subW,
            admittedAt: (isFirst ? '1' : '2') as Tick,
            event: {
              ref: subW.id, rev: subW.rev, occurred_at: at, concept_ids: [conceptId],
              item_novelty: 'same', help_level: 'independent', outcome: 'incorrect', claim_ids: [], error_stage: 'execution',
            },
            basis: [subW],
            evaluation: { ref: subW, concept: w(conceptId, 'content.asset'), basis: [subW] },
          };
        },
      },
    });
    const review = await wb.review();
    const second = review.find(r => r.paperId === p2.id && r.questionId === 'q1');
    expect(second?.recurringErrorCluster).toMatchObject({
      count: 2,
      anchors: [{ sourceLabel: '第一次错题卷', errorStage: 'execution' }],
    });
  }, { postgres: false });
}, 25_000);

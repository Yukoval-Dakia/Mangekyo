import { expect, it } from 'vitest';
import {
  acknowledgeStartedWork, factId, readWork, relayPending, type Db, type FactId, type Revision, type WorkRef,
} from '@mangekyo/kernel/host-api';
import { captureMaterial } from '@mangekyo/module-capture/views/intake-document';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { readVerificationContext, readyVerification, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  displayPaperItems, mutateFactAccess, questionAssessmentContract, simpleQuestionAsset,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioFactEpoch, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openWorkbook } from '../workbook.ts';
import { openWorkbookAssessment, workbookAssessmentSlot } from '../workbook-assessment.ts';
import { w3RoutePack } from '../workbook-backtrace.ts';

const withTestDb = (run: (db: Db) => Promise<void>) =>
  withLearnerDatabase(studioLearner, run, { postgres: Boolean(testDatabaseUrl) });
const DAY_MS = 86_400_000;
const dayOffset = (now: string, days: number) => new Date(Date.parse(now) + days * DAY_MS).toISOString();

async function fixture(db: Db) {
  const [activity, capture, content, learner, plan] = await loadStudioTestModules('activity', 'capture', 'content', 'learner', 'plan');
  const { send } = studioTestCommands(db, [activity, capture, content, learner, plan], 'man251', 'storage', {
    crossModuleWrites: { [captureMaterial]: { create: [materialType] } },
  });
  const id = (key: string) => factId(stableId('man251', key));
  const assessment = openWorkbookAssessment(db);
  const workbook = openWorkbook(db, activity, { assessment });
  const note = id('note');
  await send('activity.saveWorkspaceEntry', 'note', {
    id: note, entry: { kind: 'page', title: '代数笔记', body: '不等式、方程和集合', tags: [], links: [] }, basis: [],
  });
  const concept = async (key: string, title: string) => {
    await send('content.createKnowledgeEntity', key, {
      id: id(key), purpose: 'storage', entity: { kind: 'concept', canonicalName: title, aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: note, rev: 1, accessEpoch: '0' }] },
    });
    return id(key);
  };
  const save = async (key: string, conceptId: FactId, prompt: string, savedAt: string, materialId: FactId | null = null) => {
    const paperId = id(key);
    await send('activity.saveWorkbookPaper', key, {
      id: paperId, data: { title: prompt, materialId, savedAt, questions: [
        { id: 'q1', kind: 'exact', prompt, answers: ['2'], selfCheck: false, conceptIds: [conceptId] },
      ] },
    });
    return paperId;
  };
  const submit = async (key: string, paperId: FactId, submittedAt: string, answer: string) => {
    await displayPaperItems(workbook, paperId, 1, ['q1']);
    await send('activity.submitWorkbookAttempt', key, {
      id: id(key), data: { paperId, requestId: key, submittedAt, answers: { q1: answer } },
    });
    return id(key);
  };
  return { activity, plan, workbook, assessment, send, id, concept, save, submit };
}

it('MAN-251 提交后用不同试卷上的独立错答连起迁移桥，并排除同卷和撤回证据', { timeout: 30_000 }, async () => {
  await withTestDb(async db => {
    const f = await fixture(db);
    const concept = await f.concept('equations', '方程等价变形');
    const now = new Date().toISOString();
    const earlier = dayOffset(now, -12);
    const material = f.id('source');
    await f.send(captureMaterial, 'source', {
      id: material, data: { title: '一元一次方程练习', text: '解方程 3x=6', savedAt: dayOffset(earlier, -1) },
    });
    const oldPaper = await f.save('old-paper', concept, '解方程 3x=6', dayOffset(earlier, -1), material);
    const old = await f.submit('old-attempt', oldPaper, earlier, '1');
    const retry = await f.submit('same-paper-attempt', oldPaper, now, '1');
    const currentPaper = await f.save('current-paper', concept, '解方程 x+4=6', dayOffset(now, -1));
    const { origin, close } = await startStudioHttp(db, { workbook: f.workbook, routePacks: [w3RoutePack(db, f.workbook.issueBank)] });
    const api = studioJsonApi<Record<string, unknown>>(origin, { strict: true });
    const backtrace = (paper: FactId, attempt?: FactId) =>
      api('GET', `/api/papers/${paper}/items/q1/backtrace${attempt ? `?attemptId=${attempt}` : ''}`);
    try {
      expect((await backtrace(currentPaper)).body.transferBridge).toBeUndefined();
      expect((await backtrace(currentPaper, old)).body.transferBridge).toBeUndefined();
      expect(await backtrace(oldPaper, retry)).toMatchObject({
        status: 200, body: { similarMistakes: [{ evidence: { attemptId: old, paperId: oldPaper } }] },
      });
      expect((await backtrace(oldPaper, retry)).body.transferBridge).toBeUndefined();

      const current = await f.submit('current-attempt', currentPaper, now, '1');
      expect(await backtrace(currentPaper, current)).toMatchObject({
        status: 200,
        body: {
          target: { paperId: currentPaper, itemId: 'q1', conceptIds: [concept] },
          transferBridge: { traceTarget: { attemptId: old, paperId: oldPaper, materialId: material, itemId: 'q1' } },
          similarMistakes: expect.arrayContaining([expect.objectContaining({
            evidence: expect.objectContaining({ attemptId: old, paperId: oldPaper, helpExposure: 'none' }),
            inference: expect.objectContaining({ matchBasis: ['concept'] }),
          })]),
        },
      });

      const questionId = f.id('bank-question');
      await f.send('content.saveQuestion', 'bank-question', {
        id: questionId, purpose: 'teaching',
        asset: { ...simpleQuestionAsset('等价变形', '解方程 4x=8'), ...questionAssessmentContract('2') },
      }, 'teaching');
      const { tick, recheck } = await readVerificationContext(db, studioLearner, questionId);
      const releaseRef = { id: questionId, rev: 1 as Revision, accessEpoch: await studioFactEpoch(db)(questionId), recheck };
      const verified = readyVerification(releaseRef, '2');
      await seedVerification(db, studioLearner, releaseRef, tick, 'content/question-verification', verified, true);
      const bank = await studioHost(db).lockedTx(tx => f.workbook.issueBank(tx, {
        requestId: 'mixed-bank-paper',
        draft: { title: '题库练习卷', questions: [
          { sourceQuestionRef: { id: questionId, rev: 1 as Revision }, conceptIds: [concept] },
        ] },
      }));
      await displayPaperItems(f.workbook, bank.id, 1, ['q1']);
      const bankSubmission = await api('POST', `/api/papers/${bank.id}/attempts`, {
        requestId: 'mixed-bank-attempt', answers: { q1: '1' },
      });
      expect(bankSubmission.status).toBe(200);
      const bankAttempt = factId((bankSubmission.body.attempts as { id: string }[])[0]!.id);
      const work: WorkRef[] = [];
      await relayPending(db, async (_, intent) => {
        const started = await acknowledgeStartedWork(db, intent);
        if (started && (await readWork(db, started))?.slotType === workbookAssessmentSlot) work.push(started);
      });
      expect(work).toHaveLength(1);
      await f.assessment.execute(work[0]!);
      expect(await backtrace(bank.id, bankAttempt)).toMatchObject({
        status: 200, body: {
          target: { questionId, paperId: bank.id },
          transferBridge: { traceTarget: { attemptId: old, paperId: oldPaper, itemId: 'q1' } },
        },
      });

      const slip = f.id('slip');
      await f.send('learner.declareCognitiveRebuttal', 'slip', {
        id: slip,
        data: { kind: 'execution_slip', conceptId: concept, targetSubmissionId: `${old}#q1`, declaredAt: new Date().toISOString() },
      });
      expect((await backtrace(currentPaper, current)).body.transferBridge).toBeUndefined();
      await mutateFactAccess(db, slip, { retract: true });
      expect((await backtrace(currentPaper, current)).body.transferBridge).toBeDefined();

      await mutateFactAccess(db, material, { retract: true });
      const revoked = await backtrace(currentPaper, current);
      expect(revoked.body.transferBridge).toBeUndefined();
      expect(JSON.stringify(revoked.body)).not.toContain(old);
    } finally { await close(); }
  });
});

it.each([1, 3])('MAN-251 / MAN-280 考前 %i 天，留神盘、防雷卡与图谱共用实测状态', { timeout: 30_000 }, async days => {
  await withTestDb(async db => {
    const f = await fixture(db);
    const now = new Date().toISOString();
    const fragile = await f.concept('fragile', '不等式换向');
    const fading = await f.concept('fading', '方程移项');
    const unknown = await f.concept('unknown', '集合交集');
    const fadingPaper = await f.save('fading-paper', fading, '解方程 x-3=-1', dayOffset(now, -121));
    await f.submit('fading-attempt', fadingPaper, dayOffset(now, -120), '2');
    for (const [index, prompt] of ['解 -x < -2', '解 -2x < -4', '解 3-x < 1'].entries()) {
      const submittedAt = dayOffset(now, -(3 - index) / 24);
      const paperId = await f.save(`fragile-paper-${index}`, fragile, prompt, dayOffset(submittedAt, -1));
      await f.submit(`fragile-attempt-${index}`, paperId, submittedAt, '1');
    }
    await f.send('plan.saveRule', 'exam', {
      id: f.id('exam'), expectedRev: null, data: {
        kind: 'exam', date: dayOffset(now, days).slice(0, 10), scope: ['不等式换向', '方程移项', '集合交集'], weights: [],
      },
    });
    const python = createPythonDeriverHost();
    try {
      const organizer = openOrganizer(db, f.activity, f.plan, undefined, undefined, undefined, () => now, python);
      const transparency = openTransparency(db, { python, backtrace: () => async () => null });
      const { origin, close } = await startStudioHttp(db, { organizer, transparency });
      try {
        const api = studioJsonApi<Record<string, unknown>>(origin, { strict: true });
        expect(await api('GET', '/api/knowledge/graph')).toMatchObject({
          status: 200,
          body: { nodes: expect.arrayContaining([
            expect.objectContaining({ id: fragile, mastery: expect.objectContaining({ status: 'fragile', independentCount: 3 }) }),
            expect.objectContaining({ id: fading, mastery: expect.objectContaining({ status: 'fading', independentCount: 1 }) }),
            expect.objectContaining({ id: unknown, mastery: expect.objectContaining({ status: 'unknown', independentCount: 0 }) }),
          ]) },
        });
        const today = await api('GET', '/api/today?timeZone=UTC');
        expect(today).toMatchObject({
          status: 200,
          body: { steadyStateNote: { lines: [
            expect.stringMatching(/^稳拿盘/),
            expect.stringMatching(/^留神盘：(?:不等式换向、方程移项|方程移项、不等式换向)；/),
            expect.stringMatching(/^未摸底暂不瞎猜：集合交集；/),
          ] } },
        });
        const { pocketTopics } = today.body.examTaper as { pocketTopics: string[] };
        expect([...pocketTopics].sort()).toEqual(['不等式换向', '方程移项'].sort());
        expect(today.body.steadyStateNote).toMatchObject({ lines: [
          expect.any(String), `留神盘：${pocketTopics.join('、')}；轻轻留神，不临时加题。`, expect.any(String),
        ] });
        const sheet = await organizer.pocketCheatsheet(new URLSearchParams({ timeZone: 'UTC' }));
        expect(sheet.data.panels[2].items.filter(item => item.tag === '考前防雷').map(item => item.title)).toEqual(pocketTopics);
      } finally { await close(); }
    } finally { await python.close(); }
  });
});

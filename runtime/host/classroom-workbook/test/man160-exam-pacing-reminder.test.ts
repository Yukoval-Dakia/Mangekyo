import { expect, it, vi } from 'vitest';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { workbookAssessmentPurpose, workbookDraft, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { factId, relayPending, type CanonicalEvidenceSliceV1, type Db, type FactId } from '@mangekyo/kernel/host-api';
import { workbookAppealGradeId, workbookAppealGradeType } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { governPlaybookCommand, playbook, playbookType } from '@mangekyo/module-learner/views/playbook';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openWorkbookAssessment, prepareWorkbookRelease, workbookTextEvaluator } from '../workbook-assessment.ts';
import { openWorkbook } from '../workbook.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { RequestError, stableId, storageRead, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { w5RoutePack } from '../routes.ts';

const id = (key: string) => factId(stableId('man160', key));
const at = '2026-12-05T09:00:00.000Z';
const line = '上次第 1 题及时跳过难题，为后段稳拿分留出了时间。';

async function setup(db: Db) {
  const modules = await loadStudioTestModules('activity', 'learner');
  const { send } = studioTestCommands(db, modules, 'man160', 'storage');
  async function seed(key: string, submitted = true) {
    const paper = id(`${key}-paper`);
    const attempt = id(`${key}-attempt`);
    await send('activity.saveWorkbookPaper', `${key}-paper`, {
      id: paper, data: {
        title: `配速卷 ${key}`, materialId: null, savedAt: at,
        questions: ['item1', 'item2'].map(id => ({
          id, kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null, explanation: null,
        })),
      },
    });
    if (submitted) await send('activity.submitWorkbookAttempt', `${key}-attempt`, {
      id: attempt, data: { paperId: paper, requestId: `attempt-${key}`, submittedAt: at, answers: { item2: '2' } },
    });
    return { paper, attempt };
  }
  const derive = vi.fn(async (method: string, raw: unknown) => {
    const { events } = raw as CanonicalEvidenceSliceV1;
    return { kind: 'ok', outcome: { kind: 'value', value: {
      method_version: method, strategy: { kind: 'unknown' }, attempts: [],
      within_attempt: events.map(event => ({
        attempt_ref: { id: event.ref, rev: event.rev },
        process: { kind: 'observed', items: [{ item_id: 'item1', position: 1, later_score_context: 'timely-skip-with-later-credit' }] },
        later_scores: { kind: 'unknown' },
      })),
    } } };
  });
  const afterSave = vi.fn();
  const hooks = createStudioCommandHooks({
    async afterFactsChanged(_tx, _tick, changes) {
      if (changes.some(change => change.factType === playbookType)) afterSave();
    },
  });
  const server = await startStudioHttp(db, { routePacks: [w5RoutePack(db, { pythonHost: { derive }, hooks })] });
  const api = studioJsonApi<{ id: FactId; undo_token: string; line: string; activeReminder?: { id: string } }>(server.origin);
  const path = (paper: string) => `/api/papers/${paper}/exam-pacing-reminder`;
  return {
    seed, send, derive, afterSave, close: server.close,
    fact: (id: FactId) => studioHost(db).snapshot(tx => storageRead(tx).fact(id, { mode: 'following' })),
    review: (paper: string) => api('GET', `/api/papers/exam-pacing?paperId=${paper}`),
    opening: (paper: string) => api('GET', `/api/papers/exam-pacing?paperId=${paper}&view=opening`),
    save: (paper: string, attemptId: string, extra: object = {}) => api('POST', path(paper), {
      requestId: 'save-first', attemptId, attemptRev: 1, allowResearch: true, ...extra,
    }),
    undo: (paper: string, undo_token: string) => api('POST', path(paper) + '/undo', { undo_token }),
  };
}

it('MAN-160 真实 HTTP 跨卷提醒，显式授权与撤回同事务，撤后可重存', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const api = await setup(db);
    try {
      const { paper, attempt } = await api.seed('A');
      const next = await api.seed('B', false);
      expect(await api.review(next.paper)).toMatchObject({ status: 200, body: { status: 'unknown' } });
      expect(await api.save(paper, attempt, { allowResearch: false })).toMatchObject({ status: 403 });
      expect((await api.fact(attempt)).purpose).toEqual(['storage']);
      expect(await api.save(next.paper, attempt)).toMatchObject({ status: 404 });
      expect(await api.save(paper, 'invalid')).toMatchObject({ status: 400 });
      expect(await api.save(paper, attempt, { attemptRev: 2 })).toMatchObject({ status: 409 });

      api.afterSave.mockImplementationOnce(() => { throw new RequestError(409, '模拟保存失败'); });
      expect(await api.save(paper, attempt)).toMatchObject({ status: 409 });
      expect((await api.fact(attempt)).purpose).toEqual(['storage']);
      expect((await api.opening(next.paper)).body.activeReminder).toBeNull();

      const saved = await api.save(paper, attempt, { positive: '伪造策略' });
      expect(saved).toMatchObject({ status: 200, body: { line, rev: 1, undo_token: expect.any(String) } });
      const { id, undo_token } = saved.body;
      const source = await api.fact(attempt);
      expect(source.purpose).toEqual(['storage', 'background-research']);
      const fact = await api.fact(id);
      expect(fact.type).toBe(playbookType);
      expect(playbook(fact.value)).toMatchObject({
        dedup_meta: { origin: 'learner_explicit' }, evidence_refs: [{ id: attempt, rev: 2, accessEpoch: source.accessEpoch }],
      });
      expect(await api.save(paper, attempt)).toMatchObject({ status: 200, body: { id, line, undo_token } });
      expect(await api.save(paper, attempt, { requestId: 'save-again' })).toMatchObject({ status: 409 });
      expect(await api.review(paper)).toMatchObject({ body: { activeReminder: { id, line } } });
      expect(await api.review(next.paper)).toMatchObject({ body: { status: 'unknown', activeReminder: { id, line } } });
      api.derive.mockClear();
      expect(await api.opening(next.paper)).toMatchObject({ body: { activeReminder: { id, line } } });
      expect(api.derive).not.toHaveBeenCalled();
      expect(await api.undo(next.paper, undo_token)).toMatchObject({ status: 404 });
      expect(await api.undo(paper, undo_token)).toMatchObject({ status: 200, body: { status: 'undone', id } });
      expect(await api.undo(paper, undo_token)).toMatchObject({ status: 200 });
      expect((await api.fact(attempt)).purpose).toEqual(['storage']);
      expect((await api.opening(next.paper)).body.activeReminder).toBeNull();
      expect(await api.save(paper, attempt)).toMatchObject({ status: 409 });
      expect(await api.save(paper, attempt, { requestId: 'save-anew', attemptRev: 3 })).toMatchObject({ status: 200 });
    } finally {
      await api.close();
    }
  }, { postgres: Boolean(testDatabaseUrl) });
}, 30_000);

it('MAN-160 本卷优先，其他卷取最新有效提醒，过期或撤权不再显示，保留原授权', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const api = await setup(db);
    try {
      const a = await api.seed('A');
      const b = await api.seed('B');
      const c = await api.seed('C', false);
      await api.send('activity.setWorkbookResearchUse', 'grant-A', {
        paperId: a.paper, attemptId: a.attempt, revision: 1, allowed: true,
      });
      const first = await api.save(a.paper, a.attempt, { attemptRev: 2, allowResearch: false });
      expect(first.status).toBe(200);
      const second = await api.save(b.paper, b.attempt);
      expect(second.status).toBe(200);
      expect((await api.opening(a.paper)).body.activeReminder?.id).toBe(first.body.id);
      expect((await api.opening(c.paper)).body.activeReminder?.id).toBe(second.body.id);
      await api.send(governPlaybookCommand, 'expire-B', {
        id: second.body.id, expectedRev: 1, action: { action: 'set_ttl', ttlUntil: '2020-01-01T00:00:00.000Z' },
      });
      expect((await api.opening(c.paper)).body.activeReminder?.id).toBe(first.body.id);
      expect((await api.undo(a.paper, first.body.undo_token)).status).toBe(200);
      expect((await api.fact(a.attempt)).purpose).toContain('background-research');
      expect((await api.opening(c.paper)).body.activeReminder).toBeNull();
      await api.send(governPlaybookCommand, 'restore-B', {
        id: second.body.id, expectedRev: 2, action: { action: 'clear_ttl' },
      });
      expect((await api.opening(c.paper)).body.activeReminder?.id).toBe(second.body.id);
      await api.send('activity.setWorkbookResearchUse', 'revoke-B', {
        paperId: b.paper, attemptId: b.attempt, revision: 2, allowed: false,
      });
      expect((await api.opening(c.paper)).body.activeReminder).toBeNull();
    } finally {
      await api.close();
    }
  }, { postgres: Boolean(testDatabaseUrl) });
}, 30_000);

it('MAN-160 无预计用时也能由真实 Python 验证先跳后攻，不接受客户端编造的结果', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const paperId = id('formal');
    const ref = { id: paperId, rev: 1 };
    const ids = ['q1', 'q2'];
    const draft = workbookDraft({
      title: '回访卷', questions: ids.map(id => ({ id, kind: 'rubric', prompt: id, rubric: '检查结果。' })),
    });
    const assessmentRelease = prepareWorkbookRelease({
      items: ids.map((itemId, index) => ({
        itemId, promptRef: ref, slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
        criteria: [{
          criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], evaluator: workbookTextEvaluator, maximum: 1,
          missingEvidence: 'insufficient-evidence', parameters: { routeId: itemId },
          source: { kind: 'product-rubric', ref, path: `/questions/${index}/rubric` },
        }],
      })),
    }, paperId, draft);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, paperId, workbookPaperType, { ...draft, assessmentRelease, savedAt: at },
        ['storage', workbookAssessmentPurpose])));
    const assessment = openWorkbookAssessment(db, {
      resolveAssessmentRoute: async id => ({
        id, reserve: async () => true,
        score: async ({ answer }, dispatch) => dispatch(async () => ({
          state: 'scored', reportedModel: 'fixture', feedback: '通过', quote: answer, earned: 1,
        })),
      }),
    });
    const pythonHost = createPythonDeriverHost();
    const workbook = openWorkbook(db, await studioModule('activity'), { assessment, pythonHost });
    const server = await startStudioHttp(db, { routePacks: [w5RoutePack(db, { pythonHost })] });
    try {
      const api = studioJsonApi(server.origin);
      const submitted = await workbook.submit(paperId, {
        requestId: 'man160-real', answers: { q1: '甲', q2: '乙' }, paperRev: 1, assessmentConsent: ids,
        effectiveDurationMs: 2000, pacing: {
          version: 1, items: ids.map((questionId, i) => ({ questionId, effectiveDurationMs: 1000, skipped: !i, returned: !i })),
        },
      });
      const attemptId = submitted.attempts[0]!.id;
      const save = () => api('POST', `/api/papers/${paperId}/exam-pacing-reminder`, {
        requestId: 'man160-reminder', attemptId, attemptRev: 1, allowResearch: true, positive: '伪造结果',
      });
      expect((await save()).status).toBe(409);
      await relayPending(db, ref => assessment.execute(ref));
      expect((await workbook.get(paperId)).attempts[0]!.examTimeValue).toMatchObject({
        kind: 'observed', items: [{ state: 'recovered-skip' }, { state: 'steady' }],
      });
      expect(await api('GET', `/api/papers/exam-pacing?paperId=${paperId}`)).toMatchObject({
        body: { status: 'ready', positiveStrategyExamples: [] },
      });
      const target = { paperId, attemptId: factId(attemptId), itemId: 'q1' };
      const seedAppeal = (verdict: 'correct' | 'incorrect', earned: number) =>
        db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
          const source = await storageRead(tx).fact(target.attemptId, { mode: 'following' });
          const { rev } = source.ref;
          const inputs = [{ kind: 'fact', id: target.attemptId, rev, accessEpoch: source.accessEpoch, mode: 'following' }];
          await seedStudioFact(tx, tick, workbookAppealGradeId(target, rev), workbookAppealGradeType, {
            ...target, attemptRev: rev, resolvedAt: new Date().toISOString(), verdict, score: { earned, maximum: 1 },
            basis: { version: 1, learner: studioLearner, purpose: 'storage', gatherTick: tick, inputs },
          }, ['storage']);
        }));
      await seedAppeal('correct', 1);
      const line = '上次第 1 题先跳过，回头再做时拿到了分。';
      expect(await save()).toMatchObject({ status: 200, body: { line } });
      expect(await api('GET', `/api/papers/exam-pacing?paperId=${paperId}&view=opening`)).toMatchObject({
        body: { activeReminder: { line, attemptId } },
      });
      await seedAppeal('incorrect', 0);
      expect(await api('GET', `/api/papers/exam-pacing?paperId=${paperId}&view=opening`)).toMatchObject({
        body: { activeReminder: null },
      });

      const appealOnlyPaperId = id('formal-appeal-only');
      const appealRef = { id: appealOnlyPaperId, rev: 1 };
      const appealOnlyRelease = prepareWorkbookRelease({
        items: ids.map((itemId, index) => ({
          itemId, promptRef: appealRef,
          slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
          criteria: [{
            criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], evaluator: workbookTextEvaluator, maximum: 1,
            missingEvidence: 'insufficient-evidence', parameters: { routeId: itemId },
            source: { kind: 'product-rubric', ref: appealRef, path: `/questions/${index}/rubric` },
          }],
        })),
      }, appealOnlyPaperId, draft);
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, appealOnlyPaperId, workbookPaperType, {
          ...draft, assessmentRelease: appealOnlyRelease, savedAt: at,
        }, ['storage', workbookAssessmentPurpose])));
      const zeroAssessment = openWorkbookAssessment(db, {
        resolveAssessmentRoute: async id => ({
          id, reserve: async () => true,
          score: async ({ answer }, dispatch) => dispatch(async () => ({
            state: 'scored', reportedModel: 'fixture', feedback: '未得分', quote: answer, earned: 0,
          })),
        }),
      });
      const zeroWorkbook = openWorkbook(db, await studioModule('activity'), { assessment: zeroAssessment, pythonHost });
      const zeroSub = await zeroWorkbook.submit(appealOnlyPaperId, {
        requestId: 'man160-zero', answers: { q1: '甲', q2: '乙' }, paperRev: 1, assessmentConsent: ids,
        effectiveDurationMs: 2000, pacing: {
          version: 1, items: ids.map((questionId, i) => ({ questionId, effectiveDurationMs: 1000, skipped: !i, returned: !i })),
        },
      });
      await relayPending(db, ref => zeroAssessment.execute(ref));
      const zeroAttemptId = factId(zeroSub.attempts[0]!.id);
      const zeroTarget = { paperId: appealOnlyPaperId, attemptId: zeroAttemptId, itemId: 'q1' };
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        const source = await storageRead(tx).fact(zeroAttemptId, { mode: 'following' });
        const { rev } = source.ref;
        const inputs = [{ kind: 'fact', id: zeroAttemptId, rev, accessEpoch: source.accessEpoch, mode: 'following' }];
        await seedStudioFact(tx, tick, workbookAppealGradeId(zeroTarget, rev), workbookAppealGradeType, {
          ...zeroTarget, attemptRev: rev, resolvedAt: new Date().toISOString(), verdict: 'correct',
          score: { earned: 1, maximum: 1 },
          basis: { version: 1, learner: studioLearner, purpose: 'storage', gatherTick: tick, inputs },
        }, ['storage']);
      }));
      const rejected = await api('POST', `/api/papers/${appealOnlyPaperId}/exam-pacing-reminder`, {
        requestId: 'man160-zero-save', attemptId: zeroAttemptId, attemptRev: 1, allowResearch: true,
      });
      expect(rejected.status).toBe(409);
      const afterReject = await studioHost(db).snapshot(tx => storageRead(tx).fact(zeroAttemptId, { mode: 'following' }));
      expect(afterReject.ref.rev).toBe(1);
      expect(afterReject.purpose).not.toContain('background-research');
      expect(await api('GET', `/api/papers/exam-pacing?paperId=${appealOnlyPaperId}&view=opening`)).toMatchObject({
        body: { activeReminder: null },
      });
    } finally {
      await server.close();
      await pythonHost.close();
    }
  }, { postgres: Boolean(testDatabaseUrl) });
}, 30_000);

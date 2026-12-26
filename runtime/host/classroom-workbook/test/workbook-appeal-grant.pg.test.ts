import { expect, vi } from 'vitest';
import {
  derivationId, factId, parseManifest, stableId, storeSettledValue, type Db, type Revision,
} from '@mangekyo/kernel/host-api';
import { assessmentRelease } from '@mangekyo/module-activity/views/assessment-values';
import {
  workbookAttempt, workbookAssessmentPurpose, workbookFormalAssessmentType, workbookPaperType, workbookRubricVersion,
} from '@mangekyo/module-activity/views/workbook-values';
import {
  workbookAssessmentValue, workbookBankAssessmentPolicy,
} from '@mangekyo/module-activity/views/workbook-assessment-values';
import { frozenWorkbookSubmission } from '@mangekyo/module-activity/views/question-assessment';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { selectedSource } from '../../companion/test/fixtures/selected-source.ts';
import { openStudioTestConfig, writeAuthorizedRoute } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  lockedWrite, mutateFactAccess, seedRubricAssessment, seedStudioFacts, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { storageRead, studioHost, studioLearner } from '../../core/identity.ts';
import { externalTeachingRecipients } from '../../core/settings.ts';
import { formalAssessmentSlotKey } from '../../core/workbook-assessment-read.ts';
import { openWorkbook } from '../workbook.ts';
import { attachmentData, companionHolder } from './workbook-evidence.ts';
import { w5RoutePack } from '../routes.ts';

const rubric = '按关键推理步骤核对。总分 1 分';
const rubricItem = (id: string, prompt: string): Record<string, unknown> =>
  ({ id, kind: 'rubric', prompt, rubric, rubricVersion: workbookRubricVersion });
const appealsPath = (paperId: string, attemptId: string) => `/api/papers/${paperId}/attempts/${attemptId}`;
const reply = (correct: boolean) => 'data: ' + JSON.stringify({ model: 'assessment-fixture', choices: [{
  delta: { content: JSON.stringify({
    verdict: correct ? 'correct' : 'incorrect',
    checks: [{
      criterion: '推理', status: correct ? 'correct' : 'incorrect', reference: '核对推理',
      quote: '推理', earned: correct ? 1 : 0, possible: 1,
    }],
  }) }, finish_reason: 'stop',
}] }) + '\n\ndata: [DONE]\n\n';

async function appeals(db: Db) {
  const [activity] = await loadStudioTestModules('activity');
  const workbook = openWorkbook(db, activity);
  const hold = await companionHolder(db);
  const writes = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  let writeSeq = 100;
  let replyCorrect = false;
  let calls = 0;
  let seq = 0;
  let beforeReply: (() => Promise<void>) | undefined;
  const provider = await startMockServer(async (_req, res) => {
    calls++;
    const hook = beforeReply;
    beforeReply = undefined;
    if (hook) await hook();
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply(replyCorrect));
  });
  const config = openStudioTestConfig('man661-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
  try {
    const settings = writeAuthorizedRoute(
      config, { baseUrl: provider.origin + '/v1', model: 'assessment-fixture' }, 'man661-grant',
    );
    const server = await startStudioHttp(db, { workbook, routePacks: [w5RoutePack(db)] });
    const api = studioJsonApi<Record<string, unknown>>(server.origin, { strict: true });
    const fresh = (prefix: string) => `man661-${prefix}-${++seq}`;
    const postOk = async (path: string, body: Record<string, unknown>, status = 200) => {
      const res = await api('POST', path, body);
      expect(res.status, path).toBe(status);
      return res.body;
    };
    const teaching = ['storage', 'teaching'];
    const setTeaching = (paperId: string, attemptId: string, rev: number, enabled: boolean) =>
      postOk(`${appealsPath(paperId, attemptId)}/teaching`, { paperRev: rev, attemptRev: rev, enabled });
    const setPurpose = (id: ReturnType<typeof factId>, expectedRev: number, purpose: string[]) =>
      writes([{ kind: 'set_purpose', id, expectedRev: expectedRev as Revision, purpose }], ++writeSeq);
    const prepare = async (tag: string, options: { photo?: boolean; material?: string; pinned?: boolean } = {}) => {
      const before = calls;
      const first = rubricItem('q1', options.material ? '结合材料说明推理' : '说明推理过程');
      if (options.material) first.sharedMaterials = [{
        source: { id: options.material, type: 'capture.source', rev: 1, epoch: '0' }, pieces: [{ text: '材料' }],
      }];
      const questions = options.photo ? [first, rubricItem('q2', '补充说明')] : [first];
      const paperId = (await postOk('/api/papers', { requestId: fresh('paper'), title: '主观题卷', questions }, 201))
        .id as string;
      const photo = factId(stableId('man661-attachment', tag));
      if (options.photo) {
        await seedStudioFacts(db, [[photo, 'capture.source', attachmentData(paperId, photo), ['storage']]]);
      }
      const requestId = fresh('attempt');
      const submitted = await postOk(`/api/papers/${paperId}/attempts`, {
        requestId, paperRev: 1, answers: { q1: '我的推理过程如下', ...(options.photo && { q2: null }) },
        ...(options.photo && { questionAttachments: { q2: [{ originalId: photo, rev: 1 }] } }),
      });
      const attempts = submitted.attempts as { requestId: string; id: string }[];
      const attemptId = attempts.find(a => a.requestId === requestId)!.id;
      await setTeaching(paperId, attemptId, 1, true);
      if (options.photo) await setPurpose(photo, 1, teaching);
      const path = appealsPath(paperId, attemptId);
      const review = async (
        mode: 'appeal' | 'retry' | 'save', outcome: 'pending' | 'invalidated' | 'overturned' | 'replay' = 'pending',
      ) => {
        replyCorrect = true;
        const before = calls;
        const requestId = fresh(mode);
        const body = mode === 'retry'
          ? await postOk(path + '/appeals/q1/reevaluate', { requestId })
          : await postOk(path + '/appeals', {
              requestId, itemId: 'q1', reason: '这一步应得分', ...(mode === 'save' && { evaluateNow: false }),
            });
        const sent = outcome === 'overturned' || outcome === 'invalidated';
        expect(calls - before, tag + mode).toBe(Number(sent));
        expect(beforeReply).toBeUndefined();
        expect(body.stale).toBe(false);
        if (outcome === 'overturned' || outcome === 'replay') {
          expect(body).toMatchObject({ status: 'resolved', resolution: { verdict: 'correct', outcome: 'overturned' } });
          expect(body.resolution).not.toHaveProperty('score');
        } else {
          expect(body.status).toBe('pending');
          expect(body).not.toHaveProperty('resolution');
        }
        return body.priorAssessmentSnapshot;
      };
      const submission = {
        review, photo, paperId, attemptId,
        hold: (held: boolean) => hold(fresh('hold'), attemptId, held),
        revoke: () => setTeaching(paperId, attemptId, 2, false),
        revise: async (target = factId(paperId)) => {
          const fact = await studioHost(db).snapshot(tx => storageRead(tx).fact(target, { mode: 'following' }));
          const data = target === photo ? attachmentData(paperId, photo, '照片已改')
            : { ...(fact.value as Record<string, unknown>), title: '卷面已改' };
          await writes([{ kind: 'correct', id: target, expectedRev: 2 as Revision, data }], ++writeSeq);
        },
      };
      if (options.pinned) return submission;
      replyCorrect = false;
      const body = await postOk(path + '/assessments', {
        requestId: fresh('grade'), questionId: 'q1', consent: 'send-question-answer-rubric',
        providerBaseUrl: settings.baseUrl,
        route: {
          providerId: settings.activeProviderId, model: settings.model, protocol: settings.protocol,
          baseUrl: settings.baseUrl, reasoningEffort: settings.reasoningEffort,
        },
      });
      expect(calls - before, tag).toBe(1);
      expect((body.attempts as { id: string; assessments: { questionId: string; verdict: string }[] }[])
        .find(e => e.id === attemptId)?.assessments).toMatchObject([{ questionId: 'q1', verdict: 'incorrect' }]);
      return submission;
    };
    return {
      prepare, setPurpose, teaching,
      onReply: (hook: () => Promise<void>) => { beforeReply = hook; },
      async [Symbol.asyncDispose]() {
        await server.close();
        config.close();
        await provider.close();
      },
    };
  } catch (error) {
    config.close();
    await provider.close();
    throw error;
  }
}

studioPgTest('MAN-661 附件纯扩权可改判，重试不重复发出，暂缓解除后可续评', async db => {
  await using api = await appeals(db);
  const positive = await api.prepare('positive', { photo: true });
  await positive.review('appeal', 'overturned');
  await positive.review('retry', 'replay');
  const held = await api.prepare('hold');
  await held.hold(true);
  await held.review('appeal');
  await held.hold(false);
  await held.review('retry', 'overturned');
});

for (const mode of ['paper', 'photo', 'retract', 'revoke'] as const) {
  studioPgTest(`MAN-661 派发前依据失效不调用模型 · ${mode}`, async db => {
    await using api = await appeals(db);
    const item = await api.prepare(mode, { photo: mode === 'photo' || mode === 'retract' });
    if (mode === 'retract') {
      await item.review('save');
      await mutateFactAccess(db, item.photo, { retract: true });
    } else if (mode === 'revoke') await item.revoke();
    else await item.revise(mode === 'photo' ? item.photo : factId(item.paperId));
    await item.review(mode === 'retract' ? 'retry' : 'appeal');
  });
}

for (const mode of ['revoke', 'drift', 'hold'] as const) {
  studioPgTest(`MAN-661 模型回包前依据失效不落改判 · ${mode}`, async db => {
    await using api = await appeals(db);
    const item = await api.prepare(mode);
    api.onReply(async () => {
      if (mode === 'revoke') await item.revoke();
      else if (mode === 'hold') await item.hold(true);
      else await item.revise();
    });
    await item.review('appeal', 'invalidated');
  });
}

studioPgTest('MAN-661 共享材料首次扩权可续评，撤权再授权不可沿用原依据', async db => {
  await using api = await appeals(db);
  for (const tag of ['late-grant', 'regrant']) {
    const id = factId(stableId('man661-material', tag));
    const late = tag === 'late-grant';
    await seedStudioFacts(db, [[id, 'capture.source', { kind: 'text' }, late ? ['storage'] : api.teaching]]);
    const item = await api.prepare(tag, { material: id });
    if (late) {
      const saved = await item.review('save');
      expect(saved).toMatchObject({ source: 'rubric', verdict: 'incorrect' });
      await api.setPurpose(id, 1, api.teaching);
      expect(await item.review('retry', 'overturned')).toEqual(saved);
    } else {
      await api.setPurpose(id, 1, ['storage']);
      await api.setPurpose(id, 2, api.teaching);
      await item.review('appeal');
    }
  }
});

studioPgTest('MAN-661 固定评分依据可在扩权后重评', async db => {
  await using api = await appeals(db);
  const item = await api.prepare('pinned', { pinned: true });
  const assessmentId = await seedRubricAssessment(db, {
    paperId: factId(item.paperId), paperRev: 2, attemptId: factId(item.attemptId), attemptRev: 2,
    questionId: 'q1', rubric, verdict: 'incorrect', evidence: ['推理'], mode: 'pinned', accessEpoch: '1',
  });
  expect(await item.review('save')).toMatchObject({ source: 'rubric', assessmentId });
  await api.setPurpose(factId(item.paperId), 2, [...api.teaching, 'background-research']);
  await item.review('retry', 'overturned');
});

studioPgTest('MAN-661 缺外源选区或远端撤回不发送，确认后可申诉', async db => {
  await using api = await appeals(db);
  const id = factId(stableId('man661-external', 'source'));
  await seedStudioFacts(db, [[id, 'capture.source', {
    kind: 'external', connectorId: 'notion', externalId: 'missing', sourceSelectionId: 'missing',
  }, ['storage']]]);
  const external = await api.prepare('external', { material: id });
  await api.setPurpose(id, 1, api.teaching);
  await external.review('appeal');
  const { connector, ingest, pageId } = await selectedSource(db, (await externalTeachingRecipients())[0]!.id);
  using access = vi.spyOn(connector, 'confirmResourceAccess').mockResolvedValue('authorized');
  const options = { material: ingest.id };
  const authorized = await api.prepare('authorized', options);
  await authorized.review('appeal', 'overturned');
  const selected = await api.prepare('selected', options);
  access.mockClear().mockResolvedValue('withdrawn');
  expect(await selected.review('appeal')).toMatchObject({ source: 'rubric' });
  expect(access).toHaveBeenCalledWith(expect.objectContaining({ resourceId: pageId }));
});

studioPgTest('MAN-661 题库题 consentedBankReview 本地复核仍按存储读取并结算', async db => {
  const [activity] = await loadStudioTestModules('activity');
  const workbook = openWorkbook(db, activity);
  const sourceId = factId(stableId('man661-bank-source'));
  const paperId = factId(stableId('man661-bank-paper'));
  const releaseRef = { id: paperId, rev: 1 as Revision };
  const release = assessmentRelease({ releaseRef, items: [{
    itemId: 'q1', promptRef: releaseRef,
    slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
    criteria: [{
      criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], maximum: 1,
      evaluator: { id: 'frozen-value-match', version: '1' }, parameters: { value: '2' },
      missingEvidence: 'insufficient-evidence',
      source: { kind: 'product-rubric', ref: releaseRef, path: '/questions/0/rubric' },
    }],
  }] });
  await seedStudioFacts(db, [
    [sourceId, 'content.asset', simpleQuestionAsset('题库题', '计算'), ['storage', 'teaching']],
    [paperId, workbookPaperType, {
      title: '题库卷', materialId: null, savedAt: new Date().toISOString(), assessmentRelease: release,
      questions: [{
        id: 'q1', kind: 'bank', prompt: '计算', explanation: null, sourceQuestionRef: { id: sourceId, rev: 1 },
        sourceAccessEpoch: '0', sourceBasis: [], verification: {}, sharedMaterials: [],
      }],
    }, ['storage', workbookAssessmentPurpose]],
  ]);
  await using server = await startStudioHttp(db, { workbook, routePacks: [w5RoutePack(db)] });
  const api = studioJsonApi<Record<string, unknown>>(server.origin, { strict: true });
  const submitted = await api('POST', `/api/papers/${paperId}/attempts`, {
    requestId: 'man661-bank-attempt', paperRev: 1, answers: { q1: '2' },
  });
  expect(submitted.status).toBe(200);
  const attemptId = (submitted.body.attempts as { id: string; requestId: string }[])
    .find(e => e.requestId === 'man661-bank-attempt')!.id;
  expect((await api('POST', `${appealsPath(paperId, attemptId)}/teaching`, {
    paperRev: 1, attemptRev: 1, enabled: true,
  })).status).toBe(200);
  const attemptFact = await studioHost(db).snapshot(tx =>
    storageRead(tx).fact(factId(attemptId), { mode: 'following' }));
  const submissionRef = { id: factId(attemptId), rev: 2 as Revision };
  const answers = workbookAttempt(attemptFact.value).answers;
  const submission = frozenWorkbookSubmission(release, submissionRef, answers, undefined);
  const gradeValue = workbookAssessmentValue(release, submission, [{
    outcome: {
      itemId: 'q1', criterionId: 'result', state: 'scored', earned: 0, evidence: [{ slotId: 'answer', path: '' }],
    },
  }]);
  await lockedWrite(db, async (tx, tick) => {
    const manifest = parseManifest({
      version: 1, learner: studioLearner, purpose: workbookAssessmentPurpose, gatherTick: tick,
      inputs: [
        { kind: 'fact', id: paperId, rev: 2, accessEpoch: '1', mode: 'following' },
        { kind: 'fact', id: factId(attemptId), rev: 2, accessEpoch: '1', mode: 'following' },
      ],
    });
    await storeSettledValue(tx, tick, {
      kind: 'publish', id: derivationId(factId(stableId('man661-bank-grade'))), slotType: workbookFormalAssessmentType,
      key: formalAssessmentSlotKey(workbookFormalAssessmentType, releaseRef, submissionRef),
      deriver: workbookBankAssessmentPolicy.deriver,
      scope: { releaseRef, submissionRef, releaseEpoch: '1', submissionEpoch: '1' },
      value: { kind: 'value', value: gradeValue }, previous: null, manifest,
    }, { onSlotChanged: async () => {} });
  });
  expect(await workbook.review()).toMatchObject([
    { paperId, questionId: 'q1', answer: '2', expected: '', explanation: null },
  ]);
  const appeal = await api('POST', `${appealsPath(paperId, attemptId)}/appeals`, {
    requestId: 'man661-bank-appeal', itemId: 'q1', reason: '应得分',
  });
  expect(appeal.status).toBe(200);
  expect(appeal.body).toMatchObject({
    status: 'resolved', stale: false,
    resolution: { verdict: 'correct', score: { earned: 1, maximum: 1 }, outcome: 'overturned' },
  });
  expect(await workbook.review()).toEqual([]);
});

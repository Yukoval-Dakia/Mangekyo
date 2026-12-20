import { expect, vi } from 'vitest';
import {
  derivationId, factId, parseManifest, stableId, storeSettledValue, type Revision,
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
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { selectedSource } from '../../companion/test/fixtures/selected-source.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  mutateFactAccess, seedRubricAssessment, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { storageRead, studioHost, studioLearner } from '../../core/identity.ts';
import { externalTeachingRecipients } from '../../core/settings.ts';
import { formalAssessmentSlotKey } from '../../core/workbook-assessment-read.ts';
import { openWorkbook } from '../workbook.ts';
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
const attachmentData = (paperId: string, id: string, title = '作答照片') => ({
  kind: 'photo', retentionPolicy: 'retained', occurredAt: null, recordedAt: null,
  originals: [{ blobRef: id, name: 'answer.png', mediaType: 'image/png', size: 8, sha256: 'a'.repeat(64) }],
  unit: { kind: 'capture', title, blocks: [] },
  workbookAttachment: { paperId, itemId: 'q2', scope: 'inherit' },
});

studioPgTest('MAN-661 授权后主观申诉与附件依据纯扩权延续', async db => {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  const workbook = openWorkbook(db, activity);
  const holds = studioTestCommands(db, [companion], 'man661-hold', 'storage');
  const writes = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  let writeSeq = 100;
  let replyCorrect = false;
  let beforeReply: (() => Promise<void>) | undefined;
  let calls = 0;
  const provider = await startMockServer(async (_req, res) => {
    calls++;
    const hook = beforeReply;
    beforeReply = undefined;
    if (hook) await hook();
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply(replyCorrect));
  });
  const config = openStudioTestConfig('man661-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
  try {
    const settings = mockProviderSettings({ baseUrl: provider.origin + '/v1', model: 'assessment-fixture' });
    config.writeSettings(settings);
    const providerRoute = settings.providers[0]!;
    config.writeAccess({ version: 1, routes: { [providerRoute.id]: {
      enabled: true, baseUrl: providerRoute.baseUrl, protocol: providerRoute.protocol,
      credentialRevision: providerRoute.credentialRevision, revision: 'man661-grant',
    } } });
    await using server = await startStudioHttp(db, { workbook, routePacks: [w5RoutePack(db)] });
    const api = studioJsonApi<Record<string, unknown>>(server.origin, { strict: true });
    let seq = 0;
    const fresh = (prefix: string) => `${prefix}-${++seq}`;
    const createPaper = async (requestId: string, questions = [rubricItem('q1', '说明推理过程')]) => {
      const res = await api('POST', '/api/papers', { requestId, title: '主观题卷', questions });
      expect(res.status).toBe(201);
      return res.body.id as string;
    };
    const submitAttempt = async (
      paperId: string, requestId: string,
      extra: {
        answers?: Record<string, string | null>;
        questionAttachments?: Record<string, { originalId: string; rev: number }[]>;
      } = {},
    ) => {
      const res = await api('POST', `/api/papers/${paperId}/attempts`, {
        requestId, paperRev: 1, answers: { q1: '我的推理过程如下', ...(extra.answers ?? {}) },
        ...(extra.questionAttachments ? { questionAttachments: extra.questionAttachments } : {}),
      });
      expect(res.status).toBe(200);
      return (res.body.attempts as { id: string; requestId: string }[])
        .find(entry => entry.requestId === requestId)!.id;
    };
    const setTeaching = async (paperId: string, attemptId: string, rev: number, enabled: boolean) => {
      const res = await api('POST', `${appealsPath(paperId, attemptId)}/teaching`, {
        paperRev: rev, attemptRev: rev, enabled,
      });
      expect(res.status).toBe(200);
    };
    const grade = async (paperId: string, attemptId: string, tag: string) => {
      replyCorrect = false;
      const res = await api('POST', `${appealsPath(paperId, attemptId)}/assessments`, {
        requestId: fresh(`grade-${tag}`), questionId: 'q1', consent: 'send-question-answer-rubric',
        providerBaseUrl: settings.baseUrl,
        route: {
          providerId: settings.activeProviderId, model: settings.model, protocol: settings.protocol,
          baseUrl: settings.baseUrl, reasoningEffort: settings.reasoningEffort,
        },
      });
      expect(res.status).toBe(200);
      expect((res.body.attempts as { id: string; assessments: { questionId: string; verdict: string }[] }[])
        .find(entry => entry.id === attemptId)?.assessments)
        .toMatchObject([{ questionId: 'q1', verdict: 'incorrect' }]);
    };
    const appeal = async (paperId: string, attemptId: string, tag: string, evaluateNow?: boolean) => {
      replyCorrect = true;
      return await api('POST', `${appealsPath(paperId, attemptId)}/appeals`, {
        requestId: fresh(`appeal-${tag}`), itemId: 'q1', reason: '这一步应得分',
        ...(evaluateNow === undefined ? {} : { evaluateNow }),
      });
    };
    const retry = async (paperId: string, attemptId: string, tag: string) => {
      replyCorrect = true;
      return await api('POST', `${appealsPath(paperId, attemptId)}/appeals/q1/reevaluate`, {
        requestId: fresh(`retry-${tag}`),
      });
    };
    const freshGraded = async (tag: string, questions?: Record<string, unknown>[]) => {
      const paperId = await createPaper(fresh(`paper-${tag}`), questions);
      const attemptId = await submitAttempt(paperId, fresh(`attempt-${tag}`));
      await setTeaching(paperId, attemptId, 1, true);
      await grade(paperId, attemptId, tag);
      return { paperId, attemptId };
    };
    const gradedWithAttachment = async (tag: string) => {
      const paperId = await createPaper(fresh(`paper-${tag}`), [
        rubricItem('q1', '说明推理过程'), rubricItem('q2', '补充说明'),
      ]);
      const attachmentId = factId(stableId('man661-attachment', tag));
      const attachment = attachmentData(paperId, attachmentId);
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, attachmentId, 'capture.source', attachment, ['storage'])));
      const attemptId = await submitAttempt(paperId, fresh(`attempt-${tag}`), {
        answers: { q2: null }, questionAttachments: { q2: [{ originalId: attachmentId, rev: 1 }] },
      });
      await setTeaching(paperId, attemptId, 1, true);
      await writes([
        { kind: 'set_purpose', id: attachmentId, expectedRev: 1 as Revision, purpose: ['storage', 'teaching'] },
      ], ++writeSeq);
      await grade(paperId, attemptId, tag);
      return { paperId, attemptId, attachmentId, attachment };
    };
    const expectPending = (res: { status: number; body: Record<string, unknown> }) => {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'pending', stale: false });
      expect(res.body).not.toHaveProperty('resolution');
    };
    const expectResolved = (res: { status: number; body: Record<string, unknown> }) => {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        status: 'resolved', stale: false, resolution: { verdict: 'correct', outcome: 'overturned' },
      });
      expect(res.body.resolution).not.toHaveProperty('score');
    };
    type Submission = Awaited<ReturnType<typeof freshGraded>>;
    const expectBlocked = async ({ paperId, attemptId }: Submission, tag: string, send = appeal) => {
      const before = calls;
      const res = await send(paperId, attemptId, tag);
      expectPending(res);
      expect(calls).toBe(before);
      return res.body;
    };
    const revisePaper = async ({ paperId }: Submission, title: string) => {
      const id = factId(paperId);
      const fact = await studioHost(db).snapshot(tx => storageRead(tx).fact(id, { mode: 'following' }));
      await writes([{
        kind: 'correct', id, expectedRev: 2 as Revision,
        data: { ...(fact.value as Record<string, unknown>), title },
      }], ++writeSeq);
    };

    const positive = await gradedWithAttachment('positive');
    expectResolved(await appeal(positive.paperId, positive.attemptId, 'positive'));
    expectResolved(await retry(positive.paperId, positive.attemptId, 'positive'));
    expect(calls).toBe(2);

    const held = await freshGraded('hold');
    await holds.send('companion.setMemoryHold', 'hold-on', { target: held.attemptId, held: true });
    const beforeHold = calls;
    await expectBlocked(held, 'hold-pending');
    await holds.send('companion.setMemoryHold', 'hold-off', { target: held.attemptId, held: false });
    expectResolved(await retry(held.paperId, held.attemptId, 'hold-recover'));
    expect(calls).toBe(beforeHold + 1);

    const paperDrift = await freshGraded('paper-drift');
    await revisePaper(paperDrift, '卷面已改');
    await expectBlocked(paperDrift, 'paper-drift');

    const basisDrift = await gradedWithAttachment('basis-drift');
    await writes([{
      kind: 'correct', id: basisDrift.attachmentId, expectedRev: 2 as Revision,
      data: { ...basisDrift.attachment, unit: { kind: 'capture', title: '照片已改', blocks: [] } },
    }], ++writeSeq);
    await expectBlocked(basisDrift, 'basis-drift');

    const retracted = await gradedWithAttachment('retract');
    expectPending(await appeal(retracted.paperId, retracted.attemptId, 'retract-save', false));
    await mutateFactAccess(db, retracted.attachmentId, { retract: true });
    await expectBlocked(retracted, 'retract-recover', retry);

    const revoked = await freshGraded('revoke');
    await setTeaching(revoked.paperId, revoked.attemptId, 2, false);
    await expectBlocked(revoked, 'revoke');

    for (const mode of ['revoke', 'drift', 'hold'] as const) {
      const raced = await freshGraded(`race-${mode}`);
      beforeReply = async () => {
        if (mode === 'revoke') await setTeaching(raced.paperId, raced.attemptId, 2, false);
        else if (mode === 'hold') {
          await holds.send('companion.setMemoryHold', 'race-hold', { target: raced.attemptId, held: true });
        } else await revisePaper(raced, '并发改动');
      };
      const before = calls;
      expectPending(await appeal(raced.paperId, raced.attemptId, `race-${mode}`));
      expect(calls).toBe(before + 1);
      expect(beforeReply).toBeUndefined();
    }

    const gradeWithMaterial = (id: string, tag: string) => freshGraded(tag, [{
      ...rubricItem('q1', '结合材料说明推理'),
      sharedMaterials: [{
        source: { id, type: 'capture.source', rev: 1, epoch: '0' }, pieces: [{ text: '材料' }],
      }],
    }]);
    for (const tag of ['late-grant', 'regrant'] as const) {
      const id = factId(stableId('man661-material', tag));
      const teaching = ['storage', 'teaching'];
      const initial = tag === 'late-grant' ? ['storage'] : teaching;
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, id, 'capture.source', { kind: 'text' }, initial)));
      const { paperId, attemptId } = await gradeWithMaterial(id, tag);
      const change = (rev: number, purpose: string[]) => writes([
        { kind: 'set_purpose', id, expectedRev: rev as Revision, purpose },
      ], ++writeSeq);
      const before = calls;
      if (tag === 'late-grant') {
        const saved = await appeal(paperId, attemptId, tag, false);
        expectPending(saved);
        expect(saved.body.priorAssessmentSnapshot).toMatchObject({ source: 'rubric', verdict: 'incorrect' });
        await change(1, teaching);
        const reviewed = await retry(paperId, attemptId, tag);
        expectResolved(reviewed);
        expect(reviewed.body.priorAssessmentSnapshot).toEqual(saved.body.priorAssessmentSnapshot);
        expect(calls).toBe(before + 1);
      } else {
        await change(1, ['storage']);
        await change(2, teaching);
        expectPending(await appeal(paperId, attemptId, tag));
        expect(calls).toBe(before);
      }
    }

    const pinnedPaper = await createPaper(fresh('paper-pinned'));
    const pinnedAttempt = await submitAttempt(pinnedPaper, fresh('attempt-pinned'));
    await setTeaching(pinnedPaper, pinnedAttempt, 1, true);
    const assessmentId = await seedRubricAssessment(db, {
      paperId: factId(pinnedPaper), paperRev: 2, attemptId: factId(pinnedAttempt), attemptRev: 2,
      questionId: 'q1', rubric, verdict: 'incorrect', evidence: ['推理'], mode: 'pinned', accessEpoch: '1',
    });
    const pinned = await appeal(pinnedPaper, pinnedAttempt, 'pinned', false);
    expectPending(pinned);
    expect(pinned.body.priorAssessmentSnapshot).toMatchObject({ source: 'rubric', assessmentId });
    await writes([{
      kind: 'set_purpose', id: factId(pinnedPaper), expectedRev: 2 as Revision,
      purpose: ['storage', 'teaching', 'background-research'],
    }], ++writeSeq);
    const before = calls;
    expectResolved(await retry(pinnedPaper, pinnedAttempt, 'pinned'));
    expect(calls).toBe(before + 1);

    const externalId = factId(stableId('man661-external', 'source'));
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, externalId, 'capture.source', {
        kind: 'external', connectorId: 'notion', externalId: 'missing', sourceSelectionId: 'missing',
      }, ['storage'])));
    const external = await gradeWithMaterial(externalId, 'external');
    await writes([
      { kind: 'set_purpose', id: externalId, expectedRev: 1 as Revision, purpose: ['storage', 'teaching'] },
    ], ++writeSeq);
    await expectBlocked(external, 'external');

    const { connector, ingest, pageId } = await selectedSource(db, (await externalTeachingRecipients())[0]!.id);
    using access = vi.spyOn(connector, 'confirmResourceAccess').mockResolvedValue('authorized');
    const allowed = await gradeWithMaterial(ingest.id, 'authorized');
    expectResolved(await appeal(allowed.paperId, allowed.attemptId, 'authorized'));
    const selected = await gradeWithMaterial(ingest.id, 'selected');
    access.mockClear().mockResolvedValue('withdrawn');
    const denied = await expectBlocked(selected, 'withdrawn');
    expect(denied.priorAssessmentSnapshot).toMatchObject({ source: 'rubric' });
    expect(access).toHaveBeenCalledWith(expect.objectContaining({ resourceId: pageId }));
  } finally {
    config.close();
    await provider.close();
  }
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
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(
      tx, tick, sourceId, 'content.asset', simpleQuestionAsset('题库题', '计算'), ['storage', 'teaching']);
    await seedStudioFact(tx, tick, paperId, workbookPaperType, {
      title: '题库卷', materialId: null, savedAt: new Date().toISOString(),
      questions: [{
        id: 'q1', kind: 'bank', prompt: '计算', explanation: null,
        sourceQuestionRef: { id: sourceId, rev: 1 }, sourceAccessEpoch: '0', sourceBasis: [],
        verification: {}, sharedMaterials: [],
      }],
      assessmentRelease: release,
    }, ['storage', workbookAssessmentPurpose]);
  }));
  await using server = await startStudioHttp(db, { workbook, routePacks: [w5RoutePack(db)] });
  const api = studioJsonApi<Record<string, unknown>>(server.origin, { strict: true });
  const submitted = await api('POST', `/api/papers/${paperId}/attempts`, {
    requestId: 'man661-bank-attempt', paperRev: 1, answers: { q1: '2' },
  });
  expect(submitted.status).toBe(200);
  const attemptId = (submitted.body.attempts as { id: string; requestId: string }[])
    .find(entry => entry.requestId === 'man661-bank-attempt')!.id;
  const taught = await api('POST', `${appealsPath(paperId, attemptId)}/teaching`, {
    paperRev: 1, attemptRev: 1, enabled: true,
  });
  expect(taught.status).toBe(200);
  const attemptFact = await studioHost(db).snapshot(tx =>
    storageRead(tx).fact(factId(attemptId), { mode: 'following' }));
  const attempt = workbookAttempt(attemptFact.value);
  const submissionRef = { id: factId(attemptId), rev: 2 as Revision };
  const submission = frozenWorkbookSubmission(release, submissionRef, attempt.answers, undefined);
  const gradeValue = workbookAssessmentValue(release, submission, [{
    outcome: {
      itemId: 'q1', criterionId: 'result', state: 'scored', earned: 0,
      evidence: [{ slotId: 'answer', path: '' }],
    },
  }]);
  const gradeId = factId(stableId('man661-bank-grade'));
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const manifest = parseManifest({
      version: 1, learner: studioLearner, purpose: workbookAssessmentPurpose, gatherTick: tick,
      inputs: [
        { kind: 'fact', id: paperId, rev: 2, accessEpoch: '1', mode: 'following' },
        { kind: 'fact', id: factId(attemptId), rev: 2, accessEpoch: '1', mode: 'following' },
      ],
    });
    await storeSettledValue(tx, tick, {
      kind: 'publish', id: derivationId(gradeId), slotType: workbookFormalAssessmentType,
      key: formalAssessmentSlotKey(workbookFormalAssessmentType, releaseRef, submissionRef),
      deriver: workbookBankAssessmentPolicy.deriver,
      scope: { releaseRef, submissionRef, releaseEpoch: '1', submissionEpoch: '1' },
      value: gradeValue, previous: null, manifest,
    }, { onSlotChanged: async () => {} });
  }));
  const appeal = await api('POST', `${appealsPath(paperId, attemptId)}/appeals`, {
    requestId: 'man661-bank-appeal', itemId: 'q1', reason: '应得分',
  });
  expect(appeal.status).toBe(200);
  expect(appeal.body).toMatchObject({
    status: 'resolved', stale: false,
    resolution: { verdict: 'correct', score: { earned: 1, maximum: 1 }, outcome: 'overturned' },
  });
});

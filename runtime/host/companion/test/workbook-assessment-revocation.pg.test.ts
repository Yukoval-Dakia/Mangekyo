import { expect } from 'vitest';
import { factId, type Revision } from '../../../../kernel/src/declarations/ids.ts';
import { relayPending } from '../../../../kernel/src/work/index.ts';
import { workbookTextEvaluator } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { workbookAssessmentPurpose, workbookDraft, workbookPaperType, workbookRubricAssessmentType } from '@mangekyo/module-activity/views/workbook-values';
import { createDefaultWorkbookAssessmentHost } from '../../classroom-workbook/workbook-assessment.ts';
import {
  openWorkbookAssessment, prepareWorkbookRelease, workbookAssessmentSlot,
} from '../../classroom-workbook/workbook-assessment.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { mockProviderSettings, openStudioTestConfig } from './fixtures/studio-config.ts';
import { startMockServer } from './fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModule } from './modules.ts';

for (const scenario of ['authorized Python follow-up', 'revoked Python follow-up', 'revoked HTTP retry', 'revoked late score'] as const) {
  studioPgTest(`MAN-17 formal assessment: ${scenario}`, async db => {
    const paperId = factId(stableId('assessment-revocation-paper'));
    const releaseRef = { id: paperId, rev: 1 as Revision };
    const draft = workbookDraft({
      title: '计算', questions: [{ kind: 'rubric', prompt: '计算 6 × 7。', rubric: '检查结果。' }],
    });
    const assessmentRelease = prepareWorkbookRelease({
      items: [{
        itemId: 'q1', promptRef: releaseRef, slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
        criteria: [{
          criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], evaluator: workbookTextEvaluator, maximum: 1,
          missingEvidence: 'insufficient-evidence',
          source: { kind: 'product-rubric', ref: releaseRef, path: '/questions/0/rubric' }, parameters: { routeId: 'assessment' },
        }],
      }],
    }, paperId, draft);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, paperId, workbookPaperType, { ...draft, assessmentRelease, savedAt: new Date().toISOString() },
        ['storage', workbookAssessmentPurpose])));
    const assessment = openWorkbookAssessment(db, createDefaultWorkbookAssessmentHost());
    const workbook = openWorkbook(db, await loadStudioTestModule('activity'), { assessment });
    const [attempt] = (await workbook.submit(paperId, {
      requestId: 'assessment-revocation-attempt', answers: { q1: '42' }, assessmentConsent: ['q1'],
    })).attempts;
    if (!attempt) throw new Error('Expected a queued submission');

    const authorized = scenario === 'authorized Python follow-up';
    const python = authorized || scenario === 'revoked Python follow-up';
    const requests: string[][] = [];
    let revocation: Promise<void> | undefined;
    const provider = await startMockServer(async (_req, res, raw) => {
      const { messages } = JSON.parse(raw) as { messages: { role: string }[] };
      requests.push(messages.map(message => message.role));
      if (requests.length === 1 && !authorized) {
        revocation = mutateFactAccess(db, attempt.id, { purpose: ['storage'], bumpEpoch: true });
        await revocation;
      }
      if (requests.length === 1 && scenario === 'revoked HTTP retry') {
        res.writeHead(503, { 'retry-after': '0' }).end();
        return;
      }
      const toolUse = requests.length === 1 && python;
      const delta = toolUse ? { tool_calls: [{ index: 0, id: 'calc', type: 'function',
        function: { name: 'python_check', arguments: JSON.stringify({ expression: '6 * 7 == 42' }) } }] }
        : { content: JSON.stringify({ verdict: 'correct', checks: [{
          criterion: '结果', status: 'correct', reference: '42', quote: '42', earned: 1, possible: 1,
        }] }) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
        'data: ' + JSON.stringify({ model: 'assessment-fixture', choices: [{ delta, finish_reason: toolUse ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n',
      );
    });
    const config = openStudioTestConfig('mangekyo-formal-assessment-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
    try {
      const settings = mockProviderSettings({ baseUrl: `${provider.origin}/v1`, model: 'assessment-fixture' });
      config.writeSettings(settings);
      const { id, baseUrl, protocol, credentialRevision } = settings.providers[0]!;
      config.writeAccess({ version: 1, routes: { [id]: { enabled: true, baseUrl, protocol, credentialRevision, revision: 'assessment-grant' } } });
      await relayPending(db, ref => assessment.execute(ref));
      expect(requests).toEqual(authorized ? [['system', 'user'], ['system', 'user', 'assistant', 'tool']] : [['system', 'user']]);
      if (!authorized) expect(revocation).toBeDefined();
      const detail = await workbook.get(paperId);
      expect(detail.attempts[0]?.formalAssessment).toMatchObject({ state: authorized ? 'complete' : 'blocked' });
      const { rowCount } = await db.query(
        `SELECT id FROM derivations WHERE learner_id=$1 AND slot_type=$2 AND effective_tick IS NOT NULL`,
        [studioLearner, workbookAssessmentSlot],
      );
      expect(rowCount).toBe(authorized ? 1 : 0);
    } finally {
      config.close();
      await provider.close();
    }
  });
}

studioPgTest('MAN-17 manual rubric checks attempt access before retrying a 503', async db => {
  const paperId = factId(stableId('manual-retry-paper'));
  const draft = workbookDraft({ title: '手动批改', questions: [{ kind: 'rubric', prompt: '计算 6 × 7。', rubric: '检查结果。' }] });
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, paperId, workbookPaperType,
    { ...draft, savedAt: new Date().toISOString() }, ['storage'])));
  const workbook = openWorkbook(db, await loadStudioTestModule('activity'));
  const [attempt] = (await workbook.submit(paperId, {
    requestId: 'manual-rubric-attempt', answers: { q1: '42' }, assessmentConsent: [],
  })).attempts;
  if (!attempt) throw new Error('Expected a manual rubric attempt');
  let requests = 0;
  const provider = await startMockServer(async (_req, response) => {
    if (++requests === 1) await mutateFactAccess(db, attempt.id, { purpose: ['storage'], bumpEpoch: true });
    response.writeHead(503, { 'retry-after': '0' }).end();
  });
  const config = openStudioTestConfig('mangekyo-manual-retry-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
  try {
    const settings = mockProviderSettings({ baseUrl: `${provider.origin}/v1`, model: 'assessment-fixture' });
    config.writeSettings(settings);
    const { model, baseUrl, protocol, reasoningEffort, activeProviderId: providerId } = settings;
    await expect(workbook.assess(paperId, attempt.id, { questionId: 'q1', requestId: 'manual-rubric-score',
      route: { model, baseUrl, protocol, reasoningEffort, providerId }, providerBaseUrl: baseUrl,
      consent: 'send-question-answer-rubric' })).rejects.toThrow();
    expect(requests).toBe(1);
    const { rows } = await db.query('SELECT id FROM derivations WHERE learner_id=$1 AND slot_type=$2 AND effective_tick IS NOT NULL', [studioLearner, workbookRubricAssessmentType]);
    expect(rows).toHaveLength(0);
  } finally { config.close(); await provider.close(); }
});

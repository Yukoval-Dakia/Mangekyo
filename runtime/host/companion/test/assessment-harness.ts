import type { ServerResponse } from 'node:http';
import { mockProviderSettings, openStudioTestConfig } from './fixtures/studio-config.ts';

const EMPTY_LLM_ENV = { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' };

export const assessmentConfig = (prefix: string) => openStudioTestConfig(prefix, EMPTY_LLM_ENV);

export function writeAssessmentSettings(config: ReturnType<typeof openStudioTestConfig>, origin: string, model = 'assessment-fixture') {
  const settings = mockProviderSettings({ baseUrl: origin + '/v1', model });
  config.writeSettings(settings);
  return settings;
}

export function sseDelta(res: ServerResponse, delta: object, finish = 'stop', model = 'assessment-fixture') {
  const chunk = { model, choices: [{ delta, finish_reason: finish }] };
  res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
}

export function gradeDelta(verdict = 'correct', model = 'assessment-fixture') {
  const checks = [{ criterion: '结果', status: verdict, reference: '42', quote: '42', earned: 1, possible: 1 }];
  return { content: JSON.stringify({ verdict, checks }) };
}

export { mockProviderSettings };

import type { Revision } from '../../../../kernel/src/declarations/ids.ts';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { workbookTextEvaluator } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { workbookDraft, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { prepareWorkbookRelease } from '../../classroom-workbook/workbook-assessment.ts';
import type { Db } from '@mangekyo/kernel/host-api';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openResearch } from '../../research/research.ts';
import { seedStudioFact } from './fixtures/studio-pg.ts';
import { loadStudioTestModule, studioTestCommands } from './modules.ts';

export function formalAssessmentRelease(paperId: ReturnType<typeof factId>, draft: ReturnType<typeof workbookDraft>) {
  const releaseRef = { id: paperId, rev: 1 as Revision };
  return {
    releaseRef,
    release: prepareWorkbookRelease({
      items: [{
        itemId: 'q1', promptRef: releaseRef, slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
        criteria: [{
          criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], evaluator: workbookTextEvaluator, maximum: 1,
          missingEvidence: 'insufficient-evidence',
          source: { kind: 'product-rubric', ref: releaseRef, path: '/questions/0/rubric' }, parameters: { routeId: 'assessment' },
        }],
      }],
    }, paperId, draft),
  };
}

export async function seedAssessmentPaper(
  db: Db, paperId: ReturnType<typeof factId>, draft: object, purpose: string[],
) {
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, paperId, workbookPaperType, { ...draft, savedAt: new Date().toISOString() }, purpose)));
}

export async function retryWorkbookFixture(db: Db) {
  const activity = await loadStudioTestModule('activity');
  const workbook = openWorkbook(db, activity);
  const research = openResearch(db, activity, await loadStudioTestModule('companion'));
  const companion = await loadStudioTestModule('companion');
  const { send } = studioTestCommands(db, [companion], 'retry', 'storage');
  const question = { id: 'q1', kind: 'rubric', prompt: '计算', rubric: '核对' };
  const independent = await workbook.save({ requestId: 'retry-paper', title: '批改', questions: [question] });
  const materialId = stableId('retry-material');
  const sourceQuestionRef = { id: stableId('retry-source'), rev: 1 };
  const upstream = { id: stableId('retry-upstream'), type: 'activity.textMaterial', rev: 1, epoch: '0' };
  const source = { id: stableId('retry-shared'), type: 'content.asset', rev: 1, epoch: '0' };
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const id of [materialId, upstream.id])
      await seedStudioFact(tx, tick, id, upstream.type, { title: '材料', text: 'A' }, ['storage']);
    await seedStudioFact(tx, tick, source.id, source.type, {
      kind: 'capture', title: '共享材料', blocks: [], basis: [upstream],
    }, ['storage']);
    await seedStudioFact(tx, tick, sourceQuestionRef.id, 'activity.workspaceEntry', {
      kind: 'question', title: '习题', body: question.prompt, rubric: question.rubric, basis: [],
    }, ['storage']);
  }));
  const sharedMaterials = [{ source, pieces: [{ text: 'A' }] }];
  const linked = await workbook.save({
    requestId: 'linked-paper', title: '关联批改', materialId, questions: [{ ...question, sourceQuestionRef, sharedMaterials }],
  });
  return { workbook, research, send, question, independent, linked, materialId, sourceQuestionRef, source, upstream };
}

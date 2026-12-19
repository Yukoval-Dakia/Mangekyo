import {
  acknowledgeStartedWork, factId, listLiveFactRows, relayPending, type Db, type FactId, type JsonObject, type Revision,
  type WorkRef,
} from '@mangekyo/kernel/host-api';
import { workbookTextEvaluator } from '@mangekyo/module-activity/views/workbook-assessment-values';
import {
  workbookAssessmentPurpose, workbookDraft, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { openWorkbookAssessment, prepareWorkbookRelease } from '../../classroom-workbook/workbook-assessment.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { displayPaperItems, seedRubricAssessment, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { readWorkbookAssessment } from '../../core/workbook-assessment-read.ts';
import { readMisconceptions } from '../misconceptions.ts';
import { verifyTurnUses } from '../current-learning-object.ts';

export const id = (key: string) => factId(stableId('MAN-627', key));
export const research = 'background-research';

export async function fixture(db: Db) {
  const modules = await loadStudioTestModules('activity', 'companion', 'learner');
  const workbook = openWorkbook(db, modules[0]);
  const host = studioHost(db);
  const run = host.boundHandler(modules, createStudioCommandHooks(), undefined, { verifyTurnUses });
  const concepts = Array.from({ length: 9 }, (_, i) => id(String(i)));
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const concept of concepts) {
      await seedStudioFact(tx, tick, concept, 'content.asset', {
        kind: 'concept', title: concept, blocks: [], basis: [],
      }, ['storage', 'teaching', research]);
    }
  }));
  const questions = concepts.slice(1).map(concept => ({
    kind: 'exact', prompt: '计算', answers: ['2'], selfCheck: false, conceptIds: [concepts[0], concept],
  }));
  const paper = await workbook.save({ requestId: 'paper-627', title: '练习', questions });
  const answers = Object.fromEntries(paper.questions.map(q => [q.id, '1']));
  const submit = (requestId: string) => workbook.submit(paper.id, { requestId, answers });
  const attempt = factId((await submit('first-627')).attempts[0]!.id);
  const pointers = () => host.snapshot(tx => listLiveFactRows(tx, { types: [misconceptionType] }));
  const read = (purpose: 'teaching' | typeof research = 'teaching', denied?: string) =>
    host.snapshot(async tx => (await readMisconceptions(tx, f => f.ref.id !== denied, undefined, { purpose })).items);
  const teaching = (paperRev: number, attemptRev: number, enabled: boolean) =>
    workbook.setTeaching(paper.id, attempt, { paperRev, attemptRev, enabled });
  const background = (revision: number, allowed: boolean) => run({
    requestId: 'background-' + revision, type: 'activity.setWorkbookResearchUse', purpose: 'storage',
    input: { paperId: paper.id, attemptId: attempt, revision, allowed },
  });
  const submitTurn = (key: string, extra: JsonObject = {}) => run({
    type: 'activity.submitTurn', purpose: 'teaching', requestId: key, input: { id: id(key), data: {
      caseId: 'companion', sessionId: id(key), parentId: null, answer: '第 3 题', allowBackgroundUnderstanding: true,
      model: 'test', baseUrl: 'http://127.0.0.1:9/v1', ...extra,
    } },
  });
  const rebut = (conceptId: string) => run({
    type: 'learner.declareCognitiveRebuttal', purpose: 'storage', requestId: 'rebuttal', input: {
      id: id('rebuttal'), teach: true, data: {
        kind: 'execution_slip', conceptId, targetSubmissionId: attempt, declaredAt: new Date().toISOString(),
      },
    },
  });
  return {
    host, workbook, run, concepts, paper, submit, attempt, pointers, read, teaching, background, submitTurn, rebut,
  };
}

export async function seedPhoto(host: ReturnType<typeof studioHost>, paperId: string, originalId: string) {
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, originalId, 'capture.source', {
    kind: 'photo', retentionPolicy: 'retained', occurredAt: null, recordedAt: new Date().toISOString(),
    unit: { kind: 'capture', title: '作答照片', blocks: [] },
    originals: [{ blobRef: originalId, name: 'a.png', mediaType: 'image/png', size: 12, sha256: 'c'.repeat(64) }],
    workbookAttachment: { paperId, itemId: 'q1', scope: 'once' },
  }, ['storage', 'workbook-assessment'])));
}


type GrantsHost = ReturnType<typeof studioHost>;
type GrantsWorkbook = ReturnType<typeof openWorkbook>;

export async function submitPhotoEssay(host: GrantsHost, workbook: GrantsWorkbook, concepts: readonly FactId[]) {
  const rubric = '列出推导过程';
  const paper = await workbook.save({
    requestId: 'essay-627', title: '推导',
    questions: [{ kind: 'rubric', prompt: '说明理由', rubric, conceptIds: [concepts[1]] }],
  });
  const originalId = id('q1');
  await seedPhoto(host, paper.id, originalId);
  const result = await workbook.submit(paper.id, {
    requestId: 'essay-answer',
    answers: { q1: 'x=1' }, assessmentConsent: [], questionAttachments: { q1: [{ originalId, rev: 1 }] },
  });
  return { rubric, paper, attemptId: factId(result.attempts[0]!.id) };
}

export const seedPartialEssayAssessment = (
  db: Db, paper: { id: string }, attemptId: FactId, rubric: string,
) => seedRubricAssessment(db, {
  extraInputs: [{ id: id('q1'), rev: 1, accessEpoch: '0' }],
  paperId: factId(paper.id), attemptId, questionId: 'q1', rubric, verdict: 'partial', evidence: ['x=1'],
  paperRev: 2, attemptRev: 2, accessEpoch: '1', mode: 'following', errorStage: 'execution',
});

export async function competitionHarness(
  db: Db, host: GrantsHost, workbook: GrantsWorkbook, concepts: readonly FactId[],
) {
  const conceptIds = [concepts[1]!];
  const lossPhoto = id('loss-photo');
  const passPhoto = id('pass-photo');
  const material = id('shared');
  const current = () => host.snapshot(async tx => {
    const { items } = await readMisconceptions(tx, () => true, conceptIds, { includeResolved: true });
    return items[0]?.value;
  });
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, material, 'capture.source', { kind: 'text' }, ['storage', 'teaching'])));
  const submit = async (
    prompt: string, partial: boolean,
    { photo, shared, mixed }: { photo?: FactId; shared?: boolean; mixed?: boolean } = {},
  ) => {
    const rubric = '列出推导过程';
    const question = partial ? { kind: 'rubric', rubric } : { kind: 'exact', answers: ['x=1'], selfCheck: false };
    const paper = await workbook.save({
      requestId: 'paper-' + prompt, title: prompt, questions: [{
        ...question, prompt, conceptIds: mixed ? [...conceptIds, concepts[2]!] : conceptIds,
        ...(shared && { sharedMaterials: [{
          source: { id: material, type: 'capture.source', rev: 1, epoch: '0' }, pieces: [{ text: '材料' }],
        }] }),
      }],
    });
    const paperId = factId(paper.id);
    if (photo) await seedPhoto(host, paperId, photo);
    await displayPaperItems(workbook, paperId, 1, ['q1']);
    const submission = await workbook.submit(paperId, {
      requestId: 'submit-' + prompt, paperRev: 1, answers: { q1: 'x=1' }, assessmentConsent: [],
      ...(photo && { questionAttachments: { q1: [{ originalId: photo, rev: 1 }] } }),
    });
    const attemptId = factId(submission.attempts[0]!.id);
    await workbook.setTeaching(paperId, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
    if (partial) await seedRubricAssessment(db, {
      extraInputs: photo ? [{ id: photo, rev: 1, accessEpoch: '0' }] : [],
      paperId, attemptId, questionId: 'q1', verdict: 'partial', rubric, evidence: ['x=1'], errorStage: 'execution',
      paperRev: 2, attemptRev: 2, accessEpoch: '1', mode: 'following',
    });
    return { paperId, attemptId };
  };
  // The interactive command only accepts a subset of targets. Exercise imported holds on original photos.
  const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const hold = (target: string, held: boolean) => {
    const key = id('hold-' + target);
    const data = { target, held };
    return write([held
      ? { kind: 'create', id: key, factType: 'companion.memoryHold', purpose: ['storage'], data }
      : { kind: 'correct', id: key, expectedRev: 1 as Revision, data },
    ], (target === lossPhoto ? 10 : 20) + Number(held));
  };
  return { conceptIds, lossPhoto, passPhoto, material, current, write, hold, submit };
}

export async function seedScoredRubricAssessments(db: Db, host: GrantsHost, concepts: readonly FactId[]) {
  const conceptIds = [concepts[1]!];
  const [activity] = await loadStudioTestModules('activity');
  const assessment = openWorkbookAssessment(db, {
    resolveAssessmentRoute: async route => ({
      id: route, reserve: async () => true, score: async () => ({
        state: 'scored', earned: 0, feedback: '核对步骤', quote: '1', reportedModel: 'test',
      }),
    }),
  });
  const workbook = openWorkbook(db, activity, { assessment });
  const original = 1 as Revision;
  const grades: { state: string }[] = [];
  for (const prompt of ['first', 'second']) {
    const paperId = id(prompt);
    const releaseRef = { id: paperId, rev: original };
    const draft = workbookDraft({ title: prompt, questions: [{
      kind: 'rubric', prompt, rubric: '计算', conceptIds,
    }] });
    const release = prepareWorkbookRelease({ items: [{
      itemId: 'q1', promptRef: releaseRef,
      slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
      criteria: [{
        criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], maximum: 1,
        evaluator: workbookTextEvaluator, parameters: { routeId: 'test-route' },
        missingEvidence: 'insufficient-evidence',
        source: { kind: 'product-rubric', ref: releaseRef, path: '/questions/0/rubric' },
      }],
    }] }, paperId, draft);
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, paperId, workbookPaperType, {
      ...draft, savedAt: new Date().toISOString(), assessmentRelease: release,
    }, ['storage', workbookAssessmentPurpose])));
    await displayPaperItems(workbook, paperId, 1, ['q1']);
    const submitted = await workbook.submit(paperId, {
      requestId: 'answer-' + prompt, paperRev: 1, answers: { q1: '1' }, assessmentConsent: 'send-question-answer-rubric',
    });
    const attemptId = factId(submitted.attempts[0]!.id);
    const ready: WorkRef[] = [];
    await relayPending(db, async (_, intent) => {
      const ref = await acknowledgeStartedWork(db, intent);
      if (ref) ready.push(ref);
    });
    for (const ref of ready) await assessment.execute(ref);
    grades.push(await host.snapshot(tx => readWorkbookAssessment(tx, release, { id: attemptId, rev: original })));
    await workbook.setTeaching(paperId, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  }
  return { conceptIds, grades };
}

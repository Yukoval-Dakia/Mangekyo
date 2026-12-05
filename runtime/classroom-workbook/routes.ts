import type { PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type { CommandHooks, Db, DurableJobManager } from '../../kernel/src/host-api.ts';
import type { CodeSandboxRunner } from '../../modules/activity/code-sandbox-assessment.ts';
import type { ClassroomOperation } from '../../modules/activity/classroom.ts';
import {
  parseWorkbookAttachmentMultipart, workbookAttachmentErrorStatus, workbookAttachmentFileLimit,
} from '../../modules/activity/workbook-attachments.ts';
import { ridingReview } from '../../modules/activity/workbook-views.ts';
import { readJsonBody, RequestError, runAbortable, sendJson, type RoutePack } from '../host-core/endpoint-kit.ts';
import { readBody } from '../host-core/intake.ts';
import { studyMethodRoutePack } from '../host-core/study-method.ts';
import { readCalcArtifactById } from './calc-artifacts.ts';
import type { openCapturePapers } from './capture-papers.ts';
import { factId as classroomFactId, type openClassrooms } from './classroom.ts';
import { examPacingRoutePack, type ExamPacingDeriver } from './exam-pacing.ts';
import { faultPatternRoutePack } from './fault-pattern-routes.ts';
import type { openTextbook } from '../knowledge/textbook.ts';
import { issueGraphQuickPaperResponse } from './graph-quick-paper.ts';
import type { openLibrary } from './library.ts';
import { paperProcessReviewRoutePack } from './paper-process-review.ts';
import { registerPdfRoundtripRoutes } from './pdf-roundtrip.ts';
import type { openPractice } from './practice.ts';
import { actOnArtifact } from './presentation-store.ts';
import type { openPracticeAdmission } from './sealed-practice.ts';
import type { openTakeaway } from './takeaway.ts';
import { workbookAppealRoutePack } from './workbook-appeal.ts';
import { readWorkbookDisplayAccess } from './workbook-display-access.ts';
import type { openWorkbook } from './workbook.ts';

export type ClassroomWorkbookRouteDeps = {
  readonly db: Db;
  readonly classrooms: ReturnType<typeof openClassrooms>;
  readonly library: ReturnType<typeof openLibrary>;
  readonly practice: ReturnType<typeof openPractice>;
  readonly workbook: ReturnType<typeof openWorkbook>;
  readonly takeaways: ReturnType<typeof openTakeaway>;
  readonly capturePapers: ReturnType<typeof openCapturePapers>;
  readonly practiceAdmission?: ReturnType<typeof openPracticeAdmission>;
  readonly pythonHost?: PythonDeriverHost;
  readonly textbook?: ReturnType<typeof openTextbook>;
  readonly jobs?: DurableJobManager;
};

export function createClassroomWorkbookRoutePack(deps: ClassroomWorkbookRouteDeps): RoutePack {
  const { db, classrooms, library, practice, workbook, takeaways, capturePapers, pythonHost } = deps;
  const requireAdmission = () => {
    if (!deps.practiceAdmission) throw new RequestError(404, '这个入口不存在。');
    return deps.practiceAdmission;
  };
  return kit => {
    const { raw, get, post, offline, getOne, putOne, postOne, abortablePost } = kit;

    raw('POST', '/api/knowledge/graph/:seg/quick-paper', async (req, res, [id]) => {
      const r = await issueGraphQuickPaperResponse(db, workbook, id!, await readJsonBody(req), pythonHost);
      sendJson(res, r.status, r.body);
    });

    get('/api/capture/papers', () => capturePapers.list());
    post('/api/capture/papers/(issue|collect|reprint|displayed)', (input, [op]) =>
      capturePapers[op as 'issue' | 'collect' | 'reprint' | 'displayed'](input));
    paperProcessReviewRoutePack(capturePapers)(kit);
    registerPdfRoundtripRoutes(kit, db, capturePapers);

    get('/api/papers', () => workbook.list());
    post('/api/papers', input => workbook.save(input), 201);
    offline('/api/papers/sealed-practice', (input, wm) => requireAdmission().admit(input, wm), 201);
    getOne('/api/papers/sealed-practice/:ulid/teaching', id => requireAdmission().getTeaching(id));
    putOne('/api/papers/sealed-practice/:ulid/teaching', (id, input) => requireAdmission().teaching(id, input));
    get('/api/papers/:ulid/attempts/:ulid/answer-displays', ([p, a], url) =>
      readWorkbookDisplayAccess(db, p!, a!, url.searchParams.get('after')));
    post('/api/papers/:ulid/attempts/:ulid/assessments', (input, [p, a]) => workbook.assess(p!, a!, input));
    offline('/api/papers/:ulid/attempts/:ulid/corrections', (input, wm, [p, a]) => workbook.correct(p!, a!, input, wm));
    offline('/api/papers/:ulid(?:/attempts/:ulid)?/takeaways(?:/(open|display|undo))?', (input, _wm, [p, a, action]) =>
      takeaways.mutate(p!, a, (action ?? 'save') as 'save' | 'open' | 'display' | 'undo', input));
    postOne('/api/papers/:ulid/help-exposure', (id, input) => takeaways.recordHintExposure(id, input));
    get('/api/papers/:ulid/attempts/:ulid/takeaways/:item', ([paperId, attemptId, itemId]) => takeaways.read(paperId!, attemptId!, itemId!));
    get('/api/papers/:ulid(?:/(print|pre-submit-pitfalls))?', ([id, op]) =>
      op === 'print' ? workbook.sheet(id!) : op ? workbook.preSubmitPitfalls(id!) : workbook.get(id!));
    offline('/api/papers/:ulid/attempts', (input, _wm, [id]) => workbook.submit(id!, input));
    raw('POST', '/api/papers/:ulid/attachments', async (req, res, [id]) => {
      const rawWatermark = typeof req.headers['x-deletion-watermark'] === 'string' ? req.headers['x-deletion-watermark'] : undefined;
      const upload = await parseWorkbookAttachmentMultipart(
        await readBody(req, workbookAttachmentFileLimit + 256 * 1024),
        req.headers['content-type'],
        rawWatermark,
      ).catch(e => {
        const s = workbookAttachmentErrorStatus(e);
        if (s) throw new RequestError(s, (e as Error).message);
        throw e;
      });
      const { receipt, watermark } = await workbook.uploadAttachment(id!, { ...upload, bytes: Buffer.from(upload.bytes) });
      res.setHeader('X-Deletion-Watermark', watermark);
      sendJson(res, 201, receipt);
    });
    raw('GET', '/api/papers/:ulid/reading-context', (_req, res, [id], url) =>
      runAbortable(res, s => workbook.readingLabels(id!, url.searchParams, s)));
    abortablePost('/api/papers/:ulid/reading-context', (input, signal, [id]) => workbook.readingContext(id!, input, signal));
    postOne('/api/papers/:ulid/presentation', (id, input) => workbook.recordPresentation(id, input));
    get('/api/review', async () => [...await workbook.review(), ...ridingReview(await practice.read())]);

    get('/api/workspace', () => library.snapshot());
    get('/api/materials/:ulid/reading', ([id]) => library.reading(id!));
    get('/api/materials/vocab-cues', (_p, url) => library.vocabCue.list((url.searchParams.get('ids') ?? '').split(',').filter(Boolean)));
    get('/api/materials/:ulid/vocab-cue', ([id]) => library.vocabCue.read(id!));
    offline('/api/materials/:ulid/vocab-cue', (input, wm, [id]) => library.vocabCue.mark({ ...input, materialId: id, deletionWatermark: wm }), 201);
    offline('/api/materials', ({ requestId, title, text }, wm) => library.capture({ requestId, title, text }, wm), 201);
    post('/api/goal', ({ requestId, text }) => library.setGoal({ requestId, text }));
    get('/api/practice/riding', () => practice.read());
    offline('/api/practice/riding', input => practice.submit(input));

    get('/api/classrooms', (_p, url) => {
      const status = url.searchParams.get('status');
      if (status === 'active') return classrooms.listActive();
      const rawLimit = Number(url.searchParams.get('limit'));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 20;
      return classrooms.list({ status, limit });
    });
    post('/api/classrooms', input => classrooms.start(input), 202);
    post('/api/classrooms/prep', input => classrooms.prep(input, deps.jobs), 202);
    getOne('/api/classrooms/:ulid', id => classrooms.get(classroomFactId(id)));
    getOne('/api/classrooms/:ulid/print', id => classrooms.print(classroomFactId(id)));
    postOne('/api/classrooms/:ulid/chat', (id, input) => classrooms.chat(classroomFactId(id), input), 202);
    postOne('/api/classrooms/:ulid/handout-patch', (id, input) => classrooms.patchHandout(classroomFactId(id), input));
    post('/api/classrooms/:ulid/blocks/:seg/submit', (input, [id, seg]) => classrooms.submitBlock(classroomFactId(id!), seg!, input));
    post('/api/classrooms/:ulid/blocks/:seg/state', (input, [id, seg]) => classrooms.updateBlockState(classroomFactId(id!), seg!, input));
    post('/api/classrooms/:ulid/blocks/:seg/distill', (input, [id, seg]) => classrooms.distillBlock(classroomFactId(id!), seg!, input, deps.textbook));
    post('/api/classrooms/:ulid/(adjust|advance|skip|finish|archive)', (input, [id, op]) =>
      classrooms.mutate(classroomFactId(id!), op as ClassroomOperation, input));
    faultPatternRoutePack(db)(kit);

    postOne('/api/sessions/:ulid/artifact-actions', (id, input) => actOnArtifact(db, id, input));
    raw('GET', '/api/calc-artifacts/:ulid', async (_req, res, [id]) => {
      const artifact = await readCalcArtifactById(db, id!);
      res.setHeader('Cache-Control', 'private, immutable');
      res.setHeader('X-Calc-Output-Sha256', artifact.outputSha256);
      if (artifact.buffer) {
        res.statusCode = 200;
        res.setHeader('Content-Type', artifact.mediaType);
        res.end(artifact.buffer);
        return;
      }
      sendJson(res, 200, artifact.json ?? {});
    });
  };
}

/** Composite W5 route pack (workbook appeals + study methods + exam pacing) for server & w5-host tests. */
export function w5RoutePack(
  db: Db,
  deps: { readonly pythonHost?: { derive: ExamPacingDeriver }; readonly hooks?: CommandHooks; readonly runCodeSandbox?: CodeSandboxRunner } = {},
): RoutePack {
  const appeals = workbookAppealRoutePack(db, deps.hooks, deps.runCodeSandbox ? { runCodeSandbox: deps.runCodeSandbox } : {});
  const studyMethods = studyMethodRoutePack(db);
  const examPacing = examPacingRoutePack(db, deps.pythonHost ? { pythonHost: deps.pythonHost } : {});
  return kit => {
    appeals(kit);
    studyMethods(kit);
    examPacing(kit);
  };
}

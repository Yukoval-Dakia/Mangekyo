import { gradeIntakeView } from '../../modules/activity/captured-paper-grade-view.ts';
import capturedPaperGrade from '../../modules/activity/derivers/captured-paper-grade.ts';
import { extractLocalDocument, identifyLocalDocument } from '@mangekyo/executor-document-extraction/local';
import { mineruSupports } from '@mangekyo/executor-document-extraction/mineru';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CrossModuleWrites } from '../../kernel/src/commands/contracts.ts';
import { readHttpBody, sendHttpJson } from '../../kernel/src/http-kit.ts';
import {
  commandId, createSettledDerivation, factId, isFactUnavailable, LifecycleError,
  type CommandHooks, type Db, type DbTransaction, type Tick,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import type { WorkRef } from '../../kernel/src/work/index.ts';
import * as intakeOps from '../../modules/capture/intake-operations.ts';
import { createIntakeHost } from '../../modules/capture/intake-studio-host.ts';
import {
  appendIntakePagesCommand, captureIntakeCommand, completeCloudIntakeCommand, completeVisionIntakeCommand,
  correctIntakeCommand, intakePurpose, intakeTextLimit, retryVisionIntakeCommand, type IntakeExtraction,
} from '../../modules/capture/intake-values.ts';
import { submittedWatermark } from '../../modules/capture/request.ts';
import {
  assetType as questionAssetType, classifyConfirmIntakeError, confirmIntakeQuestionsCommand,
  parseBankConfirmRequest, summarizeIntakeQuestionConfirmation,
} from '../../modules/content/intake-question-bank.ts';
import { questionMetaDraftType, questionStateType } from '../../modules/content/question-state.ts';
import { materialType } from '../../modules/content/text-material.ts';
import type { openCapturePapers } from './capture-papers.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { parseRequest, stableId, studioHost, studioLearner, ulidPattern } from './identity.ts';
import { cloudIntakeSlot, enqueueCloudIntake, mineruToken, type CloudIntakeInput } from './intake-cloud.ts';
import { completeIntakeWorkCommand, intakeCaptureId, intakeIdFor, openIntakeLifecycle } from './intake-lifecycle.ts';
import { digest, openIntakeObjects } from './intake-objects.ts';
import { completeVisionIntake, enqueueVisionIntake, resolveVisionIntakeConfig, type VisionIntakeInput, type VisionOcrCallTelemetry } from './intake-vision.ts';
import { RequestError } from './sessions.ts';

export { intakeSwiftTimeoutMs } from '@mangekyo/executor-document-extraction/local';
export type { IntakeMetadata } from '../../modules/capture/intake-view.ts';
export const intakeWriteTargets = {
  [captureIntakeCommand]: { create: [materialType] }, [correctIntakeCommand]: { correct: [materialType] },
  [completeCloudIntakeCommand]: { correct: [materialType] }, [completeVisionIntakeCommand]: { correct: [materialType] },
  [retryVisionIntakeCommand]: { correct: [materialType] }, [appendIntakePagesCommand]: { correct: [materialType] },
  [confirmIntakeQuestionsCommand]: { create: [questionAssetType, questionStateType, questionMetaDraftType] },
} satisfies CrossModuleWrites;
export const readBody = (request: IncomingMessage, limit: number) =>
  readHttpBody(request, limit, () => new RequestError(413, '请求内容过长。'));
export function openIntake(db: Db, captureModule: LoadedModule, content: LoadedModule,
  hooks: CommandHooks = createStudioCommandHooks(), workbook?: { save(input: unknown): Promise<{ id: string }> }) {
  const host = studioHost(db), runtime = { modules: [captureModule, content], crossModuleWrites: intakeWriteTargets };
  const exec = host.boundHandler(runtime.modules, hooks, undefined, { crossModuleWrites: intakeWriteTargets });
  const objects = openIntakeObjects(db), lifecycle = openIntakeLifecycle(db, objects.erase);
  const saveWith = (before: (tx: DbTransaction, tick: Tick) => Promise<void>) => host.boundHandler(runtime.modules, {
    async onFactsChanged(tx, tick, changes) {
      await before(tx, tick);
      await hooks.onFactsChanged(tx, tick, changes);
    },
  }, undefined, { crossModuleWrites: intakeWriteTargets });
  const readGrades = createSettledDerivation(db, { learner: studioLearner, purpose: intakePurpose }, capturedPaperGrade);
  const grades = (documentId: ReturnType<typeof intakeIdFor>, rev: number) => readGrades(documentId, { documentId }, value => value.intake.rev === rev && (value.items.length > 0 || value.references.length > 0));
  const core = createIntakeHost<Buffer>({
    prepareDeps: {
      isBuffer: Buffer.isBuffer, parseWatermark: submittedWatermark,
      materialIdFor: requestId => factId(stableId('intake-material', requestId)),
      identify: (bytes, ext, declaredType) => identifyLocalDocument(bytes as Buffer, ext, declaredType),
      sha256: bytes => digest(bytes as Buffer),
    },
    intakeIdFor, intakeCaptureId,
    makeError: (s, m) => new RequestError(s, m),
    isNotFoundError: e => e instanceof RequestError && e.status === 404,
    parseRequest, snapshot: host.snapshot,
    readFact: (tx, id) => host.read(tx, intakePurpose).fact(id, { mode: 'following' }),
    readFactOrNull: (tx, id) => host.readOrNull(tx, intakePurpose, id, { mode: 'following' }),
    readContext: tx => host.read(tx, intakePurpose),
    checkCaptureLifecycle: (tx, id, wm) => lifecycle.checkCapture(tx, id, wm),
    exec, saveWith, objects, mineruSupports, hasMineruToken: () => Boolean(mineruToken()),
    extractLocal: (kind, staged, bytes) => extractLocalDocument(kind as never, staged, bytes, intakeTextLimit),
    enqueueCloud: enqueueCloudIntake, enqueueVision: enqueueVisionIntake,
    confirmBankQuestions: async (materialId, requestId, value, runExec) => {
      const data = parseRequest(() => parseBankConfirmRequest(materialId, value), '拍卷题目确认无效。');
      const receipt = await runExec({
        purpose: intakePurpose, type: confirmIntakeQuestionsCommand,
        id: commandId(stableId('intake-question-confirmation', requestId)), input: data,
      }).catch(error => {
        const mapped = classifyConfirmIntakeError(error, isFactUnavailable(error));
        throw mapped ? new RequestError(mapped.status, mapped.message) : error;
      });
      return host.snapshot(tx => summarizeIntakeQuestionConfirmation(host.read(tx, intakePurpose), data, receipt.wrote));
    },
    ...(workbook ? { defaultWorkbook: workbook } : {}),
  });
  return {
    ...core, lifecycle,
    correct: (input: Parameters<typeof core.correct>[0]) => gradeIntakeView(core.correct(input), view => grades(intakeIdFor(factId(view.id)), view.revision)),
    questionCards: (id: string) => gradeIntakeView(core.questionCards(id), view => grades(intakeIdFor(factId(id)), view.intakeRev)),
    paperReturn: (input: Parameters<typeof core.paperReturn>[0], papers: ReturnType<typeof openCapturePapers>) =>
      core.paperReturn(input, (sel, payload) => papers.upload(sel, payload)),
    completeCloud: (ref: WorkRef, input: CloudIntakeInput, extraction: IntakeExtraction) =>
      completeIntakeWorkCommand(db, runtime, hooks, ref, input, extraction,
        { slotType: cloudIntakeSlot, commandType: completeCloudIntakeCommand, stableTag: 'intake-mineru-result' }),
    completeVision: (ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction, telemetry?: readonly VisionOcrCallTelemetry[]) =>
      completeVisionIntake(db, runtime, hooks, ref, input, extraction, telemetry),
  };
}
const cardRouteRegex = new RegExp(`^/api/materials/(${ulidPattern})/(question-cards|confirm-drafts)$`);
export async function handleIntakeRequest(
  intake: ReturnType<typeof openIntake>, request: IncomingMessage, response: ServerResponse, pathname: string,
  method: string | undefined, papers?: ReturnType<typeof openCapturePapers>, workbook?: { save(input: unknown): Promise<{ id: string }> },
): Promise<boolean> {
  const cardRoute = cardRouteRegex.exec(pathname);
  if (cardRoute?.[1]) {
    const isCards = cardRoute[2] === 'question-cards';
    if (method !== (isCards ? 'GET' : 'POST')) {
      sendHttpJson(response, 405, { error: '这个入口只接受指定操作。' });
      return true;
    }
    try {
      const result = isCards
        ? await intake.questionCards(cardRoute[1])
        : await intake.confirmDrafts(cardRoute[1], JSON.parse((await readBody(request, 1_048_576)).toString('utf8')), workbook);
      sendHttpJson(response, isCards ? 200 : 201, result);
      return true;
    } catch (error) {
      const formatted = intakeOps.formatIntakeErrorResponse(error, isCards ? '这份材料的核对卡无法读取。' : '拍卷确认未能完成。',
        { syntaxMessage: error instanceof SyntaxError ? error.message : undefined });
      sendHttpJson(response, formatted.status, formatted.body);
      return true;
    }
  }
  if (!intakeOps.parseIntakeRoute(pathname, method)) return false;
  const visionOcr = method === 'GET' && pathname === '/api/intake/options' ? Boolean(await resolveVisionIntakeConfig()) : false;
  const connection = new AbortController();
  response.once('close', () => connection.abort());
  const outcome = await intakeOps.dispatchIntakeHttp(pathname, method, {
    signal: connection.signal,
    headers: request.headers, readBody: limit => readBody(request, limit), fromArrayBuffer: buf => Buffer.from(buf),
    decodeUtf8Bytes: bytes => bytes.toString('utf8'), parseWatermark: submittedWatermark,
    readLifecycleError: (error, includeCode) => error instanceof LifecycleError
      ? { status: error.status, message: error.message, ...(includeCode ? { code: error.code } : {}) } : null,
    mineruEnabled: () => Boolean(mineruToken()), visionOcrEnabled: () => visionOcr, hasPapers: Boolean(papers),
    lifecycleState: () => intake.lifecycle.state(), erase: (id, input) => intake.lifecycle.erase(id, input),
    ...intake, paperReturn: input => intake.paperReturn(input, papers!),
  });
  if (!outcome) return false;
  if (connection.signal.aborted) return true;
  if (outcome.kind === 'bytes') {
    response.writeHead(outcome.status, outcome.headers).end(outcome.bytes);
    return true;
  }
  if (outcome.headers) for (const [name, value] of Object.entries(outcome.headers)) response.setHeader(name, value);
  sendHttpJson(response, outcome.status, outcome.body);
  return true;
}

import type { ServerResponse } from 'node:http';
import { rasterizeIntakePdf } from '@mangekyo/executor-document-extraction/local';
import type { OriginalWitness } from '@mangekyo/executor-document-extraction/original';
import { resolvePaperCrop } from '../../../executors/document-extraction/paper-extraction.ts';
import * as k from '../../../kernel/src/host-api.ts';
import { activityEvidenceEventRef } from '../../../modules/activity/evidence-slice.ts';
import { posttestIssuanceType } from '../../../modules/activity/views/retention-posttest.ts';
import { AnchoredPdfError } from '../../../modules/capture/anchored-pdf.ts';
import { intakeDocument, intakeFactType, materialType, maxIntakePhotoPages } from '../../../modules/capture/views/intake-document.ts';
import { readPaperProcessRun } from '../../../modules/capture/paper-answers.ts';
import { projectPaperProcessReview } from '../../../modules/capture/paper-process-assessment-view.ts';
import { capturedPaperProcessRun } from '../../../modules/capture/paper-process-intake.ts';
import { paperProcessReviewInput } from '../../../modules/capture/paper-process-review.ts';
import { paperStepId, type EvidenceCropRef, type PaperProcessPage } from '../../../modules/capture/paper-process.ts';
import { checkedPaperIssuance, paperRun, paperRunType } from '../../../modules/capture/paper.ts';
import { digest, intakeIdFor, openIntakeObjects, parseRequest, RequestError, type RoutePack } from '../core/index.ts';
import { posttestAttemptFor, readPosttestIssuance } from '../research/retention-posttest.ts';
import { retentionPurpose, selectedWorkbookRead, studioWorkbookEvidence } from '../research/retention-workbook.ts';
import type { openCapturePapers } from './capture-papers.ts';
import { openFact, sendPrivateBinary } from './shared.ts';

type OpenReview = { readonly tx: k.ReadTransaction; readonly read: k.ReadContext; readonly input: unknown };
const requestFor = (input: unknown) => parseRequest(() => paperProcessReviewInput(input), '纸面复盘位置无效。');
const earlierRunIds = (ids: readonly k.FactId[], current: k.FactId) => {
  const index = ids.indexOf(current);
  return index < 0 ? [] : ids.slice(index + 1);
};

async function linkedPaperCompetence(
  tx: k.ReadTransaction, paperRead: k.ReadContext, current: Awaited<ReturnType<typeof readPaperProcessRun>>, asOf: string,
): Promise<Parameters<typeof projectPaperProcessReview>[3]> {
  if (!current.pages.length) return;
  const { source } = await checkedPaperIssuance(await paperRead.fact(current.issuanceId, { mode: 'following' }), current.issuanceId);
  const read = selectedWorkbookRead(tx, retentionPurpose, k.createCommandReadContext(tx, retentionPurpose));
  try {
    const release = await read.fact(source.id, { mode: 'following' });
    if (release.type !== posttestIssuanceType || release.ref.rev !== source.rev) return;
    const { issuance } = await readPosttestIssuance(tx, read, release.ref.id);
    const anchor = current.questionAnchors.find(entry => entry.itemId === issuance.itemId);
    const page = anchor && current.pages.find(({ process }) => process.state === 'ready' && anchor.pages.includes(process.page));
    if (!anchor || !page) return;
    const reader = studioWorkbookEvidence(retentionPurpose, (fact: k.FactSnapshot) => fact.ref.learner === tx.learner);
    const target = await reader.openRetentionTarget(tx, read, issuance.paper.id, anchor.itemId);
    const { observation, issuance: witnessed } = await reader.readWorkbookEvidence(tx, read, target, posttestAttemptFor(release.ref.id), issuance.forecastId);
    if (witnessed?.fact.ref.id !== release.ref.id || witnessed.fact.ref.rev !== source.rev || observation.itemId !== anchor.itemId || observation.helpLevel !== 'independent' || observation.result !== 'correct' || observation.submittedAt > asOf) return;
    if ((await paperRead.fact(observation.submission.id, { mode: 'following' })).ref.rev !== observation.submission.rev) return;
    if (!(await reader.readItemDimensions(tx, read, target.question.sourceQuestionRef, observation.admittedAt)).length) return;
    return { page: page.process.page, evidence: { question: anchor.number, itemId: anchor.itemId, methodVersion: 'cognition@6.1', submission: observation.submission, eventRef: activityEvidenceEventRef(observation.submission.id, anchor.itemId) } };
  } catch (error) {
    if (k.isFactUnavailable(error) || (error instanceof RequestError && [403, 404, 409, 422].includes(error.status))) return;
    throw error;
  }
}

function paperReviewCrop(process: PaperProcessPage, stepId: string | null) {
  if (stepId === null) return null;
  for (const question of process.questions) {
    for (const [index, step] of question.steps.entries()) if (stepId === paperStepId(process, question.index, index)) return step.evidenceCropRef;
  }
  throw new RequestError(404, '这处纸面裁图暂不可读取。');
}

export async function readPaperReview({ tx, read, input }: OpenReview) {
  const current = await readPaperProcessRun(read, requestFor(input));
  const earlier = [];
  for (const runId of earlierRunIds(await k.listFactIds(tx, { types: [paperRunType], order: 'created_desc', limit: 100 }), current.runId)) {
    const fact = await openFact(read, runId);
    if (fact?.type !== paperRunType) continue;
    const run = await k.readAvailable(() => readPaperProcessRun(read, { issuanceId: paperRun(fact.value).issuanceId, runId })).catch(error => {
      if (error instanceof AnchoredPdfError || (error instanceof RequestError && error.status === 404)) return undefined;
      throw error;
    });
    if (run?.pages.length) earlier.push(run);
  }
  const now = Date.now();
  const view = projectPaperProcessReview(current, earlier, now, await linkedPaperCompetence(tx, read, current, new Date(now).toISOString()));
  const diagnosable = new Set<string>(current.pages.filter(page => page.canDiagnosePdf).map(page => page.sourceId));
  return { ...view, pages: view.pages.map(page => (diagnosable.has(page.sourceId) ? { ...page, canDiagnosePdf: true } : page)) };
}

export async function planPaperReviewImage({ read, input }: Omit<OpenReview, 'tx'>, selector: { readonly sourceId: string | null; readonly stepId: string | null }) {
  const page = (await readPaperProcessRun(read, requestFor(input))).pages.find(entry => entry.sourceId === selector.sourceId);
  if (!page) throw new RequestError(404, '这页纸卷原件暂不可读取。');
  return { original: page.original, sourceId: page.sourceId, originalPage: 1, crop: paperReviewCrop(page.process, selector.stepId) };
}

export async function readPaperReviewImage(db: k.Db, { sourceId, original, originalPage, crop, raster }: {
  readonly sourceId: string; readonly original: OriginalWitness & { readonly mediaType: string }; readonly originalPage: number;
  readonly crop: EvidenceCropRef | null; readonly raster?: { readonly page: number; readonly sha256: string };
}) {
  const bytes = await openIntakeObjects(db).readPage(sourceId, originalPage, original);
  const page = raster ? (await rasterizeIntakePdf(bytes, maxIntakePhotoPages))[raster.page - 1] : bytes;
  if (!page || (raster && digest(page) !== raster.sha256)) throw new RequestError(404, '这页纸卷图像与原件不符。');
  const mediaType = raster ? 'image/png' : original.mediaType;
  if (!crop) return { mediaType, bytes: page };
  const image = await resolvePaperCrop({ mediaType, bytes: page, sha256: raster?.sha256 ?? original.sha256 }, crop);
  if (!image) throw new RequestError(404, '这处纸面裁图暂不可读取。');
  return { mediaType: image.mediaType, bytes: Buffer.from(image.data, 'base64') };
}

async function readCapturedRun(read: k.ReadContext, materialId: string) {
  const id = k.factId(materialId);
  const [material, fact] = await Promise.all([read.fact(id, { mode: 'following', requirePurpose: 'teaching' }), read.fact(intakeIdFor(id), { mode: 'following', requirePurpose: 'teaching' })]);
  if (material.type !== materialType || fact.type !== intakeFactType) throw new RequestError(404, '找不到拍回的纸卷。');
  const document = intakeDocument(fact.value);
  if (document.materialId !== id) throw new RequestError(404, '找不到拍回的纸卷。');
  return { fact, run: capturedPaperProcessRun(document, fact) };
}

export async function readIntakePaperReview(tx: k.ReadTransaction, read: k.ReadContext, materialId: string) {
  const { fact, run } = await readCapturedRun(read, materialId);
  const earlier = [];
  for (const id of earlierRunIds(await k.listFactIds(tx, { types: [intakeFactType], order: 'created_desc', limit: 100 }), fact.ref.id)) {
    const prior = await openFact(read, id, { mode: 'following', requirePurpose: 'teaching' });
    if (prior?.type !== intakeFactType) continue;
    const document = intakeDocument(prior.value);
    if (intakeIdFor(document.materialId) !== prior.ref.id) continue;
    const material = await openFact(read, document.materialId, { mode: 'following', requirePurpose: 'teaching' });
    const inspected = material?.type === materialType ? capturedPaperProcessRun(document, prior) : undefined;
    if (inspected?.pages.length) earlier.push(inspected);
  }
  return projectPaperProcessReview(run, earlier, Date.now());
}

export async function planIntakePaperReviewImage(read: k.ReadContext, selector: { readonly materialId: string; readonly pageNumber: number; readonly stepId: string | null }) {
  const page = (await readCapturedRun(read, selector.materialId)).run.pages.find(entry => entry.process.page === selector.pageNumber);
  if (!page) throw new RequestError(404, '这页纸卷原件暂不可读取。');
  const pdf = page.original.mediaType === 'application/pdf';
  return { original: page.original, sourceId: page.sourceId, originalPage: pdf ? 1 : selector.pageNumber, ...(pdf ? { raster: { page: page.process.page, sha256: page.process.sha256 } } : {}), crop: paperReviewCrop(page.process, selector.stepId) };
}

const sendReviewImage = (res: ServerResponse, image: Awaited<ReturnType<typeof readPaperReviewImage>>) => sendPrivateBinary(res, image.mediaType, image.bytes);
const issuedReviewRequest = (issuanceId: string, url: URL) => {
  const runId = url.searchParams.get('runId');
  return { issuanceId, ...(runId ? { runId } : {}) };
};

export function paperProcessReviewRoutePack(
  papers: Pick<ReturnType<typeof openCapturePapers>, 'review' | 'recordReview' | 'reviewImage' | 'intakeReview' | 'recordIntakeReview' | 'intakeReviewImage'>,
): RoutePack {
  return ({ get, getOne, post, postOne, raw }) => {
    get('/api/capture/papers/:ulid/process', ([id], url) => papers.review(issuedReviewRequest(id!, url)));
    post('/api/capture/papers/:ulid/process', (input, [id]) => papers.recordReview({ ...input, issuanceId: id! }));
    raw('GET', '/api/capture/papers/:ulid/process/image', async (_req, res, [id], url) => sendReviewImage(res, await papers.reviewImage(issuedReviewRequest(id!, url), { sourceId: url.searchParams.get('sourceId'), stepId: url.searchParams.get('stepId') })));
    getOne('/api/materials/:ulid/paper-process', id => papers.intakeReview(id));
    postOne('/api/materials/:ulid/paper-process', (id, input) => papers.recordIntakeReview(id, input));
    raw('GET', '/api/materials/:ulid/paper-process/image', async (_req, res, [id], url) => papers.intakeReviewImage({ materialId: id!, pageNumber: Number(url.searchParams.get('page')), stepId: url.searchParams.get('stepId') }, image => sendReviewImage(res, image)));
  };
}

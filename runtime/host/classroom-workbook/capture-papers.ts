import type { ServerResponse } from 'node:http';
import { rasterizeIntakePdf } from '@mangekyo/executor-document-extraction/local';
import type { OriginalWitness } from '@mangekyo/executor-document-extraction/original';
import { resolvePaperCrop } from '../../../executors/document-extraction/paper-extraction.ts';
import { extractIntakePaperProcess } from '../../../executors/document-extraction/paper-process-vision.ts';
import { readPdfCrop } from '../../../executors/document-extraction/pdf-return-extractor-export.ts';
import { readRecordedCommand } from '../../../kernel/src/commands/handle.ts';
import { readEffectiveSlotVersion } from '../../../kernel/src/derivations/revalidate.ts';
import * as k from '../../../kernel/src/host-api.ts';
import { assertDeletionWatermark, assertUnburned } from '../../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { activityEvidenceEventRef } from '../../../modules/activity/evidence-slice.ts';
import {
  issuedPosttestPaper, posttestIssuanceType, retentionPaperType, retentionTeachingPurpose,
} from '../../../modules/activity/views/retention-posttest.ts';
import {
  printedWorkbookPresentation, recordWorkbookPresentationCommand, WorkbookPresentationError,
} from '../../../modules/activity/workbook-presentation.ts';
import { workbookPaperType } from '../../../modules/activity/views/workbook-values.ts';
import { bindCleanPdf, freezeAnchoredPdf } from '../../../modules/capture/anchored-pdf-archive.ts';
import { AnchoredPdfError, type PdfCropRef } from '../../../modules/capture/anchored-pdf.ts';
import { classroomPdfContent } from '../../../modules/capture/classroom-pdf-content.ts';
import { layeredExtractionDeriver, layeredExtractionSlot, type LayeredExtractionValue } from '../../../modules/capture/extraction.ts';
import {
  intakeDocument, intakeFactType, materialType, maxIntakePhotoPages, type IntakeOriginal,
} from '../../../modules/capture/views/intake-document.ts';
import { readPaperProcessRun } from '../../../modules/capture/paper-answers.ts';
import { resolvePdfQuestionImage } from '../../../modules/capture/paper-pdf-content.ts';
import { projectPaperProcessReview } from '../../../modules/capture/paper-process-assessment-view.ts';
import { assessPaperProcess, executionFingerprint, wisePaperFeedback } from '../../../modules/capture/views/paper-process-assessment.ts';
import { paperProcessDecoders } from '../../../modules/capture/paper-process-decode.ts';
import { capturedPaperProcessRun } from '../../../modules/capture/paper-process-intake.ts';
import {
  intakePaperReviewInput, paperProcessReviewInput, recordIntakePaperReview, recordPaperProcessReview,
} from '../../../modules/capture/paper-process-review.ts';
import { paperStepId, type EvidenceCropRef, type PaperProcessPage } from '../../../modules/capture/paper-process.ts';
import * as paperOps from '../../../modules/capture/paper.ts';
import { pdfDiagnosticRequest, readPdfDiagnosticPage } from '../../../modules/capture/pdf-diagnostic-target.ts';
import { recordPdfProcessDiagnostic } from '../../../modules/capture/pdf-process-diagnostic.ts';
import { captureSourceCommand, captureSourceType, sourceEnvelope } from '../../../modules/capture/source.ts';
import { AssetBasisError, assetType, textbookPageType } from '../../../modules/content/views/asset-contract.ts';
import {
  matchesQuestionVerificationSlot, questionVerificationType, type QuestionVerificationBasis,
} from '../../../modules/content/views/question-state.ts';
import * as hc from '../core/index.ts';
import { readIntakeDiagramPng } from '../knowledge/routes.ts';
import {
  posttestAttemptFor, readPosttestIssuance, retentionPurpose, selectedWorkbookRead, studioWorkbookEvidence,
} from '../research/retention-posttest.ts';
import { openClassrooms } from './classroom.ts';
import { commitPdfPaperPage, diagnosePdfReturnPage, readPdfCorrectionPasses, type PdfPageCommit } from './pdf-roundtrip.ts';
import { externalScope, openFact, sendPrivateBinary } from './shared.ts';

const printKinds = new Map<string, 'workbook' | 'posttest' | 'question' | 'textbook'>([
  [workbookPaperType, 'workbook'],
  [posttestIssuanceType, 'posttest'],
  [assetType, 'question'],
  [textbookPageType, 'textbook'],
]);
export type PaperStudioCommand = (type: string, data: k.Json, id?: k.CommandId, deletionWatermark?: string) => Promise<void>;
export type PaperProcessExtractor = (
  original: Parameters<typeof extractIntakePaperProcess>[0],
  options: {
    readonly page: number;
    readonly allowedIndices?: readonly number[];
    readonly visionConfig: NonNullable<Awaited<ReturnType<typeof hc.resolveVisionIntakeConfig>>>;
    readonly signal?: AbortSignal;
    readonly fetch?: typeof fetch;
    readonly decode: typeof paperProcessDecoders;
  },
) => Promise<PaperProcessPage | undefined>;
export type CapturePaperOptions = {
  readonly resolveVisionConfig?: typeof hc.resolveVisionIntakeConfig;
  readonly extractPaperProcess?: PaperProcessExtractor;
  readonly syncVisionDefault?: boolean;
};

export function openCapturePapers(
  db: k.Db, capture: LoadedModule, activity: LoadedModule, hooks: k.CommandHooks, options: CapturePaperOptions = {},
) {
  const host = hc.studioHost(db);
  const classrooms = openClassrooms(db, activity, hooks);
  const resolveVision = options.resolveVisionConfig ?? hc.resolveVisionIntakeConfig;
  const extractProcess = options.extractPaperProcess ?? extractIntakePaperProcess;
  const pendingVision = new Map<string, Promise<void>>();
  const visionState = new Map<string, 'pending' | 'ready' | 'failed'>();
  const stale = () => new hc.RequestError(409, '卷面、题目发放状态或回收依据已变化。');
  const scheduleVisionJob = (
    id: k.FactId,
    cmdTag: string,
    runExtract: () => Promise<PaperProcessPage | undefined>,
    opts: {
      readonly authorize?: (tx: k.ReadTransaction) => Promise<void>;
      readonly expectedRev?: number;
      readonly skipIfPresent?: boolean;
    } = {},
  ) => {
    visionState.set(id, 'pending');
    const job = (async () => {
      try {
        const process = await runExtract();
        if (!process) {
          visionState.set(id, 'failed');
          return;
        }
        const scope = externalScope(db, { readOnly: true });
        await host.lockedTx(async tx => {
          await opts.authorize?.(tx);
          const live = await learnerRead(tx, scope.check(tx)).fact(id, { mode: 'following' });
          if (live.type !== captureSourceType) return;
          if (opts.expectedRev !== undefined && live.ref.rev !== opts.expectedRev) return;
          const env = sourceEnvelope(live.value);
          if (opts.skipIfPresent && env.paperProcess?.length) return;
          const nextEnv = sourceEnvelope({ ...env, paperProcess: [process] });
          await tx.withLearnerWrite(async tick => {
            const nextRev = await k.appendDirectFactRevision(tx, tick, {
              id, expectedRev: live.ref.rev, kind: 'value', data: nextEnv as unknown as k.Json,
              purpose: live.purpose, sticky: false,
              commandId: k.commandId(hc.stableId(cmdTag, id, String(live.ref.rev))),
              author: 'companion',
            });
            if (nextRev !== null) {
              const change = { ref: { learner: tx.learner, id, rev: nextRev }, factType: captureSourceType, kind: 'correct' as const };
              await hooks.onFactsChanged(tx, tick, [change]);
            }
          });
        });
        visionState.set(id, 'ready');
      } catch {
        visionState.set(id, 'failed');
      } finally {
        pendingVision.delete(id);
      }
    })();
    pendingVision.set(id, job);
    return job;
  };
  const parseInput = <T>(parse: () => T) => hc.parseRequest(parse, '纸面请求格式无效。');
  async function classroomSnapshot(tx: k.ReadTransaction, id: k.FactId, check: k.ExternalSourceCheck) {
    const print = classroomPdfContent(await classrooms.printInSnapshot(tx, id, check));
    if (!print) throw new hc.RequestError(404, '当前课堂无法生成学习打印版。');
    return print;
  }
  const bindRead = (tx: k.ReadTransaction, use: string, base: k.ReadContext, check?: k.ExternalSourceCheck) =>
    paperOps.bindPaperCommandRead(base, {
      readExtraction: async ({ learner, source, extraction }, mode) => {
        const row =
          learner === tx.learner
            ? await readEffectiveSlotVersion<LayeredExtractionValue>(
                tx,
                { learner, type: layeredExtractionSlot, key: source.id },
                layeredExtractionDeriver,
                use,
                mode === 'pinned' ? (extraction.derivationId as k.DerivationId) : undefined,
              )
            : undefined;
        if (!row || row.snapshot.id !== extraction.derivationId) throw stale();
        return row;
      },
      readQuestionSlot: async <Value = k.Json>(slot: k.SlotRef, { mode }: Parameters<k.ReadContext['slot']>[1]) => {
        const result = slot.learner === tx.learner && slot.type === questionVerificationType && mode === 'following'
          ? await readEffectiveSlotVersion<{ basis?: QuestionVerificationBasis }>(tx, slot, 'content/question-verification', use)
          : undefined;
        const basis = result?.snapshot.outcome.kind === 'value' ? result.snapshot.outcome.value.basis : undefined;
        if (!result || !matchesQuestionVerificationSlot(slot.key, basis, result.manifest.inputs)) throw stale();
        return result.snapshot as k.DerivationSnapshot<Value>;
      },
      ...(check && { readClassroom: id => classroomSnapshot(tx, id, check) }),
    });
  const learnerRead = (tx: k.ReadTransaction, check?: k.ExternalSourceCheck) => bindRead(tx, 'storage', hc.storageRead(tx), check);
  const snapshot = <T>(run: (tx: k.ReadTransaction, read: k.ReadContext) => Promise<T>) =>
    externalScope(db, { readOnly: true }).read((tx, check) => run(tx, learnerRead(tx, check)));
  async function admitSource(tx: k.ReadTransaction, read: k.ReadContext, { source }: paperOps.PaperIssuance) {
    const fact = await read.fact(source.id, { mode: 'pinned', rev: source.rev });
    if (fact.type === retentionPaperType) throw new hc.RequestError(404, '后测卷尚无可用的发放题项。');
    if (fact.type === posttestIssuanceType) {
      const { issuance, fact: released } = await readPosttestIssuance(tx, read, source.id);
      if (released.ref.rev !== source.rev) throw stale();
      await issuedPosttestPaper(k.createCommandReadContext(tx, retentionTeachingPurpose), issuance);
    }
    return fact;
  }
  async function readIssuance(tx: k.ReadTransaction, read: k.ReadContext, id: k.FactId, fact?: k.FactSnapshot) {
    const stored = fact ?? (await read.fact(id, { mode: 'following' }));
    if (stored.type !== paperOps.paperIssuanceType) throw new hc.RequestError(404, '找不到已发行纸卷。');
    const issue = await paperOps.checkedPaperIssuance(stored, id);
    return { id, issue, source: await admitSource(tx, read, issue) };
  }
  const openIssued = async (tx: k.ReadTransaction, read: k.ReadContext, id: k.FactId, fact?: k.FactSnapshot) => ({
    ...(await readIssuance(tx, read, id, fact)),
    printed: await paperOps.openIssuedPaper(read, id),
  });
  const paperRequest = <T>(work: () => Promise<T>) =>
    work().catch(error => {
      if (error instanceof k.LifecycleError) throw error;
      if (k.isFactUnavailable(error)) throw new hc.RequestError(404, '找不到当前可读取的纸面依据。');
      if (error instanceof AnchoredPdfError || error instanceof AssetBasisError
          || error instanceof WorkbookPresentationError || (error instanceof Error && error.constructor === Error)) throw stale();
      throw error;
    });
  const ifAvailable = <T>(work: () => Promise<T>) =>
    paperRequest(work).catch(error =>
      (error instanceof hc.RequestError && [404, 409, 422].includes(error.status) ? undefined : Promise.reject(error)),
    );
  async function printCandidate(
    tx: k.ReadTransaction, read: k.ReadContext, fact: k.FactSnapshot,
    kind: 'workbook' | 'posttest' | 'question' | 'textbook' | 'photo' | 'pdf',
  ) {
    const definition = { source: { id: fact.ref.id, rev: fact.ref.rev }, epoch: fact.accessEpoch, layout: { lines: 60, columns: 80 } };
    await admitSource(tx, read, definition);
    const project = async ({ layout, ...ref }: paperOps.PaperIssuance) => ({
      kind, title: (await paperOps.projectNewPaper(read, { layout, ...ref })).title, ...ref,
    });
    if (kind === 'photo' || kind === 'pdf') {
      const layered = await ifAvailable(async () => {
        const version = await readEffectiveSlotVersion<LayeredExtractionValue>(
          tx, { learner: tx.learner, type: layeredExtractionSlot, key: fact.ref.id }, layeredExtractionDeriver, 'storage',
        );
        if (!version || version.snapshot.outcome.kind !== 'value') throw stale();
        const { basis } = version.snapshot.outcome.value;
        return project({
          ...definition, extraction: { derivationId: version.snapshot.id, sourceRev: basis.target.rev, modelMethod: basis.modelMethod },
        });
      });
      if (layered) return layered;
    }
    return project(definition);
  }
  async function listPapers(tx: k.ReadTransaction, read: k.ReadContext) {
    const sources: Awaited<ReturnType<typeof printCandidate>>[] = [];
    const issued: { issuanceId: k.FactId; title: string; pageCount: number }[] = [];
    const returns: ReturnType<typeof paperOps.paperReturnView>[] = [];
    for (const id of await k.listFactIds(tx, {
      types: [paperOps.paperIssuanceType, captureSourceType, ...printKinds.keys()],
      order: 'created_desc',
    })) {
      const fact = await openFact(read, id);
      if (!fact) continue;
      if (fact.type === paperOps.paperIssuanceType) {
        const paper = await ifAvailable(async () => (await openIssued(tx, read, id, fact)).printed);
        if (paper) issued.push({ issuanceId: paper.issuanceId, title: paper.title, pageCount: paper.pages.length });
        continue;
      }
      const captured = fact.type === captureSourceType ? await ifAvailable(async () => sourceEnvelope(fact.value)) : undefined;
      if (captured?.kind === 'paper-return') returns.push(paperOps.paperReturnView(id, fact.ref.rev, captured));
      else if (!captured?.workbookAttachment) {
        const kind = captured?.kind === 'photo' || captured?.kind === 'pdf' ? captured.kind : printKinds.get(fact.type);
        const candidate = kind ? await ifAvailable(() => printCandidate(tx, read, fact, kind)) : undefined;
        if (candidate) sources.push(candidate);
      }
    }
    return { sources, returns, issued };
  }
  async function collect(read: k.ReadContext, command: PaperStudioCommand, data: ReturnType<typeof paperOps.collectPaperInput>) {
    const runId = data.retryId ?? (await paperOps.defaultPaperRunId(data.issuanceId));
    await command('capture.collectPaper', data as k.Json);
    if ((await paperOps.collectPaperWrites(read, data)).length) throw stale();
    const run = await read.fact(runId, { mode: 'following' });
    if (run.type !== paperOps.paperRunType || paperOps.paperRun(run.value).issuanceId !== data.issuanceId) throw stale();
    return { run, receipt: paperOps.paperCollectionReceipt(data, runId, run.ref.rev) };
  }
  async function present(tx: k.ReadTransaction, read: k.ReadContext, command: PaperStudioCommand, id: k.FactId, permit?: k.FactId) {
    const { issue, source, printed } = await openIssued(tx, read, id);
    if (source.type !== workbookPaperType) {
      if (permit) throw stale();
      return { ...printed, presentation: null };
    }
    const data = printedWorkbookPresentation(issue.source, printed, permit);
    const presentationId = k.commandId(hc.stableId(recordWorkbookPresentationCommand, k.canonicalJsonString(data)));
    await command(recordWorkbookPresentationCommand, { id: presentationId, data: data as k.Json }, presentationId);
    return { ...printed, presentation: { paper: data.paper, items: data.items, permit: presentationId } };
  }
  const write = <T>(
    run: (read: k.ReadContext, command: PaperStudioCommand, tx: k.DbTransaction) => Promise<T>,
    options: { readonly cleanPdf?: string; readonly source?: k.FactId; readonly issuances?: readonly k.FactId[] } = {},
  ) =>
    paperRequest(async () => {
      const scope = externalScope(db, { readOnly: true });
      if (options.source || options.issuances?.length) {
        await scope.read(async (tx, check) => {
          const read = learnerRead(tx, check);
          const sources = options.source ? [await read.fact(options.source, { mode: 'following' })] : [];
          for (const id of options.issuances ?? []) sources.push((await readIssuance(tx, read, id)).source);
          for (const fact of sources) if (fact.type === 'activity.classroom') await classroomSnapshot(tx, fact.ref.id, check);
        });
      }
      return host.lockedCommand(
        [capture, activity],
        hooks,
        (tx, handle) =>
          run(
            learnerRead(tx, scope.check(tx)),
            async (type, data, id = k.commandId(hc.stableId(type, k.canonicalJsonString(data))), deletionWatermark) => {
              if (
                (
                  await host.runCommand(handle, {
                    purpose: 'storage',
                    type,
                    id,
                    input: data,
                    ...(deletionWatermark === undefined ? {} : { deletionWatermark }),
                  })
                ).state !== 'done'
              )
                throw stale();
            },
            tx,
          ),
        {
          bindCommandRead: (inner, req, base) => {
            const read = bindRead(inner, req.purpose, base, scope.check(inner));
            return req.type === freezeAnchoredPdf && options.cleanPdf !== undefined ? bindCleanPdf(read, options.cleanPdf) : read;
          },
        },
      );
    });
  return {
    stale,
    pdfBasis: (id: k.FactId) =>
      paperRequest(() => snapshot((tx, read) => openIssued(tx, read, id).then(({ issue, printed }) => ({ issue, printed })))),
    pdfImage: (crop: PdfCropRef) =>
      paperRequest(async () => {
        const image = await snapshot((_tx, read) => resolvePdfQuestionImage(read, crop));
        const region =
          image?.kind === 'intake'
            ? await readIntakeDiagramPng(db, image.document, image.draftId)
            : image &&
              (await readPdfCrop(
                await hc.openIntakeObjects(db).readPage(image.owner, image.page, image.original),
                image.original.mediaType,
                image.bounds,
              ));
        if (!region) throw new hc.RequestError(409, '卷面图像当前无法安全读取。');
        return region;
      }),
    pdfFreeze: (id: k.FactId, layoutHash: string, sha256: string, data: string) =>
      write(
        async (read, command, tx) => {
          const { issue } = await readIssuance(tx, read, id);
          if (issue.cleanPdf) {
            await paperOps.openIssuedPaper(read, id);
            return issue.cleanPdf;
          }
          await command(freezeAnchoredPdf, { issuanceId: id, layoutHash, sha256 });
          const frozen = (await readIssuance(tx, read, id)).issue.cleanPdf;
          if (!frozen) throw stale();
          return frozen;
        },
        { cleanPdf: data, issuances: [id] },
      ),
    pdfCommit: (pages: readonly PdfPageCommit[], watermark: string) =>
      write(
        async (read, command, tx) => {
          await assertDeletionWatermark(tx, watermark);
          const revise = (prior: k.FactSnapshot, data: k.Json, cmdId: k.CommandId) => tx.withLearnerWrite(async tick => {
            const nextRev = await k.appendDirectFactRevision(tx, tick, {
              id: prior.ref.id, expectedRev: prior.ref.rev, kind: 'value', data, purpose: prior.purpose,
              sticky: false, commandId: cmdId, author: 'learner',
            });
            if (nextRev === null) throw stale();
            const change = {
              ref: { learner: tx.learner, id: prior.ref.id, rev: nextRev },
              factType: captureSourceType, kind: 'correct' as const,
            };
            await hooks.onFactsChanged(tx, tick, [change]);
            return nextRev;
          });
          const collectPage = (d: ReturnType<typeof paperOps.collectPaperInput>) => collect(read, command, d);
          const receipts = [];
          for (const page of pages) {
            await readIssuance(tx, read, page.assignment.issuanceId);
            receipts.push(await commitPdfPaperPage(page, { tx, read, command, watermark, revise, collect: collectPage }));
          }
          return receipts;
        },
        { issuances: [...new Set(pages.map(page => page.assignment.issuanceId))] },
      ),
    list: () => snapshot(listPapers),
    diagnosePdf: (input: unknown, signal: AbortSignal) =>
      paperRequest(async () => {
        const request = parseInput(() => pdfDiagnosticRequest(input));
        const scope = externalScope(db, { readOnly: true, signal });
        await scope.read((tx, check) => openIssued(tx, learnerRead(tx, check), request.issuanceId));
        const result = await diagnosePdfReturnPage(db, async tx => {
          const read = learnerRead(tx, scope.check(tx));
          const basis = await readPdfDiagnosticPage(read, request);
          await admitSource(tx, read, basis.issue);
          await paperOps.openIssuedPaper(read, request.issuanceId);
          return basis;
        }, signal);
        if (!result) return snapshot((tx, read) => readPaperReview({ tx, read, input: request }));
        return write(async (read, command, tx) => {
          await result.authorize(tx);
          const { fact, issuance } = result.basis;
          await command(recordPdfProcessDiagnostic, {
            ...request, sourceRev: fact.ref.rev, sourceEpoch: fact.accessEpoch, issuanceEpoch: issuance.accessEpoch,
            diagnostic: result.diagnostic, items: result.items,
          }, undefined, result.watermark);
          return readPaperReview({ tx, read, input: request });
        }, { issuances: [request.issuanceId] });
      }),
    review: (input: unknown) => paperRequest(() => snapshot((tx, read) => readPaperReview({ tx, read, input }))),
    recordReview: (input: k.Json) => {
      const request = parseInput(() => paperProcessReviewInput(input));
      return write(
        async (read, command, tx) => {
          await command(recordPaperProcessReview, input);
          return readPaperReview({ tx, read, input: request });
        },
        { issuances: [request.issuanceId] },
      );
    },
    reviewImage: (input: unknown, selector: Parameters<typeof planPaperReviewImage>[1]) =>
      paperRequest(async () => readPaperReviewImage(db, await snapshot((_tx, read) => planPaperReviewImage({ read, input }, selector)))),
    intakeReview: (id: string) => paperRequest(() => host.snapshot(tx => readIntakePaperReview(tx, learnerRead(tx), id))),
    recordIntakeReview: (id: string, body: Record<string, unknown>) =>
      write(async (read, command, tx) => {
        await command(
          recordIntakePaperReview,
          parseInput(() => intakePaperReviewInput({ ...body, intakeId: hc.intakeIdFor(k.factId(id)) })),
        );
        return readIntakePaperReview(tx, read, id);
      }),
    intakeReviewImage: (
      selector: Parameters<typeof planIntakePaperReviewImage>[1],
      send: (image: Awaited<ReturnType<typeof readPaperReviewImage>>) => void,
    ) =>
      paperRequest(() =>
        host.lockedTx(async tx =>
          send(await readPaperReviewImage(host.boundDb(tx), await planIntakePaperReviewImage(learnerRead(tx), selector))),
        ),
      ),
    issue: (body: Record<string, unknown>) => {
      const issue = parseInput(() => paperOps.newPaperIssuance(body));
      return write(
        async (read, command, tx) => {
          await admitSource(tx, read, issue);
          const {
            printed: { issuanceId: id },
            existing,
          } = await paperOps.resolvePaperIssue(read, issue);
          if (!existing) await command('capture.issuePaper', issue, k.commandId(hc.stableId('capture.issuePaper', id)));
          return present(tx, read, command, id);
        },
        issue.layout.pdf ? { source: issue.source.id } : {},
      );
    },
    upload: async (
      selection: ReturnType<typeof paperOps.paperReturnSelection>,
      upload: {
        command: k.CommandId;
        deletionWatermark: string;
        title: string;
        original: IntakeOriginal;
        install: () => Promise<void>;
        bytes?: Buffer;
        signal?: AbortSignal | undefined;
        syncVision?: boolean;
      },
    ) => {
      const { source, purpose: selectedPurpose, ...assignment } = selection;
      const { id, rev: sourceRev } = source;
      const retryId = assignment.retryId ?? k.factId(hc.stableId('paper-return-retry', assignment.issuanceId, String(assignment.page), id));
      const check = async (tx: k.ReadTransaction) => {
        await assertDeletionWatermark(tx, upload.deletionWatermark);
        await assertUnburned(tx, 'fact', [id]);
        await assertUnburned(tx, 'command', [upload.command]);
      };
      const scope = externalScope(db, { readOnly: true });
      const reviewBasis = async (tx: k.ReadTransaction, external = scope.check(tx)) => {
        await check(tx);
        const read = learnerRead(tx, external);
        const issued = await read.fact(assignment.issuanceId, { mode: 'following' });
        const { source: printedSource, printed } = await openIssued(tx, read, assignment.issuanceId, issued);
        const current = await read.fact(printedSource.ref.id, { mode: 'following' });
        if (!printed.pages.some(page => page.number === assignment.page)) throw stale();
        return {
          allowed: printed.questionAnchors.filter(q => q.pages.includes(assignment.page)).map(q => q.number),
          witness: k.canonicalJsonString([issued, current].map(f => [f.ref, f.accessEpoch, f.purpose])),
        };
      };
      const basis =
        upload.bytes && (selectedPurpose === 'learning' || selectedPurpose === 'teaching')
          ? await paperRequest(() =>
              scope.read(async (tx, external) => {
                await check(tx);
                return (await readRecordedCommand(tx, upload.command)) ? undefined : reviewBasis(tx, external);
              }),
            )
          : undefined;
      const authorize = async (tx: k.ReadTransaction) => {
        if ((await reviewBasis(tx)).witness !== basis?.witness) throw stale();
      };
      const visionConfig = basis?.allowed.length ? await resolveVision() : null;
      const syncVision = upload.syncVision ?? options.syncVisionDefault ?? false;
      const runVision = (imageBytes: Buffer, signal?: AbortSignal, allowExistingCommand = false) => {
        const fence = new AbortController();
        const combined = signal ? AbortSignal.any([signal, fence.signal]) : fence.signal;
        const guardedFetch = hc.guardedVisionFetch(
          host,
          async tx => {
            await authorize(tx);
            if (!allowExistingCommand && (await readRecordedCommand(tx, upload.command))) throw stale();
          },
          combined,
          fence,
        );
        return extractProcess(
          { ...upload.original, bytes: imageBytes },
          {
            page: assignment.page, allowedIndices: basis!.allowed, visionConfig: visionConfig!,
            signal: combined, fetch: guardedFetch, decode: paperProcessDecoders,
          },
        );
      };
      const extracted = syncVision && basis && upload.bytes && visionConfig
        ? await paperRequest(() => runVision(upload.bytes!, upload.signal, false))
        : undefined;
      const persisted = await write(
        async (read, command, tx) => {
          await check(tx);
          const prior = await readRecordedCommand(tx, upload.command);
          if (!prior && basis) await authorize(tx);
          if (prior && prior.type !== captureSourceCommand) throw new hc.RequestError(409, '同一个请求标识已用于普通交入。');
          const previous = prior ? sourceEnvelope((await read.fact(id, { mode: 'pinned', rev: sourceRev })).value) : undefined;
          await command(
            captureSourceCommand,
            paperOps.paperReturnCaptureInput(
              id, assignment, upload.original, upload.title,
              previous ? previous.recordedAt : new Date().toISOString(),
              selectedPurpose,
              previous ? previous.paperProcess?.[0] : extracted,
            ),
            upload.command,
            upload.deletionWatermark,
          );
          await readIssuance(tx, read, assignment.issuanceId);
          const { run, receipt } = await collect(read, command, { ...assignment, source });
          const target = paperOps.paperRun(run.value).pages.find(page => page.number === assignment.page);
          if (target?.source.id !== id || target.source.rev !== sourceRev) {
            throw new hc.RequestError(409, '这页已回收。请使用原请求或另起一次作答。');
          }
          if (!prior) {
            try { await upload.install(); } catch { throw new hc.RequestError(500, '拍回原件未能保存。'); }
          }
          const uploadReceipt = paperOps.paperReturnUploadReceipt(receipt, id, sourceRev, upload.title, source, !prior);
          return { receipt: uploadReceipt, prior: Boolean(prior), hasProcess: Boolean(previous?.paperProcess?.length || extracted) };
        },
        { issuances: [assignment.issuanceId] },
      );
      if (!syncVision && !persisted.prior && basis && upload.bytes && visionConfig) {
        const imageBytes = Buffer.from(upload.bytes);
        scheduleVisionJob(id, `paper-return-vision:${assignment.page}`, () => runVision(imageBytes, undefined, true), {
          authorize, expectedRev: sourceRev, skipIfPresent: true,
        });
        return { ...persisted.receipt, retryId, visionStatus: 'pending' as const };
      }
      const status = persisted.hasProcess ? ('ready' as const) : (visionState.get(id) ?? ('skipped' as const));
      return { ...persisted.receipt, retryId, visionStatus: status };
    },
    retryPageVision: async (sourceId: k.FactId, retryOpts: { bytes?: Buffer; syncVision?: boolean } = {}) => {
      const id = k.factId(sourceId);
      const scope = externalScope(db, { readOnly: true });
      const info = await paperRequest(() =>
        scope.read(async (tx, external) => {
          const read = learnerRead(tx, external);
          const live = await read.fact(id, { mode: 'following' });
          if (live.type !== captureSourceType) throw new hc.RequestError(404, '找不到拍回原件。');
          const env = sourceEnvelope(live.value);
          const assignment = env.paperReturn;
          const original = assignment ? env.originals[assignment.original] : undefined;
          if (env.kind !== 'paper-return' || !assignment || !original) throw new hc.RequestError(404, '原件不是有效纸卷拍回。');
          if (!live.purpose.includes('learning') && !live.purpose.includes('teaching') && !live.purpose.includes('all')) {
            throw new hc.RequestError(403, '原件未授权视觉识别用途。');
          }
          const issued = await read.fact(assignment.issuanceId, { mode: 'following' });
          const { printed } = await openIssued(tx, read, assignment.issuanceId, issued);
          const allowed = printed.questionAnchors.filter(q => q.pages.includes(assignment.page)).map(q => q.number);
          return { assignment, original, allowed };
        }),
      );
      const retryId = info.assignment.retryId
        ?? k.factId(hc.stableId('paper-return-retry', info.assignment.issuanceId, String(info.assignment.page), id));
      const visionConfig = info.allowed.length ? await resolveVision() : null;
      if (!visionConfig) return { sourceId: id, page: info.assignment.page, retryId, visionStatus: 'skipped' as const };
      const bytes = retryOpts.bytes ? Buffer.from(retryOpts.bytes) : await hc.openIntakeObjects(db).readPage(id, 1, info.original);
      const job = scheduleVisionJob(id, 'paper-return-vision-retry', () =>
        extractProcess(
          { ...info.original, bytes },
          { page: info.assignment.page, allowedIndices: info.allowed, visionConfig, decode: paperProcessDecoders },
        ),
      );
      if (retryOpts.syncVision) {
        await job;
        return { sourceId: id, page: info.assignment.page, retryId, visionStatus: visionState.get(id) ?? ('failed' as const) };
      }
      return { sourceId: id, page: info.assignment.page, retryId, visionStatus: 'pending' as const };
    },
    waitForPendingVision: async (sourceId?: k.FactId) => {
      if (sourceId) await pendingVision.get(sourceId);
      else await Promise.all([...pendingVision.values()]);
    },
    collect: (body: Record<string, unknown>) => {
      const data = parseInput(() => paperOps.collectPaperInput(body));
      if (!paperOps.validPaperReturnIndices(data.page, data.original)) throw new hc.RequestError(400, '回收页码或原图索引无效。');
      return write(
        async (read, command, tx) => {
          await assertUnburned(tx, 'fact', [data.source.id]);
          await readIssuance(tx, read, data.issuanceId);
          const {
            rows: [row],
          } = await hc.readPaperReturnAssignment(tx, data.source.id, captureSourceCommand);
          const { source: _, ...assignment } = data;
          if (row?.assignment && k.canonicalJsonString(row.assignment) !== k.canonicalJsonString(assignment))
            throw new hc.RequestError(409, '回收页归属与本人上传时的选择不符。');
          return (await collect(read, command, data)).receipt;
        },
        { issuances: [data.issuanceId] },
      );
    },
    reprint: (body: Record<string, unknown>) => {
      const id = parseInput(() => paperOps.readPaperReprintInput(body));
      return write((read, command, tx) => present(tx, read, command, id), { issuances: [id] });
    },
    displayed: (body: Record<string, unknown>) => {
      const [id, permit] = parseInput(() => paperOps.readPaperDisplayInput(body));
      return write(
        async (read, command, tx) => {
          await present(tx, read, command, id, permit);
          return { recorded: true };
        },
        { issuances: [id] },
      );
    },
  };
}

type OpenReview = { readonly tx: k.ReadTransaction; readonly read: k.ReadContext; readonly input: unknown };
const reviewRequestFor = (input: unknown) => hc.parseRequest(() => paperProcessReviewInput(input), '纸面复盘位置无效。');
const earlierRunIds = (ids: readonly k.FactId[], current: k.FactId) => {
  const index = ids.indexOf(current);
  return index < 0 ? [] : ids.slice(index + 1);
};

async function linkedPaperCompetence(
  tx: k.ReadTransaction,
  paperRead: k.ReadContext,
  current: Awaited<ReturnType<typeof readPaperProcessRun>>,
  asOf: string,
): Promise<Parameters<typeof projectPaperProcessReview>[3]> {
  if (!current.pages.length) return;
  const { source } = await paperOps.checkedPaperIssuance(
    await paperRead.fact(current.issuanceId, { mode: 'following' }),
    current.issuanceId,
  );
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
    const { observation, issuance: witnessed } = await reader.readWorkbookEvidence(
      tx,
      read,
      target,
      posttestAttemptFor(release.ref.id),
      issuance.forecastId,
    );
    if (
      witnessed?.fact.ref.id !== release.ref.id ||
      witnessed.fact.ref.rev !== source.rev ||
      observation.itemId !== anchor.itemId ||
      observation.helpLevel !== 'independent' ||
      observation.result !== 'correct' ||
      observation.submittedAt > asOf
    )
      return;
    if ((await paperRead.fact(observation.submission.id, { mode: 'following' })).ref.rev !== observation.submission.rev) return;
    if (!(await reader.readItemDimensions(tx, read, target.question.sourceQuestionRef, observation.admittedAt)).length) return;
    return {
      page: page.process.page,
      evidence: {
        question: anchor.number,
        itemId: anchor.itemId,
        methodVersion: 'cognition@6.1',
        submission: observation.submission,
        eventRef: activityEvidenceEventRef(observation.submission.id, anchor.itemId),
      },
    };
  } catch (error) {
    if (k.isFactUnavailable(error) || (error instanceof hc.RequestError && [403, 404, 409, 422].includes(error.status))) return;
    throw error;
  }
}

function paperReviewCrop(process: PaperProcessPage, stepId: string | null) {
  if (stepId === null) return null;
  for (const question of process.questions) {
    for (const [index, step] of question.steps.entries())
      if (stepId === paperStepId(process, question.index, index)) return step.evidenceCropRef;
  }
  throw new hc.RequestError(404, '这处纸面裁图暂不可读取。');
}

async function readPaperReview({ tx, read, input }: OpenReview) {
  const current = await readPaperProcessRun(read, reviewRequestFor(input));
  const earlier = [];
  for (const runId of earlierRunIds(
    await k.listFactIds(tx, { types: [paperOps.paperRunType], order: 'created_desc', limit: 100 }),
    current.runId,
  )) {
    const fact = await openFact(read, runId);
    if (fact?.type !== paperOps.paperRunType) continue;
    const run = await k
      .readAvailable(() => readPaperProcessRun(read, { issuanceId: paperOps.paperRun(fact.value).issuanceId, runId }))
      .catch(error => {
        if (error instanceof AnchoredPdfError || (error instanceof hc.RequestError && error.status === 404)) return undefined;
        throw error;
      });
    if (run?.pages.length) earlier.push(run);
  }
  const now = Date.now(), linked = await linkedPaperCompetence(tx, read, current, new Date(now).toISOString());
  const view = projectPaperProcessReview(current, earlier, now, linked);
  const r4 = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 1e4) / 1e4;
  const bySource = new Map<string, (typeof current.pages)[number]>(current.pages.map(page => [page.sourceId, page]));
  const pages = view.pages.map(page => {
    const meta = bySource.get(page.sourceId), sheet = meta?.pdfMeta?.sheet;
    const slots = sheet?.slots.length ? sheet.slots.map((slot, i) => {
      const base = `/api/papers/return-pdf/${page.sourceId}?slot=${i}&layer=`;
      return {
        itemId: slot.itemId, slotId: slot.slotId, number: slot.number, index: slot.index, slotKind: slot.slotKind,
        bbox: [r4(slot.bbox[0] / sheet.width), r4(slot.bbox[1] / sheet.height),
          r4(slot.bbox[2] / sheet.width), r4(slot.bbox[3] / sheet.height)] as const,
        cleanRef: `${base}clean`, inkMaskRef: `${base}ink`, redInkRef: `${base}red`, compositeOverlayRef: `${base}overlay`,
      };
    }) : undefined;
    const passes = meta?.pdfMeta ? [
      ...(meta.pdfMeta.source.originals[0] ? [{
        kind: 'black' as const, sha256: meta.pdfMeta.source.originals[0].sha256,
        ...(meta.pdfMeta.source.recordedAt ? { recordedAt: meta.pdfMeta.source.recordedAt } : {}),
      }] : []),
      ...readPdfCorrectionPasses(meta.pdfMeta.source).map(c => ({ kind: 'red' as const, sha256: c.sha256, recordedAt: c.recordedAt })),
    ] : undefined;
    const hotspots = meta?.strokeHotspots;
    const enriched = hotspots?.length
      ? assessPaperProcess(meta!.process, { choices: view.review.choices, strokeHotspots: hotspots }) : undefined;
    const assessment = enriched ? { ...enriched, competence_evidence: page.assessment.competence_evidence } : page.assessment;
    return {
      ...page, assessment, feedback: enriched ? (wisePaperFeedback(assessment) ?? null) : page.feedback,
      ...(meta?.canDiagnosePdf ? { canDiagnosePdf: true } : {}),
      ...(slots ? { slots } : {}), ...(passes?.length ? { passes } : {}), ...(hotspots?.length ? { strokeHotspots: hotspots } : {}),
    };
  });
  const hasHotspots = pages.some(p => p.strokeHotspots?.length) || earlier.some(r => r.pages.some(p => p.strokeHotspots?.length));
  const priorRuns = earlier.map(r => ({
    id: r.runId,
    pages: r.pages.map(p => assessPaperProcess(p.process, {
      ...(r.review ? { choices: r.review.choices } : {}),
      ...(p.strokeHotspots ? { strokeHotspots: p.strokeHotspots } : {}),
    })),
  }));
  const clock = view.review.examAt === undefined ? undefined : { now, examAt: view.review.examAt };
  const execution_fingerprint = hasHotspots
    ? executionFingerprint([{ id: current.runId, pages: pages.map(p => p.assessment) }, ...priorRuns], clock)
    : view.execution_fingerprint;
  return { ...view, pages, execution_fingerprint };
}

async function planPaperReviewImage(
  { read, input }: Omit<OpenReview, 'tx'>,
  selector: { readonly sourceId: string | null; readonly stepId: string | null },
) {
  const page = (await readPaperProcessRun(read, reviewRequestFor(input))).pages.find(entry => entry.sourceId === selector.sourceId);
  if (!page) throw new hc.RequestError(404, '这页纸卷原件暂不可读取。');
  return { original: page.original, sourceId: page.sourceId, originalPage: 1, crop: paperReviewCrop(page.process, selector.stepId) };
}

async function readPaperReviewImage(
  db: k.Db,
  {
    sourceId,
    original,
    originalPage,
    crop,
    raster,
  }: {
    readonly sourceId: string;
    readonly original: OriginalWitness & { readonly mediaType: string };
    readonly originalPage: number;
    readonly crop: EvidenceCropRef | null;
    readonly raster?: { readonly page: number; readonly sha256: string };
  },
) {
  const bytes = await hc.openIntakeObjects(db).readPage(sourceId, originalPage, original);
  const page = raster ? (await rasterizeIntakePdf(bytes, maxIntakePhotoPages))[raster.page - 1] : bytes;
  if (!page || (raster && hc.digest(page) !== raster.sha256)) throw new hc.RequestError(404, '这页纸卷图像与原件不符。');
  const mediaType = raster ? 'image/png' : original.mediaType;
  if (!crop) return { mediaType, bytes: page };
  const image = await resolvePaperCrop({ mediaType, bytes: page, sha256: raster?.sha256 ?? original.sha256 }, crop);
  if (!image) throw new hc.RequestError(404, '这处纸面裁图暂不可读取。');
  return { mediaType: image.mediaType, bytes: Buffer.from(image.data, 'base64') };
}

async function readCapturedRun(read: k.ReadContext, materialId: string) {
  const id = k.factId(materialId);
  const [material, fact] = await Promise.all([
    read.fact(id, { mode: 'following', requirePurpose: 'teaching' }),
    read.fact(hc.intakeIdFor(id), { mode: 'following', requirePurpose: 'teaching' }),
  ]);
  if (material.type !== materialType || fact.type !== intakeFactType) throw new hc.RequestError(404, '找不到拍回的纸卷。');
  const document = intakeDocument(fact.value);
  if (document.materialId !== id) throw new hc.RequestError(404, '找不到拍回的纸卷。');
  return { fact, run: capturedPaperProcessRun(document, fact) };
}

async function readIntakePaperReview(tx: k.ReadTransaction, read: k.ReadContext, materialId: string) {
  const { fact, run } = await readCapturedRun(read, materialId);
  const earlier = [];
  for (const id of earlierRunIds(await k.listFactIds(tx, { types: [intakeFactType], order: 'created_desc', limit: 100 }), fact.ref.id)) {
    const prior = await openFact(read, id, { mode: 'following', requirePurpose: 'teaching' });
    if (prior?.type !== intakeFactType) continue;
    const document = intakeDocument(prior.value);
    if (hc.intakeIdFor(document.materialId) !== prior.ref.id) continue;
    const material = await openFact(read, document.materialId, { mode: 'following', requirePurpose: 'teaching' });
    const inspected = material?.type === materialType ? capturedPaperProcessRun(document, prior) : undefined;
    if (inspected?.pages.length) earlier.push(inspected);
  }
  return projectPaperProcessReview(run, earlier, Date.now());
}

async function planIntakePaperReviewImage(
  read: k.ReadContext,
  selector: { readonly materialId: string; readonly pageNumber: number; readonly stepId: string | null },
) {
  const page = (await readCapturedRun(read, selector.materialId)).run.pages.find(entry => entry.process.page === selector.pageNumber);
  if (!page) throw new hc.RequestError(404, '这页纸卷原件暂不可读取。');
  const pdf = page.original.mediaType === 'application/pdf';
  return {
    original: page.original,
    sourceId: page.sourceId,
    originalPage: pdf ? 1 : selector.pageNumber,
    ...(pdf ? { raster: { page: page.process.page, sha256: page.process.sha256 } } : {}),
    crop: paperReviewCrop(page.process, selector.stepId),
  };
}

const sendReviewImage = (res: ServerResponse, image: Awaited<ReturnType<typeof readPaperReviewImage>>) =>
  sendPrivateBinary(res, image.mediaType, image.bytes);
const issuedReviewRequest = (issuanceId: string, url: URL) => {
  const runId = url.searchParams.get('runId');
  return { issuanceId, ...(runId ? { runId } : {}) };
};

export function paperProcessReviewRoutePack(
  papers: Pick<
    ReturnType<typeof openCapturePapers>,
    'review' | 'recordReview' | 'reviewImage' | 'intakeReview' | 'recordIntakeReview' | 'intakeReviewImage'
  >,
): hc.RoutePack {
  return ({ get, getOne, post, postOne, raw }) => {
    get('/api/capture/papers/:ulid/process', ([id], url) => papers.review(issuedReviewRequest(id!, url)));
    post('/api/capture/papers/:ulid/process', (input, [id]) => papers.recordReview({ ...input, issuanceId: id! }));
    raw('GET', '/api/capture/papers/:ulid/process/image', async (_req, res, [id], url) =>
      sendReviewImage(
        res,
        await papers.reviewImage(issuedReviewRequest(id!, url), {
          sourceId: url.searchParams.get('sourceId'),
          stepId: url.searchParams.get('stepId'),
        }),
      ),
    );
    getOne('/api/materials/:ulid/paper-process', id => papers.intakeReview(id));
    postOne('/api/materials/:ulid/paper-process', (id, input) => papers.recordIntakeReview(id, input));
    raw('GET', '/api/materials/:ulid/paper-process/image', async (_req, res, [id], url) =>
      papers.intakeReviewImage(
        { materialId: id!, pageNumber: Number(url.searchParams.get('page')), stepId: url.searchParams.get('stepId') },
        image => sendReviewImage(res, image),
      ),
    );
  };
}

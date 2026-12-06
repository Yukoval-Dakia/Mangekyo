import { extractIntakePaperProcess } from '../../../executors/document-extraction/paper-process-vision.ts';
import { readPdfCrop } from '../../../executors/document-extraction/pdf-return-extractor-export.ts';
import { readRecordedCommand } from '../../../kernel/src/commands/handle.ts';
import { readEffectiveSlotVersion } from '../../../kernel/src/derivations/revalidate.ts';
import * as k from '../../../kernel/src/host-api.ts';
import { assertDeletionWatermark, assertUnburned } from '../../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { issuedPosttestPaper, posttestIssuanceType, retentionPaperType, retentionTeachingPurpose } from '../../../modules/activity/views/retention-posttest.ts';
import { printedWorkbookPresentation, recordWorkbookPresentationCommand, WorkbookPresentationError } from '../../../modules/activity/workbook-presentation.ts';
import { workbookPaperType } from '../../../modules/activity/views/workbook-values.ts';
import { bindCleanPdf, freezeAnchoredPdf } from '../../../modules/capture/anchored-pdf-archive.ts';
import { AnchoredPdfError, type PdfCropRef } from '../../../modules/capture/anchored-pdf.ts';
import { classroomPdfContent } from '../../../modules/capture/classroom-pdf-content.ts';
import { layeredExtractionDeriver, layeredExtractionSlot, type LayeredExtractionValue } from '../../../modules/capture/extraction.ts';
import type { IntakeOriginal } from '../../../modules/capture/views/intake-document.ts';
import { resolvePdfQuestionImage } from '../../../modules/capture/paper-pdf-content.ts';
import { paperProcessDecoders } from '../../../modules/capture/paper-process-decode.ts';
import { intakePaperReviewInput, paperProcessReviewInput, recordIntakePaperReview, recordPaperProcessReview } from '../../../modules/capture/paper-process-review.ts';
import * as paperOps from '../../../modules/capture/paper.ts';
import { pdfDiagnosticRequest, readPdfDiagnosticPage } from '../../../modules/capture/pdf-diagnostic-target.ts';
import { recordPdfProcessDiagnostic } from '../../../modules/capture/pdf-process-diagnostic.ts';
import { captureSourceCommand, captureSourceType, sourceEnvelope } from '../../../modules/capture/source.ts';
import { AssetBasisError, assetType, textbookPageType } from '../../../modules/content/views/asset-contract.ts';
import { matchesQuestionVerificationSlot, questionVerificationType, type QuestionVerificationBasis } from '../../../modules/content/views/question-state.ts';
import * as hc from '../core/index.ts';
import { diagnosePdfReturnPage } from '../knowledge/pdf-roundtrip-diagnostic.ts';
import { readIntakeDiagramPng } from '../knowledge/question-image.ts';
import { readPosttestIssuance } from '../research/retention-posttest.ts';
import { openClassrooms } from './classroom.ts';
import * as rev from './paper-process-review.ts';
import { commitPdfPaperPage, type PdfPageCommit } from './pdf-roundtrip.ts';
import { externalScope, openFact } from './shared.ts';

const printKinds = new Map<string, 'workbook' | 'posttest' | 'question' | 'textbook'>([
  [workbookPaperType, 'workbook'], [posttestIssuanceType, 'posttest'], [assetType, 'question'], [textbookPageType, 'textbook'],
]);
export type PaperStudioCommand = (type: string, data: k.Json, id?: k.CommandId, deletionWatermark?: string) => Promise<void>;

export function openCapturePapers(db: k.Db, capture: LoadedModule, activity: LoadedModule, hooks: k.CommandHooks) {
  const host = hc.studioHost(db);
  const classrooms = openClassrooms(db, activity, hooks);
  const stale = () => new hc.RequestError(409, '卷面、题目发放状态或回收依据已变化。');
  const parseInput = <T>(parse: () => T) => hc.parseRequest(parse, '纸面请求格式无效。');
  async function classroomSnapshot(tx: k.ReadTransaction, id: k.FactId, check: k.ExternalSourceCheck) {
    const print = classroomPdfContent(await classrooms.printInSnapshot(tx, id, check));
    if (!print) throw new hc.RequestError(404, '当前课堂无法生成学习打印版。');
    return print;
  }
  const bindRead = (tx: k.ReadTransaction, use: string, base: k.ReadContext, check?: k.ExternalSourceCheck) => paperOps.bindPaperCommandRead(base, {
    readExtraction: async ({ learner, source, extraction }, mode) => {
      const row = learner === tx.learner ? await readEffectiveSlotVersion<LayeredExtractionValue>(tx, { learner, type: layeredExtractionSlot, key: source.id }, layeredExtractionDeriver, use, mode === 'pinned' ? (extraction.derivationId as k.DerivationId) : undefined) : undefined;
      if (!row || row.snapshot.id !== extraction.derivationId) throw stale();
      return row;
    },
    readQuestionSlot: async <Value = k.Json>(slot: k.SlotRef, { mode }: Parameters<k.ReadContext['slot']>[1]) => {
      const result = slot.learner === tx.learner && slot.type === questionVerificationType && mode === 'following'
        ? await readEffectiveSlotVersion<{ basis?: QuestionVerificationBasis }>(tx, slot, 'content/question-verification', use) : undefined;
      if (!result || !matchesQuestionVerificationSlot(slot.key, result.snapshot.outcome.kind === 'value' ? result.snapshot.outcome.value.basis : undefined, result.manifest.inputs)) throw stale();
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
  const openIssued = async (tx: k.ReadTransaction, read: k.ReadContext, id: k.FactId, fact?: k.FactSnapshot) =>
    ({ ...(await readIssuance(tx, read, id, fact)), printed: await paperOps.openIssuedPaper(read, id) });
  const paperRequest = <T>(work: () => Promise<T>) => work().catch(error => {
    if (error instanceof k.LifecycleError) throw error;
    if (k.isFactUnavailable(error)) throw new hc.RequestError(404, '找不到当前可读取的纸面依据。');
    if (error instanceof AnchoredPdfError || error instanceof AssetBasisError || error instanceof WorkbookPresentationError || (error instanceof Error && error.constructor === Error)) throw stale();
    throw error;
  });
  const ifAvailable = <T>(work: () => Promise<T>) =>
    paperRequest(work).catch(error => (error instanceof hc.RequestError && [404, 409, 422].includes(error.status) ? undefined : Promise.reject(error)));
  async function printCandidate(tx: k.ReadTransaction, read: k.ReadContext, fact: k.FactSnapshot, kind: 'workbook' | 'posttest' | 'question' | 'textbook' | 'photo' | 'pdf') {
    const definition = { source: { id: fact.ref.id, rev: fact.ref.rev }, epoch: fact.accessEpoch, layout: { lines: 60, columns: 80 } };
    await admitSource(tx, read, definition);
    const project = async ({ layout, ...ref }: paperOps.PaperIssuance) => ({ kind, title: (await paperOps.projectNewPaper(read, { layout, ...ref })).title, ...ref });
    if (kind === 'photo' || kind === 'pdf') {
      const layered = await ifAvailable(async () => {
        const version = await readEffectiveSlotVersion<LayeredExtractionValue>(tx, { learner: tx.learner, type: layeredExtractionSlot, key: fact.ref.id }, layeredExtractionDeriver, 'storage');
        if (!version || version.snapshot.outcome.kind !== 'value') throw stale();
        const { basis } = version.snapshot.outcome.value;
        return project({ ...definition, extraction: { derivationId: version.snapshot.id, sourceRev: basis.target.rev, modelMethod: basis.modelMethod } });
      });
      if (layered) return layered;
    }
    return project(definition);
  }
  async function listPapers(tx: k.ReadTransaction, read: k.ReadContext) {
    const sources: Awaited<ReturnType<typeof printCandidate>>[] = [];
    const issued: { issuanceId: k.FactId; title: string; pageCount: number }[] = [];
    const returns: ReturnType<typeof paperOps.paperReturnView>[] = [];
    for (const id of await k.listFactIds(tx, { types: [paperOps.paperIssuanceType, captureSourceType, ...printKinds.keys()], order: 'created_desc' })) {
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
    run: (read: k.ReadContext, command: PaperStudioCommand, tx: k.ReadTransaction) => Promise<T>,
    options: { readonly cleanPdf?: string; readonly source?: k.FactId; readonly issuances?: readonly k.FactId[] } = {},
  ) => paperRequest(async () => {
    const scope = externalScope(db, { readOnly: true });
    if (options.source || options.issuances?.length) {
      await scope.read(async (tx, check) => {
        const read = learnerRead(tx, check);
        const sources = options.source ? [await read.fact(options.source, { mode: 'following' })] : [];
        for (const id of options.issuances ?? []) sources.push((await readIssuance(tx, read, id)).source);
        for (const fact of sources) if (fact.type === 'activity.classroom') await classroomSnapshot(tx, fact.ref.id, check);
      });
    }
    return host.lockedCommand([capture, activity], hooks, (tx, handle) =>
      run(learnerRead(tx, scope.check(tx)), async (type, data, id = k.commandId(hc.stableId(type, k.canonicalJsonString(data))), deletionWatermark) => {
        if ((await host.runCommand(handle, { purpose: 'storage', type, id, input: data, ...(deletionWatermark === undefined ? {} : { deletionWatermark }) })).state !== 'done') throw stale();
      }, tx),
      { bindCommandRead: (inner, req, base) => {
        const read = bindRead(inner, req.purpose, base, scope.check(inner));
        return req.type === freezeAnchoredPdf && options.cleanPdf !== undefined ? bindCleanPdf(read, options.cleanPdf) : read;
      } },
    );
  });
  return {
    stale,
    pdfBasis: (id: k.FactId) => paperRequest(() => snapshot((tx, read) => openIssued(tx, read, id).then(({ issue, printed }) => ({ issue, printed })))),
    pdfImage: (crop: PdfCropRef) => paperRequest(async () => {
      const image = await snapshot((_tx, read) => resolvePdfQuestionImage(read, crop));
      const region = image?.kind === 'intake' ? await readIntakeDiagramPng(db, image.document, image.draftId)
        : image && await readPdfCrop(await hc.openIntakeObjects(db).readPage(image.owner, image.page, image.original), image.original.mediaType, image.bounds);
      if (!region) throw new hc.RequestError(409, '卷面图像当前无法安全读取。');
      return region;
    }),
    pdfFreeze: (id: k.FactId, layoutHash: string, sha256: string, data: string) => write(async (read, command, tx) => {
      const { issue } = await readIssuance(tx, read, id);
      if (issue.cleanPdf) {
        await paperOps.openIssuedPaper(read, id);
        return issue.cleanPdf;
      }
      await command(freezeAnchoredPdf, { issuanceId: id, layoutHash, sha256 });
      const frozen = (await readIssuance(tx, read, id)).issue.cleanPdf;
      if (!frozen) throw stale();
      return frozen;
    }, { cleanPdf: data, issuances: [id] }),
    pdfCommit: (pages: readonly PdfPageCommit[], watermark: string) => write(async (read, command, tx) => {
      await assertDeletionWatermark(tx, watermark);
      const receipts = [];
      for (const page of pages) {
        await readIssuance(tx, read, page.assignment.issuanceId);
        receipts.push(await commitPdfPaperPage(page, { tx, read, command, watermark, collect: data => collect(read, command, data) }));
      }
      return receipts;
    }, { issuances: [...new Set(pages.map(page => page.assignment.issuanceId))] }),
    list: () => snapshot(listPapers),
    diagnosePdf: (input: unknown, signal: AbortSignal) => paperRequest(async () => {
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
      if (!result) return snapshot((tx, read) => rev.readPaperReview({ tx, read, input: request }));
      return write(async (read, command, tx) => {
        await result.authorize(tx);
        const { fact, issuance } = result.basis;
        await command(recordPdfProcessDiagnostic, { ...request, sourceRev: fact.ref.rev, sourceEpoch: fact.accessEpoch, issuanceEpoch: issuance.accessEpoch, diagnostic: result.diagnostic, items: result.items }, undefined, result.watermark);
        return rev.readPaperReview({ tx, read, input: request });
      }, { issuances: [request.issuanceId] });
    }),
    review: (input: unknown) => paperRequest(() => snapshot((tx, read) => rev.readPaperReview({ tx, read, input }))),
    recordReview: (input: k.Json) => {
      const request = parseInput(() => paperProcessReviewInput(input));
      return write(async (read, command, tx) => {
        await command(recordPaperProcessReview, input);
        return rev.readPaperReview({ tx, read, input: request });
      }, { issuances: [request.issuanceId] });
    },
    reviewImage: (input: unknown, selector: Parameters<typeof rev.planPaperReviewImage>[1]) =>
      paperRequest(async () => rev.readPaperReviewImage(db, await snapshot((_tx, read) => rev.planPaperReviewImage({ read, input }, selector)))),
    intakeReview: (id: string) => paperRequest(() => host.snapshot(tx => rev.readIntakePaperReview(tx, learnerRead(tx), id))),
    recordIntakeReview: (id: string, body: Record<string, unknown>) => write(async (read, command, tx) => {
      await command(recordIntakePaperReview, parseInput(() => intakePaperReviewInput({ ...body, intakeId: hc.intakeIdFor(k.factId(id)) })));
      return rev.readIntakePaperReview(tx, read, id);
    }),
    intakeReviewImage: (selector: Parameters<typeof rev.planIntakePaperReviewImage>[1], send: (image: Awaited<ReturnType<typeof rev.readPaperReviewImage>>) => void) =>
      paperRequest(() => host.lockedTx(async tx => send(await rev.readPaperReviewImage(host.boundDb(tx), await rev.planIntakePaperReviewImage(learnerRead(tx), selector))))),
    issue: (body: Record<string, unknown>) => {
      const issue = parseInput(() => paperOps.newPaperIssuance(body));
      return write(async (read, command, tx) => {
        await admitSource(tx, read, issue);
        const { printed: { issuanceId: id }, existing } = await paperOps.resolvePaperIssue(read, issue);
        if (!existing) await command('capture.issuePaper', issue, k.commandId(hc.stableId('capture.issuePaper', id)));
        return present(tx, read, command, id);
      }, issue.layout.pdf ? { source: issue.source.id } : {});
    },
    upload: async (
      selection: ReturnType<typeof paperOps.paperReturnSelection>,
      upload: { command: k.CommandId; deletionWatermark: string; title: string; original: IntakeOriginal; install: () => Promise<void>; bytes?: Buffer; signal?: AbortSignal | undefined },
    ) => {
      const { source, purpose: selectedPurpose, ...assignment } = selection;
      const { id, rev: sourceRev } = source;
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
        return { allowed: printed.questionAnchors.filter(q => q.pages.includes(assignment.page)).map(q => q.number), witness: k.canonicalJsonString([issued, current].map(f => [f.ref, f.accessEpoch, f.purpose])) };
      };
      const basis = upload.bytes && (selectedPurpose === 'learning' || selectedPurpose === 'teaching')
        ? await paperRequest(() => scope.read(async (tx, external) => {
            await check(tx);
            return await readRecordedCommand(tx, upload.command) ? undefined : reviewBasis(tx, external);
          })) : undefined;
      const authorize = async (tx: k.ReadTransaction) => { if ((await reviewBasis(tx)).witness !== basis?.witness) throw stale(); };
      const visionConfig = basis?.allowed.length ? await hc.resolveVisionIntakeConfig() : null;
      const extracted = basis && upload.bytes && visionConfig ? await paperRequest(() => {
        const fence = new AbortController();
        const signal = upload.signal ? AbortSignal.any([upload.signal, fence.signal]) : fence.signal;
        const fetch = hc.guardedVisionFetch(host, async tx => {
          await authorize(tx);
          if (await readRecordedCommand(tx, upload.command)) throw stale();
        }, signal, fence);
        return extractIntakePaperProcess({ ...upload.original, bytes: upload.bytes! }, { page: assignment.page, allowedIndices: basis.allowed, visionConfig, signal, fetch, decode: paperProcessDecoders });
      }) : undefined;
      return write(async (read, command, tx) => {
        await check(tx);
        const prior = await readRecordedCommand(tx, upload.command);
        if (!prior && basis) await authorize(tx);
        if (prior && prior.type !== captureSourceCommand) throw new hc.RequestError(409, '同一个请求标识已用于普通交入。');
        const previous = prior ? sourceEnvelope((await read.fact(id, { mode: 'pinned', rev: sourceRev })).value) : undefined;
        await command(captureSourceCommand, paperOps.paperReturnCaptureInput(id, assignment, upload.original, upload.title, previous ? previous.recordedAt : new Date().toISOString(), selectedPurpose, previous ? previous.paperProcess?.[0] : extracted), upload.command, upload.deletionWatermark);
        await readIssuance(tx, read, assignment.issuanceId);
        const { run, receipt } = await collect(read, command, { ...assignment, source });
        const target = paperOps.paperRun(run.value).pages.find(page => page.number === assignment.page);
        if (target?.source.id !== id || target.source.rev !== sourceRev) throw new hc.RequestError(409, '这页已回收。请使用原请求或另起一次作答。');
        if (!prior) {
          try { await upload.install(); } catch { throw new hc.RequestError(500, '拍回原件未能保存。'); }
        }
        return paperOps.paperReturnUploadReceipt(receipt, id, sourceRev, upload.title, source, !prior);
      }, { issuances: [assignment.issuanceId] });
    },
    collect: (body: Record<string, unknown>) => {
      const data = parseInput(() => paperOps.collectPaperInput(body));
      if (!paperOps.validPaperReturnIndices(data.page, data.original)) throw new hc.RequestError(400, '回收页码或原图索引无效。');
      return write(async (read, command, tx) => {
        await assertUnburned(tx, 'fact', [data.source.id]);
        await readIssuance(tx, read, data.issuanceId);
        const { rows: [row] } = await hc.readPaperReturnAssignment(tx, data.source.id, captureSourceCommand);
        const { source: _, ...assignment } = data;
        if (row?.assignment && k.canonicalJsonString(row.assignment) !== k.canonicalJsonString(assignment)) throw new hc.RequestError(409, '回收页归属与本人上传时的选择不符。');
        return (await collect(read, command, data)).receipt;
      }, { issuances: [data.issuanceId] });
    },
    reprint: (body: Record<string, unknown>) => {
      const id = parseInput(() => paperOps.readPaperReprintInput(body));
      return write((read, command, tx) => present(tx, read, command, id), { issuances: [id] });
    },
    displayed: (body: Record<string, unknown>) => {
      const [id, permit] = parseInput(() => paperOps.readPaperDisplayInput(body));
      return write(async (read, command, tx) => {
        await present(tx, read, command, id, permit);
        return { recorded: true };
      }, { issuances: [id] });
    },
  };
}

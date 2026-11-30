import {
  commandId,
  factId,
  isFactUnavailable,
  isKernelErrorKind,
  LifecycleError,
  stableId,
  type CommandId,
  type CommandReceipt,
  type DbTransaction,
  type FactId,
  type FactSnapshot,
  type Json,
  type ReadContext,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel';
import * as intakeOps from './intake-operations.ts';
import { buildWorkbookDraftFromIntakeSelection, projectIntakeQuestionCards, type IntakeWorkbookSelection } from './intake-question-cards.ts';
import {
  appendIntakePagesCommand,
  captureIntakeCommand,
  correctIntakeCommand,
  intakeDocument,
  intakeDocumentPages,
  intakePurpose,
  pendingMineruExtraction,
  pendingVisionExtraction,
  retryVisionIntakeCommand,
  setIntakeResearchCommand,
  type IntakeExtraction,
  type IntakeOriginal,
} from './intake-values.ts';
import type { IntakeMetadata } from './intake-view.ts';
import type { paperReturnSelection } from './paper.ts';
import { clientRequest, submittedWatermark } from './request.ts';
import { captureSourceType } from './source.ts';

export type IntakeHostPorts<Bytes extends Uint8Array> = {
  readonly prepareDeps: Parameters<typeof intakeOps.prepareIntakeCapture>[1];
  readonly intakeIdFor: (materialId: FactId) => FactId;
  readonly intakeCaptureId: (requestId: string) => CommandId;
  readonly makeError: (status: number, message: string) => Error;
  readonly isNotFoundError: (error: unknown) => boolean;
  readonly parseRequest: <T>(parse: () => T, message: string) => T;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly readFact: (tx: ReadTransaction, id: FactId) => Promise<FactSnapshot>;
  readonly readFactOrNull: (tx: ReadTransaction, id: FactId) => Promise<FactSnapshot | undefined>;
  readonly readContext: (tx: ReadTransaction) => ReadContext;
  readonly checkCaptureLifecycle: (tx: ReadTransaction, id: FactId, watermark: string) => Promise<void>;
  readonly exec: (req: { purpose: string; type: string; id: CommandId; input: Json; deletionWatermark?: string }) => Promise<CommandReceipt>;
  readonly saveWith: (
    before: (tx: DbTransaction, tick: Tick) => Promise<void>,
  ) => (req: { purpose: string; type: string; id: CommandId; input: Json; deletionWatermark?: string }) => Promise<CommandReceipt>;
  readonly objects: {
    read: (id: string, original: { sha256: string }) => Promise<Bytes>;
    readPage: (id: string, page: number, entry: { sha256: string }) => Promise<Bytes>;
    withOriginal: <R>(id: FactId, bytes: Bytes, original: IntakeOriginal, fn: (staged: string, install: () => Promise<void>) => Promise<R>) => Promise<R>;
    withOriginals: <R>(id: FactId, pages: readonly { bytes: Bytes; original: IntakeOriginal }[], fn: (staged: readonly string[], install: () => Promise<void>) => Promise<R>) => Promise<R>;
    appendOriginals: <R>(
      id: FactId,
      startPage: number,
      pages: readonly { bytes: Bytes; original: IntakeOriginal }[],
      fn: (staged: readonly string[], install: () => Promise<void>) => Promise<R>,
      opts: { whenUncommitted: (undo: () => Promise<void>) => Promise<void> },
    ) => Promise<R>;
  };
  readonly mineruSupports: (mediaType: string) => boolean;
  readonly hasMineruToken: () => boolean;
  readonly extractLocal: (kind: string, staged: string, bytes: Bytes) => Promise<IntakeExtraction>;
  readonly enqueueCloud: (tx: DbTransaction, tick: Tick, intakeId: FactId) => Promise<void>;
  readonly enqueueVision: (tx: DbTransaction, tick: Tick, intakeId: FactId) => Promise<void>;
  readonly confirmBankQuestions: (
    materialId: string,
    requestId: string,
    value: Record<string, unknown>,
    exec: (req: { purpose: string; type: string; id: CommandId; input: Json }) => Promise<CommandReceipt>,
  ) => Promise<Record<string, unknown>>;
  readonly defaultWorkbook?: { save(input: unknown): Promise<{ id: string }> };
};

export function createIntakeHost<Bytes extends Uint8Array>(ports: IntakeHostPorts<Bytes>) {
  const factsFor = (materialId: string, watermark?: string) => {
    const id = factId(materialId);
    const intakeId = ports.intakeIdFor(id);
    return ports.snapshot(async tx => {
      if (watermark !== undefined) await ports.checkCaptureLifecycle(tx, id, watermark);
      const material = await ports.readFact(tx, id);
      if (watermark !== undefined && material.type === captureSourceType) {
        throw ports.makeError(409, '同一个请求标识已用于纸卷拍回。');
      }
      return { id, material, document: await ports.readFact(tx, intakeId), intakeId };
    });
  };
  const readFacts = (materialId: string, watermark?: string) =>
    factsFor(materialId, watermark).catch(e => {
      throw intakeOps.translateIntakeReadError(e, e instanceof LifecycleError, isFactUnavailable(e));
    });
  const projectFacts = (f: Awaited<ReturnType<typeof factsFor>>) =>
    intakeOps.projectIntakeFacts(f.id, f.material.value, f.document.value, f.document.ref.rev, f.document.purpose);
  const metadataFor = async (materialId: string, watermark?: string): Promise<IntakeMetadata & { questionCards: ReturnType<typeof projectIntakeQuestionCards> }> => {
    const f = await readFacts(materialId, watermark);
    return { ...projectFacts(f), questionCards: projectIntakeQuestionCards(f.document.value) };
  };
  const metadataOrNull = (materialId: string, watermark: string) =>
    metadataFor(materialId, watermark).catch(e => (ports.isNotFoundError(e) ? null : Promise.reject(e)));
  const runCommand = async (
    materialId: string,
    type: string,
    id: CommandId,
    input: Json,
    translate: (e: unknown, unavailable: boolean) => unknown,
    runner = ports.exec,
  ) => {
    try {
      await runner({ purpose: intakePurpose, type, id, input });
    } catch (error) {
      throw translate(error, isFactUnavailable(error));
    }
    return metadataFor(materialId);
  };

  async function commitCapture(
    materialId: FactId,
    requestId: string,
    deletionWatermark: string,
    matches: (prior: IntakeMetadata) => boolean,
    stage: (commit: (install: () => Promise<void>, commandInput: Json, enqueue?: (tx: DbTransaction, tick: Tick) => Promise<void>) => Promise<void>) => Promise<void>,
  ) {
    const prior = await metadataOrNull(materialId, deletionWatermark);
    if (prior) {
      if (!matches(prior)) throw ports.makeError(409, '同一个请求标识已经用于不同文件或标题。');
      return { ...prior, created: false };
    }
    let installed = false;
    try {
      await stage((install, commandInput, enqueue) =>
        ports.saveWith(async (tx, tick) => {
          await install();
          installed = true;
          await enqueue?.(tx, tick);
        })({
          purpose: intakePurpose,
          type: captureIntakeCommand,
          id: ports.intakeCaptureId(requestId),
          deletionWatermark,
          input: commandInput,
        }).then(() => undefined),
      );
    } catch (error) {
      if (error instanceof LifecycleError) throw error;
      const raced = await metadataOrNull(materialId, deletionWatermark);
      if (raced && matches(raced)) return { ...raced, created: false };
      if (raced || isKernelErrorKind(error, 'duplicate_command')) {
        throw ports.makeError(409, '同一个请求标识已经用于不同内容。');
      }
      throw error;
    }
    return { ...(await metadataFor(materialId)), created: installed };
  }

  return {
    metadata: metadataFor,
    cloudOriginal: (materialId: string, sha256: string) => ports.objects.read(materialId, { sha256 }),
    original: async (materialId: string) => {
      const id = factId(materialId);
      const original = await ports.snapshot(async tx => {
        const fact = await ports.readFactOrNull(tx, id);
        return fact ? intakeOps.extractPaperReturnOriginal(fact, id) : null;
      });
      const metadata = original ? { original } : await metadataFor(id);
      return { metadata, stored: metadata.original, bytes: await ports.objects.read(id, metadata.original) };
    },
    originalPage: async (materialId: string, page: number) => {
      const facts = await factsFor(materialId);
      const entry = intakeDocumentPages(intakeDocument(facts.document.value)).find(item => item.page === page);
      if (!entry) throw ports.makeError(404, '找不到该页原件。');
      return { original: entry, bytes: await ports.objects.readPage(facts.id, page, entry) };
    },
    capture: async (input: Omit<intakeOps.IntakeCaptureInput, 'bytes'> & { readonly bytes: Bytes }) => {
      const { requestId, materialId, deletionWatermark, detected, title, original } = intakeOps.prepareIntakeCapture(input, ports.prepareDeps);
      const intakeId = ports.intakeIdFor(materialId);
      const { requested, cloud, asyncVision } = intakeOps.resolveCaptureExtraction(input.extraction, detected.mediaType, ports.mineruSupports, { asyncPhotoDefault: true });
      if (cloud && !ports.hasMineruToken()) throw ports.makeError(503, 'MinerU 云识别尚未配置。');
      return commitCapture(
        materialId,
        requestId,
        deletionWatermark,
        prior => intakeOps.matchesCaptureReplay(prior, original, title, detected.mediaType, requested),
        commit => ports.objects.withOriginal(materialId, input.bytes, original, async (staged, install) => {
          const extraction: IntakeExtraction = cloud
            ? pendingMineruExtraction()
            : asyncVision
              ? pendingVisionExtraction('queued')
              : await ports.extractLocal(detected.kind, staged, input.bytes);
          await commit(
            install,
            {
              materialId,
              intakeId,
              title,
              original,
              extraction,
              savedAt: new Date().toISOString(),
              ...(cloud ? { requestedExtraction: 'mineru' } : asyncVision ? { requestedExtraction: 'vision_llm' } : {}),
            },
            cloud ? (tx, tick) => ports.enqueueCloud(tx, tick, intakeId) : asyncVision ? (tx, tick) => ports.enqueueVision(tx, tick, intakeId) : undefined,
          );
        }),
      );
    },
    capturePages: async (input: Omit<intakeOps.IntakeMultiPageCaptureInput<Bytes>, 'pages'> & { readonly pages: readonly { filename?: unknown; declaredType?: unknown; bytes: Bytes }[] }) => {
      const { requestId, materialId, deletionWatermark, title, original, originals, pages } = intakeOps.prepareIntakeMultiPageCapture(input, ports.prepareDeps);
      const intakeId = ports.intakeIdFor(materialId);
      const { requested, asyncVision } = intakeOps.resolveCaptureExtraction(
        input.extraction === undefined && pages.length === 1 ? 'vision_llm' : input.extraction,
        original.mediaType,
        ports.mineruSupports,
        { asyncPhotoDefault: true },
      );
      if (requested === 'mineru' || !asyncVision) {
        throw ports.makeError(requested === 'mineru' ? 400 : 415, '多页合并拍卷仅支持视觉模型识别。');
      }
      return commitCapture(
        materialId,
        requestId,
        deletionWatermark,
        prior => intakeOps.matchesMultiPageCaptureReplay(prior, originals, title, requested),
        commit => ports.objects.withOriginals(
          materialId,
          pages.map(item => ({ bytes: item.bytes, original: item.original })),
          (_staged, install) => commit(
            install,
            {
              materialId,
              intakeId,
              title,
              original,
              originals,
              extraction: pendingVisionExtraction('queued', { pageCount: originals.length }),
              savedAt: new Date().toISOString(),
              requestedExtraction: 'vision_llm',
            },
            (tx, tick) => ports.enqueueVision(tx, tick, intakeId),
          ),
        ),
      );
    },
    appendPages: async (input: intakeOps.IntakeAppendPagesInput<Bytes>) => {
      const { materialId, requestId, data, pages } = intakeOps.prepareIntakeAppendPages(input, ports.intakeIdFor, ports.prepareDeps);
      let installed = false;
      try {
        const current = await factsFor(materialId);
        const startPage = intakeDocumentPages(intakeDocument(current.document.value)).length + 1;
        if (current.document.ref.rev !== data.expectedRev) {
          throw ports.makeError(409, '原文版本已经变更，请刷新后再续拍加页。');
        }
        await ports.objects.appendOriginals(
          materialId,
          startPage,
          pages.map(p => ({ bytes: p.bytes, original: p.original })),
          (_staged, install) =>
            ports.saveWith(async (tx, tick) => {
              await install();
              installed = true;
              await ports.enqueueVision(tx, tick, data.intakeId);
            })({
              purpose: intakePurpose,
              type: appendIntakePagesCommand,
              id: commandId(stableId('intake-append-pages', requestId)),
              input: data,
            }),
          {
            whenUncommitted: async undo => {
              const now = await factsFor(materialId).catch(() => null);
              const existingPages = now ? intakeDocumentPages(intakeDocument(now.document.value)) : [];
              if (!existingPages.some(p => p.page >= startPage)) await undo();
            },
          },
        );
      } catch (error) {
        throw intakeOps.translateIntakeAppendPagesError(error, isFactUnavailable(error));
      }
      return { ...(await metadataFor(materialId)), created: installed };
    },
    confirmDrafts: async (materialId: string, input: unknown, workbookOverride = ports.defaultWorkbook) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw ports.makeError(400, '拍卷确认请求格式无效。');
      }
      const value = input as Record<string, unknown>;
      if (value.mode === 'workbook') {
        const target = workbookOverride ?? ports.defaultWorkbook;
        if (!target) throw ports.makeError(500, '练习模块未启用。');
        const facts = await readFacts(materialId);
        const draft = ports.parseRequest(
          () => buildWorkbookDraftFromIntakeSelection(facts.document.value, value as IntakeWorkbookSelection),
          '微卷选题格式无效。',
        );
        const saved = await target.save({ requestId: value.requestId, title: draft.title, materialId: draft.materialId, questions: draft.questions });
        return { kind: 'workbook' as const, paperId: saved.id, href: '/papers/' + saved.id, title: draft.title, questionCount: draft.questions.length };
      }
      if (value.mode !== 'bank') throw ports.makeError(400, '拍卷确认方式无效。');
      const requestId = clientRequest(value.requestId);
      return { kind: 'bank' as const, ...(await ports.confirmBankQuestions(materialId, requestId, value, ports.exec)) };
    },
    paperReturn: <R>(
      input: Omit<intakeOps.IntakeCaptureInput, 'bytes'> & { readonly bytes: Bytes } & Parameters<typeof paperReturnSelection>[0],
      uploadFn: (
        selection: ReturnType<typeof intakeOps.resolvePaperReturnSelection>,
        payload: { command: CommandId; deletionWatermark: string; title: string; original: IntakeOriginal; install: () => Promise<void> },
      ) => Promise<R>,
    ) => {
      const { requestId, materialId, deletionWatermark, detected, title, original } = intakeOps.prepareIntakeCapture(input, ports.prepareDeps);
      return ports.objects.withOriginal(materialId, input.bytes, original, (_, install) =>
        uploadFn(intakeOps.resolvePaperReturnSelection(input, materialId, detected.kind), {
          command: ports.intakeCaptureId(requestId),
          deletionWatermark,
          title,
          original,
          install,
        }),
      );
    },
    correct: (input: intakeOps.IntakeCorrectInput) => {
      const { materialId, requestId, data } = intakeOps.prepareIntakeCorrection(input, ports.intakeIdFor);
      return runCommand(materialId, correctIntakeCommand, commandId(stableId('intake-correction', requestId)), data, intakeOps.translateIntakeCorrectionError);
    },
    retryVision: (input: intakeOps.IntakeRetryVisionInput) => {
      const { materialId, requestId, data } = intakeOps.prepareIntakeVisionRetry(input, ports.intakeIdFor);
      return runCommand(
        materialId,
        retryVisionIntakeCommand,
        commandId(stableId('intake-vision-retry', requestId)),
        data,
        intakeOps.translateIntakeVisionRetryError,
        ports.saveWith((tx, tick) => ports.enqueueVision(tx, tick, data.intakeId)),
      );
    },
    setResearch: (materialId: string, input: unknown) => {
      const { id, data } = intakeOps.prepareIntakeResearchPermission(materialId, input, ports.intakeIdFor);
      return runCommand(
        id,
        setIntakeResearchCommand,
        commandId(stableId('intake-research', id, String(data.expectedRev), String(data.enabled))),
        data,
        intakeOps.translateIntakeResearchError,
      );
    },
    questionCards: async (materialId: string) => {
      const f = await readFacts(materialId);
      return {
        materialId: f.id,
        materialRev: f.material.ref.rev,
        intakeRev: f.document.ref.rev,
        title: projectFacts(f).title,
        questionCards: projectIntakeQuestionCards(f.document.value),
      };
    },
  };
}

export { submittedWatermark };

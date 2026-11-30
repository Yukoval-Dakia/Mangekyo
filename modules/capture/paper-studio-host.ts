import {
  commandId,
  createCommandReadContext,
  isFactUnavailable,
  LifecycleError,
  listFactIds,
  readAvailable,
  stableId,
  type CommandId,
  type DerivationSnapshot,
  type FactId,
  type FactSnapshot,
  type Json,
  type ReadContext,
  type ReadTransaction,
  type SlotRef,
} from '@mangekyo/kernel';
import { layeredExtractionDeriver, layeredExtractionSlot, type LayeredExtractionValue } from './extraction.ts';
import type { IntakeOriginal } from './intake-values.ts';
import {
  bindPaperCommandRead,
  checkedPaperIssuance,
  collectPaperInput,
  collectPaperWrites,
  defaultPaperRunId,
  newPaperIssuance,
  openIssuedPaper,
  paperCollectionReceipt,
  paperIssuanceType,
  paperReturnCaptureInput,
  paperReturnSelection,
  paperReturnUploadReceipt,
  paperReturnView,
  paperRun,
  paperRunType,
  projectNewPaper,
  readPaperDisplayInput,
  readPaperReprintInput,
  resolvePaperIssue,
  validPaperReturnIndices,
  type PaperExtractionReader,
  type PaperIssuance,
} from './paper.ts';
import { captureSourceCommand, captureSourceType, sourceEnvelope } from './source.ts';

const PURPOSE = 'storage';
const CONFLICT_MSG = '卷面、题目发放状态或回收依据已变化。';
const PREVIEW_LAYOUT = { lines: 60, columns: 80 };

export type PaperStudioCommand = (type: string, data: Json, id?: CommandId, deletionWatermark?: string) => Promise<void>;

export type CapturePapersHostPorts = {
  readonly workbookPaperType: string;
  readonly posttestIssuanceType: string;
  readonly retentionPaperType: string;
  readonly assetType: string;
  readonly textbookPageType: string;
  readonly questionVerificationType: string;
  readonly recordPresentationCommand: string;
  readonly canonicalJson: (value: unknown) => string;
  readonly makeError: (status: number, message: string) => Error;
  readonly isRequestErrorStatus: (error: unknown, statuses: readonly number[]) => boolean;
  readonly isBasisOrPresentationError: (error: unknown) => boolean;
  readonly parseInput: <T>(parse: () => T) => T;
  readonly readEffectiveSlot: <V>(
    tx: ReadTransaction,
    slot: SlotRef,
    deriver: string,
    use: string,
    pinnedId?: string,
  ) => Promise<{ snapshot: DerivationSnapshot<V> & { outcome: { value: V } }; manifest: { inputs: readonly unknown[] } } | undefined>;
  readonly matchesQuestionVerification: (key: string, basis: unknown, inputs: readonly unknown[]) => boolean;
  readonly validatePosttestSource: (tx: ReadTransaction, read: ReadContext, source: { id: FactId; rev: FactSnapshot['ref']['rev'] }) => Promise<void>;
  readonly buildPrintedPresentation: (
    source: PaperIssuance['source'],
    printed: Awaited<ReturnType<typeof openIssuedPaper>>,
    permit?: FactId,
  ) => { paper: unknown; items: unknown };
  readonly assertUnburned: (tx: ReadTransaction, kind: 'fact' | 'command', ids: readonly string[]) => Promise<void>;
  readonly assertWatermark: (tx: ReadTransaction, watermark: string) => Promise<void>;
  readonly readRecordedCommand: (tx: ReadTransaction, id: CommandId) => Promise<{ type: string } | null | undefined>;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly lockedWrite: <T>(
    bind: (inner: ReadTransaction, use: string, base: ReadContext) => ReadContext,
    run: (read: ReadContext, command: PaperStudioCommand, tx: ReadTransaction) => Promise<T>,
  ) => Promise<T>;
};

export function createCapturePapersHost(ports: CapturePapersHostPorts) {
  const stale = () => ports.makeError(409, CONFLICT_MSG);
  const printKinds = new Map<string, 'workbook' | 'posttest' | 'question' | 'textbook'>([
    [ports.workbookPaperType, 'workbook'],
    [ports.posttestIssuanceType, 'posttest'],
    [ports.assetType, 'question'],
    [ports.textbookPageType, 'textbook'],
  ]);

  function bindRead(tx: ReadTransaction, use: string, base: ReadContext) {
    const readExtraction: PaperExtractionReader = async ({ learner, source, extraction }, mode) => {
      const row = learner === tx.learner
        ? await ports.readEffectiveSlot<LayeredExtractionValue>(
            tx,
            { learner, type: layeredExtractionSlot, key: source.id },
            layeredExtractionDeriver,
            use,
            mode === 'pinned' ? extraction.derivationId : undefined,
          )
        : undefined;
      if (!row || row.snapshot.id !== extraction.derivationId) throw stale();
      return row as never;
    };
    const readQuestionSlot: ReadContext['slot'] = async <Value = Json>(slot: SlotRef, { mode }: Parameters<ReadContext['slot']>[1]) => {
      const result = slot.learner === tx.learner && slot.type === ports.questionVerificationType && mode === 'following'
        ? await ports.readEffectiveSlot<{ basis?: unknown }>(tx, slot, 'content/question-verification', use)
        : undefined;
      if (!result || !ports.matchesQuestionVerification(slot.key, result.snapshot.outcome.value?.basis, result.manifest.inputs)) {
        throw stale();
      }
      return result.snapshot as DerivationSnapshot<Value>;
    };
    return bindPaperCommandRead(base, { readExtraction, readQuestionSlot });
  }

  const learnerRead = (tx: ReadTransaction) => bindRead(tx, PURPOSE, createCommandReadContext(tx, PURPOSE));

  async function admitSource(tx: ReadTransaction, read: ReadContext, { source }: PaperIssuance) {
    const fact = await read.fact(source.id, { mode: 'pinned', rev: source.rev });
    if (fact.type === ports.retentionPaperType) throw ports.makeError(404, '后测卷尚无可用的发放题项。');
    if (fact.type === ports.posttestIssuanceType) await ports.validatePosttestSource(tx, read, source);
    return fact;
  }

  async function readIssuance(tx: ReadTransaction, read: ReadContext, id: FactId, fact?: FactSnapshot) {
    const stored = fact ?? (await read.fact(id, { mode: 'following' }));
    if (stored.type !== paperIssuanceType || stored.ref.rev !== 1) throw ports.makeError(404, '找不到已发行纸卷。');
    const issue = await checkedPaperIssuance(stored, id);
    return { id, issue, source: await admitSource(tx, read, issue) };
  }

  const paperRequest = <T>(work: () => Promise<T>) =>
    work().catch(error => {
      if (error instanceof LifecycleError) throw error;
      if (isFactUnavailable(error)) throw ports.makeError(404, '找不到当前可读取的纸面依据。');
      if (ports.isBasisOrPresentationError(error) || (error instanceof Error && error.constructor === Error)) throw stale();
      throw error;
    });

  const ifAvailable = <T>(work: () => Promise<T>) =>
    paperRequest(work).catch(error => (ports.isRequestErrorStatus(error, [404, 409, 422]) ? undefined : Promise.reject(error)));

  async function printCandidate(
    tx: ReadTransaction,
    read: ReadContext,
    fact: FactSnapshot,
    kind: 'workbook' | 'posttest' | 'question' | 'textbook' | 'photo' | 'pdf',
  ) {
    const { id, rev } = fact.ref;
    const definition = { source: { id, rev }, epoch: fact.accessEpoch, layout: PREVIEW_LAYOUT };
    await admitSource(tx, read, definition);
    const project = async ({ layout, ...ref }: PaperIssuance) => ({
      kind,
      title: (await projectNewPaper(read, { layout, ...ref })).title,
      ...ref,
    });
    if (kind === 'photo' || kind === 'pdf') {
      const layered = await ifAvailable(async () => {
        const version = await ports.readEffectiveSlot<LayeredExtractionValue>(
          tx,
          { learner: tx.learner, type: layeredExtractionSlot, key: id },
          layeredExtractionDeriver,
          PURPOSE,
        );
        if (!version) throw stale();
        const { basis } = version.snapshot.outcome.value;
        return project({
          ...definition,
          extraction: { derivationId: version.snapshot.id, sourceRev: basis.target.rev, modelMethod: basis.modelMethod },
        });
      });
      if (layered) return layered;
    }
    return project(definition);
  }

  async function listPapers(tx: ReadTransaction) {
    const read = learnerRead(tx);
    const ids = await listFactIds(tx, { types: [paperIssuanceType, captureSourceType, ...printKinds.keys()], order: 'created_desc' });
    const sources: Awaited<ReturnType<typeof printCandidate>>[] = [];
    const issued: { issuanceId: FactId; title: string; pageCount: number }[] = [];
    const returns: ReturnType<typeof paperReturnView>[] = [];
    for (const id of ids) {
      const fact = await readAvailable(() => read.fact(id, { mode: 'following' }));
      if (!fact) continue;
      if (fact.type === paperIssuanceType) {
        const paper = await ifAvailable(async () => {
          await readIssuance(tx, read, id, fact);
          return openIssuedPaper(read, id);
        });
        if (paper) issued.push({ issuanceId: paper.issuanceId, title: paper.title, pageCount: paper.pages.length });
        continue;
      }
      const captured = fact.type === captureSourceType ? await ifAvailable(async () => sourceEnvelope(fact.value)) : undefined;
      if (captured?.kind === 'paper-return') returns.push(paperReturnView(id, fact.ref.rev, captured));
      else if (!captured?.workbookAttachment) {
        const kind = captured?.kind === 'photo' || captured?.kind === 'pdf' ? captured.kind : printKinds.get(fact.type);
        const candidate = kind ? await ifAvailable(() => printCandidate(tx, read, fact, kind)) : undefined;
        if (candidate) sources.push(candidate);
      }
    }
    return { sources, returns, issued };
  }

  async function collect(read: ReadContext, command: PaperStudioCommand, data: ReturnType<typeof collectPaperInput>) {
    const runId = data.retryId ?? (await defaultPaperRunId(data.issuanceId));
    await command('capture.collectPaper', data as Json);
    if ((await collectPaperWrites(read, data)).length) throw stale();
    const run = await read.fact(runId, { mode: 'following' });
    if (run.type !== paperRunType || paperRun(run.value).issuanceId !== data.issuanceId) throw stale();
    return { run, receipt: paperCollectionReceipt(data, runId, run.ref.rev) };
  }

  async function present(tx: ReadTransaction, read: ReadContext, command: PaperStudioCommand, id: FactId, permit?: FactId) {
    const { issue, source } = await readIssuance(tx, read, id);
    const printed = await openIssuedPaper(read, id);
    if (source.type !== ports.workbookPaperType) {
      if (permit) throw stale();
      return { ...printed, presentation: null };
    }
    const data = ports.buildPrintedPresentation(issue.source, printed, permit);
    const presentationId = commandId(stableId(ports.recordPresentationCommand, ports.canonicalJson(data)));
    await command(ports.recordPresentationCommand, { id: presentationId, data: data as Json }, presentationId);
    return { ...printed, presentation: { paper: data.paper, items: data.items, permit: presentationId } };
  }

  const write = <T>(run: (read: ReadContext, command: PaperStudioCommand, tx: ReadTransaction) => Promise<T>) =>
    paperRequest(() => ports.lockedWrite(bindRead, ( _read, command, tx ) => run(learnerRead(tx), command, tx)));

  return {
    stale,
    list: () => ports.snapshot(listPapers),
    issue: async (body: Record<string, unknown>) => {
      const issue = ports.parseInput(() => newPaperIssuance(body));
      return write(async (read, command, tx) => {
        await admitSource(tx, read, issue);
        const { printed: { issuanceId: id }, existing } = await resolvePaperIssue(read, issue);
        if (!existing) await command('capture.issuePaper', issue, commandId(stableId('capture.issuePaper', id)));
        return present(tx, read, command, id);
      });
    },
    upload: (
      selection: ReturnType<typeof paperReturnSelection>,
      upload: { command: CommandId; deletionWatermark: string; title: string; original: IntakeOriginal; install: () => Promise<void> },
    ) => {
      const { source, purpose: selectedPurpose, ...assignment } = selection;
      const { id, rev } = source;
      return write(async (read, command, tx) => {
        await ports.assertUnburned(tx, 'fact', [id]);
        await ports.assertUnburned(tx, 'command', [upload.command]);
        await ports.assertWatermark(tx, upload.deletionWatermark);
        const prior = await ports.readRecordedCommand(tx, upload.command);
        if (prior && prior.type !== captureSourceCommand) throw ports.makeError(409, '同一个请求标识已用于普通交入。');
        const recordedAt = prior ? sourceEnvelope((await read.fact(id, { mode: 'pinned', rev })).value).recordedAt : new Date().toISOString();
        await command(
          captureSourceCommand,
          paperReturnCaptureInput(id, assignment, upload.original, upload.title, recordedAt, selectedPurpose),
          upload.command,
          upload.deletionWatermark,
        );
        await readIssuance(tx, read, assignment.issuanceId);
        const { run, receipt } = await collect(read, command, { ...assignment, source });
        const target = paperRun(run.value).pages.find(page => page.number === assignment.page);
        if (target?.source.id !== id || target.source.rev !== rev) {
          throw ports.makeError(409, '这页已回收。请使用原请求或另起一次作答。');
        }
        if (!prior) {
          try {
            await upload.install();
          } catch {
            throw ports.makeError(500, '拍回原件未能保存。');
          }
        }
        return paperReturnUploadReceipt(receipt, id, rev, upload.title, source, !prior);
      });
    },
    collect: async (body: Record<string, unknown>) => {
      const data = ports.parseInput(() => collectPaperInput(body));
      if (!validPaperReturnIndices(data.page, data.original)) throw ports.makeError(400, '回收页码或原图索引无效。');
      return write(async (read, command, tx) => {
        await ports.assertUnburned(tx, 'fact', [data.source.id]);
        await readIssuance(tx, read, data.issuanceId);
        const { rows: [row] } = await tx.query<{ assignment: unknown }>(
          `SELECT c.input#>'{input,paperReturn}' AS assignment FROM fact_revs r
           JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
           WHERE r.learner_id=$1 AND r.fact_id=$2 AND r.rev=1 AND c.type=$3`,
          [tx.learner, data.source.id, captureSourceCommand],
        );
        const { source: _, ...assignment } = data;
        if (row?.assignment && ports.canonicalJson(row.assignment) !== ports.canonicalJson(assignment)) {
          throw ports.makeError(409, '回收页归属与本人上传时的选择不符。');
        }
        return (await collect(read, command, data)).receipt;
      });
    },
    reprint: (body: Record<string, unknown>) =>
      write((read, command, tx) => present(tx, read, command, ports.parseInput(() => readPaperReprintInput(body)))),
    displayed: async (body: Record<string, unknown>) => {
      const [id, permit] = ports.parseInput(() => readPaperDisplayInput(body));
      return write(async (read, command, tx) => {
        await present(tx, read, command, id, permit);
        return { recorded: true };
      });
    },
  };
}

import {
  findTextbookEditReceipt,
  classifyKernelError,
  commandId,
  createCommandReadContext,
  factId,
  FactReadDeniedError,
  isFactReadDenied,
  isFactUnavailable,
  learnerId,
  listFactIds,
  mapKernelError,
  readAvailable,
  readFactCommandBirth,
  stableId,
  type CommandId,
  type CommandReceipt,
  type DbTransaction,
  type FactId,
  type FactSnapshot,
  type Json,
  type LearnerId,
  type ReadContext,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel';

export type TextbookStudioPorts<
  PageView extends { kind: string },
  LegacyView extends { kind: string },
  Summary,
  WriteReceipt,
  EditRevision extends { id: FactId; expectedRev: Revision; clientEditSeq: number; basis?: readonly unknown[] },
  ConflictCode extends string,
  CheckT,
  AuthorDraft,
> = {
  readonly defaultLearner: LearnerId;
  readonly teachingPurpose: string;
  readonly textbookPageType: string;
  readonly organizerNoteType: string;
  readonly createCommand: string;
  readonly reviseCommand: string;
  readonly reviseDraftCommand: string;
  readonly undoCommand: string;
  readonly canonicalJson: (v: unknown) => string;
  readonly makeError: (status: number, message: string, code?: string) => Error;
  readonly isRequestError: (error: unknown) => boolean;
  readonly isScopeError: (error: unknown) => error is Error;
  readonly classifyWriteError: (error: unknown) => { status: number; message: string } | null;
  readonly makeConflictError: (code: ConflictCode, current: PageView, originalEdit: EditRevision, requestId: string, previousReceipt?: CommandReceipt) => Error;
  readonly parseClientRequest: (v: unknown) => string;
  readonly parseInput: <T>(parse: () => T) => T;
  readonly parsePageId: (v: unknown) => FactId;
  readonly parseRevision: (v: unknown) => Revision;
  readonly parseKey: (v: unknown) => string;
  readonly parseEditSeq: (v: unknown) => number;
  readonly parseAccessPurpose: (v: unknown) => string;
  readonly parseCreationPurposes: (v: unknown) => { access: string; fact: readonly string[] };
  readonly parseTextbookPage: (v: unknown) => Record<string, unknown>;
  readonly parseTextbookRevision: (v: unknown) => EditRevision;
  readonly parseBlockSelection: (v: unknown) => readonly string[];
  readonly textbookPageFrom: (fact: FactSnapshot) => { title: string; archived?: true; basis?: readonly unknown[]; blocks: readonly { body: { kind: string } }[] };
  readonly listPageMetadata?: (tx: ReadTransaction) => Promise<(fact: FactSnapshot) => Partial<Summary>>;
  readonly organizerNoteTitle: (value: unknown) => string;
  readonly legacyView: (fact: FactSnapshot) => LegacyView;
  readonly pageView: (read: ReadContext, fact: FactSnapshot) => Promise<PageView>;
  readonly checkTextbookBasis: (read: Pick<ReadContext, 'fact'>, basis: readonly unknown[]) => Promise<void>;
  readonly previewRevision: (ctx: { learner: LearnerId; read: Pick<ReadContext, 'fact'> }, edit: EditRevision) => Promise<{ base: { id: FactId }; items: unknown }>;
  readonly selectEdits: (preview: { base: { id: FactId }; items: unknown }, selected: readonly string[]) => Json;
  readonly filterRebasedPreview?: (base: FactSnapshot, current: FactSnapshot, items: unknown) => { items: unknown; rebaseable: boolean };
  readonly rebaseProposal?: (base: FactSnapshot, current: FactSnapshot, selected: Json) => Json;
  readonly projectProposalView: (proposal: { id: CommandId; input: unknown; state?: string }, base: { id: FactId }, items: unknown, currentRev: Revision, decisionReceipt: CommandReceipt | undefined, decId: CommandId, rebaseable?: boolean) => { proposalId: string; status: string; base: unknown; items?: unknown; blockIds?: unknown; result?: unknown };
  readonly openBlock: (read: ReadContext, ref: FactSnapshot['ref'], blockId: string, mode: 'pinned' | 'following') => Promise<{ ref: FactSnapshot['ref']; block: { id: string; body: unknown } }>;
  readonly checkBodyRef: (read: ReadContext, learner: LearnerId, blockId: string, body: unknown) => Promise<unknown>;
  readonly writeReceipt: (receipt: CommandReceipt, requestId: string, meta: { id: FactId; clientEditSeq: number; expectedRev: Revision | null }) => WriteReceipt;
  readonly textbookUndoId: (token: CommandId) => CommandId;
  readonly undoReceipt?: (
    scope: {
      read: Pick<ReadContext, 'fact'>;
      recorded: (id: CommandId) => Promise<{ type: string; state: CommandReceipt['state']; input: unknown; receipt: unknown } | undefined>;
      send: (req: { learner: LearnerId; id: CommandId; purpose: 'storage'; type: string; actor: 'learner' | 'companion'; input: Json }) => Promise<CommandReceipt>;
    },
    args: {
      learner: LearnerId; page: FactId; token: CommandId;
      decisionId: (learner: LearnerId, page: FactId, proposalId: CommandId) => Promise<CommandId>;
      storageProposalId: (learner: LearnerId, page: FactId, confirmationId: CommandId) => Promise<CommandId>;
    },
  ) => Promise<{ status: 'withdrawn' | 'reverted'; ref: { id: FactId; rev: Revision } }>;
  readonly checkFactSources: (tx: ReadTransaction, check: CheckT, fact: FactSnapshot) => Promise<void>;
  readonly confirmRead: <T>(learner: LearnerId, fn: (tx: ReadTransaction, check: CheckT) => Promise<T>, publish?: (tx: DbTransaction, check: CheckT) => Promise<T>) => Promise<T>;
  readonly readProposals: (tx: ReadTransaction, type: string, filter: { id: FactId }, id?: CommandId) => Promise<readonly { id: CommandId; input: unknown; state?: string }[]>;
  readonly readRecordedCommand: (tx: ReadTransaction, id: CommandId) => Promise<{ type: string; state: CommandReceipt['state']; input: unknown; receipt: unknown } | null | undefined>;
  readonly decideProposal: (
    learner: LearnerId,
    tx: DbTransaction,
    spec: { learner: LearnerId; purpose: string; type: string; id: CommandId; proposalId: CommandId; selection: readonly string[] },
    resolve: (inner: ReadTransaction, proposedInput: unknown) => Promise<Json | null>,
  ) => Promise<unknown>;
  readonly runCmd: (learner: LearnerId, req: { actor?: 'learner' | 'companion'; purpose: string; type: string; id: CommandId; input: Json }) => Promise<CommandReceipt>;
  readonly runCmdInTx: (learner: LearnerId, tx: DbTransaction, req: { learner: LearnerId; actor: 'learner'; purpose: string; type: string; id: CommandId; input: Json }) => Promise<CommandReceipt>;
  readonly lockedTx: <T>(learner: LearnerId, run: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  readonly snapshot: <T>(learner: LearnerId, run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly readMasteryPulse?: (tx: ReadTransaction, check: CheckT, view: PageView) => Promise<Record<string, unknown>>;
  readonly readMinefield: (tx: ReadTransaction, check: CheckT, view: PageView, masteryPulse: unknown) => Promise<unknown>;
  readonly parsePulseClaim: (claim: Record<string, unknown>, id: FactId) => { requestId: string; id: FactId; rev: Revision; deletionWatermark?: string };
  readonly pulseClaimMatches: (pulseOut: Record<string, unknown>, selected: { id: FactId; rev: Revision }) => boolean;
  readonly issueBank?: (tx: DbTransaction, input: { requestId: string; questionRefs: readonly { id: FactId; rev: Revision }[]; deletionWatermark?: string }) => Promise<{ id: FactId }>;
  readonly runGenerateModel?: (params: {
    learner: LearnerId;
    requestId: string;
    mode: 'full' | 'cheatsheet';
    topic: string;
    conceptId?: FactId;
    signal?: AbortSignal;
  }) => Promise<{ draft: AuthorDraft; topic: string; conceptId?: string; witnesses: readonly unknown[] }>;
  readonly buildGeneratedCommands?: (params: {
    requestId: string;
    draft: AuthorDraft;
    purpose: string;
    topic: string;
    conceptId?: string;
    witnesses: readonly unknown[];
  }) => Promise<{ summary: { id: FactId } & Record<string, unknown>; commands: readonly { key: string; type: string; input: Json }[] }>;
};

export function createTextbookStudioHost<
  PageView extends { kind: string },
  LegacyView extends { kind: string },
  Summary,
  WriteReceipt,
  EditRevision extends { id: FactId; expectedRev: Revision; clientEditSeq: number; basis?: readonly unknown[] },
  ConflictCode extends 'CLIENT_EDIT_SEQ_CONFLICT' | 'REVISION_CONFLICT' | 'REQUEST_ID_CONFLICT',
  CheckT,
  AuthorDraft,
>(ports: TextbookStudioPorts<PageView, LegacyView, Summary, WriteReceipt, EditRevision, ConflictCode, CheckT, AuthorDraft>) {
  const STORAGE = 'storage';
  const decisionId = (proposalId: string) => commandId(stableId('textbook-proposal-decision', proposalId));
  const invalid = (message: string): never => {
    throw ports.makeError(400, message);
  };
  const scopedLearner = (value: unknown): LearnerId => {
    if (typeof value !== 'string') return invalid('学习者标识无效。');
    try {
      return learnerId(value);
    } catch {
      return invalid('学习者标识无效。');
    }
  };
  const scopedRead = (input: { learner: unknown; purpose?: unknown }) => ({
    learner: scopedLearner(input.learner),
    purpose: ports.parseInput(() => ports.parseAccessPurpose(input.purpose)),
  });
  const translateError = (mode: 'read' | 'write') => (error: unknown): never => {
    if (ports.isRequestError(error)) throw error;
    if (mode === 'read' && ports.isScopeError(error)) throw ports.makeError(403, error.message);
    throw mapKernelError(error, {
      not_found: () => ports.makeError(404, mode === 'read' ? '找不到这份教材或笔记。' : '找不到要编辑的教材或引用。'),
      denied: () => ports.makeError(403, mode === 'read' ? '当前用途不能读取这份内容或其引用。' : '当前用途不能读取或引用这份内容。'),
      otherwise: () => {
        const mapped = mode === 'write' ? ports.classifyWriteError(error) : null;
        return mapped ? ports.makeError(mapped.status, mapped.message) : error;
      },
    });
  };
  const translateRead = translateError('read');
  const translateWrite = translateError('write');

  async function readFact(tx: ReadTransaction, check: CheckT, purpose: string, id: string, rev?: unknown) {
    const fact = await createCommandReadContext(tx, purpose).fact(
      ports.parsePageId(id),
      rev === undefined ? { mode: 'following' } : { mode: 'pinned', rev: ports.parseRevision(rev) },
    );
    await ports.checkFactSources(tx, check, fact);
    return fact;
  }

  const runRead = <T>(
    learner: LearnerId,
    fn: (tx: ReadTransaction, check: CheckT) => Promise<T>,
    onError = translateRead,
    publish?: (tx: DbTransaction, check: CheckT) => Promise<T>,
  ) => ports.confirmRead(learner, fn, publish).catch(onError);

  async function previewProposal(tx: ReadTransaction, check: CheckT, input: unknown) {
    const edit = ports.parseTextbookRevision(input);
    const read = {
      fact: (...[id, options]: Parameters<ReadContext['fact']>) =>
        readFact(tx, check, ports.teachingPurpose, id, options.mode === 'pinned' ? options.rev : undefined) as never,
    };
    const pinned = await readFact(tx, check, ports.teachingPurpose, edit.id, edit.expectedRev);
    await ports.checkTextbookBasis(read, [...(ports.textbookPageFrom(pinned).basis ?? []), ...(edit.basis ?? [])]);
    return ports.previewRevision({ learner: tx.learner, read }, edit);
  }

  async function proposalView(tx: ReadTransaction, check: CheckT, proposal: { id: CommandId; input: unknown; state?: string }) {
    const edit = ports.parseTextbookRevision(proposal.input);
    const { base, items: rawItems } = await previewProposal(tx, check, proposal.input);
    const current = await readFact(tx, check, STORAGE, base.id);
    let items = rawItems;
    let rebaseable = false;
    if (proposal.state === 'pending' && current.ref.rev !== edit.expectedRev && ports.filterRebasedPreview) {
      const baseFact = await readFact(tx, check, ports.teachingPurpose, edit.id, edit.expectedRev);
      ({ items, rebaseable } = ports.filterRebasedPreview(baseFact, current, rawItems));
    }
    const decision = await ports.readRecordedCommand(tx, decisionId(proposal.id));
    return ports.projectProposalView(proposal, base, items, current.ref.rev, decision?.receipt as CommandReceipt | undefined, decisionId(proposal.id), rebaseable);
  }

  async function get(input: { learner: unknown; id: unknown; rev?: unknown; purpose?: unknown }): Promise<PageView | LegacyView> {
    const { learner, purpose } = scopedRead(input);
    return runRead(learner, async (tx, check) => {
      const fact = await readFact(tx, check, purpose, ports.parsePageId(input.id), input.rev);
      if (fact.type === ports.textbookPageType) {
        const view = await ports.pageView(createCommandReadContext(tx, purpose), fact);
        return input.rev === undefined && ports.readMasteryPulse
          ? ({ ...view, ...(await ports.readMasteryPulse(tx, check, view)) } as PageView)
          : view;
      }
      if (fact.type === ports.organizerNoteType) return ports.legacyView(fact);
      throw ports.makeError(404, '这份内容不是个人教材或旧笔记。');
    });
  }

  async function conflict(
    code: ConflictCode,
    input: { learner: unknown; purpose?: unknown },
    originalEdit: EditRevision,
    requestId: string,
    previousReceipt?: CommandReceipt,
  ): Promise<never> {
    const current = await get({ learner: input.learner, id: originalEdit.id, purpose: input.purpose });
    if (current.kind !== 'textbook') throw ports.makeError(409, '旧笔记是只读内容，不能作为教材修订。');
    throw ports.makeConflictError(code, current as PageView, originalEdit, requestId, previousReceipt);
  }

  return {
    get,
    minefield: async (input: { learner: unknown; id: unknown; rev?: unknown; purpose?: unknown }) => {
      const { learner, purpose } = scopedRead(input);
      return runRead(learner, async (tx, check) => {
        const fact = await readFact(tx, check, purpose, ports.parsePageId(input.id), input.rev);
        if (fact.type !== ports.textbookPageType) throw ports.makeError(404, '这份内容不是个人教材。');
        const view = await ports.pageView(createCommandReadContext(tx, purpose), fact);
        const pulseResult = input.rev === undefined && ports.readMasteryPulse ? await ports.readMasteryPulse(tx, check, view) : undefined;
        const masteryPulse = pulseResult && 'masteryPulse' in pulseResult ? pulseResult.masteryPulse : undefined;
        return { minefield: await ports.readMinefield(tx, check, view, masteryPulse) };
      });
    },
    proposals: async (input: { learner: unknown; id: unknown }) => {
      const learner = scopedLearner(input.learner);
      const id = ports.parseInput(() => ports.parsePageId(input.id));
      return runRead(
        learner,
        async (tx, check) => {
          ports.textbookPageFrom(await readFact(tx, check, STORAGE, id));
          const proposals = [];
          for (const proposal of await ports.readProposals(tx, ports.reviseCommand, { id })) {
            try {
              const { proposalId, status, base } = await proposalView(tx, check, proposal);
              proposals.push({ proposalId, status, base });
            } catch (error) {
              if (!(isFactUnavailable(error) || (error instanceof Error && error.message === '教材依据已变更。'))) throw error;
            }
          }
          return { proposals };
        },
        translateWrite,
      );
    },
    proposal: async (input: { learner: unknown; id: unknown }, proposalId: string, selection?: { blockIds: unknown }) => {
      const learner = scopedLearner(input.learner);
      const id = ports.parseInput(() => ports.parsePageId(input.id));
      const proposalKey = commandId(proposalId);
      const read = async (tx: ReadTransaction, check: CheckT) => {
        const [proposal] = await ports.readProposals(tx, ports.reviseCommand, { id }, proposalKey);
        if (!proposal) throw ports.makeError(404, '找不到教材提议。');
        return proposalView(tx, check, proposal);
      };
      if (!selection) return runRead(learner, read, translateWrite);
      const selected = ports.parseInput(() => ports.parseBlockSelection(selection.blockIds));
      if (!selected.length) {
        await ports
          .lockedTx(learner, tx =>
            ports.decideProposal(
              learner,
              tx,
              { learner, purpose: STORAGE, type: ports.reviseCommand, id: decisionId(proposalKey), proposalId: proposalKey, selection: [] },
              async (_inner, proposedInput) => {
                const edit = ports.parseTextbookRevision(proposedInput);
                if (edit.id !== id) throw ports.makeError(404, '找不到教材提议。');
                return null;
              },
            ),
          )
          .catch(translateWrite);
        return runRead(learner, read, translateWrite).catch(() => ({
          proposalId,
          status: 'rejected',
          base: null,
          items: [],
          blockIds: [],
          result: null,
        }));
      }
      return runRead(learner, read, translateWrite, async (tx, check) => {
        await read(tx, check);
        await ports.decideProposal(
          learner,
          tx,
          { learner, purpose: STORAGE, type: ports.reviseCommand, id: decisionId(proposalKey), proposalId: proposalKey, selection: selected },
          async (inner, proposedInput) => {
            const edit = ports.parseTextbookRevision(proposedInput);
            if (edit.id !== id) throw ports.makeError(404, '找不到教材提议。');
            const preview = await previewProposal(inner, check, proposedInput);
            const current = await readFact(inner, check, STORAGE, id);
            const chosen = ports.parseInput(() => ports.selectEdits(preview, selected));
            if (current.ref.rev === edit.expectedRev) return chosen;
            if (!ports.rebaseProposal) throw ports.makeError(409, '教材已更新。');
            const baseFact = await readFact(inner, check, ports.teachingPurpose, id, edit.expectedRev);
            const storageRead = {
              fact: (...[fid, opts]: Parameters<ReadContext['fact']>) =>
                readFact(inner, check, STORAGE, fid, opts.mode === 'pinned' ? opts.rev : undefined) as never,
            };
            await ports.checkTextbookBasis(storageRead, [...(ports.textbookPageFrom(current).basis ?? []), ...(edit.basis ?? [])]);
            return ports.rebaseProposal(baseFact, current, chosen);
          },
        );
        return read(tx, check);
      });
    },
    undo: async (input: { learner: unknown; id: unknown }, token: unknown) => {
      const learner = scopedLearner(input.learner);
      const id = ports.parseInput(() => ports.parsePageId(input.id));
      const undoToken = ports.parseInput(() => commandId(ports.parseKey(token)));
      if (ports.undoReceipt) {
        return ports
          .lockedTx(learner, tx =>
            ports.undoReceipt!(
              {
                read: createCommandReadContext(tx, STORAGE),
                recorded: async cmdId => (await ports.readRecordedCommand(tx, cmdId)) ?? undefined,
                send: req => ports.runCmdInTx(learner, tx, req as never),
              },
              {
                learner,
                page: id,
                token: undoToken,
                decisionId: async (_l, _p, proposalId) => decisionId(proposalId),
                storageProposalId: async (_l, _p, confirmationId) => commandId(stableId('textbook-storage-proposal', confirmationId)),
              },
            ),
          )
          .catch(error => {
            if (isFactReadDenied(error) && error.reason === 'retracted') throw ports.makeError(409, '教材已撤回。');
            return translateWrite(error);
          });
      }
      const born = await ports.snapshot(learner, tx => readFactCommandBirth(tx, id, {
        commandId: undoToken,
        factType: ports.textbookPageType,
        commandTypes: [ports.createCommand, ports.reviseDraftCommand, ports.reviseCommand],
      }));
      const cmdInput = born?.commandInput as { input?: Record<string, unknown> } | undefined;
      const validAuthor =
        born &&
        (born.commandType === ports.reviseCommand
          ? born.author === 'learner' && Boolean(cmdInput?.input && 'proposalId' in cmdInput.input)
          : born.author === 'companion');
      if (!born || !validAuthor) throw ports.makeError(404, '找不到可撤回的教材变更。');
      const receipt = await ports
        .runCmd(learner, {
          purpose: STORAGE,
          id: ports.textbookUndoId(undoToken),
          type: ports.undoCommand,
          input: { id, expectedRev: born.rev, priorRev: born.priorRev },
        })
        .catch(error => {
          if (isFactReadDenied(error) && error.reason === 'retracted') throw ports.makeError(409, '教材已撤回。');
          return translateWrite(error);
        });
      return { status: born.priorRev === null ? 'withdrawn' : 'reverted', ref: { id, rev: receipt.wrote[0]!.rev } };
    },
    list: (input: { learner: unknown; purpose?: unknown; shelf?: boolean }) => {
      const { learner, purpose } = scopedRead(input);
      return runRead(learner, async (tx, check) => {
        const ids = await listFactIds(tx, { types: [ports.textbookPageType, ports.organizerNoteType], order: 'changed_desc' });
        const pages: Summary[] = [];
        const legacyNotes: Summary[] = [];
        const metadata = input.shelf ? await ports.listPageMetadata?.(tx) : undefined;
        for (const id of ids) {
          const fact = await readAvailable(() => readFact(tx, check, purpose, id));
          if (!fact) continue;
          const textbook = fact.type === ports.textbookPageType ? ports.textbookPageFrom(fact) : undefined;
          if (textbook?.archived) continue;
          const view = textbook
            ? { title: textbook.title, kind: 'textbook' as const, readOnly: false, ...metadata?.(fact) }
            : { title: ports.organizerNoteTitle(fact.value), kind: 'legacyNote' as const, readOnly: true };
          (view.kind === 'textbook' ? pages : legacyNotes).push({ id, rev: fact.ref.rev, purpose: fact.purpose, ...view } as unknown as Summary);
        }
        return { pages, legacyNotes };
      });
    },
    claim: async (input: { learner: unknown; id: unknown }, claim: Record<string, unknown>) => {
      const learner = scopedLearner(input.learner);
      if (!ports.readMasteryPulse || !ports.issueBank) throw ports.makeError(404, '教材快检未开放。');
      const id = ports.parseInput(() => ports.parsePageId(input.id));
      const selectedClaim = ports.parseInput(() => ports.parsePulseClaim(claim, id));
      return runRead(
        learner,
        async (tx, check) => {
          const fact = await readFact(tx, check, ports.teachingPurpose, id);
          if (fact.type !== ports.textbookPageType) throw ports.makeError(404, '这份内容不是教材。');
          const pulseOut = await ports.readMasteryPulse!(tx, check, await ports.pageView(createCommandReadContext(tx, ports.teachingPurpose), fact));
          if (!ports.pulseClaimMatches(pulseOut, selectedClaim)) throw ports.makeError(409, '这道快检题当前不可领取。');
          return null;
        },
        translateWrite,
        tx =>
          ports.issueBank!(tx, {
            requestId: selectedClaim.requestId,
            questionRefs: [{ id: selectedClaim.id, rev: selectedClaim.rev }],
            ...(selectedClaim.deletionWatermark !== undefined ? { deletionWatermark: selectedClaim.deletionWatermark } : {}),
          }),
      );
    },
    openBlock: async (input: { learner: unknown; id: unknown; rev?: unknown; blockId: unknown; mode?: unknown; purpose?: unknown }) => {
      const { learner, purpose } = scopedRead(input);
      return runRead(learner, async (tx, check) => {
        const read = createCommandReadContext(tx, purpose);
        const base = await readFact(tx, check, purpose, ports.parsePageId(input.id), input.rev);
        if (base.type !== ports.textbookPageType) throw ports.makeError(404, '旧笔记没有教材块。');
        const mode = input.mode ?? 'pinned';
        if (mode !== 'pinned' && mode !== 'following') return invalid('教材块定位方式无效。');
        const opened = await ports.openBlock(read, base.ref, ports.parseKey(input.blockId), mode);
        await readFact(tx, check, purpose, opened.ref.id, opened.ref.rev);
        return { kind: 'textbookBlock' as const, ...opened, source: await ports.checkBodyRef(read, learner, opened.block.id, opened.block.body) };
      });
    },
    create: async (input: { learner: unknown; id?: unknown; requestId: unknown; clientEditSeq: unknown; purpose?: unknown; page: unknown }): Promise<WriteReceipt> => {
      const learner = scopedLearner(input.learner);
      const requestId = ports.parseClientRequest(input.requestId);
      const purposes = ports.parseInput(() => ports.parseCreationPurposes(input.purpose));
      const page = ports.parseInput(() => ports.parseTextbookPage(input.page));
      const id = input.id === undefined
        ? factId(stableId('textbook-page', learner, requestId, ports.canonicalJson(page)))
        : ports.parsePageId(input.id);
      const clientEditSeq = ports.parseInput(() => ports.parseEditSeq(input.clientEditSeq));
      const receipt = await ports
        .runCmd(learner, {
          purpose: purposes.access,
          type: ports.createCommand,
          id: commandId(stableId('textbook-command', learner, ports.createCommand, requestId)),
          input: { id, clientEditSeq, purpose: purposes.fact, page } as Json,
        })
        .catch(translateWrite);
      return ports.writeReceipt(receipt, requestId, { id, clientEditSeq, expectedRev: null });
    },
    revise: async (input: { learner: unknown; id: unknown; expectedRev: unknown; clientEditSeq: unknown; edits: unknown; requestId: unknown; purpose?: unknown }): Promise<WriteReceipt> => {
      const { learner, purpose } = scopedRead(input);
      const requestId = ports.parseClientRequest(input.requestId);
      const originalEdit = ports.parseInput(() =>
        ports.parseTextbookRevision({ id: input.id, expectedRev: input.expectedRev, clientEditSeq: input.clientEditSeq, edits: input.edits }),
      );
      const cmdKey = commandId(stableId('textbook-command', learner, ports.reviseCommand, requestId));
      try {
        const outcome = await ports.lockedTx(learner, async tx => {
          const { rows: [prior] } = await findTextbookEditReceipt(tx, ports.reviseCommand, purpose, originalEdit.id, String(originalEdit.clientEditSeq));
          if (prior && prior.id !== cmdKey) {
            const priorInput = typeof prior.input === 'string' ? JSON.parse(prior.input) : prior.input;
            const same = ports.canonicalJson((priorInput as { input: unknown }).input) === ports.canonicalJson(originalEdit);
            return { kind: same ? ('replay' as const) : ('conflict' as const), receipt: prior.receipt };
          }
          const receipt = await ports.runCmdInTx(learner, tx, {
            learner,
            actor: 'learner',
            purpose,
            type: ports.reviseCommand,
            id: cmdKey,
            input: originalEdit as unknown as Json,
          });
          return { kind: 'written' as const, receipt };
        });
        if (outcome.kind === 'conflict') {
          return conflict('CLIENT_EDIT_SEQ_CONFLICT' as ConflictCode, input, originalEdit, requestId, outcome.receipt);
        }
        return ports.writeReceipt(outcome.receipt, requestId, originalEdit);
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === '目标事实不是教材页。' || error.message === `Fact type is not registry-owned: ${originalEdit.id}`) &&
          (await get({ learner, id: originalEdit.id, purpose: input.purpose })).kind === 'legacyNote'
        ) {
          throw ports.makeError(409, '旧笔记保留原所有者，只能读取，不能作为教材修订。');
        }
        const { kind } = classifyKernelError(error);
        if (kind === 'revision_conflict' || (error instanceof Error && error.message === 'Fact update conflict')) {
          return conflict('REVISION_CONFLICT' as ConflictCode, input, originalEdit, requestId);
        }
        if (kind === 'duplicate_command') return conflict('REQUEST_ID_CONFLICT' as ConflictCode, input, originalEdit, requestId);
        return translateWrite(error);
      }
    },
    generate: async (input: Record<string, unknown>, signal?: AbortSignal) => {
      if (!ports.runGenerateModel || !ports.buildGeneratedCommands) throw ports.makeError(503, '教材生成未开放。');
      const learner = input.learner === undefined ? ports.defaultLearner : scopedLearner(input.learner);
      const requestId = ports.parseClientRequest(input.requestId);
      const mode = input.mode ?? 'full';
      if (mode !== 'full' && mode !== 'cheatsheet') return invalid('教材模式无效。');
      const topic = typeof input.topic === 'string' ? input.topic.trim() : '';
      const conceptId = input.conceptId === undefined ? undefined : ports.parseInput(() => ports.parsePageId(input.conceptId));
      if (!topic && !conceptId) invalid('请提供主题或知识点标识。');
      const generated = await ports.runGenerateModel({
        learner,
        requestId,
        mode,
        topic,
        ...(conceptId ? { conceptId } : {}),
        ...(signal ? { signal } : {}),
      });
      const built = await ports.buildGeneratedCommands({
        requestId,
        draft: generated.draft,
        purpose: ports.teachingPurpose,
        topic: generated.topic,
        ...(generated.conceptId ? { conceptId: generated.conceptId } : {}),
        witnesses: generated.witnesses,
      });
      for (const cmd of built.commands) {
        await ports
          .runCmd(learner, {
            actor: 'companion',
            purpose: ports.teachingPurpose,
            type: cmd.type,
            id: commandId(stableId('textbook-generate', requestId, cmd.key)),
            input: cmd.input,
          })
          .catch(translateWrite);
      }
      return {
        ...built.summary,
        href: `/textbooks/page#textbook=${encodeURIComponent(built.summary.id)}`,
        undo_token: commandId(stableId('textbook-generate', requestId, 'page')),
      };
    },
  };
}

export { FactReadDeniedError };

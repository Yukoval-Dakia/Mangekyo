import { factId, matchKernelError, type CommandReceipt, type FactId, type FactSnapshot, type LearnerId, type ReadContext, type Revision } from '@mangekyo/kernel';
import { assetBodyReference, assetType, parseAsset } from './asset.ts';
import { key } from './parse.ts';
import { isPurposeWidenedContinuation, openTextbookReference, textbookPageFrom, textbookPageType, type TextbookBasis, type TextbookBlockBody } from './textbook-page.ts';

export type TextbookReadInput = {
  readonly learner: unknown;
  readonly purpose?: unknown;
};

export type TextbookGetInput = TextbookReadInput & {
  readonly id: unknown;
  readonly rev?: unknown;
};

export type TextbookOpenBlockInput = TextbookGetInput & {
  readonly blockId: unknown;
  readonly mode?: unknown;
};

export type TextbookCreateInput = TextbookReadInput & {
  readonly requestId: unknown;
  readonly id?: unknown;
  readonly clientEditSeq: unknown;
  readonly page: unknown;
};

export type TextbookReviseInput = TextbookReadInput & {
  readonly requestId: unknown;
  readonly id: unknown;
  readonly expectedRev: unknown;
  readonly clientEditSeq: unknown;
  readonly edits: unknown;
};

type ReferenceWitness = Awaited<ReturnType<typeof openTextbookReference>> & {
  readonly blockId: string;
};

export type TextbookPageView = {
  readonly kind: 'textbook';
  readonly id: string;
  readonly rev: number;
  readonly learner: LearnerId;
  readonly accessEpoch: string;
  readonly purpose: readonly string[];
  readonly title: string;
  readonly blocks: ReturnType<typeof textbookPageFrom>['blocks'];
  readonly references: readonly ReferenceWitness[];
};

export type TextbookSummary = {
  readonly updatedAt?: string;
  readonly updateSource?: 'goal' | 'mistakes' | 'material';
  readonly form?: 'full' | 'cheatsheet' | 'note';
  readonly subject?: string;
  readonly exerciseCount?: number;
  readonly kind: 'textbook' | 'legacyNote';
  readonly id: string;
  readonly rev: number;
  readonly title: string;
  readonly purpose: readonly string[];
  readonly readOnly: boolean;
};

export function textbookShelfPage(page: ReturnType<typeof textbookPageFrom>): Partial<TextbookSummary> {
  return {
    ...(page.updatedAt ? { updatedAt: page.updatedAt } : {}),
    ...(page.updateSource ? { updateSource: page.updateSource } : {}),
    form: page.tags?.includes('cheatsheet') ? 'cheatsheet' : page.tags?.includes('live-textbook') ? 'full' : 'note',
  };
}

export type TextbookWriteReceipt = CommandReceipt & {
  readonly requestId: string;
  readonly clientEditSeq: number;
  readonly id: string;
  readonly expectedRev: number | null;
  readonly rev: number;
};

export class TextbookConflictError extends Error {
  constructor(
    readonly code: 'REVISION_CONFLICT' | 'REQUEST_ID_CONFLICT' | 'CLIENT_EDIT_SEQ_CONFLICT',
    readonly current: TextbookPageView,
    readonly originalEdit: import('./textbook-edits.ts').TextbookRevision,
    readonly requestId: string,
    readonly previousReceipt?: CommandReceipt,
  ) {
    super('教材已在别处更新，原编辑已保留，请核对当前版本。');
    this.name = 'TextbookConflictError';
  }

  toJSON() {
    return {
      error: this.message,
      code: this.code,
      current: this.current,
      originalEdit: this.originalEdit,
      requestId: this.requestId,
      ...(this.previousReceipt ? { previousReceipt: this.previousReceipt } : {}),
    };
  }
}

export function accessPurpose(value: unknown): string {
  if (value === undefined) return 'storage';
  if (typeof value !== 'string' || !value.trim()) throw new Error('读取用途无效。');
  return value;
}

export function creationPurposes(value: unknown): { readonly access: string; readonly fact: readonly string[] } {
  if (value === undefined || typeof value === 'string') {
    const access = accessPurpose(value);
    return { access, fact: [access] };
  }
  if (!Array.isArray(value) || !value.length || value.some(entry => typeof entry !== 'string' || !entry)
    || new Set(value).size !== value.length) {
    throw new Error('教材用途无效。');
  }
  return { access: value[0] as string, fact: [...value] as string[] };
}

export class TextbookReferenceScopeError extends Error {}

export async function checkBodyReference(read: ReadContext, learner: LearnerId, blockId: string, body: TextbookBlockBody) {
  const reference = body.kind === 'image' ? body.source : body.kind === 'reference' ? body.target : null;
  if (!reference) return null;
  if (reference.fact.learner !== learner) throw new TextbookReferenceScopeError('不能读取其他学习者的引用。');
  const witness = await openTextbookReference(read, reference);
  return { blockId, ...witness };
}

export async function pageView(read: ReadContext, fact: FactSnapshot): Promise<TextbookPageView> {
  const page = textbookPageFrom(fact);
  const references: ReferenceWitness[] = [];
  for (const block of page.blocks) {
    const witness = await checkBodyReference(read, fact.ref.learner, block.id, block.body);
    if (witness) references.push(witness);
  }
  return { kind: 'textbook', ...fact.ref, accessEpoch: fact.accessEpoch, purpose: fact.purpose, ...page, references };
}

export function textbookWriteReceipt(receipt: CommandReceipt, requestId: string, edit: {
  readonly id: string; readonly clientEditSeq: number; readonly expectedRev: number | null;
}): TextbookWriteReceipt {
  const written = receipt.wrote.find(ref => ref.id === edit.id);
  if (!written) throw new Error('Textbook command receipt has no page write');
  return { ...receipt, requestId, clientEditSeq: edit.clientEditSeq, id: edit.id,
    expectedRev: edit.expectedRev, rev: written.rev };
}

export function classifyTextbookWriteError(error: unknown): { readonly status: 400 | 403 | 404 | 409; readonly message: string } | null {
  return matchKernelError<{ readonly status: 400 | 403 | 404 | 409; readonly message: string } | null>(error, {
    duplicate_command: () => ({ status: 409, message: '同一个请求标识已经用于不同编辑。' }),
    already_exists: () => ({ status: 409, message: '教材标识已经存在。' }),
    not_found: () => ({ status: 404, message: '找不到要编辑的教材。' }),
    retracted: () => ({ status: 409, message: '这份教材已经撤回。' }),
    purpose_write_denied: () => ({ status: 403, message: '当前用途不能编辑这份教材。' }),
    proposal_not_found: () => ({ status: 404, message: '找不到教材提议。' }),
    proposal_decided: () => ({ status: 409, message: '教材或提议已变更，请刷新。' }),
    revision_conflict: () => ({ status: 409, message: '教材或提议已变更，请刷新。' }),
    otherwise: ({ cause }) => {
      if (!(cause instanceof Error)) return null;
      if (cause.message === '教材依据已变更。') return { status: 403, message: '教材来源已变更。' };
      if (cause.message === '找不到可撤回的教材变更。') return { status: 404, message: cause.message };
      if (cause.message === 'Only an unedited companion draft can be revised' ||
          cause.message.startsWith('教材差异的目标已变更') || cause.message.startsWith('教材差异的位置已变更') ||
          cause.message.startsWith('教材块自采纳后已变更') || cause.message.startsWith('教材块位置自采纳后已变更') ||
          cause.message === '教材差异的依据已合入后续版本。') {
        return { status: 409, message: cause.message === 'Only an unedited companion draft can be revised' ? '教材或提议已变更，请刷新。' : cause.message };
      }
      return /^(教材|请一并选择|引用|插入位置|来源)/.test(cause.message) ? { status: 400, message: cause.message } : null;
    },
  });
}

type FactReadFn = (id: FactId, options: Parameters<ReadContext['fact']>[1]) => Promise<FactSnapshot>;

export async function resolveWidenedBasisEpochs(
  read: { fact: FactReadFn },
  root: FactSnapshot,
  readOwnTurn?: FactReadFn,
): Promise<Map<string, string>> {
  const epochs = new Map<string, string>();
  const visited = new Set<string>();
  const stack: FactSnapshot[] = [root];
  while (stack.length && visited.size < 64) {
    const fact = stack.pop()!;
    const visitKey = `${fact.ref.id}:${fact.ref.rev}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);
    if (fact.type !== textbookPageType && fact.type !== assetType) continue;
    const parsed = fact.type === textbookPageType ? textbookPageFrom(fact) : parseAsset(fact.value);
    for (const source of parsed.basis ?? []) {
      try {
        const useOwn = Boolean(readOwnTurn && fact.type === textbookPageType && source.type === 'activity.studyTurn');
        const factRead = useOwn ? { fact: readOwnTurn! } : read;
        const pinned = await factRead.fact(source.id, { mode: 'pinned', rev: source.rev });
        if (pinned.type !== source.type) continue;
        if (pinned.accessEpoch !== source.epoch) {
          const widened = await isPurposeWidenedContinuation(factRead, pinned, source.epoch);
          if (widened && widened.type === source.type) {
            epochs.set(`${source.id}:${source.rev}:${source.epoch}`, widened.accessEpoch);
          }
        }
        if (pinned.type === textbookPageType || pinned.type === assetType) stack.push(pinned);
      } catch {
        // Leave denied or missing basis entries un-widened so the caller fails closed.
      }
    }
    for (const block of parsed.blocks) {
      const ref = assetBodyReference(block.body);
      if (!ref || ref.fact.learner !== root.ref.learner) continue;
      try {
        const target = await read.fact(ref.fact.id, { mode: 'pinned', rev: ref.fact.rev });
        if (target.type === textbookPageType || target.type === assetType) stack.push(target);
      } catch {
        // Leave unreadable targets to fail closed in resolveSource.
      }
    }
  }
  return epochs;
}

export function applyWidenedBasisEpochs<T extends { readonly basis?: readonly TextbookBasis[] }>(
  value: T,
  epochs: ReadonlyMap<string, string>,
): T {
  if (!value.basis?.length || !epochs.size) return value;
  let changed = false;
  const basis = value.basis.map(entry => {
    const widened = epochs.get(`${entry.id}:${entry.rev}:${entry.epoch}`);
    if (!widened || widened === entry.epoch) return entry;
    changed = true;
    return { ...entry, epoch: widened };
  });
  return changed ? { ...value, basis } : value;
}

export async function resolveWithWidenedBasis<T>(
  run: () => Promise<T | undefined>,
  runWithEpochs: (epochs: ReadonlyMap<string, string>) => Promise<T | undefined>,
  options: {
    readonly id: string | undefined;
    readonly rev: number | undefined;
    readonly read: { fact: FactReadFn };
    readonly readOwnTurn?: FactReadFn;
  },
): Promise<T | undefined> {
  const direct = await run();
  if (direct !== undefined || !options.id) return direct;
  let root: FactSnapshot;
  try {
    root = await options.read.fact(
      factId(options.id),
      options.rev === undefined ? { mode: 'following' } : { mode: 'pinned', rev: options.rev as Revision },
    );
  } catch {
    return undefined;
  }
  const epochs = await resolveWidenedBasisEpochs(options.read, root, options.readOwnTurn);
  return epochs.size ? runWithEpochs(epochs) : undefined;
}

export function parseProposalBlockSelection(blockIds: unknown): string[] {
  if (!Array.isArray(blockIds) || blockIds.length > 24) throw new Error('请选择教材块。');
  const selected = blockIds.map(key).sort();
  if (new Set(selected).size !== selected.length) throw new Error('请勿重复选择教材块。');
  return selected;
}

export function projectTextbookProposalView<Base extends { readonly rev: number }, Item>(
  proposal: { readonly id: string; readonly state: string }, base: Base, items: Item,
  currentRev: number, receipt: CommandReceipt | undefined, undoToken: string, rebaseable = false,
) {
  const output = receipt?.output;
  const blockIds = output && typeof output === 'object' && 'selection' in output && Array.isArray(output.selection)
    ? output.selection as readonly string[] : [];
  const written = receipt?.wrote[0];
  const status = proposal.state === 'confirmed' ? 'applied' : proposal.state === 'rejected' ? 'rejected'
    : proposal.state === 'conflict' || (currentRev !== base.rev && !rebaseable) ? 'conflict' : 'proposed';
  return { proposalId: proposal.id, status, base, items, blockIds,
    result: written ? { id: written.id, rev: written.rev, undo_token: undoToken } : null };
}

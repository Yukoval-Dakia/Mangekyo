import { factId, type CommandReceipt, type FactId, type FactSnapshot, type LearnerId, type ReadContext, type Revision } from '@mangekyo/kernel';
import { assetBlockText, assetBodyReference, assetType, parseAsset } from './asset-contract.ts';
import { compact, contentInvalid, isPlainObject, key, purposeList, safeSlice } from './parse.ts';
import { isPurposeWidenedContinuation, openTextbookReference, textbookPageFrom, textbookPageType, type TextbookBasis, type TextbookBlockBody } from './textbook-page.ts';

type ReferenceWitness = Awaited<ReturnType<typeof openTextbookReference>> & { readonly blockId: string };
export type TextbookPageView = {
  readonly kind: 'textbook'; readonly id: string; readonly rev: number; readonly learner: LearnerId;
  readonly accessEpoch: string; readonly purpose: readonly string[]; readonly title: string;
  readonly blocks: ReturnType<typeof textbookPageFrom>['blocks']; readonly references: readonly ReferenceWitness[];
};
export type TextbookSummary = {
  readonly updatedAt?: string; readonly updateSource?: 'goal' | 'mistakes' | 'material';
  readonly form?: 'full' | 'cheatsheet' | 'note'; readonly subject?: string; readonly exerciseCount?: number;
  readonly blockCount?: number; readonly interactiveCount?: number; readonly excerpt?: string;
  readonly kind: 'textbook' | 'legacyNote'; readonly id: string; readonly rev: number;
  readonly title: string; readonly purpose: readonly string[]; readonly readOnly: boolean;
};
export type TextbookWriteReceipt = CommandReceipt & {
  readonly requestId: string; readonly clientEditSeq: number; readonly id: string; readonly expectedRev: number | null; readonly rev: number;
};

function stripSymMarkup(source: string): string {
  const text = source.replace(/<\/?span\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi, '');
  if (!text.includes('\\htmlData')) return text;
  // Only discard braces belonging to a wrapper. Preserve ordinary TeX groups and escaped delimiters.
  const wrappers: boolean[] = [];
  return text.replace(/\\htmlData\s*\{[^{}]*\}\s*\{|\\[\\{}]|[{}]/g, token => {
    if (token === '}') return wrappers.pop() ? '' : token;
    if (token.startsWith('\\htmlData')) {
      wrappers.push(true);
      return '';
    }
    if (token === '{') wrappers.push(false);
    return token;
  });
}

export function shelfExcerpt(blocks: ReturnType<typeof textbookPageFrom>['blocks']): string | undefined {
  for (const { body } of blocks) {
    const raw = assetBlockText(body);
    if (!raw) continue;
    for (const line of stripSymMarkup(raw).split(/\r?\n/)) {
      const cleaned = line
        .replace(/\[(?:pin|book|anchor|margin):[^\]]+\]/gu, '')
        .replace(/^\s*>\s*\[![a-z_-]+\]\s*/i, '')
        .replace(/^\s*>\s?/, '')
        .replace(/^\s*#+\s*/, '')
        .replace(/\*\*|__|`/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned && cleaned !== '---step---') {
        return Array.from(cleaned).length > 88 ? `${safeSlice(cleaned, 87)}…` : cleaned;
      }
    }
  }
  return undefined;
}

const KNOWN_SUBJECTS = new Set(['数学', '物理', '化学', '生物', '英语', '语文', '历史', '地理', '政治', '信息', '计算机']);
export function subjectFromTitle(title: string) {
  return [...KNOWN_SUBJECTS].find(subject => title.includes(subject));
}

function inferShelfSubject(page: ReturnType<typeof textbookPageFrom>): string | undefined {
  const tagHit = page.tags?.find(t => KNOWN_SUBJECTS.has(t.trim()));
  if (tagHit) return tagHit.trim();
  const prefix = page.title.match(/^([\u4e00-\u9fa5A-Za-z]{2,6})\s*[·・:：]/u)?.[1]?.trim();
  return prefix && KNOWN_SUBJECTS.has(prefix) ? prefix : undefined;
}

export const textbookShelfPage = (page: ReturnType<typeof textbookPageFrom>): Partial<TextbookSummary> => ({
  form: page.tags?.includes('cheatsheet') ? 'cheatsheet' : page.tags?.includes('live-textbook') ? 'full' : 'note',
  blockCount: page.blocks.length,
  interactiveCount: page.blocks.filter(b => b.body.kind === 'interaction' || b.body.kind === 'mkx').length,
  ...compact({
    updatedAt: page.updatedAt || undefined, updateSource: page.updateSource,
    subject: inferShelfSubject(page), excerpt: shelfExcerpt(page.blocks),
  }),
});

export function accessPurpose(value: unknown): string {
  if (value === undefined) return 'storage';
  if (typeof value !== 'string' || !value.trim()) throw contentInvalid('读取用途无效。');
  return value;
}

export function creationPurposes(value: unknown): { readonly access: string; readonly fact: readonly string[] } {
  const fact = value === undefined || typeof value === 'string' ? [accessPurpose(value)] : purposeList(value, '教材用途');
  return { access: fact[0]!, fact };
}

export class TextbookReferenceScopeError extends Error {}

export async function checkBodyReference(read: ReadContext, learner: LearnerId, blockId: string, body: TextbookBlockBody) {
  const reference = assetBodyReference(body);
  if (!reference) return null;
  if (reference.fact.learner !== learner) throw new TextbookReferenceScopeError('不能读取其他学习者的引用。');
  return { blockId, ...(await openTextbookReference(read, reference)) };
}

export async function pageView(read: ReadContext, fact: FactSnapshot): Promise<TextbookPageView> {
  const page = textbookPageFrom(fact);
  const references: ReferenceWitness[] = [];
  for (const block of page.blocks) {
    const witness = await checkBodyReference(read, fact.ref.learner, block.id, block.body);
    if (witness) references.push(witness);
  }
  const { reflectionDecisions: _, ...visible } = page;
  return { kind: 'textbook', ...fact.ref, accessEpoch: fact.accessEpoch, purpose: fact.purpose, ...visible, references };
}

export function textbookWriteReceipt(receipt: CommandReceipt, requestId: string, edit: {
  readonly id: string; readonly clientEditSeq: number; readonly expectedRev: number | null;
}): TextbookWriteReceipt {
  const written = receipt.wrote.find(ref => ref.id === edit.id);
  if (!written) throw new Error('Textbook command receipt has no page write');
  return { ...receipt, requestId, clientEditSeq: edit.clientEditSeq, id: edit.id, expectedRev: edit.expectedRev, rev: written.rev };
}

type FactReadFn = (id: FactId, options: Parameters<ReadContext['fact']>[1]) => Promise<FactSnapshot>;

export async function resolveWidenedBasisEpochs(
  read: { fact: FactReadFn }, root: FactSnapshot, readOwnTurn?: FactReadFn,
): Promise<Map<string, string>> {
  const [epochs, visited, stack] = [new Map<string, string>(), new Set<string>(), [root]];
  const pushIfDoc = (f: FactSnapshot) => { if (f.type === textbookPageType || f.type === assetType) stack.push(f); };
  while (stack.length && visited.size < 64) {
    const fact = stack.pop()!;
    const visitKey = `${fact.ref.id}:${fact.ref.rev}`;
    if (visited.has(visitKey) || (fact.type !== textbookPageType && fact.type !== assetType)) continue;
    visited.add(visitKey);
    const parsed = fact.type === textbookPageType ? textbookPageFrom(fact) : parseAsset(fact.value);
    for (const source of parsed.basis ?? []) {
      try {
        const factRead = readOwnTurn && fact.type === textbookPageType && source.type === 'activity.studyTurn' ? { fact: readOwnTurn } : read;
        const pinned = await factRead.fact(source.id, { mode: 'pinned', rev: source.rev });
        if (pinned.type !== source.type) continue;
        if (pinned.accessEpoch !== source.epoch) {
          const widened = await isPurposeWidenedContinuation(factRead, pinned, source.epoch);
          if (widened?.type === source.type) epochs.set(`${source.id}:${source.rev}:${source.epoch}`, widened.accessEpoch);
        }
        pushIfDoc(pinned);
      } catch { /* fail closed */ }
    }
    for (const block of parsed.blocks) {
      const ref = assetBodyReference(block.body);
      if (!ref || ref.fact.learner !== root.ref.learner) continue;
      try { pushIfDoc(await read.fact(ref.fact.id, { mode: 'pinned', rev: ref.fact.rev })); } catch { /* fail closed */ }
    }
  }
  return epochs;
}

export function applyWidenedBasisEpochs<T extends { readonly basis?: readonly TextbookBasis[] }>(value: T, epochs: ReadonlyMap<string, string>): T {
  if (!value.basis?.length || !epochs.size) return value;
  const basis = value.basis.map(e => {
    const widened = epochs.get(`${e.id}:${e.rev}:${e.epoch}`);
    return widened && widened !== e.epoch ? { ...e, epoch: widened } : e;
  });
  return basis.some((entry, i) => entry !== value.basis![i]) ? { ...value, basis } : value;
}

export async function resolveWithWidenedBasis<T>(
  run: () => Promise<T | undefined>, runWithEpochs: (epochs: ReadonlyMap<string, string>) => Promise<T | undefined>,
  options: { readonly id: string | undefined; readonly rev: number | undefined; readonly read: { fact: FactReadFn }; readonly readOwnTurn?: FactReadFn },
): Promise<T | undefined> {
  const direct = await run();
  if (direct !== undefined || !options.id) return direct;
  const root = await options.read.fact(
    factId(options.id), options.rev === undefined ? { mode: 'following' } : { mode: 'pinned', rev: options.rev as Revision },
  ).catch(() => undefined);
  if (!root) return undefined;
  const epochs = await resolveWidenedBasisEpochs(options.read, root, options.readOwnTurn);
  return epochs.size ? runWithEpochs(epochs) : undefined;
}

export function parseProposalBlockSelection(blockIds: unknown): string[] {
  if (!Array.isArray(blockIds) || blockIds.length > 24) throw contentInvalid('请选择教材块。');
  const selected = blockIds.map(key).sort();
  if (new Set(selected).size !== selected.length) throw contentInvalid('请勿重复选择教材块。');
  return selected;
}

export function projectTextbookProposalView<Base extends { readonly rev: number }, Item>(
  proposal: { readonly id: string; readonly state: string }, base: Base, items: Item,
  currentRev: number, receipt: CommandReceipt | undefined, undoToken: string, rebaseable = false, reverted = false,
) {
  const written = receipt?.wrote[0];
  const blockIds = isPlainObject(receipt?.output) && Array.isArray(receipt.output.selection) ? receipt.output.selection as readonly string[] : [];
  const status = proposal.state === 'confirmed' ? (reverted ? 'reverted' : 'applied') : proposal.state === 'rejected' ? 'rejected'
    : proposal.state === 'conflict' || (currentRev !== base.rev && !rebaseable) ? 'conflict' : 'proposed';
  const result = written ? { id: written.id, rev: written.rev, ...(!reverted && { undo_token: undoToken }) } : null;
  return { proposalId: proposal.id, status, base, items, blockIds, result };
}

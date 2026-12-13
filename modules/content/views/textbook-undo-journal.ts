import { commandId, type CommandId, type CommandReceipt, type FactId, type FactRef, type LearnerId, type ReadContext, type Revision } from '@mangekyo/kernel';
import { isPlainObject, jsonDeepEqual } from './parse.ts';
import { applyTextbookEdit } from '../facts/textbook/revision.ts';
import { parseTextbookRevision, type TextbookRevision } from './textbook-edits.ts';
import { mergeTextbookBasis, parseTextbookPage, textbookBodyReference, type TextbookBasis, type TextbookPage } from './textbook-page.ts';

const unverifiedDependencies = '无法核对后续教材修订的来源依赖。';
export type UndoJournal = {
  readonly recorded: (id: CommandId) => Promise<{ type: string; state: CommandReceipt['state']; input: unknown; receipt: unknown } | undefined>;
  readonly revisionCommands?: (page: FactId, after: Revision, through: Revision) => Promise<readonly CommandId[]>;
};
type GroupUndo = {
  readonly learner: LearnerId; readonly id: FactId; readonly expectedRev: Revision; readonly appliedRev: Revision;
  readonly blockIds: readonly string[]; readonly revision?: TextbookRevision;
};
const journalKey = Symbol('textbook undo journal');
type UndoRead = ReadContext & { readonly [journalKey]?: { readonly group: GroupUndo; readonly journal: UndoJournal } };
const basisKey = ({ id, rev }: Pick<TextbookBasis, 'id' | 'rev'>) => `${id}:${rev}`;
export const nestedCommandInput = (entry: { readonly input: unknown } | undefined) =>
  isPlainObject(entry?.input) && isPlainObject(entry.input.input) ? entry.input.input : undefined;

/** The binder travels through the trusted command invocation, never through the command payload. */
export const bindGroupUndoJournal = (group: GroupUndo, journal: UndoJournal) => (read: ReadContext): UndoRead => ({
  fact: read.fact.bind(read), slot: read.slot.bind(read), range: read.range.bind(read), [journalKey]: { group, journal },
});

function verifyStorageInsertion(previous: TextbookPage, applied: TextbookPage, blockIds: readonly string[]) {
  const before = new Set(previous.blocks.map(block => block.id));
  const { blocks: previousBlocks, basis: previousBasis, ...previousMeta } = previous;
  const { blocks: appliedBlocks, basis: appliedBasis, ...appliedMeta } = applied;
  const inserted = appliedBlocks.filter(block => !before.has(block.id));
  const appliedSources = new Map((appliedBasis ?? []).map(entry => [basisKey(entry), entry]));
  if (inserted.length < 2 || inserted.length !== blockIds.length || inserted.some(block => !blockIds.includes(block.id)) ||
      !jsonDeepEqual(appliedBlocks.filter(block => before.has(block.id)), previousBlocks) || !jsonDeepEqual(appliedMeta, previousMeta) ||
      previousBasis?.some(entry => !jsonDeepEqual(appliedSources.get(basisKey(entry)), entry))) {
    throw new Error('只有完整撤回教材插入组才能移除其来源。');
  }
}

async function laterRevisionBasis(journal: UndoJournal, { learner, id: page, appliedRev }: GroupUndo, command: CommandId, offset: number) {
  const write = await journal.recorded(command);
  let input = nestedCommandInput(write);
  const receipt = write?.receipt as CommandReceipt | undefined;
  if (write?.state !== 'done' || !input || receipt?.commandId !== command ||
      !receipt.wrote.some(ref => ref.learner === learner && ref.id === page && ref.rev === appliedRev + offset + 1)) {
    throw new Error(unverifiedDependencies);
  }
  if (write.type !== 'content.reviseTextbookPage' && write.type !== 'content.reviseTextbookDraft') {
    if (['content.saveTextbookDraft', 'content.setTextbookTeaching', 'content.setTextbookResearch'].includes(write.type) &&
        input.id === page) return [];
    throw new Error(unverifiedDependencies);
  }
  if (typeof input.proposalId === 'string') {
    const source = await journal.recorded(commandId(input.proposalId));
    input = nestedCommandInput(source);
    if (!input || source?.type !== write.type || source.state !== 'proposed') throw new Error(unverifiedDependencies);
  }
  const { basis, id } = parseTextbookRevision(input);
  if (id !== page) throw new Error(unverifiedDependencies);
  return basis ?? [];
}

export async function readExclusiveGroupBasis(
  read: UndoRead, { learner, id: page, rev: expectedRev }: FactRef, previous: TextbookPage, applied: TextbookPage,
  restored: TextbookPage, appliedRev: Revision, blockIds: readonly string[],
): Promise<((entry: TextbookBasis) => boolean) | null> {
  const bound = read[journalKey];
  if (!bound || bound.group.learner !== learner || bound.group.id !== page ||
      bound.group.expectedRev !== expectedRev || bound.group.appliedRev !== appliedRev || !jsonDeepEqual(bound.group.blockIds, blockIds)) {
    throw new Error(unverifiedDependencies);
  }
  const { journal, group: { revision } } = bound;
  if (revision?.basis) {
    const expected = revision.edits.reduce(applyTextbookEdit, previous);
    const basis = mergeTextbookBasis(previous.basis, revision.basis);
    const written = parseTextbookPage({ ...expected, basis, updatedAt: applied.updatedAt, updateSource: revision.updateSource });
    if (!jsonDeepEqual(written, applied)) throw new Error(unverifiedDependencies);
  } else verifyStorageInsertion(previous, applied, blockIds);

  const prior = new Set(previous.basis?.map(basisKey));
  const candidates = new Set(applied.basis?.map(basisKey).filter(key => !prior.has(key)));
  if (!candidates.size) return null;
  for (const { body } of restored.blocks) {
    const ref = textbookBodyReference(body);
    if (ref) candidates.delete(basisKey(ref.fact));
  }
  const commands = await journal.revisionCommands?.(page, appliedRev, expectedRev);
  if (commands?.length !== expectedRev - appliedRev) throw new Error(unverifiedDependencies);
  for (const [offset, command] of commands.entries()) {
    for (const entry of await laterRevisionBasis(journal, bound.group, command, offset)) candidates.delete(basisKey(entry));
  }
  return candidates.size ? entry => candidates.has(basisKey(entry)) : null;
}

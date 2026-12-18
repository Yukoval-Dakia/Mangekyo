import {
  commandId, createCommandReadContext, factId, readProposalById, stableId, type CommandReceipt, type Db, type FactId,
  type Json, type LearnerId, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  effectiveMisconceptionPatternPurposes, isMisconceptionFactHeld, misconceptionPatternType, openPatternSource,
  parseMisconceptionPattern, type MisconceptionPattern,
} from '@mangekyo/module-learner/views/misconception-pattern';
import { classifyPatternSource } from '@mangekyo/module-learner/views/misconception-state';
import { arr, rec, str } from '@mangekyo/module-learner/views/mastery';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../core/identity.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';

export const misconceptionPatternCommands = {
  define: 'learner.defineMisconceptionPattern',
  merge: 'learner.mergeMisconceptionPattern',
  withdraw: 'learner.withdrawMisconceptionPattern',
} as const;
export type MisconceptionPatternCommand = (typeof misconceptionPatternCommands)[keyof typeof misconceptionPatternCommands];

/** L2 hypothesis or semantic merge: companion submissions wait for the learner to decide. */
export async function submitMisconceptionPatternCommand(
  db: Db, input: {
    readonly type: MisconceptionPatternCommand; readonly requestId: string; readonly payload: Json;
    readonly actor?: 'learner' | 'companion'; readonly purpose?: 'storage' | 'teaching'; readonly learner?: LearnerId;
  },
): Promise<CommandReceipt> {
  const host = studioHost(db, { ...(input.learner ? { learner: input.learner } : {}) });
  const handle = host.boundHandler([await studioModule('learner')], createStudioCommandHooks());
  return handle({
    requestId: input.requestId, type: input.type, actor: input.actor ?? 'companion',
    purpose: input.purpose ?? 'storage', input: input.payload,
  });
}

async function ensureConcept(read: ReadContext, conceptId: FactId, held: ReadonlySet<string>, purpose: string) {
  if (held.has(conceptId) || await isMisconceptionFactHeld(read, conceptId)) throw new Error('错因模式概念已暂缓。');
  const concept = await read.fact(conceptId, { mode: 'following', ...(purpose === 'teaching' ? { requirePurpose: 'teaching' } : {}) });
  const value = rec(concept.value);
  if (concept.type !== 'content.asset' || value.kind !== 'concept' ||
      value.merged_into !== undefined || value.mergedInto !== undefined) throw new Error('错因模式概念端点无效。');
}

async function ensurePatternSources(
  read: ReadContext, pattern: MisconceptionPattern, held: ReadonlySet<string>, purpose: string,
) {
  await ensureConcept(read, pattern.conceptId, held, purpose);
  for (const ref of pattern.sourceRefs) {
    if (held.has(ref.id) || await isMisconceptionFactHeld(read, factId(ref.id))) throw new Error('错因模式来源已暂缓。');
    const source = await openPatternSource(read, ref);
    if (!source || !await classifyPatternSource(read, pattern, ref, source)) throw new Error('错因模式来源资格已失效。');
  }
  const purposes = await effectiveMisconceptionPatternPurposes(read, pattern.conceptId, pattern.sourceRefs);
  if (purpose === 'teaching' && !purposes.includes('teaching')) throw new Error('错因模式来源未授权教学用途。');
}

async function validateProposalInput(
  tx: ReadTransaction, type: string, input: Json, purpose: string,
) {
  const row = rec(input);
  const held = await listMemoryHolds(tx);
  const read = createCommandReadContext(tx, purpose);
  const patternId = factId(str(row.id));
  if (held.has(patternId) || await isMisconceptionFactHeld(read, patternId)) throw new Error('错因模式已暂缓。');
  if (type === misconceptionPatternCommands.define) {
    const pattern = parseMisconceptionPattern({
      conceptId: row.conceptId, patternKey: row.patternKey, ...(row.errorStage === undefined ? {} : { errorStage: row.errorStage }),
      sourceRefs: arr(row.sourceRefs), mergedIntoId: null, withdrawn: false,
    });
    await ensurePatternSources(read, pattern, held, purpose);
    return;
  }
  const patternFact = await read.fact(patternId, { mode: 'following' });
  if (patternFact.type !== misconceptionPatternType) throw new Error('错因模式类型不符。');
  const pattern = parseMisconceptionPattern(patternFact.value);
  if (pattern.withdrawn) throw new Error('错因模式已撤回。');
  await ensurePatternSources(read, pattern, held, purpose);
  if (type === misconceptionPatternCommands.merge) {
    const targetId = factId(str(row.into));
    if (held.has(targetId) || await isMisconceptionFactHeld(read, targetId)) throw new Error('错因模式合并目标已暂缓。');
    const targetFact = await read.fact(targetId, { mode: 'following' });
    if (targetFact.type !== misconceptionPatternType) throw new Error('错因模式类型不符。');
    const target = parseMisconceptionPattern(targetFact.value);
    if (target.withdrawn || target.mergedIntoId !== null || target.conceptId !== pattern.conceptId) {
      throw new Error('错因模式合并目标无效。');
    }
    await ensurePatternSources(read, target, held, purpose);
  }
}

export async function decideMisconceptionPatternProposal(
  db: Db, proposalId: string, selection: 'accept' | 'reject', learner: LearnerId = studioLearner,
): Promise<CommandReceipt> {
  const host = studioHost(db, { learner });
  const id = commandId(proposalId);
  const proposal = await host.snapshot(tx => readProposalById(tx, id));
  if (!proposal || !Object.values(misconceptionPatternCommands).includes(proposal.type as MisconceptionPatternCommand)) {
    throw new Error('找不到错因模式提议。');
  }
  const handle = host.commandHandler([await studioModule('learner')], createStudioCommandHooks());
  return handle.decideProposal({
    learner, id: commandId(stableId('decide-misconception-pattern', proposalId, selection)),
    type: proposal.type, purpose: proposal.purpose || 'storage', proposalId: id, selection,
  }, async (tx, input) => {
    if (selection === 'reject') return null;
    await validateProposalInput(tx, proposal.type, input, proposal.purpose || 'storage');
    return input;
  });
}

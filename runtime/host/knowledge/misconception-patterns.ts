import {
  commandId, createCommandReadContext, factId, readProposalById, stableId, type CommandReceipt, type Db, type FactId,
  type Json, type LearnerId, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  effectiveMisconceptionPatternPurposes, isMisconceptionFactHeld, misconceptionPatternId, misconceptionPatternType,
  openPatternSource, parseMisconceptionPattern, type MisconceptionPattern,
} from '@mangekyo/module-learner/views/misconception-pattern';
import { classifyPatternSource } from '@mangekyo/module-learner/views/misconception-state';
import { arr, rec, str } from '@mangekyo/module-learner/views/mastery';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../core/identity.ts';
import { verifyTurnUses } from './current-learning-object.ts';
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
    purpose: input.type === misconceptionPatternCommands.withdraw ? 'storage' : input.purpose ?? 'storage',
    input: input.payload,
  });
}

async function ensureConcept(read: ReadContext, conceptId: FactId, held: ReadonlySet<string>, purpose: string) {
  if (held.has(conceptId) || await isMisconceptionFactHeld(read, conceptId)) throw new Error('错因模式概念已暂缓。');
  const concept = await read.fact(conceptId, { mode: 'following', ...(purpose === 'teaching' ? { requirePurpose: 'teaching' } : {}) });
  const value = rec(concept.value);
  if (concept.type !== 'content.asset' || value.kind !== 'concept' ||
      value.merged_into != null || value.mergedInto != null) throw new Error('错因模式概念端点无效。');
}

async function ensurePatternSources(
  tx: ReadTransaction, read: ReadContext, pattern: MisconceptionPattern, held: ReadonlySet<string>, purpose: string,
) {
  await ensureConcept(read, pattern.conceptId, held, purpose);
  for (const ref of pattern.sourceRefs) {
    if (held.has(ref.id) || await isMisconceptionFactHeld(read, factId(ref.id))) throw new Error('错因模式来源已暂缓。');
    const source = await openPatternSource(read, ref);
    if (!source || !await classifyPatternSource(read, pattern, ref, source)) throw new Error('错因模式来源资格已失效。');
    if (ref.origin === 'activity.studyTurn') {
      const allowed = await verifyTurnUses(tx, source);
      if (ref.turnUses?.some(use => !allowed.includes(use))) throw new Error('错因模式来源用途越权。');
    }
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
  if (type === misconceptionPatternCommands.define) {
    const pattern = parseMisconceptionPattern({
      conceptId: row.conceptId, patternKey: row.patternKey,
      ...(row.errorStage === undefined ? {} : { errorStage: row.errorStage }),
      sourceRefs: arr(row.sourceRefs), mergedIntoId: null, withdrawn: false,
    });
    const patternId = misconceptionPatternId(pattern.conceptId, pattern.patternKey);
    if (row.id !== undefined && factId(str(row.id)) !== patternId) {
      throw new Error('错因模式稳定身份与内容不符。');
    }
    if (held.has(patternId) || await isMisconceptionFactHeld(read, patternId)) throw new Error('错因模式已暂缓。');
    await ensurePatternSources(tx, read, pattern, held, purpose);
    return;
  }
  const patternId = factId(str(row.id));
  if (type === misconceptionPatternCommands.withdraw) {
    const patternFact = await createCommandReadContext(tx, 'storage').fact(patternId, { mode: 'following' });
    if (patternFact.type !== misconceptionPatternType) throw new Error('错因模式类型不符。');
    const pattern = parseMisconceptionPattern(patternFact.value);
    if (pattern.withdrawn) throw new Error('错因模式已撤回。');
    return;
  }
  if (held.has(patternId) || await isMisconceptionFactHeld(read, patternId)) throw new Error('错因模式已暂缓。');
  const patternFact = await read.fact(patternId, { mode: 'following' });
  if (patternFact.type !== misconceptionPatternType) throw new Error('错因模式类型不符。');
  const pattern = parseMisconceptionPattern(patternFact.value);
  if (pattern.withdrawn) throw new Error('错因模式已撤回。');
  await ensurePatternSources(tx, read, pattern, held, purpose);
  if (type === misconceptionPatternCommands.merge) {
    const targetId = factId(str(row.into));
    if (held.has(targetId) || await isMisconceptionFactHeld(read, targetId)) throw new Error('错因模式合并目标已暂缓。');
    const targetFact = await read.fact(targetId, { mode: 'following' });
    if (targetFact.type !== misconceptionPatternType) throw new Error('错因模式类型不符。');
    const target = parseMisconceptionPattern(targetFact.value);
    if (target.withdrawn || target.mergedIntoId !== null || target.conceptId !== pattern.conceptId) {
      throw new Error('错因模式合并目标无效。');
    }
    await ensurePatternSources(tx, read, target, held, purpose);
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
  const purpose = proposal.type === misconceptionPatternCommands.withdraw ? 'storage' : proposal.purpose || 'storage';
  return handle.decideProposal({
    learner, id: commandId(stableId('decide-misconception-pattern', proposalId, selection)),
    type: proposal.type, purpose, proposalId: id, selection,
  }, async (tx, input) => {
    if (selection === 'reject') return null;
    await validateProposalInput(tx, proposal.type, input, purpose);
    return input;
  });
}

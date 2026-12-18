import {
  commandId, readProposalById, stableId, type CommandReceipt, type Db, type Json, type LearnerId,
} from '@mangekyo/kernel/host-api';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../core/identity.ts';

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
  }, async (_tx, input) => selection === 'reject' ? null : input);
}

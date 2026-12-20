import {
  FactReadDeniedError, openAuthorizedRead,
  type AuthorizedReadContext, type ExternalSourceRecipient, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { listMemoryHolds } from './memory-holds.ts';

export type ModelPurpose = 'teaching' | 'background-research';

// Transaction-local only. The transport must open a new context at dispatch.
export async function openModelRead<P extends ModelPurpose>(
  tx: ReadTransaction, purpose: P, recipient: ExternalSourceRecipient,
  excluded?: ReadonlySet<string>, preloadedHeld?: ReadonlySet<string>,
) {
  const held = preloadedHeld ?? await listMemoryHolds(tx);
  const maySend = Object.assign(
    (fact: FactSnapshot) => !held.has(fact.ref.id) && !excluded?.has(fact.ref.id) && recipient(fact),
    recipient.recipientId ? { recipientId: recipient.recipientId } : {},
  );
  const read = await openAuthorizedRead(tx, { purpose, recipient: 'model', maySend });
  return { read, maySend };
}

export async function reopenModelFact(read: AuthorizedReadContext<ModelPurpose>, original: FactSnapshot) {
  if (read.recipient !== 'model') throw new FactReadDeniedError('recipient', 'Expected a model recipient');
  const current = await read.fact(original.ref.id, { mode: 'following' });
  if (current.ref.learner !== original.ref.learner || current.ref.rev !== original.ref.rev ||
      current.type !== original.type || current.accessEpoch !== original.accessEpoch) {
    throw new FactReadDeniedError('changed', 'Model input witness changed');
  }
  return current;
}

import type { ExternalSourceRecipient, LearnerHost, ReadTransaction } from '../../kernel/src/index.ts';
import { readFrozenWorkbookRecord } from '../../modules/activity/workbook-bank.ts';
import { workspaceEntry, workspaceEntryType, workspaceInput } from '../../modules/activity/workspace-values.ts';
import type { WorkspaceWitness } from '../host-core/context.ts';
import { toWitness } from '../host-core/identity.ts';
import { createExternalSourceReader } from '../host-core/external-source-host.ts';

export async function reopenWorkspaceBasis(
  host: LearnerHost,
  tx: ReadTransaction,
  witnesses: readonly WorkspaceWitness[],
  maySend: ExternalSourceRecipient,
) {
  const base = host.trackingReader(tx, 'teaching', maySend);
  const reader = createExternalSourceReader(tx, { purpose: 'teaching', recipient: maySend, base }), bankWitnesses: WorkspaceWitness[] = [];
  let derivedSource = false;
  for (const witness of witnesses) {
    const fact = await reader.reopen({ ...workspaceInput(witness), type: witness.type });
    await readFrozenWorkbookRecord(reader, fact, (source, mode) => bankWitnesses.push(toWitness(source, mode)));
    if (fact.type === workspaceEntryType && ['observation', 'annotation'].includes(workspaceEntry(fact.value).kind)) derivedSource = true;
  }
  return { bankWitnesses, derivedSource };
}

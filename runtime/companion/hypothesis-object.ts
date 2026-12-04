import { readable, type ExternalSourceCheck, type ReadTransaction } from '../../kernel/src/index.ts';
import { originalHypothesisObject } from '../../modules/companion/belief.ts';
import { claimRef } from '../../modules/companion/claim.ts';
import type { ExtractedUnderstanding } from '../../modules/companion/understanding.ts';
import { registerStudioService } from '../host-core/context.ts';
import { purposeReader, teachingRead } from '../host-core/identity.ts';
import { verifyExternalSourceFact } from '../host-core/external-source-host.ts';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { readCurrentLearningObject } from './current-learning-object.ts';

export async function openHypothesisObject(
  tx: ReadTransaction,
  data: ExtractedUnderstanding,
  maySend: WorkspaceSourceRecipient,
  checkSelf?: ExternalSourceCheck,
) {
  if (data.scope.kind !== 'object') return [];
  const reader = purposeReader(tx, maySend);
  return readable(async () => {
    let basis = data.belief?.objectBasis;
    if (!basis) {
      const original = await originalHypothesisObject(teachingRead(tx), data);
      const opened = original ? await readCurrentLearningObject(tx, original, maySend, checkSelf && true) : undefined;
      if (!opened || opened.basisDigest !== original!.basisDigest) return;
      basis = opened.basis;
    }
    for (const w of basis) {
      const fact = await reader.reopen({ ...claimRef({ id: w.id, rev: w.rev, accessEpoch: w.epoch }), mode: w.mode, type: w.type });
      await verifyExternalSourceFact(tx, fact, checkSelf ? 'storage' : 'teaching', checkSelf, false, checkSelf ? 'learner' : maySend);
    }
    return basis;
  });
}

registerStudioService('openHypothesisObject', (tx, ...args) =>
  openHypothesisObject(tx, ...(args as [ExtractedUnderstanding, WorkspaceSourceRecipient, ExternalSourceCheck?])));

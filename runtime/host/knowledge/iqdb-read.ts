import {
  FactNotFoundError, readAvailable, readCurrentSlotOutcome,
  type FactId, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { inspectTeachingBankQuestion, type QuestionRef } from '@mangekyo/module-activity/views/iqdb-selection';
import { questionContractHints, type QuestionAsset } from '@mangekyo/module-content/views/asset-contract';
import { addSetValue } from '@mangekyo/module-content/views/content-guard';
import { conceptLinksFromSnap } from '@mangekyo/module-content/views/knowledge-edge';
import { questionVerificationDeriver, questionVerificationType } from '@mangekyo/module-content/views/question-verification';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { purpose, storageRead, teachingRead } from '../core/identity.ts';

export function readCurrentQuestionVerification(tx: ReadTransaction): ReadContext['slot'] {
  return async <Value>(slot: Parameters<ReadContext['slot']>[0], { mode }: Parameters<ReadContext['slot']>[1]) => {
    if (mode !== 'following' || slot.type !== questionVerificationType || slot.learner !== tx.learner)
      throw new FactNotFoundError('核验槽不可用。');
    const outcome = await readCurrentSlotOutcome<Value>(tx, slot, questionVerificationDeriver, purpose);
    if (!outcome) throw new FactNotFoundError('需要当前有效的独立核验。');
    return outcome;
  };
}

export const inspectQuestion = (tx: ReadTransaction, id: FactId, pinned?: QuestionRef['rev'], allowUnverifiedPractice = false) =>
  readAvailable(() =>
    inspectTeachingBankQuestion(
      { ...teachingRead(tx), slot: readCurrentQuestionVerification(tx) },
      storageRead(tx),
      id,
      pinned,
      allowUnverifiedPractice ? { allowUnverifiedPractice: true } : undefined,
    ),
  );

export function questionConceptIndex(snap: FlowGraphSnapshot, held?: ReadonlySet<string>) {
  const linked = new Map<string, Set<string>>();
  for (const { questionId, questionRev, conceptId, edgeRef } of conceptLinksFromSnap(snap)) {
    if (snap.factsById.get(questionId)?.rev === questionRev && !held?.has(edgeRef.id)) addSetValue(linked, questionId, conceptId);
  }
  return (id: string, asset: QuestionAsset) => {
    const ids = new Set([...(linked.get(id) ?? []), ...questionContractHints(asset).kcIds]);
    return [...ids].filter(key => snap.factsById.has(key) && !held?.has(key));
  };
}

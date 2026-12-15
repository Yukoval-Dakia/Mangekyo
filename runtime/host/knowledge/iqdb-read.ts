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
import { loadAuthorizedRecordFlowSnapshot, type RecordFlowOptions } from '../core/record-flow.ts';
import { listMemoryHolds } from './memory-holds.ts';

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

export async function questionBankSnapshot(
  tx: ReadTransaction,
  options: Pick<RecordFlowOptions, 'workbookEvidence' | 'maySend' | 'learningAsOfMs'> & { purpose: 'storage' | 'teaching' },
  holds?: ReadonlySet<string>,
) {
  const held = holds ?? await listMemoryHolds(tx);
  const flow = await loadAuthorizedRecordFlowSnapshot(tx, { ...options, excludedIds: held, questionLinkHolds: held });
  return { ...flow, conceptsFor: questionConceptIndex(flow.snap) };
}

// 快照在建立邻接表前已按当前题版、来源及用途核验每条考查边。
function questionConceptIndex(snap: FlowGraphSnapshot) {
  const linked = new Map<string, Set<string>>();
  for (const { questionId, conceptId } of conceptLinksFromSnap(snap)) addSetValue(linked, questionId, conceptId);
  return (id: string, asset: QuestionAsset) => {
    if (!snap.factsById.has(id)) return [];
    const ids = new Set([...(linked.get(id) ?? []), ...questionContractHints(asset).kcIds]);
    return [...ids].filter(key => snap.factsById.has(key));
  };
}

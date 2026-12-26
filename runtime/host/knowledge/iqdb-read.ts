import {
  listLiveFactRows, listSlotStates, snapshotFactReaders, FactNotFoundError, readAvailable, readCurrentSlotOutcome,
  type FactId, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { inspectTeachingBankQuestion, type QuestionRef } from '@mangekyo/module-activity/views/iqdb-selection';
import { resolveBankDisplays } from '@mangekyo/module-activity/views/workbook-presentation';
import {
  presentationFact, workbookPresentationType,
} from '@mangekyo/module-activity/views/workbook-presentation-values';
import { questionAsset } from '@mangekyo/module-content/views/asset-contract';
import { questionStateId, questionVerificationKey, readQuestionState } from '@mangekyo/module-content/views/question-state';
import { memoAsync } from '@mangekyo/module-activity/views/validation';
import { addSetValue } from '@mangekyo/module-content/views/content-guard';
import { conceptLinksFromSnap } from '@mangekyo/module-content/views/knowledge-edge';
import { questionVerificationDeriver, questionVerificationType } from '@mangekyo/module-content/views/question-verification';
import { FLOW_DERIVATION_SLOT_TYPES } from '@mangekyo/module-learner/views/record-flow';
import { purpose, storageRead, teachingRead } from '../core/identity.ts';
import { loadFlowDirectorySnapshot, type RecordFlowOptions } from '../core/record-flow.ts';
import { listMemoryHolds } from './memory-holds.ts';

export async function bankExposureCounts(tx: ReadTransaction, held: ReadonlySet<string>) {
  const rows = await listLiveFactRows(tx, {
    types: [workbookPresentationType], purpose: 'teaching', jsonField: ['kind', 'bank_display'], limit: 4096,
  });
  const displays = rows.flatMap(row => {
    if (held.has(row.id)) return [];
    const event = presentationFact(row.data);
    return event.kind === 'bank_display' ? [event] : [];
  });
  const counts = new Map<string, number>();
  const snapshots = snapshotFactReaders(tx)(purpose, () => true);
  await snapshots.preloadPinned(displays.map(d => d.owner));
  const read = { ...snapshots, fact: snapshots.fact as ReadContext['fact'] };
  for (const group of Map.groupBy(displays, d => JSON.stringify([d.owner, d.epoch])).values()) {
    const first = group[0]!;
    const shown = await resolveBankDisplays(read, first.owner, group.map(d => d.itemId), first);
    for (const { id } of shown) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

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
  options: Pick<RecordFlowOptions, 'directory' | 'workbookEvidence' | 'maySend' | 'learningAsOfMs'>
    & { purpose: 'storage' | 'teaching' },
  holds?: ReadonlySet<string>,
) {
  const held = holds ?? await listMemoryHolds(tx);
  const flow = await loadFlowDirectorySnapshot(tx, {
    ...options,
    directory: options.directory ?? 'catalog',
    ...(!options.directory && { includeDerivations: FLOW_DERIVATION_SLOT_TYPES, propagateHolds: true }),
    excludedIds: held,
    questionLinkHolds: held,
  });
  const links = conceptLinksFromSnap(flow.snap);
  return { ...flow, held, links, conceptsFor: questionConceptIndex(links) };
}

// 评分合同的 kcLinks 没有版次和授权见证，不能恢复已失效的考查边。
function questionConceptIndex(links: ReturnType<typeof conceptLinksFromSnap>) {
  const linked = new Map<string, Set<string>>();
  for (const { questionId, conceptId } of links) addSetValue(linked, questionId, conceptId);
  return (id: string) => [...(linked.get(id) ?? [])];
}

// Negative slot hits are safe to share only in this snapshot. A positive hit still
// goes through readCurrentSlotOutcome, including its manifest and purpose checks.
export async function bankReaders(tx: ReadTransaction, ids: readonly FactId[], create = snapshotFactReaders(tx)) {
  const local = create('storage', () => true);
  const teach = create(purpose, () => true);
  const storage = { ...storageRead(tx), fact: local.fact as ReadContext['fact'] };
  const requested: string[] = [];
  const keys = new Set<string>();
  const verify = memoAsync(readCurrentQuestionVerification(tx)) as ReadContext['slot'];
  const teaching: ReadContext = {
    ...teachingRead(tx), fact: teach.fact as ReadContext['fact'],
    slot(ref, options) {
      if (!keys.has(ref.key)) throw new FactNotFoundError('核验槽不可用。');
      return verify(ref, options);
    },
  };
  for (let i = 0; i < ids.length; i += 128) {
    const batch = ids.slice(i, i + 128);
    const all = batch.concat(await Promise.all(batch.map(questionStateId)));
    await local.preloadFollowing(all);
    await teach.preloadFollowing(all);
    const basis = [];
    for (const id of batch) {
      const fact = await readAvailable(() => local.fact(id, { mode: 'following' }));
      if (!fact) continue;
      const asset = questionAsset(fact.value);
      basis.push(...asset.basis ?? []);
      if (asset.response_schema && asset.assessment_contract) {
        const current = await readAvailable(() => readQuestionState(teach, id));
        if (current) requested.push(questionVerificationKey({ ...fact.ref, recheck: current.state.recheck }));
      }
    }
    for (const reader of [local, teach]) {
      await reader.preloadFollowing(basis.map(ref => ref.id));
      await reader.preloadPinned(basis);
    }
  }
  if (requested.length) {
    const active = await listSlotStates(tx, {
      slotTypes: [questionVerificationType], slotKeys: requested, onlyEffective: true,
    });
    for (const row of active) keys.add(row.slotKey);
  }
  return { storage, teaching };
}

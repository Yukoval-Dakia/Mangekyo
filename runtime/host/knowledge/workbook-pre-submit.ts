import * as k from '@mangekyo/kernel/host-api';
import { busWitnessOf, collectPreSubmitRuleBasis } from '@mangekyo/module-activity/views/pre-submit-revision';
import { assemblePreSubmitRule } from '@mangekyo/module-learner/views/diagnosis-slice';
import { misconceptionWitnesses, readMisconceptions } from './misconceptions.ts';
import type { BusWitness, FactId, ReadTransaction } from '@mangekyo/kernel';
import type { PreSubmitPitfallInput, PreSubmitPitfallRead } from '@mangekyo/module-learner/views/pre-submit-pitfalls';
import type { RecurringErrorItemRef } from '@mangekyo/module-learner/views/recurring-error-cluster';
import type { WorkspaceSourceRecipient } from './source-read.ts';

export type PitfallRule = PreSubmitPitfallInput['rules'][number];
export type PreSubmitPitfallRuleCandidate = (
  | Omit<Extract<PitfallRule, { readonly kind: 'sticky' }>, 'ref' | 'basis'>
  | Omit<Exclude<PitfallRule, { readonly kind: 'sticky' }>, 'ref' | 'basis'>
) & { readonly id: FactId; readonly extraBasis?: readonly BusWitness[] };
export type WorkbookPreSubmitAuthority = {
  readonly purpose?: string; readonly recipient?: string; readonly maySend?: WorkspaceSourceRecipient;
  readonly loadRules?: (
    tx: ReadTransaction, scope: PreSubmitPitfallRead['scope'], paperId: FactId,
    maySend: WorkspaceSourceRecipient,
  ) => Promise<readonly PreSubmitPitfallRuleCandidate[]>;
  readonly loadHistory?: (
    tx: ReadTransaction, scope: PreSubmitPitfallRead['scope'], paperId: FactId,
  ) => Promise<readonly RecurringErrorItemRef[]>;
  readonly prepareHistory?: (
    tx: ReadTransaction, scope: PreSubmitPitfallRead['scope'], history: readonly RecurringErrorItemRef[], maySend: WorkspaceSourceRecipient,
  ) => Promise<PreSubmitPitfallRead['openItem']>;
  readonly openItem?: PreSubmitPitfallRead['openItem']; readonly observeDiscipline?: PreSubmitPitfallRead['observeDiscipline'];
};
export type WorkbookPreSubmitReadOptions = WorkbookPreSubmitAuthority & {
  readonly asOfAt?: string; readonly rules?: readonly PreSubmitPitfallRuleCandidate[]; readonly history?: readonly RecurringErrorItemRef[];
};

export async function buildPreSubmitPitfallRule(
  tx: k.ReadTransaction, scope: PreSubmitPitfallRead['scope'], maySend: WorkspaceSourceRecipient, candidate: PreSubmitPitfallRuleCandidate,
): Promise<PitfallRule | undefined> {
  if (candidate.kind === 'misconception' && candidate.extraBasis) {
    const use = scope.purpose;
    if (use !== 'teaching' && use !== 'background-research') return;
    const { items } = await readMisconceptions(tx, maySend, candidate.conceptIds, { purpose: use });
    const item = items.find(m => m.value.id === candidate.id && m.value.errorStage === candidate.errorStage);
    if (!item) return;
    const sources = misconceptionWitnesses(item, use);
    const root = sources[0];
    if (!root) return;
    return {
      ...assemblePreSubmitRule(candidate, busWitnessOf(root), sources.map(s => busWitnessOf(s))),
      supportingItems: item.value.sourceRefs,
    };
  }
  const collected = await collectPreSubmitRuleBasis({
    read: k.createAuthorizedFactReader(tx, scope.purpose, maySend), isDenied: k.isFactReadDenied,
    kind: candidate.kind, id: candidate.id, ...(candidate.extraBasis ? { extraBasis: candidate.extraBasis } : {}),
  });
  return collected ? assemblePreSubmitRule(candidate, collected.ref, collected.basis) : undefined;
}

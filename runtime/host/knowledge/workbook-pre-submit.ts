import * as k from '@mangekyo/kernel/host-api';
import { busWitnessOf, collectPreSubmitRuleBasis } from '@mangekyo/module-activity/views/pre-submit-revision';
import { assemblePreSubmitRule } from '@mangekyo/module-learner/views/diagnosis-slice';
import { misconceptionWitnesses, readMisconceptions } from './misconceptions.ts';
import type { BusWitness, FactId, ReadTransaction } from '@mangekyo/kernel';
import type { PreSubmitPitfallInput, PreSubmitPitfallRead } from '@mangekyo/module-learner/views/pre-submit-pitfalls';
import type { RecurringErrorItemRef } from '@mangekyo/module-learner/views/recurring-error-cluster';
import { resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';
import { memoAsync } from '@mangekyo/module-activity/views/validation';
import { isAssessmentErrorStage } from '@mangekyo/module-activity/views/assessment-values';
import type { OpenedMisconception } from '@mangekyo/module-learner/views/misconception';

export function preSubmitConceptReader(
  tx: ReadTransaction, read: ReturnType<typeof k.createAuthorizedFactReader>, purpose: string,
  maySend: WorkspaceSourceRecipient, held: ReadonlySet<string>,
) {
  return memoAsync(async (id: FactId) => {
    const fact = await k.readAvailable(() => read.fact(id, { mode: 'following' }));
    if (!fact || !['content.asset', 'activity.workspaceEntry'].includes(fact.type) ||
        !k.isRecord(fact.value) || fact.value.kind !== 'concept') return;
    const verified = await resolveSource(tx, id, { recipient: 'workspace', purpose, maySend, held }, 'following', read);
    return verified?.id === fact.ref.id && verified.rev === fact.ref.rev ? fact : undefined;
  });
}

// Legacy rules have no projected stage. Only the cited, opened answer at the exact
// revision can supply it. The history reader still checks grades and independence.
function withSupportedStage(item: OpenedMisconception): OpenedMisconception {
  const { fact, sources, value } = item;
  if (value.errorStage || value.sourceRefs.length < 2 ||
      (fact.type !== 'companion.memoryAssertion' && fact.type !== 'companion.mistakeCrystal')) return item;
  const attempts = new Map(sources.filter(s => s.type === 'activity.workbookAttempt').map(s => [s.ref.id, s]));
  const rule = k.isRecord(fact.value) ? fact.value : {};
  let stage = rule.errorStage ?? rule.error_stage;
  for (const ref of value.sourceRefs) {
    const source = attempts.get(k.factId(ref.id));
    if (!source || source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch ||
        !k.isRecord(source.value) || !Array.isArray(source.value.feedback)) return item;
    const row = source.value.feedback.find(f => k.isRecord(f) && f.questionId === ref.itemId);
    if (!k.isRecord(row) || row.result !== 'incorrect' || !isAssessmentErrorStage(row.errorStage) ||
        (stage !== undefined && stage !== row.errorStage)) return item;
    stage = row.errorStage;
  }
  return isAssessmentErrorStage(stage) ? { ...item, value: { ...value, errorStage: stage } } : item;
}

export function preSubmitCauses(
  tx: ReadTransaction, maySend: WorkspaceSourceRecipient, purpose: string, concepts: readonly string[],
) {
  return memoAsync(async (): Promise<Map<string, OpenedMisconception>> => {
    if (!concepts.length || (purpose !== 'teaching' && purpose !== 'background-research')) return new Map();
    const { items } = await readMisconceptions(tx, maySend, concepts, { purpose, scopeRootsToConcepts: true });
    return new Map(items.map(item => [item.value.id, withSupportedStage(item)]));
  });
}

export type PitfallRule = PreSubmitPitfallInput['rules'][number];
export type PreSubmitPitfallRuleCandidate = (
  | Omit<Extract<PitfallRule, { readonly kind: 'sticky' }>, 'ref' | 'basis'>
  | Omit<Exclude<PitfallRule, { readonly kind: 'sticky' }>, 'ref' | 'basis'>
) & { readonly id: FactId; readonly extraBasis?: readonly BusWitness[] };
export type WorkbookPreSubmitAuthority = {
  readonly purpose?: string; readonly recipient?: string; readonly maySend?: WorkspaceSourceRecipient;
  readonly loadRules?: (
    tx: ReadTransaction, scope: PreSubmitPitfallRead['scope'], paperId: FactId,
    maySend: WorkspaceSourceRecipient, causes?: ReturnType<typeof preSubmitCauses>,
  ) => Promise<readonly PreSubmitPitfallRuleCandidate[]>;
  readonly loadHistory?: (
    tx: ReadTransaction, scope: PreSubmitPitfallRead['scope'], paperId?: FactId,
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
  causes = preSubmitCauses(tx, maySend, scope.purpose, candidate.conceptIds),
  read = k.createAuthorizedFactReader(tx, scope.purpose, maySend),
): Promise<PitfallRule | undefined> {
  if (candidate.kind === 'misconception' && candidate.extraBasis) {
    const use = scope.purpose;
    if (use !== 'teaching' && use !== 'background-research') return;
    const item = (await causes()).get(candidate.id);
    if (!item || item.value.errorStage !== candidate.errorStage) return;
    const sources = misconceptionWitnesses(item, use);
    const root = sources[0];
    if (!root) return;
    return {
      ...assemblePreSubmitRule(candidate, busWitnessOf(root), sources.map(s => busWitnessOf(s))),
      supportingItems: item.value.sourceRefs,
    };
  }
  const collected = await collectPreSubmitRuleBasis({
    read, isDenied: k.isFactReadDenied,
    kind: candidate.kind, id: candidate.id, ...(candidate.extraBasis ? { extraBasis: candidate.extraBasis } : {}),
  });
  return collected ? assemblePreSubmitRule(candidate, collected.ref, collected.basis) : undefined;
}

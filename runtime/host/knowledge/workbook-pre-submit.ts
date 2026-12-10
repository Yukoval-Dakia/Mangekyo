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
  ) => Promise<readonly PreSubmitPitfallRuleCandidate[]>;
  readonly loadHistory?: (
    tx: ReadTransaction, scope: PreSubmitPitfallRead['scope'], paperId: FactId,
  ) => Promise<readonly RecurringErrorItemRef[]>;
  readonly openItem?: PreSubmitPitfallRead['openItem']; readonly observeDiscipline?: PreSubmitPitfallRead['observeDiscipline'];
};
export type WorkbookPreSubmitReadOptions = WorkbookPreSubmitAuthority & {
  readonly asOfAt?: string; readonly rules?: readonly PreSubmitPitfallRuleCandidate[]; readonly history?: readonly RecurringErrorItemRef[];
};

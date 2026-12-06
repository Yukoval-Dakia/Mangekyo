import {
  createAuthorizedFactReader, isFactReadDenied, readLearnerClock,
  type BusWitness, type FactId, type ReadTransaction, type Revision, type Tick,
} from '../../../kernel/src/index.ts';
import { storagePurpose } from '../../../modules/activity/library-values.ts';
import { busWitnessOf, collectPreSubmitRuleBasis, openFrozenPreSubmitPaper, type PreSubmitRevisionCheck } from '../../../modules/activity/pre-submit-revision.ts';
import { workbookPaperType } from '../../../modules/activity/views/workbook-values.ts';
import { assemblePreSubmitRule, selectAuthorizedPreSubmitItems } from '../../../modules/learner/diagnosis-slice.ts';
import { projectPreSubmitPitfalls, type PreSubmitPitfall, type PreSubmitPitfallInput, type PreSubmitPitfallRead } from '../../../modules/learner/pre-submit-pitfalls.ts';
import type { RecurringErrorItemRef } from '../../../modules/learner/recurring-error-cluster.ts';
import { purpose as teachingPurpose } from '../core/index.ts';
import { openKnowledgeEdge } from '../knowledge/knowledge-graph.ts';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { studioWorkbookEvidence } from '../research/retention-workbook.ts';
import { openFact } from './shared.ts';

type PitfallRule = PreSubmitPitfallInput['rules'][number];
export type PreSubmitPitfallRuleCandidate = (
  | Omit<Extract<PitfallRule, { readonly kind: 'sticky' }>, 'ref' | 'basis'>
  | Omit<Exclude<PitfallRule, { readonly kind: 'sticky' }>, 'ref' | 'basis'>
) & { readonly id: FactId; readonly extraBasis?: readonly BusWitness[] };
export type WorkbookPreSubmitAuthority = {
  readonly purpose?: string; readonly recipient?: string; readonly maySend?: WorkspaceSourceRecipient;
  readonly loadRules?: (tx: ReadTransaction, scope: PreSubmitPitfallRead['scope'], paperId: FactId) => Promise<readonly PreSubmitPitfallRuleCandidate[]>;
  readonly loadHistory?: (tx: ReadTransaction, scope: PreSubmitPitfallRead['scope'], paperId: FactId) => Promise<readonly RecurringErrorItemRef[]>;
  readonly openItem?: PreSubmitPitfallRead['openItem']; readonly observeDiscipline?: PreSubmitPitfallRead['observeDiscipline'];
};
export type WorkbookPreSubmitReadOptions = WorkbookPreSubmitAuthority & {
  readonly asOfAt?: string; readonly rules?: readonly PreSubmitPitfallRuleCandidate[]; readonly history?: readonly RecurringErrorItemRef[];
};

export async function buildPreSubmitPitfallRule(
  tx: ReadTransaction, scope: PreSubmitPitfallRead['scope'], maySend: WorkspaceSourceRecipient, candidate: PreSubmitPitfallRuleCandidate,
): Promise<PitfallRule | undefined> {
  const collected = await collectPreSubmitRuleBasis({
    read: createAuthorizedFactReader(tx, scope.purpose, maySend), isDenied: isFactReadDenied,
    kind: candidate.kind, id: candidate.id, ...(candidate.extraBasis ? { extraBasis: candidate.extraBasis } : {}),
  });
  return collected ? assemblePreSubmitRule(candidate, collected.ref, collected.basis) : undefined;
}

export async function readWorkbookPreSubmitPitfalls(tx: ReadTransaction, paperId: FactId, options: WorkbookPreSubmitReadOptions = {}): Promise<PreSubmitPitfall[]> {
  const use = options.purpose ?? teachingPurpose;
  const maySend: WorkspaceSourceRecipient = options.maySend ?? (() => true);
  const scope: PreSubmitPitfallRead['scope'] = { learner: tx.learner, purpose: use, recipient: options.recipient ?? 'learner' };
  const authorized = createAuthorizedFactReader(tx, use, maySend);
  const paperFact = await openFact(authorized, paperId);
  if (paperFact?.type !== workbookPaperType) return [];
  const observedThrough = await readLearnerClock(tx);
  const candidates = options.rules ?? (await options.loadRules?.(tx, scope, paperId)) ?? [];
  if (!candidates.length) return [];
  const rules = (await Promise.all(candidates.map(c => buildPreSubmitPitfallRule(tx, scope, maySend, c)))).filter((r): r is PitfallRule => r !== undefined);
  if (!rules.length) return [];
  const history = options.history ?? (await options.loadHistory?.(tx, scope, paperId)) ?? [];
  const evidence = studioWorkbookEvidence(use, maySend);
  return projectPreSubmitPitfalls({
    scope,
    reopen: (_scope, ref) => openFact(authorized, ref.id, ref.mode === 'following' ? { mode: 'following' } : { mode: 'pinned', rev: ref.rev }),
    openItem: options.openItem ?? (async () => undefined),
    ...(options.observeDiscipline ? { observeDiscipline: options.observeDiscipline } : {}),
    openPaper: (_scope, witness) => openFrozenPreSubmitPaper({
      tx, read: authorized, purpose: use, observedThrough, witness, isDenied: isFactReadDenied,
      readConceptLinks: source => evidence.readItemConceptLinks(tx, source, observedThrough, edgeId => openKnowledgeEdge(tx, edgeId, { recipient: 'workspace', purpose: use, maySend })),
    }),
  }, { asOfAt: options.asOfAt ?? new Date().toISOString(), observedThrough, paper: busWitnessOf(paperFact, 'following'), history, rules });
}

export async function verifyWorkbookPreSubmitRevision(tx: ReadTransaction, check: PreSubmitRevisionCheck, authority: WorkbookPreSubmitAuthority = {}): Promise<boolean> {
  const eligible = selectAuthorizedPreSubmitItems(await readWorkbookPreSubmitPitfalls(tx, check.paperId, { ...authority, asOfAt: check.submittedAt }), check.candidateItemIds);
  if (!eligible.length) return false;
  const cutoff = (BigInt(await readLearnerClock(tx)) + 1n).toString() as Tick;
  const evidence = studioWorkbookEvidence(storagePurpose, () => true);
  for (const itemId of eligible) {
    if ((await evidence.readPreSubmitIndependence(tx, { id: check.paperId, rev: check.paperRev }, itemId, { learner: tx.learner, id: check.attemptId, rev: 1 as Revision }, cutoff)).independent) return true;
  }
  return false;
}

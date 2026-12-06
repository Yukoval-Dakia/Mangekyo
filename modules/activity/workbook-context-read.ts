import {
  listLiveFactRows, readFactCommandBirth,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import {
  frozenWorkbookRevision, jsonContains, readActivitySubmissionBirth, type ActivityEvidenceReadScope,
} from './evidence-read.ts';
import { sameHelpRef, type HelpRef } from './help-exposure-values.ts';
import { memoAsync, openFactOrNull, optionalRecord } from './validation.ts';
import { recordWorkbookPresentationCommand, workbookPresentation, workbookPresentationType } from './workbook-presentation.ts';
import { sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType } from './views/workbook-values.ts';
import { verifyWorkspaceEntryBasis, workspaceEntry, workspaceEntryType } from './workspace-values.ts';

export { memoAsync as memoWorkbookRead } from './validation.ts';
export const localWorkbookCapsuleKinds = ['archetype', 'backtrace'] as const;
export const workbookCapsuleKinds = [...localWorkbookCapsuleKinds, 'external'] as const;
export type BoundWorkbookMount = {
  paper: HelpRef; attemptRef?: HelpRef; epoch: string; attemptEpoch?: string; issuance?: HelpRef;
};

type ReadFact = (...args: Parameters<ReadContext['fact']>) => Promise<FactSnapshot>;

export function memoWorkbookFacts(read: ReadFact): Pick<ReadContext, 'fact'> {
  const fact = memoAsync(read);
  return { fact: <Value>(...args: Parameters<ReadFact>) => fact(...args) as Promise<FactSnapshot<Value>> };
}

export function withWorkbookWorkspaceBasis(read: Pick<ReadContext, 'fact'>) {
  return memoWorkbookFacts(async (id, options) => {
    const fact = await read.fact(id, options);
    if (fact.type === workspaceEntryType) await verifyWorkspaceEntryBasis(read, id, workspaceEntry(fact.value).basis);
    return fact;
  });
}

export async function historicalWorkbookMount(
  tx: ActivityEvidenceReadScope, paperId: FactId, submission: FactSnapshot,
  read: { fact: ReadFact }, unavailable: (error: unknown) => boolean,
): Promise<BoundWorkbookMount | null> {
  const attempt = workbookAttempt(submission.value);
  const birth = await readActivitySubmissionBirth(tx, submission.ref, workbookAttemptType);
  if (!birth?.unchanged || attempt.paperId !== paperId) return null;
  const rev = attempt.paperRev ?? attempt.paper.assessmentRelease?.releaseRef.rev
    ?? (await frozenWorkbookRevision(tx, paperId, birth.tick, null))?.rev;
  if (!rev) return null;
  const fact = await openFactOrNull(read, paperId, { mode: 'pinned', rev }, unavailable);
  if (!fact || fact.type !== workbookPaperType || !sameWorkbookJson(workbookPaper(fact.value), attempt.paper)) return null;
  return {
    paper: { id: paperId, rev }, epoch: fact.accessEpoch,
    attemptRef: { id: submission.ref.id, rev: submission.ref.rev }, attemptEpoch: submission.accessEpoch,
  };
}

export async function workbookCapsuleLinkCandidates(
  tx: ActivityEvidenceReadScope, question: HelpRef, edgeType: string, purpose: string,
) {
  const visible = await listLiveFactRows(tx as unknown as ReadTransaction, { types: [edgeType], purpose });
  const direct = visible.flatMap(row => {
    const data = optionalRecord(row.data);
    const kind = data?.kind;
    if ((kind !== 'targets_concept' && kind !== 'instance_of') || !jsonContains(optionalRecord(data?.from)?.sourceUse, question)) return [];
    return [{ id: row.id, kind, toUse: optionalRecord(data?.to)?.sourceUse }];
  });
  const targetBridges = direct.filter(d => d.kind === 'targets_concept');
  const explanations: { bridge: FactId; note: FactId }[] = [];
  for (const row of visible) {
    const data = optionalRecord(row.data);
    const from = optionalRecord(data?.from);
    const to = optionalRecord(data?.to);
    if (data?.kind !== 'explains' || from?.kind !== 'note' || from.blockId == null || to?.kind !== 'concept' || to.blockId != null) continue;
    for (const d of targetBridges) {
      if (sameWorkbookJson(to.sourceUse, d.toUse)) explanations.push({ bridge: d.id, note: row.id });
    }
  }
  const explainedBridges = new Set(explanations.map(e => e.bridge));
  const ids = [
    ...direct.filter(d => d.kind === 'instance_of' || explainedBridges.has(d.id)).map(d => d.id),
    ...explanations.map(e => e.note),
  ];
  return ids.length > 128 ? [] : [...new Set(ids)];
}

export async function verifyWorkbookQuestionPermit(
  tx: ActivityEvidenceReadScope, read: ReadContext, id: FactId, mount: BoundWorkbookMount, itemId: string,
) {
  if (mount.issuance) return id === mount.issuance.id;
  const permit = await read.fact(id, { mode: 'pinned', rev: 1 as Revision });
  if (permit.type !== workbookPresentationType) return false;
  const data = workbookPresentation(permit.value);
  if (data.kind !== 'question' || data.phase !== 'permit' || !sameHelpRef(data.paper, mount.paper) ||
      !data.items.includes(itemId) || !sameWorkbookJson(data.attemptRef ?? null, mount.attemptRef ?? null)) return false;
  return Boolean(await readFactCommandBirth(tx as unknown as ReadTransaction, id, {
    rev: 1, commandTypes: [recordWorkbookPresentationCommand], author: 'learner',
  }));
}

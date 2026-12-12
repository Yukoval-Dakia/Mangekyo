import {
  listLiveFactRows, readFactCommandBirth,
  type FactId, type FactSnapshot, type LearnerId, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import { discoverPaperCapsules, verifyPaperCapsule } from '@mangekyo/module-content/views/paper-capsules';
import {
  frozenWorkbookRevision, jsonContains, readActivitySubmissionBirth, type ActivityEvidenceReadScope,
} from './evidence-read.ts';
import { helpExposureType, sameHelpRef, type HelpPresentation, type HelpRef } from './help-exposure-values.ts';
import { asReadTx, memoAsync, openFactOrNull, optionalRecord } from './validation.ts';
import { posttestIssuanceType } from './retention-posttest.ts';
import { workbookWitnessReader } from './workbook-backtrace-values.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { recordWorkbookPresentationCommand, workbookPresentation, workbookPresentationType } from './workbook-presentation-values.ts';
import { isWorkbookUnavailable } from './workbook-read-helpers.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, type WorkbookAttempt, type WorkbookPaper,
} from './workbook-values.ts';
import { workspaceEntry, workspaceEntryType, WorkspaceInputError } from './workspace-entry-values.ts';
import { verifyWorkspaceEntryBasis } from './workspace-values.ts';

export { memoAsync as memoWorkbookRead } from './validation.ts';
export const localWorkbookCapsuleKinds = ['archetype', 'backtrace'] as const;
export const workbookCapsuleKinds = [...localWorkbookCapsuleKinds, 'external'] as const;
export type BoundWorkbookMount = {
  paper: HelpRef; attemptRef?: HelpRef; epoch: string; attemptEpoch?: string; issuance?: HelpRef;
};

type ReadFact = (...args: Parameters<ReadContext['fact']>) => Promise<FactSnapshot>;

export function memoWorkbookFacts(read: ReadFact): Pick<ReadContext, 'fact'> {
  return { fact: memoAsync(read) as ReadContext['fact'] };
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
  return mountAttempt(tx, paperId, submission, workbookAttempt(submission.value), read, unavailable);
}

async function mountAttempt(
  tx: ActivityEvidenceReadScope, paperId: FactId, submission: FactSnapshot, attempt: WorkbookAttempt,
  read: { fact: ReadFact }, unavailable: (error: unknown) => boolean,
): Promise<BoundWorkbookMount | null> {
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
  const visible = await listLiveFactRows(asReadTx(tx), { types: [edgeType], purpose });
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
  return Boolean(await readFactCommandBirth(asReadTx(tx), id, {
    rev: 1, commandTypes: [recordWorkbookPresentationCommand], author: 'learner',
  }));
}

export async function resolveWorkbookMount(
  tx: ActivityEvidenceReadScope, read: ReadContext, id: FactId, paperRev: number,
  issuedMount: () => Promise<{ mount: BoundWorkbookMount; paper: WorkbookPaper }>,
  attemptRef?: HelpRef,
): Promise<{ mount: BoundWorkbookMount; paper: WorkbookPaper } | null> {
  const surface = await read.fact(id, { mode: 'following' });
  if (surface.type === posttestIssuanceType && !attemptRef) {
    const bound = await issuedMount();
    return bound.mount.paper.rev === paperRev ? bound : null;
  }
  if (surface.type !== workbookPaperType) return null;
  let mount: BoundWorkbookMount | null;
  let paper: WorkbookPaper;
  if (attemptRef) {
    const submitted = await read.fact(attemptRef.id, { mode: 'pinned', rev: attemptRef.rev });
    if (submitted.type !== workbookAttemptType) return null;
    const attempt = workbookAttempt(submitted.value);
    mount = await mountAttempt(tx, id, submitted, attempt, read, isWorkbookUnavailable);
    if (mount?.paper.rev !== paperRev) return null;
    paper = attempt.paper;
  } else {
    if (surface.ref.rev !== paperRev) return null;
    mount = { paper: { id, rev: surface.ref.rev }, epoch: surface.accessEpoch };
    paper = workbookPaper(surface.value);
  }
  await readFrozenWorkbookBank(read, paper);
  return { mount, paper };
}

export async function verifyWorkbookDisplayedOpening(
  read: Pick<ReadContext, 'fact'>, openingId: FactId, presentation: HelpPresentation,
): Promise<boolean> {
  const opened = await read.fact(openingId, { mode: 'pinned', rev: 1 as Revision });
  return opened.type === helpExposureType && sameWorkbookJson(opened.value, { ...presentation, kind: 'opened' });
}

export async function openWorkbookPaperCapsule(
  learner: LearnerId, purpose: string, read: Pick<ReadContext, 'fact'>, question: HelpRef, edges: readonly FactId[],
  kind: 'archetype' | 'external', requested: string | undefined,
  seal: (binding: unknown) => string,
  reopenLegacyQuestion: (reader: Pick<ReadContext, 'fact'>, ref: HelpRef) => Promise<(HelpRef & { accessEpoch: Tick }) | undefined>,
) {
  const isUnavailable = (error: unknown) => isWorkbookUnavailable(error) || error instanceof WorkspaceInputError;
  const access = {
    learner, purpose, recipient: learner, read: withWorkbookWorkspaceBasis(read), isUnavailable,
    reopenLegacyQuestion(this: { read: Pick<ReadContext, 'fact'> }, ref: HelpRef) { return reopenLegacyQuestion(this.read, ref); },
  };
  const [found] = await discoverPaperCapsules(access, question, edges, kind === 'external' ? 'external-block' : kind);
  if (!found) return null;
  const ref = seal(found.binding);
  if (ref !== requested) return { ref };
  const proof = workbookWitnessReader(read, { learner });
  const matched = await verifyPaperCapsule(
    { ...access, read: withWorkbookWorkspaceBasis(proof.read) }, found.binding,
    found.binding.trail.map(step => step.edge.id), question,
  );
  if (!matched) return { ref };
  const { id, rev } = found.binding.trail.at(-1)!.endpoint.sourceUse;
  return {
    ref,
    card: { kind, text: matched.kind === 'external-block' ? matched.text : matched.title, content: { id, rev }, basis: proof.witnesses() },
  };
}

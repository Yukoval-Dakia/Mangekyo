import { factId, listLiveFactRows, type FactRef, type FactSnapshot, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { openMountedWorkbookItems, readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { releaseItemOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  workbookAttemptType, type WorkbookAttempt, type WorkbookPaper, type WorkbookQuestion,
} from '@mangekyo/module-activity/views/workbook-values';
import { knowledgeEdgeType, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { competitionLoadTier } from '@mangekyo/module-learner/views/model-competition-engine';
import { storageRead } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { openKnowledgeEdge } from './source-read.ts';

export function workbookCompetitionLoad(paper: WorkbookPaper, itemId: string, conceptCount: number, timed: boolean) {
  const release = releaseItemOf(paper, itemId);
  const multiStep = release?.slots.some(slot => slot.fields.some(field => field.kind === 'trace')) ?? false;
  return competitionLoadTier({ questionCount: paper.questions.length, mixedConcepts: conceptCount > 1, timed, multiStep });
}

// A linked concept alone does not distinguish the models. Require a question that elicited the old error or an unspoiled variant.
export function competitionQuestionKey(question: WorkbookQuestion) {
  const source = question.sourceQuestionRef;
  if (source) return JSON.stringify([source.id, source.rev]);
  if (question.kind === 'bank') return undefined;
  const stem = [question.prompt, question.sharedMaterials, question.diagramOverlay, question.intakeDiagram];
  if (question.kind === 'exact' && !question.selfCheck) return JSON.stringify([...stem, question.answers]);
  if (question.kind === 'numeric') return JSON.stringify([...stem, question.answer, question.unit, question.tolerance]);
  return undefined;
}

export async function unspoiledVariantNeighbors(
  tx: ReadTransaction,
  access: { readonly purpose: string; readonly maySend?: (fact: FactSnapshot) => boolean },
): Promise<ReadonlyMap<string, readonly string[]>> {
  const rows = await listLiveFactRows(tx, {
    types: [knowledgeEdgeType], purpose: 'storage', jsonField: ['kind', 'variant_of'],
  });
  const unspoiled = new Map<string, Set<string>>();
  const spoiled = new Set<string>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`);
  const addLink = (a: string, b: string) => {
    let set = unspoiled.get(a);
    if (!set) {
      set = new Set<string>();
      unspoiled.set(a, set);
    }
    set.add(b);
  };
  for (const row of rows) {
    const raw = trySync(() => parseKnowledgeEdge(row.data));
    if (!raw || raw.kind !== 'variant_of' || raw.from.sourceUse.id === raw.to.sourceUse.id) continue;
    const rawLeft = JSON.stringify([raw.from.sourceUse.id, raw.from.sourceUse.rev]);
    const rawRight = JSON.stringify([raw.to.sourceUse.id, raw.to.sourceUse.rev]);
    if (raw.variant?.spoilsNext !== 'none' || raw.variant.relation === 'same_source') {
      spoiled.add(pairKey(rawLeft, rawRight));
      continue;
    }
    const opened = await openKnowledgeEdge(tx, row.id, {
      recipient: 'workspace',
      purpose: access.purpose,
      maySend: access.maySend ?? (() => true),
      ...(access.purpose === 'storage' ? { ownerExternalRead: true as const } : {}),
    });
    const edge = opened?.value;
    if (!edge || edge.kind !== 'variant_of' || edge.from.fact.id === edge.to.fact.id) continue;
    const left = JSON.stringify([edge.from.fact.id, edge.from.fact.rev]);
    const right = JSON.stringify([edge.to.fact.id, edge.to.fact.rev]);
    if (edge.variant?.spoilsNext !== 'none' || edge.variant.relation === 'same_source' || opened.from.content === opened.to.content) {
      spoiled.add(pairKey(left, right));
      continue;
    }
    addLink(left, right);
    addLink(right, left);
  }
  const neighbors = new Map<string, readonly string[]>();
  for (const [from, targets] of unspoiled) {
    const allowed = [...targets].filter(to => !spoiled.has(pairKey(from, to)));
    if (allowed.length) neighbors.set(from, allowed);
  }
  return neighbors;
}

export function expandChallengeSet(seeds: ReadonlySet<string>, neighbors: ReadonlyMap<string, readonly string[]>): Set<string> {
  const expanded = new Set(seeds);
  for (const key of seeds) {
    for (const next of neighbors.get(key) ?? []) expanded.add(next);
  }
  return expanded;
}

export function expandChallengeTimes(
  seeds: ReadonlyMap<string, string>, neighbors: ReadonlyMap<string, readonly string[]>,
): Map<string, string> {
  const expanded = new Map(seeds);
  for (const [key, at] of seeds) {
    for (const next of neighbors.get(key) ?? []) {
      const prev = expanded.get(next);
      if (prev === undefined || at < prev) expanded.set(next, at);
    }
  }
  return expanded;
}

export function competitionPassReader(tx: ReadTransaction) {
  const mounted = openMountedWorkbookItems(tx, storageRead(tx));
  return async (ref: FactRef, attempt: WorkbookAttempt, itemId: string, assessed = false) => {
    if (!attempt.paperRev ||
        (!assessed && !attempt.feedback.some(f => f.questionId === itemId && f.result === 'correct'))) return false;
    const birth = await readActivitySubmissionBirth(tx, ref, workbookAttemptType);
    if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return false;
    const paper = { id: factId(attempt.paperId), rev: attempt.paperRev };
    const { process } = await mounted(ref, paper, itemId, birth.tick);
    return process.helpLevel === 'independent';
  };
}

import type { FactId, JsonObject } from '@mangekyo/kernel';
import { intakeDocument } from '@mangekyo/module-capture/views/intake-document';
import { isRedPenError, projectIntakeQuestionCards } from '@mangekyo/module-capture/views/intake-question-cards';
import { intakeQuestionId } from '@mangekyo/module-content/views/intake-question-bank';
import type { AuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { questionPartMembership, type ConceptMasteryState, type NodePracticeCandidate, type SelectNodePracticeInput } from '@mangekyo/module-plan/views/node-practice';
import type { ConceptEvidenceRow } from './concept-evidence.ts';

type NodePracticeQuestionBase = {
  readonly id: FactId; readonly rev: number; readonly prompt: string; readonly isRedPenError?: boolean;
  readonly conceptIds?: readonly FactId[];
};
export type NodePracticeQuestion =
  | (NodePracticeQuestionBase & { readonly kind: 'content.asset'; readonly sharedMaterials?: readonly JsonObject[] | undefined })
  | (NodePracticeQuestionBase & { readonly kind: 'activity.workspaceEntry'; readonly answer?: string | undefined; readonly rubric?: string | undefined });

const masteryStates: Readonly<Record<string, ConceptMasteryState>> = { steady: 'solid', fading: 'fading', fragile: 'weak', unknown: 'unknown' };

export async function collectRedPenQuestionIds(intakeDocuments: readonly unknown[]): Promise<ReadonlySet<FactId>> {
  const ids = new Set<FactId>();
  await Promise.all(intakeDocuments.map(async intake => {
    try {
      const { materialId } = intakeDocument(intake);
      for (const card of projectIntakeQuestionCards(intake)) {
        if (card.isRedPenError && !card.parts?.length) ids.add(await intakeQuestionId(materialId, card.draftId));
        for (const part of card.parts ?? []) {
          if (part.redInk && isRedPenError(part.redInk)) ids.add(await intakeQuestionId(materialId, card.draftId, part.partId));
        }
      }
    } catch { /* unrelated or malformed documents cannot affect quick-paper priority */ }
  }));
  return ids;
}

export function buildNodePracticeInput(input: {
  graph: Pick<AuthorizedKnowledgeGraph, 'nodes' | 'edges' | 'questionConceptLinks'>; nodeId: FactId;
  masteryByConcept: ReadonlyMap<FactId, { status: string }>;
  attempts: readonly ConceptEvidenceRow[]; readableQuestions: readonly NodePracticeQuestion[]; count?: number;
}): SelectNodePracticeInput {
  const node = input.graph.nodes.find(n => n.id === input.nodeId)!;
  const directPrerequisiteIds = input.graph.edges.filter(e => e.kind === 'prereq_of' && e.toId === input.nodeId).map(e => e.fromId);
  const membership = questionPartMembership(input.graph.edges);
  const readableById = new Map(input.readableQuestions.map(q => [q.id, q]));
  const latestByQuestion = new Map<string, ConceptEvidenceRow>();
  for (const attempt of input.attempts) {
    if (!readableById.has(attempt.questionId)) continue;
    const held = latestByQuestion.get(attempt.questionId);
    if (!held || Date.parse(attempt.occurredAt) >= Date.parse(held.occurredAt)) latestByQuestion.set(attempt.questionId, attempt);
  }
  const candidates: NodePracticeCandidate[] = input.graph.questionConceptLinks
    .filter(link => readableById.has(link.questionId) && (link.conceptId === input.nodeId || directPrerequisiteIds.includes(link.conceptId)))
    .map(link => {
      const attempt = latestByQuestion.get(link.questionId);
      return {
        ...membership.get(link.questionId), questionRef: link.questionId, conceptId: link.conceptId, lastOutcome: attempt?.outcome ?? null,
        helpLevel: attempt ? (attempt.exposure === 'independent' ? 'independent' : attempt.exposure === 'exposed' ? 'hinted' : 'unknown') : null,
        lastAttemptedAt: attempt?.occurredAt ?? null, isRedPenError: Boolean(readableById.get(link.questionId)?.isRedPenError),
        evidenceRef: attempt?.submission.id ?? `${link.questionId}:${link.questionRev}`,
      };
    });
  return {
    node: { id: node.id, title: node.title, masteryState: masteryStates[input.masteryByConcept.get(input.nodeId)?.status ?? 'unknown'] ?? 'unknown', directPrerequisiteIds },
    candidates, ...(input.count === undefined ? {} : { limit: input.count }),
  };
}

export function mapQuickPaperDraft(selection: { title: string; questionRefs: readonly FactId[] }, questions: readonly NodePracticeQuestion[]) {
  const byId = new Map(questions.map(q => [q.id, q]));
  const selected = selection.questionRefs.map(id => byId.get(id)).filter((q): q is NodePracticeQuestion => q !== undefined);
  if (!selected.length) return null;
  return {
    title: selection.title,
    questions: selected.map(q => {
      const sourceQuestionRef = { id: q.id, rev: q.rev };
      const concepts = q.conceptIds?.length ? { conceptIds: q.conceptIds } : {};
      if (q.kind === 'content.asset') {
        return {
          kind: 'rubric', prompt: q.prompt, rubric: '请独立完成并结合题目思路核对。',
          ...(q.sharedMaterials?.length ? { sharedMaterials: q.sharedMaterials } : {}), ...concepts, sourceQuestionRef,
        };
      }
      if (q.answer !== undefined) return { kind: 'exact', prompt: q.prompt, answers: [q.answer], ...concepts, sourceQuestionRef };
      if (q.rubric?.trim()) return { kind: 'rubric', prompt: q.prompt, rubric: q.rubric, ...concepts, sourceQuestionRef };
      return { kind: 'rubric', prompt: q.prompt, rubric: '请独立完成并核对原题评分标准。', ...concepts };
    }),
  };
}

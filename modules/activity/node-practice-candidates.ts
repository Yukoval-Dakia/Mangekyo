import type { FactId, JsonObject } from '@mangekyo/kernel';
import type { ConceptEvidenceRow } from './concept-evidence.ts';
import type { AuthorizedKnowledgeGraph } from '@mangekyo/module-content/facts/knowledge-graph-overview';
import { questionPartMembership, type ConceptMasteryState, type NodePracticeCandidate, type SelectNodePracticeInput } from '@mangekyo/module-plan/facts/node-practice';
import { intakeDocument } from '@mangekyo/module-capture/facts/intake-document';
import { isRedPenError, projectIntakeQuestionCards } from '@mangekyo/module-capture/facts/intake-question-cards';
import { intakeQuestionId } from '@mangekyo/module-content/facts/intake-question-bank';

export type NodePracticeQuestion =
  | {
    readonly id: FactId; readonly rev: number; readonly kind: 'content.asset'; readonly prompt: string;
    readonly sharedMaterials?: readonly JsonObject[] | undefined; readonly isRedPenError?: boolean;
  }
  | {
    readonly id: FactId; readonly rev: number; readonly kind: 'activity.workspaceEntry';
    readonly prompt: string; readonly answer?: string | undefined; readonly rubric?: string | undefined; readonly isRedPenError?: boolean;
  };

const masteryStates: Readonly<Record<string, ConceptMasteryState>> = {
  steady: 'solid', fading: 'fading', fragile: 'weak', unknown: 'unknown',
};

export async function collectRedPenQuestionIds(intakeDocuments: readonly unknown[]): Promise<ReadonlySet<FactId>> {
  const ids = new Set<FactId>();
  await Promise.all(intakeDocuments.map(async intake => {
    try {
      const materialId = intakeDocument(intake).materialId;
      for (const card of projectIntakeQuestionCards(intake)) {
        if (card.isRedPenError && !card.parts?.length) ids.add(await intakeQuestionId(materialId, card.draftId));
        for (const part of card.parts ?? []) if (part.redInk && isRedPenError(part.redInk)) ids.add(await intakeQuestionId(materialId, card.draftId, part.partId));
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
  const node = input.graph.nodes.find(node => node.id === input.nodeId)!;
  const directPrerequisiteIds = input.graph.edges
    .filter(edge => edge.kind === 'prereq_of' && edge.toId === input.nodeId)
    .map(edge => edge.fromId);
  const membership = questionPartMembership(input.graph.edges);
  const readableIds = new Set(input.readableQuestions.map(question => question.id));
  const latestByQuestion = new Map<string, ConceptEvidenceRow>();
  for (const attempt of input.attempts) {
    if (!readableIds.has(attempt.questionId)) continue;
    const held = latestByQuestion.get(attempt.questionId);
    if (!held || Date.parse(attempt.occurredAt) >= Date.parse(held.occurredAt)) latestByQuestion.set(attempt.questionId, attempt);
  }
  const candidates: NodePracticeCandidate[] = input.graph.questionConceptLinks
    .filter(link => readableIds.has(link.questionId) && (link.conceptId === input.nodeId || directPrerequisiteIds.includes(link.conceptId)))
    .map(link => {
      const attempt = latestByQuestion.get(link.questionId);
      return {
        ...membership.get(link.questionId), questionRef: link.questionId, conceptId: link.conceptId, lastOutcome: attempt?.outcome ?? null,
        helpLevel: attempt ? (attempt.exposure === 'independent' ? 'independent' : attempt.exposure === 'exposed' ? 'hinted' : 'unknown') : null,
        lastAttemptedAt: attempt?.occurredAt ?? null,
        isRedPenError: Boolean(input.readableQuestions.find(question => question.id === link.questionId)?.isRedPenError),
        evidenceRef: attempt?.submission.id ?? `${link.questionId}:${link.questionRev}`,
      };
    });
  return {
    node: {
      id: node.id, title: node.title,
      masteryState: masteryStates[input.masteryByConcept.get(input.nodeId)?.status ?? 'unknown'] ?? 'unknown',
      directPrerequisiteIds,
    },
    candidates,
    ...(input.count === undefined ? {} : { limit: input.count }),
  };
}

export function mapQuickPaperDraft(selection: { title: string; questionRefs: readonly FactId[] }, questions: readonly NodePracticeQuestion[]) {
  const byId = new Map<FactId, NodePracticeQuestion>(
    questions.map((question): [FactId, NodePracticeQuestion] => [question.id, question]),
  );
  const selected = selection.questionRefs.map(id => byId.get(id)).filter(Boolean) as NodePracticeQuestion[];
  if (!selected.length) return null;
  return {
    title: selection.title,
    questions: selected.map(question => {
      const sourceQuestionRef = { id: question.id, rev: question.rev };
      if (question.kind === 'content.asset') {
        return {
          kind: 'rubric', prompt: question.prompt, rubric: '请独立完成并结合题目思路核对。',
          ...(question.sharedMaterials?.length ? { sharedMaterials: question.sharedMaterials } : {}),
          sourceQuestionRef,
        };
      }
      if (question.answer !== undefined) return { kind: 'exact', prompt: question.prompt, answers: [question.answer], sourceQuestionRef };
      if (question.rubric !== undefined && question.rubric.trim()) return { kind: 'rubric', prompt: question.prompt, rubric: question.rubric, sourceQuestionRef };
      return { kind: 'rubric', prompt: question.prompt, rubric: '请独立完成并核对原题评分标准。' };
    }),
  };
}

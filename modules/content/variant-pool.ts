import type { FactId } from '@mangekyo/kernel';
import { compareText } from './content-guard.ts';
import type { KnowledgeEdge } from './knowledge-edge.ts';

export type VariantPoolEdge = { readonly id: FactId; readonly edge: KnowledgeEdge };
export type VariantPoolRelation = 'single_condition' | 'representation_transfer' | 'numbers_only';
export type VariantPoolCandidate = {
  readonly questionId: FactId; readonly edgeId: FactId; readonly relation: VariantPoolRelation;
  readonly familyId: string; readonly hop: 1 | 2;
};

const relationPriority: readonly VariantPoolRelation[] = ['single_condition', 'representation_transfer', 'numbers_only'];
const eligibleRelation = (edge: KnowledgeEdge): VariantPoolRelation | undefined =>
  relationPriority.find(relation => relation === edge.variant?.relation);
const wholeVariantEdge = ({ edge }: VariantPoolEdge) =>
  edge.kind === 'variant_of' && edge.variant !== undefined && edge.from.kind === 'question' &&
  edge.to.kind === 'question' && edge.from.blockId === undefined && edge.to.blockId === undefined;
const endpointsTouching = (edge: KnowledgeEdge, questionId: FactId) =>
  edge.from.sourceUse.id === questionId ? { other: edge.to.sourceUse.id, sourceIsFrom: true }
    : edge.to.sourceUse.id === questionId ? { other: edge.from.sourceUse.id, sourceIsFrom: false } : undefined;
const priority = (l: VariantPoolCandidate, r: VariantPoolCandidate) =>
  l.hop - r.hop || relationPriority.indexOf(l.relation) - relationPriority.indexOf(r.relation) ||
  compareText(l.questionId, r.questionId) || compareText(l.edgeId, r.edgeId);

/** Pure selection over an authorized edge snapshot; the host owns exposure evidence and authorization. */
export async function findUnexposedVariantInPool(input: {
  readonly sourceQuestionId: FactId; readonly edges: readonly VariantPoolEdge[];
  readonly isExposed: (questionId: FactId) => Promise<boolean> | boolean; readonly excludeIds?: ReadonlySet<string>;
}): Promise<VariantPoolCandidate | undefined> {
  const excluded = input.excludeIds ?? new Set<string>();
  const wholeEdges = input.edges.filter(wholeVariantEdge);
  const spoiled = new Set<FactId>();
  for (const { edge } of wholeEdges) {
    const touching = endpointsTouching(edge, input.sourceQuestionId);
    if (!touching) continue;
    const { relation, spoilsNext } = edge.variant!;
    if (relation === 'same_source' || relation === 'translation' ||
        (touching.sourceIsFrom && spoilsNext === 'latter') || (!touching.sourceIsFrom && spoilsNext === 'former')) {
      spoiled.add(touching.other);
    }
  }
  const candidates = new Map<FactId, VariantPoolCandidate>();
  const familyIds = new Set<string>();
  const add = (candidate: VariantPoolCandidate) => {
    if (candidate.questionId === input.sourceQuestionId || excluded.has(candidate.questionId) || spoiled.has(candidate.questionId)) return;
    const previous = candidates.get(candidate.questionId);
    if (!previous || priority(candidate, previous) < 0) candidates.set(candidate.questionId, candidate);
  };
  for (const { id, edge } of wholeEdges) {
    const relation = eligibleRelation(edge);
    const touching = endpointsTouching(edge, input.sourceQuestionId);
    const spoilsNext = edge.variant?.spoilsNext;
    if (!relation || !touching || !(spoilsNext === 'none' || spoilsNext === (touching.sourceIsFrom ? 'former' : 'latter'))) continue;
    familyIds.add(edge.variant!.familyId);
    add({ questionId: touching.other, edgeId: id, relation, familyId: edge.variant!.familyId, hop: 1 });
  }
  for (const { id, edge } of wholeEdges) {
    const relation = eligibleRelation(edge);
    const variant = edge.variant!;
    if (!relation || !familyIds.has(variant.familyId) || variant.spoilsNext !== 'none') continue;
    if (spoiled.has(edge.from.sourceUse.id) || spoiled.has(edge.to.sourceUse.id)) continue;
    for (const questionId of [edge.from.sourceUse.id, edge.to.sourceUse.id]) {
      add({ questionId, edgeId: id, relation, familyId: variant.familyId, hop: 2 });
    }
  }
  for (const candidate of [...candidates.values()].sort(priority)) {
    if (!await input.isExposed(candidate.questionId)) return candidate;
  }
  return undefined;
}

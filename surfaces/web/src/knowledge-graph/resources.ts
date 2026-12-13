import { submissionTarget } from '../memory-overview/InlineCorrection';
import { normalizeArchetypeFolding } from '../materials-v2/archetype-adapter';
import type { RawMistakeEntry, RawQuestionCatalogResponse } from '../materials-v2/types';
import type { Material } from '../workspace';
import type { ConceptResource, KnowledgeGraphNode } from './types';

export type Shelf = { pages: readonly (ConceptResource & { conceptIds?: readonly string[] })[] };

export function linkResources(
  nodes: readonly KnowledgeGraphNode[], materials: readonly Material[] = [],
  shelf?: Shelf, catalog?: RawQuestionCatalogResponse, reviews?: readonly RawMistakeEntry[],
) {
  const originals = new Map(materials.map(item => [item.id, item]));
  const archetypes = new Map(normalizeArchetypeFolding(catalog?.archetypeFolding).clusters.flatMap(
    cluster => cluster.members.map(member => [member.id, cluster.title] as const),
  ));
  const bank = (catalog?.questions ?? []).filter(q => !q.revoked && q.authorized !== false);
  return nodes.map(node => {
    // Shelf and review permit storage-only lookups. Keep the card, search, counts and actions
    // on exactly the same teaching-authorized rows, including previously resolved mistakes.
    if (node.evolution?.mode === 'compressed') {
      const items = [...node.evolution.active, ...node.evolution.settled];
      return {
        ...node, textbooks: items.filter(item => item.kind === 'textbook'),
        questions: items.filter(item => item.kind === 'question'),
        sources: items.filter(item => item.kind === 'source'),
        mistakes: items.filter(item => item.kind === 'mistake'),
      };
    }
    const textbooks = new Map(node.textbooks.map(item => [item.id, item]));
    for (const page of shelf?.pages ?? []) {
      if (page.conceptIds?.includes(node.id)) textbooks.set(page.id, page);
    }
    const questions = new Map(node.questions.map(item => [item.id, item]));
    for (const q of bank) {
      if (!q.conceptIds?.includes(node.id) && !questions.has(q.id)) continue;
      const archetype = archetypes.get(q.id);
      questions.set(q.id, { id: q.id, title: archetype ? `${q.title} · ${archetype}` : q.title });
    }
    const mistakes = new Map(node.mistakes.map(item => [item.id, item]));
    for (const review of Array.isArray(reviews) ? reviews : []) {
      const { paperId, questionId, sourceRef } = review;
      const id = `${paperId}#${questionId}`;
      if (review.conceptIds?.includes(node.id) || questions.has(sourceRef?.id ?? questionId) || questions.has(id)) {
        mistakes.set(id, {
          id, paperId, title: review.prompt || review.title,
          targetSubmissionId: submissionTarget(review.attemptId, questionId),
        });
      }
    }
    const sources = node.sources.map(item => {
      const original = originals.get(item.id);
      return original ? { ...item, title: original.title || item.title, factType: 'capture.source' } : item;
    });
    return { ...node, textbooks: [...textbooks.values()], questions: [...questions.values()], sources, mistakes: [...mistakes.values()] };
  });
}

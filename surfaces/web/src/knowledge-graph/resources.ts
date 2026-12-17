import { submissionTarget } from '../memory-overview/InlineCorrection';
import type { RawMistakeEntry } from '../materials-v2/types';
import type { Material } from '../workspace';
import type { KnowledgeGraphNode } from './types';

export function linkResources(
  nodes: readonly KnowledgeGraphNode[], materials: readonly Material[] = [],
  reviews?: readonly RawMistakeEntry[],
) {
  const originals = new Map(materials.map(item => [item.id, item]));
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
    // Catalog, shelf and review metadata cannot establish a relationship missing from the authorized graph.
    const questions = new Set(node.questions.map(item => item.id));
    const mistakes = new Map(node.mistakes.map(item => [item.id, item]));
    for (const review of Array.isArray(reviews) ? reviews : []) {
      const { paperId, questionId, sourceRef } = review;
      const id = `${paperId}#${questionId}`;
      if (questions.has(sourceRef?.id ?? questionId) || questions.has(id)) {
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
    return { ...node, sources, mistakes: [...mistakes.values()] };
  });
}

import type { FactId, FactSnapshot } from '@mangekyo/kernel';
import { parseAsset } from '@mangekyo/module-content/facts/asset-contract';
import { parseKnowledgeEdge } from '@mangekyo/module-content/facts/knowledge-edge';
import type {
  ArchetypeClusterArchetypeInput,
  ArchetypeClusterEdgeInput,
  ArchetypeClusterQuestionInput,
  ArchetypeFoldingMastery,
} from '@mangekyo/module-content/facts/archetype-folding';

/** Fold inputs from an authorized fact snapshot map: same visibility boundary as the caller's question list. */
export function foldingInputsFromSnapshots(
  snapshots: ReadonlyMap<string, FactSnapshot>,
  masteryByQuestionId?: ReadonlyMap<string, ArchetypeFoldingMastery>,
): {
  readonly questions: readonly ArchetypeClusterQuestionInput[];
  readonly archetypes: readonly ArchetypeClusterArchetypeInput[];
  readonly edges: readonly ArchetypeClusterEdgeInput[];
} {
  const questions: ArchetypeClusterQuestionInput[] = [];
  const archetypes: ArchetypeClusterArchetypeInput[] = [];
  const edges: ArchetypeClusterEdgeInput[] = [];
  for (const snapshot of snapshots.values()) {
    if (snapshot.type === 'content.asset') {
      try {
        const asset = parseAsset(snapshot.value);
        if (asset.kind === 'question') {
          const mastery = masteryByQuestionId?.get(snapshot.ref.id);
          questions.push({
            id: snapshot.ref.id as FactId,
            title: asset.title,
            purpose: snapshot.purpose,
            ...(mastery ? { mastery } : {}),
          });
        } else if (asset.kind === 'archetype') {
          archetypes.push({ id: snapshot.ref.id as FactId, title: asset.title, purpose: snapshot.purpose });
        }
      } catch { continue; }
    } else if (snapshot.type === 'content.knowledgeEdge') {
      try {
        const edge = parseKnowledgeEdge(snapshot.value);
        // 'canonical_archetype' does not exist in today's edge vocabulary but stays wired for forward compatibility.
        const kind = edge.kind as string;
        if (!['instance_of', 'canonical_archetype', 'variant_of', 'targets_concept'].includes(kind)) continue;
        const fromId = edge.from.sourceUse.id as FactId;
        const toId = edge.to.sourceUse.id as FactId;
        if (!snapshots.has(fromId) || !snapshots.has(toId)) continue;
        const variant = edge.variant as {
          changed?: readonly string[];
          preserved?: readonly string[];
          relation?: string;
          spoilsNext?: boolean;
          familyId?: string;
        } | undefined;
        edges.push({
          id: snapshot.ref.id as FactId, kind: kind as ArchetypeClusterEdgeInput['kind'],
          fromId, toId,
          ...(variant?.changed !== undefined ? { changed: variant.changed } : {}),
          ...(variant?.preserved !== undefined ? { preserved: variant.preserved } : {}),
          ...(variant?.relation !== undefined ? { relation: variant.relation } : {}),
          ...(variant?.spoilsNext !== undefined ? { spoilsNext: variant.spoilsNext } : {}),
          ...(variant?.familyId !== undefined ? { familyId: variant.familyId } : {}),
        });
      } catch { continue; }
    }
  }
  return { questions, archetypes, edges };
}

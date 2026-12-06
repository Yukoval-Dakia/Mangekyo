import type { FactId, FactSnapshot } from '@mangekyo/kernel';
import { parseAsset, type Asset } from '@mangekyo/module-content/views/asset-contract';
import { parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import type {
  ArchetypeClusterArchetypeInput, ArchetypeClusterEdgeInput, ArchetypeClusterQuestionInput, ArchetypeFoldingMastery,
} from '@mangekyo/module-content/views/archetype-folding';
import { asRecord } from './validation.ts';

export type QuestionPastWorkMetadata = {
  readonly sourcePaperId?: FactId; readonly sourcePaperTitle?: string; readonly attemptId?: FactId;
  readonly learnerAnswer?: string; readonly conclusion?: string; readonly occurredAt?: string;
};

const INVARIANT_LINE_PREFIX = /^(?:不变条件|不变量|保留条件|保留不变|核心骨架|preserved|invariant)\s*[：:]\s*(.+)$/i;
const INVARIANT_TAG_PREFIX = /^(?:preserved|invariant|不变条件|不变量)\s*[:：]\s*(.+)$/i;
const CLUSTER_EDGE_KINDS = new Set(['instance_of', 'canonical_archetype', 'variant_of', 'targets_concept']);

const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((i): i is string => typeof i === 'string').map(i => i.trim()).filter(Boolean) : [];

function extractArchetypePreserved(rawValue: unknown, asset: Asset): readonly string[] {
  const out = new Set<string>();
  const rec = asRecord(rawValue);
  for (const key of ['preserved', 'invariants', 'preservedInvariants']) {
    for (const item of stringArray(rec[key])) out.add(item);
  }
  for (const tag of 'tags' in asset && Array.isArray(asset.tags) ? asset.tags : []) {
    const hit = INVARIANT_TAG_PREFIX.exec(tag.trim())?.[1]?.trim();
    if (hit) out.add(hit);
  }
  for (const block of asset.blocks) {
    if (block.body.kind !== 'text') continue;
    for (const line of block.body.text.split(/\r?\n/)) {
      const match = INVARIANT_LINE_PREFIX.exec(line.trim())?.[1];
      if (!match) continue;
      for (const part of match.split(/[；;、,，]/)) if (part.trim()) out.add(part.trim());
    }
  }
  return [...out];
}

/** Fold inputs from an authorized fact snapshot map: same visibility boundary as the caller's question list. */
export function foldingInputsFromSnapshots(
  snapshots: ReadonlyMap<string, FactSnapshot>,
  masteryByQuestionId?: ReadonlyMap<string, ArchetypeFoldingMastery>,
  pastWorkByQuestionId?: ReadonlyMap<string, QuestionPastWorkMetadata>,
): {
  readonly questions: readonly ArchetypeClusterQuestionInput[];
  readonly archetypes: readonly ArchetypeClusterArchetypeInput[];
  readonly edges: readonly ArchetypeClusterEdgeInput[];
} {
  const questions: ArchetypeClusterQuestionInput[] = [];
  const archetypes: ArchetypeClusterArchetypeInput[] = [];
  const edges: ArchetypeClusterEdgeInput[] = [];
  for (const snapshot of snapshots.values()) {
    try {
      if (snapshot.type === 'content.asset') {
        const asset = parseAsset(snapshot.value);
        if (asset.kind === 'question') {
          const mastery = masteryByQuestionId?.get(snapshot.ref.id);
          const past = pastWorkByQuestionId?.get(snapshot.ref.id);
          const basisPaper = (asset.basis ?? []).find(b => b.type === 'activity.intakeDocument' || b.type === 'activity.workbookPaper');
          const basisSnap = basisPaper ? snapshots.get(basisPaper.id) : undefined;
          const basisTitle = basisSnap && typeof (basisSnap.value as { title?: unknown })?.title === 'string'
            ? (basisSnap.value as { title: string }).title.trim() : undefined;
          const sourcePaperId = past?.sourcePaperId ?? (basisPaper?.id as FactId | undefined);
          const sourcePaperTitle = past?.sourcePaperTitle ?? (basisTitle || undefined);
          questions.push({
            id: snapshot.ref.id as FactId, title: asset.title, purpose: snapshot.purpose,
            ...(mastery ? { mastery } : {}),
            ...(sourcePaperId !== undefined ? { sourcePaperId } : {}),
            ...(sourcePaperTitle !== undefined ? { sourcePaperTitle } : {}),
            ...(past?.attemptId !== undefined ? { attemptId: past.attemptId } : {}),
            ...(past?.learnerAnswer !== undefined ? { learnerAnswer: past.learnerAnswer } : {}),
            ...(past?.conclusion !== undefined ? { conclusion: past.conclusion } : {}),
            ...(past?.occurredAt !== undefined ? { occurredAt: past.occurredAt } : {}),
          });
        } else if (asset.kind === 'archetype') {
          const preserved = extractArchetypePreserved(snapshot.value, asset);
          archetypes.push({
            id: snapshot.ref.id as FactId, title: asset.title, purpose: snapshot.purpose,
            ...(preserved.length ? { preserved } : {}),
          });
        }
      } else if (snapshot.type === 'content.knowledgeEdge') {
        const edge = parseKnowledgeEdge(snapshot.value);
        const kind = edge.kind as string;
        if (!CLUSTER_EDGE_KINDS.has(kind)) continue;
        const fromId = edge.from.sourceUse.id as FactId;
        const toId = edge.to.sourceUse.id as FactId;
        if (!snapshots.has(fromId) || !snapshots.has(toId)) continue;
        const v = edge.variant;
        edges.push({
          id: snapshot.ref.id as FactId, kind: kind as ArchetypeClusterEdgeInput['kind'], fromId, toId,
          ...(v?.changed !== undefined ? { changed: v.changed } : {}),
          ...(v?.preserved !== undefined ? { preserved: v.preserved } : {}),
          ...(v?.relation !== undefined ? { relation: v.relation } : {}),
          ...(v?.spoilsNext !== undefined ? { spoilsNext: v.spoilsNext } : {}),
          ...(v?.familyId !== undefined ? { familyId: v.familyId } : {}),
        });
      }
    } catch {
      continue;
    }
  }
  return { questions, archetypes, edges };
}

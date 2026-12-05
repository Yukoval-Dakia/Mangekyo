import type { FactId, FactSnapshot } from '@mangekyo/kernel';
import { parseAsset, type Asset } from '@mangekyo/module-content/facts/asset-contract';
import { parseKnowledgeEdge } from '@mangekyo/module-content/facts/knowledge-edge';
import type {
  ArchetypeClusterArchetypeInput,
  ArchetypeClusterEdgeInput,
  ArchetypeClusterQuestionInput,
  ArchetypeFoldingMastery,
} from '@mangekyo/module-content/facts/archetype-folding';

export type QuestionPastWorkMetadata = {
  readonly sourcePaperId?: FactId;
  readonly sourcePaperTitle?: string;
  readonly attemptId?: FactId;
  readonly learnerAnswer?: string;
  readonly conclusion?: string;
  readonly occurredAt?: string;
};

const INVARIANT_LINE_PREFIX = /^(?:不变条件|不变量|保留条件|保留不变|核心骨架|preserved|invariant)\s*[：:]\s*(.+)$/i;
const INVARIANT_TAG_PREFIX = /^(?:preserved|invariant|不变条件|不变量)\s*[:：]\s*(.+)$/i;

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean);
}

function extractArchetypePreserved(rawValue: unknown, asset: Asset): readonly string[] {
  const out = new Set<string>();
  if (rawValue && typeof rawValue === 'object') {
    const rec = rawValue as Record<string, unknown>;
    for (const item of stringArray(rec.preserved)) out.add(item);
    for (const item of stringArray(rec.invariants)) out.add(item);
    for (const item of stringArray(rec.preservedInvariants)) out.add(item);
  }
  const tags = 'tags' in asset && Array.isArray(asset.tags) ? asset.tags : [];
  for (const tag of tags) {
    const match = INVARIANT_TAG_PREFIX.exec(tag.trim());
    if (match?.[1]?.trim()) out.add(match[1].trim());
  }
  for (const block of asset.blocks) {
    if (block.body.kind !== 'text') continue;
    for (const line of block.body.text.split(/\r?\n/)) {
      const match = INVARIANT_LINE_PREFIX.exec(line.trim());
      if (!match?.[1]) continue;
      for (const part of match[1].split(/[；;、,，]/)) {
        const cleaned = part.trim();
        if (cleaned) out.add(cleaned);
      }
    }
  }
  return [...out];
}

function paperBasisFromAsset(asset: Asset, snapshots: ReadonlyMap<string, FactSnapshot>): {
  readonly sourcePaperId?: FactId;
  readonly sourcePaperTitle?: string;
} {
  for (const basis of asset.basis ?? []) {
    if (basis.type !== 'activity.intakeDocument' && basis.type !== 'activity.workbookPaper') continue;
    const paperSnap = snapshots.get(basis.id);
    const title = paperSnap && typeof (paperSnap.value as { title?: unknown })?.title === 'string'
      ? (paperSnap.value as { title: string }).title.trim()
      : undefined;
    return {
      sourcePaperId: basis.id as FactId,
      ...(title ? { sourcePaperTitle: title } : {}),
    };
  }
  return {};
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
    if (snapshot.type === 'content.asset') {
      try {
        const asset = parseAsset(snapshot.value);
        if (asset.kind === 'question') {
          const mastery = masteryByQuestionId?.get(snapshot.ref.id);
          const pastWork = pastWorkByQuestionId?.get(snapshot.ref.id);
          const basisPaper = paperBasisFromAsset(asset, snapshots);
          const sourcePaperId = pastWork?.sourcePaperId ?? basisPaper.sourcePaperId;
          const sourcePaperTitle = pastWork?.sourcePaperTitle ?? basisPaper.sourcePaperTitle;
          questions.push({
            id: snapshot.ref.id as FactId,
            title: asset.title,
            purpose: snapshot.purpose,
            ...(mastery ? { mastery } : {}),
            ...(sourcePaperId !== undefined ? { sourcePaperId } : {}),
            ...(sourcePaperTitle !== undefined ? { sourcePaperTitle } : {}),
            ...(pastWork?.attemptId !== undefined ? { attemptId: pastWork.attemptId } : {}),
            ...(pastWork?.learnerAnswer !== undefined ? { learnerAnswer: pastWork.learnerAnswer } : {}),
            ...(pastWork?.conclusion !== undefined ? { conclusion: pastWork.conclusion } : {}),
            ...(pastWork?.occurredAt !== undefined ? { occurredAt: pastWork.occurredAt } : {}),
          });
        } else if (asset.kind === 'archetype') {
          const preserved = extractArchetypePreserved(snapshot.value, asset);
          archetypes.push({
            id: snapshot.ref.id as FactId,
            title: asset.title,
            purpose: snapshot.purpose,
            ...(preserved.length ? { preserved } : {}),
          });
        }
      } catch {
        continue;
      }
    } else if (snapshot.type === 'content.knowledgeEdge') {
      try {
        const edge = parseKnowledgeEdge(snapshot.value);
        // 'canonical_archetype' does not exist in today's edge vocabulary but stays wired for forward compatibility.
        const kind = edge.kind as string;
        if (!['instance_of', 'canonical_archetype', 'variant_of', 'targets_concept'].includes(kind)) continue;
        const fromId = edge.from.sourceUse.id as FactId;
        const toId = edge.to.sourceUse.id as FactId;
        if (!snapshots.has(fromId) || !snapshots.has(toId)) continue;
        const variant = edge.variant;
        edges.push({
          id: snapshot.ref.id as FactId,
          kind: kind as ArchetypeClusterEdgeInput['kind'],
          fromId,
          toId,
          ...(variant?.changed !== undefined ? { changed: variant.changed } : {}),
          ...(variant?.preserved !== undefined ? { preserved: variant.preserved } : {}),
          ...(variant?.relation !== undefined ? { relation: variant.relation } : {}),
          ...(variant?.spoilsNext !== undefined ? { spoilsNext: variant.spoilsNext } : {}),
          ...(variant?.familyId !== undefined ? { familyId: variant.familyId } : {}),
        });
      } catch {
        continue;
      }
    }
  }
  return { questions, archetypes, edges };
}

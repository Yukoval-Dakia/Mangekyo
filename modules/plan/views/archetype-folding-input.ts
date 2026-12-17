import type { FactId, FactSnapshot } from '@mangekyo/kernel';
import { parseAsset, type Asset, type QuestionAsset } from '@mangekyo/module-content/views/asset-contract';
import { parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import type {
  ArchetypeClusterArchetypeInput, ArchetypeClusterEdgeInput, ArchetypeClusterQuestionInput, ArchetypeFoldingMastery,
} from '@mangekyo/module-content/views/archetype-folding';
import { asRecord, trimmedStr } from './validation.ts';

export type QuestionPastWorkMetadata = Pick<ArchetypeClusterQuestionInput,
  'sourcePaperId' | 'sourcePaperTitle' | 'attemptId' | 'learnerAnswer' | 'conclusion' | 'occurredAt'>;

const INVARIANT_LINE_PREFIX = /^(?:不变条件|不变量|保留条件|保留不变|核心骨架|preserved|invariant)\s*[：:]\s*(.+)$/i;
const INVARIANT_TAG_PREFIX = /^(?:preserved|invariant|不变条件|不变量)\s*[:：]\s*(.+)$/i;
const isClusterEdgeKind = (kind: string): kind is ArchetypeClusterEdgeInput['kind'] =>
  kind === 'instance_of' || kind === 'canonical_archetype' || kind === 'variant_of' || kind === 'targets_concept';

const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(trimmedStr).filter(Boolean) : [];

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

function questionHistory(
  asset: QuestionAsset, snapshots: ReadonlyMap<string, FactSnapshot>, past: QuestionPastWorkMetadata | undefined,
): QuestionPastWorkMetadata {
  const paper = asset.basis?.find(b => b.type === 'activity.intakeDocument' || b.type === 'activity.workbookPaper');
  const basisTitle = paper ? trimmedStr(asRecord(snapshots.get(paper.id)?.value).title) : '';
  const sourcePaperId = past?.sourcePaperId ?? paper?.id;
  const sourcePaperTitle = past?.sourcePaperTitle ?? (basisTitle || undefined);
  return {
    ...(sourcePaperId !== undefined ? { sourcePaperId } : {}),
    ...(sourcePaperTitle !== undefined ? { sourcePaperTitle } : {}),
    ...(past?.attemptId !== undefined ? { attemptId: past.attemptId } : {}),
    ...(past?.learnerAnswer !== undefined ? { learnerAnswer: past.learnerAnswer } : {}),
    ...(past?.conclusion !== undefined ? { conclusion: past.conclusion } : {}),
    ...(past?.occurredAt !== undefined ? { occurredAt: past.occurredAt } : {}),
  };
}

/** Fold inputs from an authorized fact snapshot map: same visibility boundary as the caller's question list. */
export function foldingInputsFromSnapshots(
  snapshots: ReadonlyMap<string, FactSnapshot>,
  masteryByQuestionId?: ReadonlyMap<string, ArchetypeFoldingMastery>,
  pastWorkByQuestionId?: ReadonlyMap<string, QuestionPastWorkMetadata>,
  canonicalTargets?: ReadonlyMap<string, FactId>,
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
        const identity = { id: snapshot.ref.id, title: asset.title, purpose: snapshot.purpose };
        if (asset.kind === 'question') {
          const mastery = masteryByQuestionId?.get(identity.id);
          questions.push({
            ...identity, ...(mastery ? { mastery } : {}),
            ...questionHistory(asset, snapshots, pastWorkByQuestionId?.get(identity.id)),
          });
        } else if (asset.kind === 'archetype') {
          const preserved = extractArchetypePreserved(snapshot.value, asset);
          archetypes.push(preserved.length ? { ...identity, preserved } : identity);
        }
      } else if (snapshot.type === 'content.knowledgeEdge') {
        const { kind, from, to, variant } = parseKnowledgeEdge(snapshot.value);
        if (!isClusterEdgeKind(kind)) continue;
        const fromId = from.sourceUse.id;
        const toId = canonicalTargets?.get(snapshot.ref.id) ?? to.sourceUse.id;
        if (!snapshots.has(fromId) || !snapshots.has(toId)) continue;
        edges.push({
          id: snapshot.ref.id, kind, fromId, toId,
          ...(variant ? {
            changed: variant.changed, preserved: variant.preserved,
            ...(variant.relation !== undefined ? { relation: variant.relation } : {}),
            spoilsNext: variant.spoilsNext, familyId: variant.familyId,
          } : {}),
        });
      }
    } catch {
      continue;
    }
  }
  return { questions, archetypes, edges };
}

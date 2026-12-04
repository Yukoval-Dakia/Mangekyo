import type { FactId, Outcome } from '@mangekyo/kernel';
import type { ExtractionMode, ExtractionValue } from '../extraction-pipeline.ts';
import type { Block, SourceEnvelope } from '../source.ts';

export interface ProjectedMaterial {
  readonly sourceId: FactId;
  readonly title: string;
  readonly kind: SourceEnvelope['kind'];
  readonly text: string;
  readonly extractionMode: ExtractionMode;
  readonly extractionState: 'ready' | 'pending' | 'unknown';
  readonly blockCount: number;
  readonly originalsCount: number;
  readonly url?: string;
  readonly connectorId?: string;
}

function blocksText(blocks: readonly Block[]): string {
  return blocks
    .filter(b => b.body.status === 'known' && b.body.text.trim().length > 0)
    .map(b => (b.body.status === 'known' ? b.body.text.trim() : ''))
    .join('\n\n');
}

export function projectMaterialFromSource(
  sourceId: FactId,
  source: SourceEnvelope,
  extraction?: Outcome<ExtractionValue> | null,
  defaultMode: ExtractionMode = source.kind === 'url' ? 'public_link' : source.kind === 'external' ? 'external_block' : 'local',
): ProjectedMaterial {
  const settledBlocks = extraction?.kind === 'value' && extraction.value.blocks.length > 0
    ? extraction.value.blocks
    : source.unit.blocks;
  const text = blocksText(settledBlocks);
  const extractionState: ProjectedMaterial['extractionState'] =
    extraction?.kind === 'value' ? 'ready'
    : extraction?.kind === 'unknown' ? 'unknown'
    : text.length > 0 ? 'ready' : 'pending';
  return {
    sourceId,
    title: source.unit.title,
    kind: source.kind,
    text,
    extractionMode: extraction?.kind === 'value' ? extraction.value.key.mode : defaultMode,
    extractionState,
    blockCount: settledBlocks.length,
    originalsCount: source.originals.length,
    ...(source.url ? { url: source.url } : {}),
    ...(source.connectorId ? { connectorId: source.connectorId } : {}),
  };
}

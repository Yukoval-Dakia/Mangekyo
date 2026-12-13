import type { FactId, JsonObject, Revision } from '@mangekyo/kernel';
import { compact } from './parse.ts';
import { sourceEnvelope, type Block, type SourceEnvelope } from './source.ts';

export const extractionModes = ['local', 'vision_llm', 'mineru', 'anki', 'layered', 'public_link', 'external_block'] as const;
export type ExtractionMode = (typeof extractionModes)[number];

type ExtractionKey = {
  readonly sourceId: FactId; readonly sourceRev: Revision; readonly accessEpoch: string;
  readonly mode: ExtractionMode; readonly scopeKey?: string; readonly params?: JsonObject;
};
export type ExtractionValue = { readonly key: ExtractionKey; readonly blocks: readonly Block[]; readonly metadata?: JsonObject };

function makeSourceEnvelope(
  kind: SourceEnvelope['kind'], title: string, recordedAt: string, blocks: readonly Block[], extra?: Record<string, unknown>,
): SourceEnvelope {
  return sourceEnvelope({ kind, occurredAt: null, recordedAt, retentionPolicy: 'retained', originals: [], unit: { kind: 'capture', title, blocks }, ...extra });
}

export function adaptLocalSource(input: {
  readonly kind: 'text' | 'document'; readonly title: string; readonly text: string;
  readonly originals?: SourceEnvelope['originals']; readonly recordedAt: string;
}): SourceEnvelope {
  const blocks: Block[] = input.text.trim()
    ? [{ id: 'source-body', parentId: null, body: { kind: 'capture', layer: 'source', status: 'known', text: input.text } }]
    : [];
  return makeSourceEnvelope(input.kind, input.title, input.recordedAt, blocks, { originals: input.originals ?? [] });
}

export function adaptVisualSource(input: {
  readonly kind: 'photo' | 'pdf' | 'paper-return'; readonly title: string;
  readonly originals: SourceEnvelope['originals']; readonly recordedAt: string; readonly paperReturn?: SourceEnvelope['paperReturn'];
}): SourceEnvelope {
  return makeSourceEnvelope(input.kind, input.title, input.recordedAt, [], compact({ originals: input.originals, paperReturn: input.paperReturn }));
}

export function adaptAnkiSource(input: {
  readonly title: string; readonly lang: string;
  readonly entries: readonly { readonly key: string; readonly term: string; readonly meaning: string; readonly reading?: string; readonly example?: string }[];
  readonly originals?: SourceEnvelope['originals']; readonly recordedAt: string;
}): SourceEnvelope {
  const blocks: Block[] = input.entries.map((entry, idx) => ({
    id: `card-${idx + 1}-${entry.key.slice(0, 40)}`, parentId: null,
    body: { kind: 'capture', layer: 'source', status: 'known', itemId: entry.key, text: JSON.stringify({ lang: input.lang, ...entry }) },
  }));
  return makeSourceEnvelope('anki', input.title, input.recordedAt, blocks, { originals: input.originals ?? [] });
}

export function adaptPublicLinkSource(input: {
  readonly title: string; readonly url: string; readonly blocks?: readonly Block[];
  readonly confirmed?: boolean; readonly recordedAt: string;
}): SourceEnvelope {
  return makeSourceEnvelope('url', input.title, input.recordedAt, input.blocks ?? [], compact({
    url: input.url, urlReadConfirmed: input.confirmed ? true : undefined,
  }));
}

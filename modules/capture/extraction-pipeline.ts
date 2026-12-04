import type { EffectReceipt, EffectRequest, FactId, FactSnapshot, GatherContext, GatherInput, JsonObject, Outcome, Revision } from '@mangekyo/kernel';
import { captureObject, captureRef, captureText } from './parse.ts';
import { externalEpoch } from './external-selection.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope, type Block, type SourceEnvelope } from './source.ts';

export const extractionSlot = 'capture.extraction';
export const extractionDeriver = 'capture/extraction-v1';

export const extractionModes = ['local', 'vision_llm', 'mineru', 'anki', 'layered', 'public_link', 'external_block'] as const;
export type ExtractionMode = (typeof extractionModes)[number];

export type ExtractionKey = {
  readonly sourceId: FactId;
  readonly sourceRev: Revision;
  readonly accessEpoch: string;
  readonly mode: ExtractionMode;
  readonly scopeKey?: string;
  readonly params?: JsonObject;
};

export type ExtractionPlan = {
  readonly key: ExtractionKey;
  readonly kind: SourceEnvelope['kind'];
  readonly originals: SourceEnvelope['originals'];
  readonly effect: EffectRequest;
};

export type ExtractionValue = {
  readonly key: ExtractionKey;
  readonly blocks: readonly Block[];
  readonly metadata?: JsonObject;
};

export function isExtractionMode(value: unknown): value is ExtractionMode {
  return typeof value === 'string' && (extractionModes as readonly string[]).includes(value);
}

export function extractionEffectLabel(mode: ExtractionMode): string {
  return `capture.extract:${mode}`;
}

export function parseExtractionKey(input: unknown): ExtractionKey {
  const row = captureObject(input);
  const ref = captureRef({ id: row.sourceId, rev: row.sourceRev });
  if (!isExtractionMode(row.mode)) throw new Error('抽取模式无效。');
  const accessEpoch = externalEpoch(row.accessEpoch);
  const scopeKey = row.scopeKey === undefined ? undefined : captureText(row.scopeKey, '抽取范围键', 256);
  const params = row.params === undefined ? undefined : captureObject(row.params) as JsonObject;
  return {
    sourceId: ref.id,
    sourceRev: ref.rev,
    accessEpoch,
    mode: row.mode,
    ...(scopeKey ? { scopeKey } : {}),
    ...(params ? { params } : {}),
  };
}

export function extractionWorkKey(key: ExtractionKey): string {
  const normalized = parseExtractionKey(key);
  return JSON.stringify(normalized);
}

export function parseExtractionWorkKey(raw: string): ExtractionKey {
  return parseExtractionKey(JSON.parse(raw));
}

export function extractionEffectRequest(key: ExtractionKey, source: Pick<SourceEnvelope, 'kind' | 'originals' | 'url' | 'externalId'>): EffectRequest {
  return {
    label: extractionEffectLabel(key.mode),
    stepKey: key.scopeKey ? `${key.mode}:${key.scopeKey}` : key.mode,
    input: {
      sourceId: key.sourceId,
      sourceRev: key.sourceRev,
      accessEpoch: key.accessEpoch,
      mode: key.mode,
      kind: source.kind,
      originals: source.originals,
      ...(source.url ? { url: source.url } : {}),
      ...(source.externalId ? { externalId: source.externalId } : {}),
      ...(key.params ? { params: key.params } : {}),
    },
  };
}

export async function gatherExtraction(ctx: GatherContext, rawKey: string): Promise<GatherInput<ExtractionPlan>> {
  const key = parseExtractionWorkKey(rawKey);
  const fact = await ctx.read.fact(key.sourceId, { mode: 'pinned', rev: key.sourceRev });
  if (fact.ref.learner !== ctx.learner || fact.type !== captureSourceType || fact.accessEpoch !== key.accessEpoch) {
    throw new Error('原件版本或访问代次已变更。');
  }
  const source = sourceEnvelope(fact.value);
  if (key.mode === 'external_block' && !isExternalSourceData(source)) {
    throw new Error('非外部来源不能使用外部块抽取模式。');
  }
  const effect = extractionEffectRequest(key, source);
  return {
    kind: 'input',
    data: { key, kind: source.kind, originals: source.originals, effect },
    effects: [effect],
  };
}

export function settleExtraction(plan: ExtractionPlan, receipts: readonly EffectReceipt[]): Outcome<ExtractionValue> {
  const [receipt] = receipts;
  if (!receipt || receipt.state === 'unknown') {
    return { kind: 'unknown', reason: `抽取模式 ${plan.key.mode} 的过程回执尚未确认。` };
  }
  if (receipt.request.label !== plan.effect.label || receipt.request.stepKey !== plan.effect.stepKey) {
    return { kind: 'unknown', reason: '抽取回执与请求不匹配。' };
  }
  const payload = captureObject(receipt.result);
  const rawBlocks = Array.isArray(payload.blocks) ? payload.blocks as Block[] : [];
  const metadata = payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata)
    ? payload.metadata as JsonObject
    : undefined;
  return {
    kind: 'value',
    value: {
      key: plan.key,
      blocks: rawBlocks,
      ...(metadata ? { metadata } : {}),
    },
  };
}

// --- Thin Source Adapters for all 7 ingestion chains -> canonical capture.source ---

export function adaptLocalSource(input: {
  readonly kind: 'text' | 'document';
  readonly title: string;
  readonly text: string;
  readonly originals?: SourceEnvelope['originals'];
  readonly recordedAt: string;
}): SourceEnvelope {
  const blocks: Block[] = input.text.trim()
    ? [{ id: 'source-body', parentId: null, body: { kind: 'capture', layer: 'source', status: 'known', text: input.text } }]
    : [];
  return sourceEnvelope({
    kind: input.kind,
    occurredAt: null,
    recordedAt: input.recordedAt,
    retentionPolicy: 'retained',
    originals: input.originals ?? [],
    unit: { kind: 'capture', title: input.title, blocks },
  });
}

export function adaptVisualSource(input: {
  readonly kind: 'photo' | 'pdf' | 'paper-return';
  readonly title: string;
  readonly originals: SourceEnvelope['originals'];
  readonly recordedAt: string;
  readonly paperReturn?: SourceEnvelope['paperReturn'];
}): SourceEnvelope {
  return sourceEnvelope({
    kind: input.kind,
    occurredAt: null,
    recordedAt: input.recordedAt,
    retentionPolicy: 'retained',
    originals: input.originals,
    unit: { kind: 'capture', title: input.title, blocks: [] },
    ...(input.paperReturn ? { paperReturn: input.paperReturn } : {}),
  });
}

export function adaptAnkiSource(input: {
  readonly title: string;
  readonly lang: string;
  readonly entries: readonly { readonly key: string; readonly term: string; readonly meaning: string; readonly reading?: string; readonly example?: string }[];
  readonly originals?: SourceEnvelope['originals'];
  readonly recordedAt: string;
}): SourceEnvelope {
  const blocks: Block[] = input.entries.map((entry, idx) => ({
    id: `card-${idx + 1}-${entry.key.slice(0, 40)}`,
    parentId: null,
    body: {
      kind: 'capture',
      layer: 'source',
      status: 'known',
      itemId: entry.key,
      text: JSON.stringify({ lang: input.lang, ...entry }),
    },
  }));
  return sourceEnvelope({
    kind: 'anki',
    occurredAt: null,
    recordedAt: input.recordedAt,
    retentionPolicy: 'retained',
    originals: input.originals ?? [],
    unit: { kind: 'capture', title: input.title, blocks },
  });
}

export function adaptPublicLinkSource(input: {
  readonly title: string;
  readonly url: string;
  readonly blocks?: readonly Block[];
  readonly confirmed?: boolean;
  readonly recordedAt: string;
}): SourceEnvelope {
  return sourceEnvelope({
    kind: 'url',
    url: input.url,
    occurredAt: null,
    recordedAt: input.recordedAt,
    retentionPolicy: 'retained',
    originals: [],
    unit: { kind: 'capture', title: input.title, blocks: input.blocks ?? [] },
    ...(input.confirmed ? { urlReadConfirmed: true } : {}),
  });
}

export function extractionKeyForSnapshot(fact: FactSnapshot, mode: ExtractionMode, scopeKey?: string, params?: JsonObject): ExtractionKey {
  return {
    sourceId: fact.ref.id,
    sourceRev: fact.ref.rev,
    accessEpoch: fact.accessEpoch,
    mode,
    ...(scopeKey ? { scopeKey } : {}),
    ...(params ? { params } : {}),
  };
}

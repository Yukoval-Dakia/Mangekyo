import { factId, FactNotFoundError, type FactId, type Json } from '@mangekyo/kernel';
import { externalEpoch, type ExternalFactReader } from './external-selection.ts';
import { externalHash, externalJsonDigest, externalRecord, externalTimestamp } from './external-values.ts';
import { sha256 } from './parse.ts';
import { isExternalSourceData, type SourceEnvelope } from './source.ts';

export const externalResourceObservationType = 'capture.externalObservation';
export type ExternalObservation = { lastEditedTime: string; contentDigest: string };
export type ExternalRefreshTarget = { id: string; expectedRev: number; accessEpoch: string; selectionId: string };

type ClockOnly = { selectionEpoch: string; observation: ExternalObservation };
export type ExternalRefreshInput = ExternalRefreshTarget & (ClockOnly | { envelope: SourceEnvelope });

export class UnchangedExternalSourceError extends Error {
  readonly code = 'external_source_unchanged';
  constructor() { super('外部原件内容未变化。'); }
}

function observation(input: unknown): ExternalObservation {
  const row = externalRecord(input);
  if (Object.keys(row).some(key => key !== 'lastEditedTime' && key !== 'contentDigest'))
    throw new Error('外部观测只接受时间和内容摘要。');
  return { lastEditedTime: externalTimestamp(row.lastEditedTime), contentDigest: sha256(row.contentDigest) };
}

export function observationInput(input: unknown) {
  const row = externalRecord(input);
  if (Object.keys(row).some(key => !['id', 'expectedRev', 'accessEpoch', 'selectionId', 'selectionEpoch', 'observation'].includes(key)))
    throw new Error('外部无变化观测不能携带正文。');
  return { selectionEpoch: externalEpoch(row.selectionEpoch), observation: observation(row.observation) };
}

export function externalResourceObservation(input: unknown) {
  const row = externalRecord(input);
  if (typeof row.sourceId !== 'string') throw new Error('外部页观测缺少原件标识。');
  return {
    sourceId: factId(row.sourceId),
    selectionEpoch: externalEpoch(row.selectionEpoch),
    lastEditedTime: externalTimestamp(row.lastEditedTime),
    contentDigest: sha256(row.contentDigest),
  };
}

export async function externalResourceObservationId(sourceId: FactId) {
  const hash = await externalHash(JSON.stringify([externalResourceObservationType, sourceId]));
  return factId(hash.slice(0, 26).toUpperCase());
}

async function resourceVersion(envelope: SourceEnvelope): Promise<ExternalObservation> {
  if (!isExternalSourceData(envelope) || !envelope.occurredAt) throw new Error('外部页面缺少编辑时间。');
  return { lastEditedTime: envelope.occurredAt, contentDigest: await externalJsonDigest(envelope.unit as Json) };
}

export async function prepareExternalRefreshInput(
  target: ExternalRefreshTarget, current: SourceEnvelope, received: SourceEnvelope,
): Promise<ExternalRefreshInput> {
  if (!received.sourceSelectionEpoch || received.sourceSelectionEpoch !== current.sourceSelectionEpoch ||
      received.sourceSelectionId !== current.sourceSelectionId || target.selectionId !== current.sourceSelectionId ||
      received.externalId !== current.externalId || received.sourceRoot?.id !== current.sourceRoot?.id ||
      received.sourceRoot?.kind !== current.sourceRoot?.kind) throw new Error('外部观测来源已变更。');
  const prior = await resourceVersion(current);
  const next = await resourceVersion(received);
  return prior.contentDigest === next.contentDigest
    ? { ...target, selectionEpoch: received.sourceSelectionEpoch, observation: next }
    : { ...target, envelope: received };
}

async function readMarker(read: ExternalFactReader, id: FactId) {
  try {
    const fact = await read.fact(id, { mode: 'following' });
    if (fact.type !== externalResourceObservationType) throw new Error('外部观测记录类型无效。');
    return { value: externalResourceObservation(fact.value), rev: fact.ref.rev };
  } catch (error) {
    if (error instanceof FactNotFoundError) return null;
    throw error;
  }
}

export async function compareExternalObservation(
  read: ExternalFactReader, sourceId: FactId, source: SourceEnvelope,
  incoming: ClockOnly | { envelope: SourceEnvelope },
) {
  const prior = await resourceVersion(source);
  const selectionEpoch = source.sourceSelectionEpoch;
  const id = await externalResourceObservationId(sourceId);
  const marker = await readMarker(read, id);
  if (!selectionEpoch || (marker && (marker.value.sourceId !== sourceId || marker.value.selectionEpoch !== selectionEpoch)))
    throw new Error('外部观测来源已变更。');
  const floor = marker && marker.value.lastEditedTime > prior.lastEditedTime ? marker.value : prior;
  const raw = 'envelope' in incoming;
  if (!raw && incoming.selectionEpoch !== selectionEpoch) throw new Error('外部观测代次已变更。');
  const next = raw ? await resourceVersion(incoming.envelope) : incoming.observation;
  if (next.lastEditedTime < floor.lastEditedTime ||
      (next.lastEditedTime === floor.lastEditedTime && next.contentDigest !== floor.contentDigest))
    throw new Error('外部页面观测已过时或同一版本不一致。');
  if (raw) {
    if (next.contentDigest === prior.contentDigest) {
      if (next.lastEditedTime === floor.lastEditedTime) throw new UnchangedExternalSourceError();
      throw new Error('请使用无正文的外部观测命令提交本次刷新。');
    }
    return [];
  }
  if (next.contentDigest !== prior.contentDigest) throw new Error('外部无变化观测内容与原件不符。');
  if (next.lastEditedTime === floor.lastEditedTime) return [];
  const data = { sourceId, selectionEpoch, ...next };
  return marker
    ? [{ kind: 'revise' as const, id, expectedRev: marker.rev, data }]
    : [{ kind: 'create' as const, id, factType: externalResourceObservationType, data, purpose: ['storage'] }];
}

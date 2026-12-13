import type { Json } from '@mangekyo/kernel';
import { externalJsonDigest } from './external-values.ts';
import { isExternalSourceData, type SourceEnvelope } from './source.ts';

export const externalResourceObservationType = 'capture.externalObservation';
type ExternalObservation = { lastEditedTime: string; contentDigest: string };
type ExternalRefreshTarget = { id: string; expectedRev: number; accessEpoch: string; selectionId: string };
export type ClockOnly = { selectionEpoch: string; observation: ExternalObservation };
type ExternalRefreshInput = ExternalRefreshTarget & (ClockOnly | { envelope: SourceEnvelope });

export class UnchangedExternalSourceError extends Error {
  readonly code = 'external_source_unchanged';
  constructor() { super('外部原件内容未变化。'); }
}

export async function resourceVersion(envelope: SourceEnvelope): Promise<ExternalObservation> {
  if (!isExternalSourceData(envelope) || !envelope.occurredAt) throw new Error('外部页面缺少编辑时间。');
  return { lastEditedTime: envelope.occurredAt, contentDigest: await externalJsonDigest(envelope.unit as Json) };
}

export async function prepareExternalRefreshInput(
  target: ExternalRefreshTarget, current: SourceEnvelope, received: SourceEnvelope,
): Promise<ExternalRefreshInput> {
  if (!received.sourceSelectionEpoch || received.sourceSelectionEpoch !== current.sourceSelectionEpoch ||
      received.sourceSelectionId !== current.sourceSelectionId || target.selectionId !== current.sourceSelectionId ||
      received.externalId !== current.externalId || received.sourceRoot?.id !== current.sourceRoot?.id ||
      received.sourceRoot?.kind !== current.sourceRoot?.kind) {
    throw new Error('外部观测来源已变更。');
  }
  const prior = await resourceVersion(current);
  const next = await resourceVersion(received);
  return prior.contentDigest === next.contentDigest
    ? { ...target, selectionEpoch: received.sourceSelectionEpoch, observation: next }
    : { ...target, envelope: received };
}

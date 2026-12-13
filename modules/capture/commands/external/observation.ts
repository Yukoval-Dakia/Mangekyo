import { FactNotFoundError, type FactId, type Revision } from '@mangekyo/kernel';
import { externalResourceObservation, observationFields } from '../../facts/external/observation.ts';
import { onlyKeys, sha256FactId } from '../../views/parse.ts';
import { externalEpoch, type ExternalFactReader } from '../../views/external-selection.ts';
import { externalResourceObservationType, resourceVersion, UnchangedExternalSourceError, type ClockOnly } from '../../views/external-observation.ts';
import { externalRecord } from '../../views/external-values.ts';
import type { SourceEnvelope } from '../../views/source.ts';

function observation(input: unknown) {
  const row = externalRecord(input);
  onlyKeys(row, ['lastEditedTime', 'contentDigest'], '外部观测只接受时间和内容摘要。');
  return observationFields(row);
}

export function observationInput(input: unknown) {
  const row = externalRecord(input);
  onlyKeys(row, ['id', 'expectedRev', 'accessEpoch', 'selectionId', 'selectionEpoch', 'observation'], '外部无变化观测不能携带正文。');
  return { selectionEpoch: externalEpoch(row.selectionEpoch), observation: observation(row.observation) };
}

export async function compareExternalObservation(
  read: ExternalFactReader, sourceId: FactId, source: SourceEnvelope, incoming: ClockOnly | { envelope: SourceEnvelope },
) {
  const prior = await resourceVersion(source);
  const selectionEpoch = source.sourceSelectionEpoch;
  const id = await sha256FactId([externalResourceObservationType, sourceId]);
  let marker: { value: ReturnType<typeof externalResourceObservation>; rev: Revision } | null = null;
  try {
    const fact = await read.fact(id, { mode: 'following' });
    if (fact.type !== externalResourceObservationType) throw new Error('外部观测记录类型无效。');
    marker = { value: externalResourceObservation(fact.value), rev: fact.ref.rev };
  } catch (error) {
    if (!(error instanceof FactNotFoundError)) throw error;
  }
  if (!selectionEpoch || (marker && (marker.value.sourceId !== sourceId || marker.value.selectionEpoch !== selectionEpoch))) {
    throw new Error('外部观测来源已变更。');
  }
  const floor = marker && marker.value.lastEditedTime > prior.lastEditedTime ? marker.value : prior;
  const raw = 'envelope' in incoming;
  if (!raw && incoming.selectionEpoch !== selectionEpoch) throw new Error('外部观测代次已变更。');
  const next = raw ? await resourceVersion(incoming.envelope) : incoming.observation;
  const sameTime = next.lastEditedTime === floor.lastEditedTime;
  if (next.lastEditedTime < floor.lastEditedTime || (sameTime && next.contentDigest !== floor.contentDigest)) {
    throw new Error('外部页面观测已过时或同一版本不一致。');
  }
  if (raw) {
    if (next.contentDigest === prior.contentDigest) {
      if (sameTime) throw new UnchangedExternalSourceError();
      throw new Error('请使用无正文的外部观测命令提交本次刷新。');
    }
    return [];
  }
  if (next.contentDigest !== prior.contentDigest) throw new Error('外部无变化观测内容与原件不符。');
  if (sameTime) return [];
  const data = { sourceId, selectionEpoch, ...next };
  return marker
    ? [{ kind: 'revise' as const, id, expectedRev: marker.rev, data }]
    : [{ kind: 'create' as const, id, factType: externalResourceObservationType, data, purpose: ['storage'] }];
}

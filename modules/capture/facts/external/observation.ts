import { factId } from '@mangekyo/kernel';
import { sha256 } from '../../views/parse.ts';
import { externalEpoch } from '../../views/external-selection.ts';
import { externalRecord, externalTimestamp } from '../../views/external-values.ts';

export function observationFields(row: Record<string, unknown>) {
  return { lastEditedTime: externalTimestamp(row.lastEditedTime), contentDigest: sha256(row.contentDigest) };
}

export function externalResourceObservation(input: unknown) {
  const row = externalRecord(input);
  if (typeof row.sourceId !== 'string') throw new Error('外部页观测缺少原件标识。');
  return {
    sourceId: factId(row.sourceId), selectionEpoch: externalEpoch(row.selectionEpoch),
    ...observationFields(row),
  };
}

import { assertUnique, captureRef, compact, onlyKeys } from '../../views/parse.ts';
import { externalEpoch } from '../../views/external-selection.ts';
import { externalRecord } from '../../views/external-values.ts';

export const linkStep = { stepKey: 'links', label: 'resolve-external-block-links' } as const;
export type Link = { readonly target: ReturnType<typeof targetWitness>; readonly confidence?: number };

function targetWitness(input: unknown) {
  const row = externalRecord(input);
  onlyKeys(row, ['id', 'rev', 'accessEpoch'], '外部连边的概念见证无效。');
  return { ...captureRef(row), accessEpoch: externalEpoch(row.accessEpoch) };
}

export function parseLinks(input: unknown): Link[] {
  if (!Array.isArray(input) || input.length > 32) throw new Error('外部块的概念连边结果无效。');
  const links = input.map(value => {
    const row = externalRecord(value);
    onlyKeys(row, ['target', 'confidence'], '外部连边结果只能携带概念见证。');
    const confidence = row.confidence;
    if (confidence !== undefined && (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
      throw new Error('外部块的连边置信度无效。');
    }
    return compact({ target: targetWitness(row.target), confidence });
  });
  assertUnique(links, link => link.target.id, '外部块的概念连边重复。');
  return links;
}

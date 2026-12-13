import { parseAsset, publicQuestionBlocks } from '@mangekyo/module-content/views/asset-contract';
import { tryOr } from './validation.ts';

export function publicBusQuestionBlocks(value: unknown) {
  const asset = tryOr(() => parseAsset(value));
  if (asset?.kind !== 'question') return [];
  return publicQuestionBlocks(asset);
}

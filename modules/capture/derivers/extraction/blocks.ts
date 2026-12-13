import type { EffectReceipt } from '@mangekyo/kernel';
import { captureObject } from '../../views/parse.ts';
import { requireSourceCropPage, sourceBlocks, type Block, type SourceEnvelope } from '../../views/source.ts';

export const isVisualKind = (kind: SourceEnvelope['kind']) => kind === 'photo' || kind === 'pdf' || kind === 'paper-return';
type VisualSource = Pick<SourceEnvelope, 'kind' | 'originals'>;

export function parseExtractionBlocks(source: VisualSource, input: unknown): readonly Block[] {
  const blocks = sourceBlocks(input, source.kind, source.originals);
  for (const { body } of blocks) {
    if (body.status === 'known' ? body.sticky : body.clarification !== 'pending') throw new Error('自动抽取不得声明本人更正或已澄清。');
    if ((body.layer === 'prompt' || body.layer === 'handwriting') && !body.itemId) throw new Error('题干或手写内容缺少题目锚点。');
    if (body.layer === 'handwriting' && !body.slotId) throw new Error('手写内容缺少作答位。');
  }
  return blocks;
}

export function extractedBlocks(source: VisualSource, input: unknown): readonly Block[] {
  const blocks = parseExtractionBlocks(source, input);
  for (const { body } of blocks) requireSourceCropPage(body.crop_ref, source.originals);
  return blocks;
}

export function effectResult(receipts: readonly EffectReceipt[], version: string, label: string) {
  const [receipt] = receipts;
  if (receipts.length !== 1 || receipt?.state !== 'done' || receipt.request.stepKey !== version ||
      receipt.request.label !== label || receipt.result === undefined) return null;
  const result = captureObject(receipt.result);
  if (result.version !== version) throw new Error('识别结果版本不匹配。');
  return result;
}

import type { EffectReceipt, EffectRequest, GatherContext, GatherInput, Outcome } from '@mangekyo/kernel';
import { sameJsonValue } from '@mangekyo/module-content/views/asset-contract';
import { mayExtract, type LayeredExtractionValue } from '../../views/extraction.ts';
import { captureRef, captureText } from '../../views/parse.ts';
import { captureSourceType, sourceEnvelope, type Block, type SourceEnvelope } from '../../views/source.ts';
import { effectResult, extractedBlocks, isVisualKind } from './blocks.ts';

export const visualExtractionVersion = 'capture-visual-v1';
const visualExtractionEffect = 'capture.extractLayers';

type LayeredExtractionKey = Omit<LayeredExtractionValue['basis'], 'learner'> & { readonly redInkMeaning?: string };
type LayeredPlan = {
  readonly basis: LayeredExtractionValue['basis'];
  readonly source: Pick<SourceEnvelope, 'kind' | 'originals'>;
  readonly receipts?: readonly EffectReceipt[];
} & ({ readonly effect: EffectRequest } | { readonly voiceBlocks: readonly Block[] });

export async function gatherLayeredExtraction(ctx: GatherContext, key: LayeredExtractionKey): Promise<GatherInput<LayeredPlan>> {
  const target = captureRef(key.target);
  const fact = await ctx.read.fact(target.id, { mode: 'pinned', rev: target.rev });
  if (fact.type !== captureSourceType || fact.accessEpoch !== key.accessEpoch || !mayExtract(fact)) {
    throw new Error('原件版本或识别用途已变更。');
  }
  const { kind, originals, unit } = sourceEnvelope(fact.value);
  const source = { kind, originals };
  const modelMethod = captureText(key.modelMethod, '识别方法版本', 200);
  const basis = { target, learner: ctx.learner, accessEpoch: fact.accessEpoch, modelMethod };
  if (kind === 'voice') {
    const voiceBlocks = unit.blocks.filter(({ body }) => body.layer === 'source' && body.status === 'known');
    return { kind: 'input', data: { basis, source, voiceBlocks }, effects: [] };
  }
  if (!isVisualKind(kind)) throw new Error('分层识别需要图像或 PDF。');
  const effect: EffectRequest = {
    label: visualExtractionEffect, stepKey: visualExtractionVersion,
    input: {
      version: visualExtractionVersion, modelMethod, originals,
      redInkMeaning: key.redInkMeaning === undefined ? null : captureText(key.redInkMeaning, '红笔说明', 400),
    },
  };
  // Carry the provenance descriptors, not learner text or previously read blocks, into durable work.
  return { kind: 'input', data: { basis, source, effect }, effects: [effect] };
}

export function deriveLayeredExtraction(plan: LayeredPlan): Outcome<LayeredExtractionValue> {
  if ('voiceBlocks' in plan) {
    return { kind: 'value', value: { basis: plan.basis, originals: plan.source.originals, blocks: plan.voiceBlocks } };
  }
  const receipts = plan.receipts ?? [];
  const [receipt] = receipts;
  if (receipt && !sameJsonValue(receipt.request, plan.effect)) {
    return { kind: 'unknown', reason: '识别回执与冻结请求不匹配。' };
  }
  try {
    const result = effectResult(receipts, visualExtractionVersion, visualExtractionEffect);
    if (!result) return { kind: 'unknown', reason: '分层识别未完成。' };
    const blocks = extractedBlocks(plan.source, result.blocks);
    return { kind: 'value', value: { basis: plan.basis, originals: plan.source.originals, blocks } };
  } catch {
    return { kind: 'unknown', reason: '分层识别返回的块或坐标无效。' };
  }
}

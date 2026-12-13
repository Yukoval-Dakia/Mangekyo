import { defineDeriver, type EffectReceipt, type GatherContext, type GatherInput } from '@mangekyo/kernel';
import { externalBlockDeriver, externalBlockSlot, externalBlockWorkKey, parseExternalBlockWorkKey } from '../views/external-block-work.ts';
import { isExternalBlockPurpose, type ExternalBlockWitness } from '../views/external-blocks.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '../views/source.ts';
import { linkStep, parseLinks } from './external-block/links.ts';

type Slice = {
  readonly basis: ExternalBlockWitness;
  readonly contentHash: string;
  readonly parentId: string | null;
  readonly receipts?: readonly EffectReceipt[];
};

async function gatherExternalBlock(ctx: GatherContext, rawKey: string): Promise<GatherInput<Slice>> {
  const basis = parseExternalBlockWorkKey(rawKey);
  const fact = await ctx.read.fact(basis.id, { mode: 'pinned', rev: basis.rev });
  const source = sourceEnvelope(fact.value);
  const block = source.unit.blocks.find(({ id }) => id === basis.blockId);
  if (fact.ref.learner !== ctx.learner || fact.type !== captureSourceType || !isExternalSourceData(source) ||
      fact.accessEpoch !== basis.accessEpoch || !block?.body.contentHash || !fact.purpose.some(isExternalBlockPurpose)) {
    throw new Error('外部块版本或抽取用途已变更。');
  }
  const data = { basis, contentHash: block.body.contentHash, parentId: block.parentId };
  return { kind: 'input', data, effects: [{ ...linkStep, input: basis }] };
}

function deriveExternalBlock({ basis, contentHash, parentId, receipts }: Slice) {
  const receipt = receipts?.[0];
  if (receipt && (receipts.length !== 1 || receipt.request.label !== linkStep.label || receipt.request.stepKey !== linkStep.stepKey ||
      externalBlockWorkKey(receipt.request.input) !== externalBlockWorkKey(basis))) {
    throw new Error('外部连边结果的块见证不匹配。');
  }
  if (!receipt || receipt.state === 'unknown') return { kind: 'unknown' as const, reason: '外部概念连边结果尚未确认。' };
  return { kind: 'value' as const, value: { slice: { basis, contentHash, parentId }, links: parseLinks(receipt.result) } };
}

export default defineDeriver({
  name: externalBlockDeriver,
  version: '1',
  slot: externalBlockSlot,
  gather: gatherExternalBlock,
  derive: deriveExternalBlock,
});

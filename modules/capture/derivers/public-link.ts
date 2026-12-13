import { defineDeriver, type EffectReceipt, type GatherContext, type GatherInput, type Outcome } from '@mangekyo/kernel';
import { parsePublicLinkRequest, publicLinkUrl } from '../facts/public-link/request.ts';
import {
  parsePublicLinkResult, publicLinkDeriver, publicLinkEffect, publicLinkEffectBasis, publicLinkSlot, publicLinkVersion,
  type PublicLinkReadRequest, type PublicLinkValue,
} from '../views/public-link.ts';

type Input = PublicLinkReadRequest & { readonly receipts?: readonly EffectReceipt[] };

async function gatherPublicLink(ctx: GatherContext, input: PublicLinkReadRequest): Promise<GatherInput<Input>> {
  const basis = parsePublicLinkRequest(input);
  if (ctx.learner !== basis.learner || !publicLinkUrl(await ctx.read.fact(basis.target.id, { mode: 'following' }), basis)) {
    throw new Error('链接原件版本或读取用途已变更。');
  }
  return { kind: 'input', data: basis, effects: [{ label: publicLinkEffect, stepKey: publicLinkVersion, input: basis }] };
}

function derivePublicLink(basis: Input): Outcome<PublicLinkValue> {
  const receipts = basis.receipts ?? [];
  const [receipt] = receipts;
  if (receipts.length !== 1 || receipt?.state !== 'done') return { kind: 'unknown', reason: '链接读取结果尚未确认。' };
  try {
    const expected = parsePublicLinkRequest(basis);
    if (JSON.stringify(publicLinkEffectBasis(receipt.request)) === JSON.stringify(expected)) {
      return { kind: 'value', value: { basis: expected, result: parsePublicLinkResult(receipt.result) } };
    }
  } catch { /* Invalid or mismatched receipt. */ }
  return { kind: 'unknown', reason: '链接读取回执与请求不匹配。' };
}

export default defineDeriver({
  name: publicLinkDeriver,
  version: publicLinkVersion,
  slot: publicLinkSlot,
  gather: gatherPublicLink,
  derive: derivePublicLink,
});

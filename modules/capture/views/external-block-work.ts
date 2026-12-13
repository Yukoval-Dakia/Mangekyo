import type { EffectRequest, FactId, FactRef } from '@mangekyo/kernel';
import { linkStep, parseLinks, type Link } from '../derivers/external-block/links.ts';
import {
  externalBlockWitness, isExternalBlockPurpose, openCurrentExternalBlock, planExternalBlockWork,
  type ExternalBlockPurpose, type ExternalBlockWitness,
} from './external-blocks.ts';
import type { SelectedExternalAccess } from './external-source.ts';
import type { ExternalFactReader } from './external-selection.ts';
import { captureSourceType } from './source.ts';

export const externalBlockSlot = 'capture.externalBlock';
export const externalBlockDeriver = 'capture/external-block';
export const externalBlockWorkKey = (ref: unknown) => JSON.stringify(externalBlockWitness(ref));
export const parseExternalBlockWorkKey = (key: string) => externalBlockWitness(JSON.parse(key));

export async function* changedExternalBlockWork(
  read: ExternalFactReader, purpose: ExternalBlockPurpose, changes: readonly { ref: FactRef; factType: string; kind: string }[],
) {
  for (const { ref, factType, kind } of changes) {
    if (factType !== captureSourceType || (kind !== 'create' && kind !== 'revise')) continue;
    const current = await read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
    const previous = kind === 'create' ? null : await read.fact(ref.id, { mode: 'pinned', rev: (ref.rev - 1) as typeof ref.rev });
    yield* planExternalBlockWork(previous, current, purpose).rebuild;
  }
}

export function planExternalBlockRecovery(access: SelectedExternalAccess, confirmed: ReadonlySet<FactId>, withdrawn: (error: unknown) => boolean) {
  return async (slotKey: string) => {
    const basis = parseExternalBlockWorkKey(slotKey);
    try {
      await openCurrentExternalBlock(access, basis);
      return confirmed.has(basis.id) ? 'retry' as const : undefined;
    } catch (error) {
      if (withdrawn(error)) return 'cancel' as const;
      throw error;
    }
  };
}

export async function consumeExternalBlockLink(
  request: Pick<EffectRequest, 'label' | 'stepKey' | 'input'>, access: SelectedExternalAccess,
  resolveConcepts?: (input: { readonly basis: ExternalBlockWitness; readonly text: string }) => Promise<readonly Link[]>,
) {
  if (request.label !== linkStep.label || request.stepKey !== linkStep.stepKey || !isExternalBlockPurpose(access.purpose)) {
    throw new Error('外部连边用途或效果无效。');
  }
  const basis = externalBlockWitness(request.input);
  const block = await openCurrentExternalBlock(access, basis);
  if (!resolveConcepts) throw new Error('尚无获准的外部概念解析器及连边核验回执。');
  return block.text.trim() ? parseLinks(await resolveConcepts({ basis, text: block.text })) : [];
}

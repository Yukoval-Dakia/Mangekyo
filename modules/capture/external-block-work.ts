import type { EffectReceipt, EffectRequest, FactId, FactRef, GatherContext, GatherInput } from '@mangekyo/kernel';
import {
  externalBlockWitness, isExternalBlockPurpose, openCurrentExternalBlock, planExternalBlockWork,
  type ExternalBlockPurpose, type ExternalBlockWitness,
} from './external-blocks.ts';
import type { SelectedExternalAccess } from './external-source.ts';
import { captureRef } from './parse.ts';
import { externalEpoch, type ExternalFactReader } from './external-selection.ts';
import { externalRecord } from './external-values.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from './source.ts';

export const externalBlockSlot = 'capture.externalBlock';
export const externalBlockDeriver = 'capture/external-block';
export const externalBlockLinkEffect = 'resolve-external-block-links';

export class ExternalBlockResolverUnavailable extends Error {
  constructor() { super('尚无获准的外部概念解析器及连边核验回执。'); }
}

export function externalBlockLinkRequest(basis: ExternalBlockWitness) {
  return { stepKey: 'links', label: externalBlockLinkEffect, input: basis };
}

export function externalBlockWorkKey(ref: ExternalBlockWitness) {
  return JSON.stringify(externalBlockWitness(ref));
}

export function parseExternalBlockWorkKey(key: string) {
  return externalBlockWitness(JSON.parse(key));
}

export async function* changedExternalBlockWork(
  read: ExternalFactReader, purpose: ExternalBlockPurpose,
  changes: readonly { ref: FactRef; factType: string; kind: string }[],
) {
  for (const { ref, factType, kind } of changes) {
    if (factType !== captureSourceType || (kind !== 'create' && kind !== 'revise')) continue;
    const current = await read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
    const previous = kind === 'create' ? null : await read.fact(ref.id, { mode: 'pinned', rev: (ref.rev - 1) as typeof ref.rev });
    yield* planExternalBlockWork(previous, current, purpose).rebuild;
  }
}

export function externalBlockRecoveryResources(sources: readonly { id: FactId; resourceId: string }[], work: readonly { slotKey: string }[]) {
  const blockedSources = new Set(work.map(({ slotKey }) => parseExternalBlockWorkKey(slotKey).id));
  return sources.filter(source => blockedSources.has(source.id)).map(source => source.resourceId);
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

type Slice = { readonly basis: ExternalBlockWitness; readonly contentHash: string; readonly parentId: string | null };
type Link = { readonly target: ReturnType<typeof targetWitness>; readonly confidence?: number };

function targetWitness(input: unknown) {
  const row = externalRecord(input);
  if (Object.keys(row).some(key => key !== 'id' && key !== 'rev' && key !== 'accessEpoch')) {
    throw new Error('外部连边的概念见证无效。');
  }
  return { ...captureRef(row), accessEpoch: externalEpoch(row.accessEpoch) };
}

export async function gatherExternalBlock(ctx: GatherContext, rawKey: string): Promise<GatherInput<Slice>> {
  const basis = parseExternalBlockWorkKey(rawKey);
  const fact = await ctx.read.fact(basis.id, { mode: 'pinned', rev: basis.rev });
  const source = sourceEnvelope(fact.value);
  const block = source.unit.blocks.find(({ id }) => id === basis.blockId);
  if (fact.ref.learner !== ctx.learner || fact.type !== captureSourceType || !isExternalSourceData(source) ||
      fact.accessEpoch !== basis.accessEpoch || !block?.body.contentHash ||
      !fact.purpose.some(isExternalBlockPurpose)) {
    throw new Error('外部块版本或抽取用途已变更。');
  }
  return {
    kind: 'input',
    data: { basis, contentHash: block.body.contentHash, parentId: block.parentId },
    effects: [externalBlockLinkRequest(basis)],
  };
}

function parseLinks(input: unknown): Link[] {
  if (!Array.isArray(input) || input.length > 32) throw new Error('外部块的概念连边结果无效。');
  const seen = new Set<string>();
  return input.map(value => {
    const row = externalRecord(value);
    if (Object.keys(row).some(key => key !== 'target' && key !== 'confidence')) throw new Error('外部连边结果只能携带概念见证。');
    const target = targetWitness(row.target);
    if (seen.has(target.id)) throw new Error('外部块的概念连边重复。');
    seen.add(target.id);
    const confidence = row.confidence;
    if (confidence !== undefined && (typeof confidence !== 'number' || !Number.isFinite(confidence) ||
        confidence < 0 || confidence > 1)) throw new Error('外部块的连边置信度无效。');
    return { target, ...(confidence === undefined ? {} : { confidence }) };
  });
}

export async function consumeExternalBlockLink(
  request: Pick<EffectRequest, 'label' | 'stepKey' | 'input'>,
  access: SelectedExternalAccess,
  resolveConcepts?: (input: { readonly basis: ExternalBlockWitness; readonly text: string }) => Promise<readonly Link[]>,
) {
  if (request.label !== externalBlockLinkEffect || request.stepKey !== 'links' ||
      !isExternalBlockPurpose(access.purpose)) throw new Error('外部连边用途或效果无效。');
  const basis = externalBlockWitness(request.input);
  const block = await openCurrentExternalBlock(access, basis);
  if (!resolveConcepts) throw new ExternalBlockResolverUnavailable();
  return block.text.trim() ? parseLinks(await resolveConcepts({ basis, text: block.text })) : [];
}

export function settleExternalBlock({ basis, contentHash, parentId }: Slice, receipts: readonly EffectReceipt[]) {
  const [receipt] = receipts;
  if (receipt && (receipts.length !== 1 || receipt.request.label !== externalBlockLinkEffect || receipt.request.stepKey !== 'links' ||
      externalBlockWorkKey(externalBlockWitness(receipt.request.input)) !== externalBlockWorkKey(basis))) {
    throw new Error('外部连边结果的块见证不匹配。');
  }
  if (!receipt || receipt.state === 'unknown') {
    return { kind: 'unknown' as const, reason: '外部概念连边结果尚未确认。' };
  }
  return { kind: 'value' as const, value: { slice: { basis, contentHash, parentId }, links: parseLinks(receipt.result) } };
}

export async function verifyExternalBlockEdges(
  access: SelectedExternalAccess,
  value: { readonly slice: Slice; readonly links: readonly Link[] },
) {
  const { basis, contentHash, parentId } = value.slice;
  const current = await openCurrentExternalBlock(access, basis);
  if (!isExternalBlockPurpose(access.purpose) || current.contentHash !== contentHash || current.parentId !== parentId) {
    throw new Error('外部连边依据已变更。');
  }
  const { id, rev, accessEpoch, blockId } = basis;
  const source = { id, rev, accessEpoch };
  return parseLinks(value.links).map(({ target, confidence }) => ({
    kind: 'explains' as const, scope: '外部笔记',
    from: { kind: 'note' as const, sourceUse: source, blockId },
    to: { kind: 'concept' as const, sourceUse: target },
    sourceUses: [source, target],
    ...(confidence === undefined ? {} : { confidence }),
  }));
}

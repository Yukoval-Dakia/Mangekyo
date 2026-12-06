import { commandId, learnerId, type EffectReceipt, type EffectRequest, type FactSnapshot,
  type GatherContext, type GatherInput, type Outcome, type ReadContext } from '@mangekyo/kernel';
import { captureEpoch, captureObject, captureRef, captureText } from './parse.ts';
import { captureSourceType, sourceEnvelope } from './source.ts';

export const publicLinkSlot = 'capture.publicLink';
export const publicLinkDeriver = 'capture/public-link-v1';
export const publicLinkVersion = 'public-link-v1';
export const publicLinkEffect = 'capture.readPublicLink';
export const publicLinkTextLimit = 2_000_000;

function parseRequest(input: unknown) {
  const row = captureObject(input);
  if (row.intent !== 'read-link' || (row.purpose !== 'learning' && row.purpose !== 'teaching')) {
    throw new Error('读取链接须由学习者明确请求并获准学习使用。');
  }
  return {
    intent: row.intent,
    learner: learnerId(captureText(row.learner, '学习者标识', 26)),
    requestId: commandId(captureText(row.requestId, '读取请求标识', 26)),
    target: captureRef(row.target),
    accessEpoch: captureEpoch(row.accessEpoch),
    purpose: row.purpose,
    recipient: captureText(row.recipient, '链接接收方标识', 200),
  } as const;
}

export type PublicLinkReadRequest = ReturnType<typeof parseRequest>;
type PublicLinkSourceResolver = (basis: PublicLinkReadRequest) => Promise<FactSnapshot | null>;
type PublicLinkResponse =
  | { readonly status: 'readable'; readonly text: string }
  | { readonly status: 'restricted' | 'unreadable' | 'failed' };
type PublicLinkResult = PublicLinkResponse | { readonly status: 'unauthorized' | 'unavailable' };

export type PublicLinkTransport = {
  readonly recipient: string;
  readPublicText(url: string): Promise<PublicLinkResponse>;
};
export type PublicLinkValue = { readonly basis: PublicLinkReadRequest; readonly result: PublicLinkResult };

export function publicLinkWorkKey(input: PublicLinkReadRequest) {
  return parseRequest(input).requestId;
}

function sourceUrl(fact: FactSnapshot | null, request: PublicLinkReadRequest) {
  if (fact?.type !== captureSourceType || fact.ref.learner !== request.learner ||
      fact.ref.id !== request.target.id || fact.ref.rev !== request.target.rev ||
      fact.accessEpoch !== request.accessEpoch || !fact.purpose.includes(request.purpose)) return null;
  const source = sourceEnvelope(fact.value);
  return source.kind === 'url' ? source.url ?? null : null;
}

export async function gatherPublicLink(ctx: GatherContext, input: PublicLinkReadRequest): Promise<GatherInput<PublicLinkReadRequest>> {
  const basis = parseRequest(input);
  if (ctx.learner !== basis.learner || !sourceUrl(await ctx.read.fact(basis.target.id, { mode: 'following' }), basis)) {
    throw new Error('链接原件版本或读取用途已变更。');
  }
  return { kind: 'input', data: basis, effects: [{ label: publicLinkEffect, stepKey: publicLinkVersion, input: basis }] };
}

function parseResult(value: unknown): PublicLinkResult {
  try {
    const row = captureObject(value);
    if (row.status === 'readable') {
      return typeof row.text !== 'string' || !row.text.trim()
        ? { status: 'unreadable' }
        : { status: 'readable', text: captureText(row.text, '链接正文', publicLinkTextLimit) };
    }
    if (row.status === 'restricted' || row.status === 'unreadable' || row.status === 'failed' ||
        row.status === 'unauthorized' || row.status === 'unavailable') {
      return { status: row.status };
    }
    return { status: 'failed' };
  } catch {
    return { status: 'failed' };
  }
}

function effectBasis(request: EffectRequest) {
  if (request.label !== publicLinkEffect || request.stepKey !== publicLinkVersion) throw new Error('链接读取请求无效。');
  return parseRequest(request.input);
}

async function authorizedUrl(basis: PublicLinkReadRequest, resolveAuthorizedSource: PublicLinkSourceResolver) {
  try { return sourceUrl(await resolveAuthorizedSource(basis), basis); }
  catch { return null; }
}

export async function consumePublicLink(
  request: EffectRequest,
  resolveAuthorizedSource: PublicLinkSourceResolver,
  transport?: PublicLinkTransport,
): Promise<PublicLinkResult> {
  const basis = effectBasis(request);
  if (transport && transport.recipient !== basis.recipient) return { status: 'unauthorized' };
  const url = await authorizedUrl(basis, resolveAuthorizedSource);
  if (!url) return { status: 'unauthorized' };
  if (!transport) return { status: 'unavailable' };
  const destination = new URL(url);
  destination.hash = '';
  let result: PublicLinkResult;
  try { result = parseResult(await transport.readPublicText(destination.href)); }
  catch { result = { status: 'failed' }; }
  return (await authorizedUrl(basis, resolveAuthorizedSource)) === url ? result : { status: 'unauthorized' };
}

export function settlePublicLink(basis: PublicLinkReadRequest, receipts: readonly EffectReceipt[]): Outcome<PublicLinkValue> {
  const [receipt] = receipts;
  if (receipts.length !== 1 || receipt?.state !== 'done') return { kind: 'unknown', reason: '链接读取结果尚未确认。' };
  try {
    const expected = parseRequest(basis);
    if (JSON.stringify(effectBasis(receipt.request)) === JSON.stringify(expected)) {
      return { kind: 'value', value: { basis: expected, result: parseResult(receipt.result) } };
    }
  } catch { /* Invalid or mismatched receipt. */ }
  return { kind: 'unknown', reason: '链接读取回执与请求不匹配。' };
}

export async function openPublicLink(read: ReadContext, request: PublicLinkReadRequest, resolveAuthorizedSource: PublicLinkSourceResolver) {
  const basis = parseRequest(request);
  const authorized = await authorizedUrl(basis, resolveAuthorizedSource);
  if (!authorized) throw new Error('无法确认读取链接的当前授权。');
  const fact = await read.fact(basis.target.id, { mode: 'following' });
  const url = sourceUrl(fact, basis);
  if (url !== authorized) throw new Error('链接原件版本或读取用途已变更。');
  const { outcome } = await read.slot<PublicLinkValue>(
    { learner: basis.learner, type: publicLinkSlot, key: publicLinkWorkKey(basis) }, { mode: 'following' },
  );
  if (outcome.kind === 'unknown') return outcome;
  if (JSON.stringify(parseRequest(outcome.value.basis)) !== JSON.stringify(basis)) throw new Error('链接读取结果与请求不匹配。');
  return { kind: 'value' as const, source: fact.ref, url, result: outcome.value.result };
}

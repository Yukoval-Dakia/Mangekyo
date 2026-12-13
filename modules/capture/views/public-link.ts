import type { EffectRequest, FactSnapshot, ReadContext } from '@mangekyo/kernel';
import { parsePublicLinkRequest, publicLinkUrl } from '../facts/public-link/request.ts';
import { captureObject, captureText } from './parse.ts';

export const publicLinkSlot = 'capture.publicLink';
export const publicLinkDeriver = 'capture/public-link-v1';
export const publicLinkVersion = 'public-link-v1';
export const publicLinkEffect = 'capture.readPublicLink';
export const publicLinkTextLimit = 2_000_000;

export type PublicLinkReadRequest = ReturnType<typeof parsePublicLinkRequest>;
type PublicLinkSourceResolver = (basis: PublicLinkReadRequest) => Promise<FactSnapshot | null>;
export type PublicLinkResponse = { readonly status: 'readable'; readonly text: string } | { readonly status: 'restricted' | 'unreadable' | 'failed' };
type PublicLinkResult = PublicLinkResponse | { readonly status: 'unauthorized' | 'unavailable' };
export type PublicLinkValue = { readonly basis: PublicLinkReadRequest; readonly result: PublicLinkResult };

export const publicLinkWorkKey = (input: PublicLinkReadRequest) => parsePublicLinkRequest(input).requestId;

const nonReadableStatuses = ['restricted', 'unreadable', 'failed', 'unauthorized', 'unavailable'] as const;

export function parsePublicLinkResult(value: unknown): PublicLinkResult {
  try {
    const row = captureObject(value);
    if (row.status === 'readable') {
      return typeof row.text !== 'string' || !row.text.trim()
        ? { status: 'unreadable' }
        : { status: 'readable', text: captureText(row.text, '链接正文', publicLinkTextLimit) };
    }
    const status = nonReadableStatuses.find(candidate => candidate === row.status);
    return status ? { status } : { status: 'failed' };
  } catch {
    return { status: 'failed' };
  }
}

export function publicLinkEffectBasis(request: EffectRequest) {
  if (request.label !== publicLinkEffect || request.stepKey !== publicLinkVersion) throw new Error('链接读取请求无效。');
  return parsePublicLinkRequest(request.input);
}

async function authorizedUrl(basis: PublicLinkReadRequest, resolveAuthorizedSource: PublicLinkSourceResolver) {
  try { return publicLinkUrl(await resolveAuthorizedSource(basis), basis); }
  catch { return null; }
}

// The host performs the read between two independent checks of the same source grant.
export async function openPublicLinkTarget(request: EffectRequest, resolve: PublicLinkSourceResolver, recipient?: string) {
  const basis = publicLinkEffectBasis(request);
  if (recipient !== undefined && recipient !== basis.recipient) return { status: 'unauthorized' } as const;
  const url = await authorizedUrl(basis, resolve);
  if (!url) return { status: 'unauthorized' } as const;
  if (recipient === undefined) return { status: 'unavailable' } as const;
  const destination = new URL(url);
  destination.hash = '';
  return { status: 'authorized', basis, url, href: destination.href } as const;
}

export async function verifyPublicLinkResult(
  target: { readonly basis: PublicLinkReadRequest; readonly url: string }, resolve: PublicLinkSourceResolver, value: unknown,
): Promise<PublicLinkResult> {
  const result = parsePublicLinkResult(value);
  return (await authorizedUrl(target.basis, resolve)) === target.url ? result : { status: 'unauthorized' };
}

export async function openPublicLink(read: ReadContext, request: PublicLinkReadRequest, resolveAuthorizedSource: PublicLinkSourceResolver) {
  const basis = parsePublicLinkRequest(request);
  const authorized = await authorizedUrl(basis, resolveAuthorizedSource);
  if (!authorized) throw new Error('无法确认读取链接的当前授权。');
  const fact = await read.fact(basis.target.id, { mode: 'following' });
  const url = publicLinkUrl(fact, basis);
  if (url !== authorized) throw new Error('链接原件版本或读取用途已变更。');
  const { outcome } = await read.slot<PublicLinkValue>(
    { learner: basis.learner, type: publicLinkSlot, key: basis.requestId }, { mode: 'following' },
  );
  if (outcome.kind === 'unknown') return outcome;
  if (JSON.stringify(parsePublicLinkRequest(outcome.value.basis)) !== JSON.stringify(basis)) throw new Error('链接读取结果与请求不匹配。');
  return { kind: 'value' as const, source: fact.ref, url, result: outcome.value.result };
}

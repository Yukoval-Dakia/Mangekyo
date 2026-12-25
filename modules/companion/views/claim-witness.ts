import { factId, type FactId, type FactSnapshot, type ReadContext, type Revision, type Tick } from '@mangekyo/kernel';
import { isUlidToken } from './recall-budget.ts';

export class ClaimInputError extends Error {}

export function claimRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ClaimInputError('需要一个记录对象。');
  return value as Record<string, unknown>;
}

export function claimId(value: unknown): FactId {
  if (!isUlidToken(value)) throw new ClaimInputError('记忆引用无效。');
  return factId(value);
}

export function claimRef(value: unknown) {
  const { id, rev, accessEpoch } = claimRecord(value);
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 || rev > 2_147_483_647 ||
      typeof accessEpoch !== 'string' || !/^(0|[1-9][0-9]*)$/.test(accessEpoch)) {
    throw new ClaimInputError('缺少版本与用途见证。');
  }
  return { id: claimId(id), rev: rev as Revision, accessEpoch: accessEpoch as Tick };
}
export type ClaimRef = ReturnType<typeof claimRef>;

export function claimText(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || !value.isWellFormed() || value.includes('\0')) {
    throw new ClaimInputError('文字为空或超出长度限制。');
  }
  return value;
}

export function claimExpiry(value: unknown) {
  if (value == null) return null;
  const date = typeof value === 'string' ? new Date(value) : new Date(NaN);
  if (typeof value !== 'string' || value.length !== 24 || !Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    throw new ClaimInputError('有效期须为完整 UTC 时间。');
  }
  return value;
}

export type SteerLocation = { step: string; index: number };
const steerReader = Symbol.for('@mangekyo/companion/turn-steer');
type ReadSteer = (id: FactId, location: SteerLocation) => Promise<string | undefined>;
type WithSteer = ReadContext & { [steerReader]?: ReadSteer };
export function bindSteerRead(read: ReadContext, lookup: ReadSteer): WithSteer {
  return { ...read, [steerReader]: lookup };
}

function steerLocation(input: unknown): SteerLocation {
  const { step, index } = claimRecord(input);
  if (typeof step !== 'string' || !/^\d{1,16}$/.test(step) ||
      typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) throw new ClaimInputError('追问位置无效。');
  return { step, index };
}

export function claimEvidence(input: unknown) {
  const value = claimRecord(input);
  if (typeof value.start !== 'number' || !Number.isSafeInteger(value.start) || value.start < 0 || value.start > 4000) {
    throw new ClaimInputError('原话位置无效。');
  }
  return {
    ...claimRef(value), start: value.start, excerpt: claimText(value.excerpt, 600),
    ...(value.steer === undefined ? {} : { steer: steerLocation(value.steer) }),
  };
}

export function turnClaimWitness(fact: FactSnapshot) {
  const floor = fact.equivalentSince;
  const rev = floor?.purpose === 'teaching' ? floor.rev : fact.ref.rev;
  return { rev, accessEpoch: String(BigInt(fact.accessEpoch) - BigInt(fact.ref.rev - rev)) };
}

export function matchesClaimEvidence(
  fact: FactSnapshot, ref: ClaimRef & { steer?: SteerLocation }, excerpt: string, start: number, steerText?: string,
) {
  if (fact.type !== 'activity.studyTurn' || fact.ref.id !== ref.id) return false;
  const revisions = fact.ref.rev - ref.rev;
  const floor = fact.equivalentSince;
  if (revisions < 0 || (revisions > 0 && (floor?.purpose !== 'teaching' || ref.rev < floor.rev)) ||
      BigInt(fact.accessEpoch) - BigInt(ref.accessEpoch) !== BigInt(revisions)) return false;
  if (!fact.value || typeof fact.value !== 'object' || Array.isArray(fact.value)) return false;
  const { answer, caseId, memoryVersion, workspaceRevision, turnOnly } = claimRecord(fact.value);
  const text = ref.steer ? steerText : answer;
  return !turnOnly && caseId === 'companion' && typeof answer === 'string' && memoryVersion === 1 &&
    typeof workspaceRevision === 'string' && typeof text === 'string' && text.slice(start, start + excerpt.length) === excerpt;
}

export async function verifyTurnQuote(read: WithSteer, quote: ReturnType<typeof claimEvidence>) {
  const source = await read.fact(quote.id, { mode: 'following' });
  if (!source.purpose.includes('teaching') && !source.purpose.includes('all')) return false;
  const steer = quote.steer && await read[steerReader]?.(quote.id, quote.steer);
  return matchesClaimEvidence(source, quote, quote.excerpt, quote.start, steer);
}

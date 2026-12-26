import claim from '../facts/claim.ts';
import { parseStructuredClaim } from '../facts/memory/claim.ts';
import { ClaimInputError, claimRecord } from './claim-witness.ts';
import { isUlidToken } from './recall-budget.ts';

export {
  claimEvidence, claimExpiry, claimId, ClaimInputError, claimRecord, claimRef, claimText,
  bindSteerRead, matchesClaimEvidence, turnClaimWitness, type ClaimRef, type SteerLocation,
} from './claim-witness.ts';

export const claimType = claim.type;
export const claimValue = claim.schema.parse;
export const manageClaimCommand = 'companion.manageMemory';
export const undoClaimCommand = 'companion.undoMemory';

export type ParsedRefusalClaim = {
  readonly active: boolean;
  readonly goal: string;
  readonly intentKey: string;
  readonly targetIds: readonly string[];
  readonly offering?: { readonly goal: string; readonly intentKey: string };
  readonly unscoped: boolean;
};

const INACTIVE_REFUSAL: ParsedRefusalClaim = {
  active: false, goal: '', intentKey: '', targetIds: [], unscoped: false,
};
const FAIL_CLOSED_REFUSAL: ParsedRefusalClaim = {
  active: true, goal: '', intentKey: '', targetIds: [], unscoped: true,
};

export function parseRefusalClaim(data: unknown, nowMs?: number): ParsedRefusalClaim {
  let parsed: ReturnType<typeof claimValue> | undefined;
  try {
    parsed = claimValue(data);
  } catch {
    parsed = undefined;
  }
  if (!parsed || parsed.version !== 1 || parsed.category !== 'refusal' || !parsed.refusal) {
    const raw = data && typeof data === 'object' && !Array.isArray(data)
      ? data as Record<string, unknown> : undefined;
    const until = typeof raw?.valid_until === 'string' ? Date.parse(raw.valid_until) : Number.NaN;
    if (Number.isFinite(until) && nowMs !== undefined && until <= nowMs) return INACTIVE_REFUSAL;
    return FAIL_CLOSED_REFUSAL;
  }
  if (parsed.action === 'forget') return INACTIVE_REFUSAL;
  const { goal, intent_key, reopen_condition, target_ids } = parsed.refusal;
  if (reopen_condition.kind === 'at' && nowMs !== undefined && Date.parse(reopen_condition.at) <= nowMs) {
    return INACTIVE_REFUSAL;
  }
  const targets = new Set<string>(target_ids ?? []);
  if (parsed.scope.kind === 'object') targets.add(parsed.scope.object);
  const offering = isUlidToken(goal) && isUlidToken(intent_key)
    ? { goal, intentKey: intent_key } : undefined;
  const targetIds = [...targets];
  return {
    active: true, goal, intentKey: intent_key, targetIds,
    ...(offering ? { offering } : {}),
    unscoped: targetIds.length === 0 && !offering,
  };
}

export function structuredClaim(input: unknown) {
  return parseStructuredClaim(claimRecord(input));
}
export type ClaimScope = ReturnType<typeof structuredClaim>['scope'];

export class ClaimConfirmationRequired extends ClaimInputError {
  constructor() {
    super('这条记忆仅本人可改。请在「我 → 记忆」确认更正或撤回，本轮没有修改。');
  }
}

export function editableTurnDirective(value: unknown, kind: unknown) {
  const data = structuredClaim(value);
  if (data.sticky) throw new ClaimConfirmationRequired();
  if (data.authority !== 'directive' || data.action === 'forget' || (kind !== undefined && kind !== data.category)) {
    throw new ClaimInputError('请选择同类、仍生效的主权规则。');
  }
  return data;
}

export function requirePreservedObjectScope(previous: ClaimScope, next: ClaimScope) {
  if (previous.kind !== 'object') return;
  if (next.kind !== 'object' || next.object !== previous.object || next.basis.length !== previous.basis.length ||
      previous.basis.some(({ id, rev, accessEpoch }, idx) => {
        const ref = next.basis[idx];
        return ref?.id !== id || ref.rev !== rev || ref.accessEpoch !== accessEpoch;
      })) {
    throw new ClaimInputError('对象记忆须保留原学习对象范围和版本依据。');
  }
}

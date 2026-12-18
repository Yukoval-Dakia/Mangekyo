import claim from '../facts/claim.ts';
import { parseStructuredClaim } from '../facts/memory/claim.ts';
import { ClaimInputError, claimRecord } from './claim-witness.ts';

export {
  claimEvidence, claimExpiry, claimId, ClaimInputError, claimRecord, claimRef, claimText,
  matchesClaimEvidence, turnClaimWitness, type ClaimRef,
} from './claim-witness.ts';

export const claimType = claim.type;
export const claimValue = claim.schema.parse;
export const manageClaimCommand = 'companion.manageMemory';
export const undoClaimCommand = 'companion.undoMemory';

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

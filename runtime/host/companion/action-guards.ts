import {
  commandId, factId, FactReadDeniedError, listLiveFactRows, readAvailable, readFactCommandBirth,
  readRecordedCommand, stableId,
  type CommandId, type CommandReceipt, type Db, type FactId, type FactSnapshot, type ReadContext,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { isUlid, optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import {
  offeringSources, offeringType, parseOfferingRecord,
} from '@mangekyo/module-companion/views/offering';
import { surfaceRefusals } from '@mangekyo/module-companion/views/surface-activity';
import { RequestError, storageRead, studioHost } from '../core/identity.ts';

export type RefusalEntry = Awaited<ReturnType<typeof surfaceRefusals>>[number];
export type RefusalOfferingScope = Readonly<{
  goal?: string;
  intentKey?: string;
}>;

const OFFERING_INTENTS = ['review', 'compare', 'practice', 'resume'] as const;

export function isTurnOnlyFact(fact: FactSnapshot | undefined): boolean {
  if (!fact) return false;
  return optionalRecord(fact.value)?.turnOnly === true ||
    fact.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'));
}

export function collectReferencedIds(value: unknown, maxDepth = 12, maxNodes = 512): Set<string> {
  const ids = new Set<string>();
  let visited = 0;
  const walk = (node: unknown, depth: number) => {
    if (depth > maxDepth || visited >= maxNodes || node === null || node === undefined) return;
    visited += 1;
    if (typeof node === 'string') {
      if (isUlid(node)) ids.add(node);
      return;
    }
    if (typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const val of Object.values(node as Record<string, unknown>)) {
      walk(val, depth + 1);
    }
  };
  walk(value, 0);
  return ids;
}

export function refusalBlocks(
  refusals: readonly RefusalEntry[],
  factIds: Iterable<string>,
  offering?: RefusalOfferingScope,
): boolean {
  const targets = new Set<string>();
  for (const id of factIds) {
    if (typeof id === 'string' && id) targets.add(id);
  }
  const derivedIntentKeys = new Set<string>();
  for (const id of targets) {
    for (const intent of OFFERING_INTENTS) {
      derivedIntentKeys.add(stableId('offering-intent', id, intent));
    }
  }
  for (const r of refusals) {
    if (r.unscoped) return true;
    if (r.targetIds.some(id => targets.has(id))) return true;
    if (!r.targetIds.length && !r.offering) return true;
    if (r.offering) {
      if (offering) {
        if (offering.goal && offering.intentKey) {
          if (r.offering.goal === offering.goal && r.offering.intentKey === offering.intentKey) return true;
        } else if (offering.goal && r.offering.goal === offering.goal) {
          return true;
        } else if (offering.intentKey && r.offering.intentKey === offering.intentKey) {
          return true;
        }
      }
      if (targets.has(r.offering.goal) || targets.has(r.offering.intentKey)) return true;
      if (derivedIntentKeys.has(r.offering.intentKey)) return true;
      const offeringId = factId(stableId(offeringType, r.offering.goal, r.offering.intentKey));
      if (targets.has(offeringId)) return true;
    }
    if (targets.has(r.goal) || targets.has(r.intentKey) || derivedIntentKeys.has(r.intentKey)) {
      return true;
    }
  }
  return false;
}

export async function isRefusedInTx(
  tx: ReadTransaction,
  factIds: Iterable<string>,
  offering?: RefusalOfferingScope,
): Promise<boolean> {
  const targets = new Set<string>();
  for (const id of factIds) {
    if (typeof id === 'string' && id) targets.add(id);
  }
  const refusals = await surfaceRefusals(tx, Date.now());
  if (refusalBlocks(refusals, targets, offering)) return true;
  const offeringIds: FactId[] = [];
  for (const r of refusals) {
    if (!r.offering) continue;
    offeringIds.push(factId(stableId(offeringType, r.offering.goal, r.offering.intentKey)));
  }
  if (!offeringIds.length) return false;
  const rows = await listLiveFactRows(tx, { types: [offeringType], ids: [...new Set(offeringIds)] });
  for (const row of rows) {
    const parsed = tryOr(() => parseOfferingRecord(row.data));
    if (!parsed) return true;
    if (targets.has(parsed.id) || targets.has(parsed.goal) || targets.has(parsed.target)) return true;
    if (parsed.status === 'active') {
      const { facts } = offeringSources(parsed.manifest);
      if (facts.some(f => targets.has(f.id))) return true;
    }
  }
  return false;
}

export function heldFilteringRead<T extends ReadContext>(base: T, held: ReadonlySet<string>): T {
  const denyIfHeld = (id: FactId) => {
    if (held.has(id)) throw new FactReadDeniedError('purpose', '来源已暂缓。');
  };
  return {
    ...base,
    fact(id, options) {
      denyIfHeld(id);
      return base.fact(id, options);
    },
  };
}

export async function verifyUndoCommandScope(
  db: Db,
  undoToken: string,
  allowedTypes: readonly string[],
  verifyFact: (fact: FactSnapshot, commandType: string) => boolean,
  notFoundMessage: string,
): Promise<CommandId> {
  if (typeof undoToken !== 'string' || !undoToken.trim()) {
    throw new RequestError(400, '撤回凭据无效。');
  }
  let cmdId: CommandId;
  try {
    cmdId = commandId(undoToken.trim());
  } catch {
    throw new RequestError(400, '撤回凭据格式无效。');
  }
  await studioHost(db).snapshot(async tx => {
    const recorded = await readRecordedCommand(tx, cmdId);
    if (!recorded || !allowedTypes.includes(recorded.type)) {
      throw new RequestError(404, notFoundMessage);
    }
    if (recorded.state !== 'done' && recorded.state !== 'undone') {
      throw new RequestError(404, notFoundMessage);
    }
    if (recorded.state === 'done') {
      const wrote = (recorded.receipt as CommandReceipt | null)?.wrote;
      if (!Array.isArray(wrote) || !wrote.length) {
        throw new RequestError(404, notFoundMessage);
      }
      for (const written of wrote) {
        const birth = await readFactCommandBirth(tx, written.id, {
          rev: written.rev,
          commandId: cmdId,
          commandTypes: allowedTypes,
        });
        if (!birth) throw new RequestError(404, notFoundMessage);
        const current = await readAvailable(() => storageRead(tx).fact(written.id, { mode: 'following' }));
        if (!current || !verifyFact(current, recorded.type)) {
          throw new RequestError(404, notFoundMessage);
        }
      }
    }
  });
  return cmdId;
}

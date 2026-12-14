import {
  listFactsStatus, listLiveFactRows, type LiveFactRow, type ReadTransaction,
} from '@mangekyo/kernel';
import { isOwnWordsClaim, ownWordsClaimTypes } from '@mangekyo/module-activity/views/takeaway-values';
import { claimType } from './claim.ts';
import { memoryAssertionType } from './memory-assertion.ts';

const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);
export const claimTurn = (d: Record<string, unknown> | null): string | null => {
  const beliefTurn = (d?.belief as { turn?: unknown } | undefined)?.turn;
  if (typeof beliefTurn === 'string') return beliefTurn;
  const ev0 = Array.isArray(d?.evidence_refs) ? (d.evidence_refs[0] as { id?: unknown } | undefined)?.id : undefined;
  return typeof ev0 === 'string' ? ev0 : null;
};
const claimSupersedesId = (d: Record<string, unknown> | null): string | null => {
  const direct = (d?.supersedes as { id?: unknown } | undefined)?.id;
  if (typeof direct === 'string') return direct;
  const beliefSup = (d?.belief as { supersedes?: { id?: unknown } } | undefined)?.supersedes?.id;
  return typeof beliefSup === 'string' ? beliefSup : null;
};

export function collectSupersededClaimIds(
  live: readonly LiveFactRow[],
  options: { ownTurn?: string | undefined; ignoreEntry?: string | undefined; correctionBasisIds?: ReadonlySet<string> } = {},
) {
  const supersededByType = new Map<string, Set<string>>();
  for (const row of live) {
    if (options.ignoreEntry && row.id === options.ignoreEntry) continue;
    const d = asRecord(row.data);
    if (!d || (String(d.version) !== '1' && !('belief' in d))) continue;
    if (options.correctionBasisIds?.has(row.id) && d.action === 'correct' && d.origin === 'learner') continue;
    if (options.ownTurn !== undefined && claimTurn(d) === options.ownTurn) continue;
    const target = claimSupersedesId(d);
    if (!target) continue;
    let set = supersededByType.get(row.type);
    if (!set) supersededByType.set(row.type, (set = new Set()));
    set.add(target);
  }
  return supersededByType;
}

// 更正或遗忘可能仅限存储。先排除已被替代的声明，再按当前用途投影。
export async function currentTakeaways(tx: ReadTransaction, purpose: string) {
  const live = await listLiveFactRows(tx, { types: ownWordsClaimTypes, order: 'changed_desc' });
  const replaced = collectSupersededClaimIds(live).get(claimType);
  return live.filter(row => (row.purpose.includes(purpose) || row.purpose.includes('all')) &&
    !replaced?.has(row.id) && isOwnWordsClaim(row.data));
}

export async function checkMemoryClaimsCurrentBatch(
  tx: ReadTransaction, ids: readonly string[], ownTurn?: string, ignoreEntry?: string, allowRetracted = false, type = claimType,
): Promise<ReadonlySet<string>> {
  if (!ids.length) return new Set();
  const [statuses, live] = await Promise.all([listFactsStatus(tx, ids, type), listLiveFactRows(tx, { types: [type] })]);
  const superseded = collectSupersededClaimIds(live, { ownTurn, ignoreEntry }).get(type);
  return new Set(statuses.filter(r => (allowRetracted || r.retractedRev === null) && !superseded?.has(r.id)).map(r => r.id));
}

export async function checkMemoryClaimsCurrent(
  tx: ReadTransaction, ids: readonly string[], ownTurn?: string, ignoreEntry?: string, allowRetracted = false, type = claimType,
) {
  const current = await checkMemoryClaimsCurrentBatch(tx, ids, ownTurn, ignoreEntry, allowRetracted, type);
  return current.size === ids.length;
}

export const hypothesisIsHead = (tx: ReadTransaction, id: string, ownTurn?: string, except?: string) =>
  checkMemoryClaimsCurrent(tx, [id], ownTurn, except, true, memoryAssertionType);

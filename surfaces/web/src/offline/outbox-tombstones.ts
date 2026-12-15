import { isRecord } from '../shared/safe-values';

export type LifecycleTombstone = { readonly id: string; readonly generation: string };

export type TombstoneScopedCommand = {
  readonly id: string;
  readonly kind: string;
  readonly deletionWatermark?: unknown;
  readonly entityId?: unknown;
  readonly entityIds?: unknown;
  readonly paperId?: unknown;
  readonly packId?: unknown;
  readonly payload?: unknown;
};

/** 列出命令关联的实体标识，用于把水位清理限制在墓碑作用域内。 */
export function extractEntityIds(row: TombstoneScopedCommand): readonly string[] {
  const payload = isRecord(row.payload) ? row.payload : undefined;
  const raw = [
    row.entityId,
    ...(Array.isArray(row.entityIds) ? row.entityIds : []),
    row.kind === 'paper' ? row.paperId : undefined,
    row.kind === 'today-pack' ? row.packId : undefined,
    row.kind === 'memorize-encounter' ? payload?.deckId : undefined,
    row.kind === 'today-rule' ? payload?.id : undefined,
  ];
  return [...new Set(raw.flatMap((value) => (typeof value === 'string' && value.trim() ? [value.trim()] : [])))];
}

/**
 * 水位推进只清理与墓碑匹配的旧命令；没有实体范围或服务端未给出墓碑时，
 * 沿用保守清空，避免未同步内容在删除后被复活。
 */
export function shouldPruneForWatermark(
  row: TombstoneScopedCommand, original: bigint, current: bigint, tombstones: readonly LifecycleTombstone[],
): boolean {
  if (original >= current) return false;
  // 独立背诵的首答绑定形成时的删除代次，不可借其他材料的墓碑换代重发。
  if (row.kind === 'memorize-encounter') return true;
  const newer = tombstones.filter(item => BigInt(item.generation) > original);
  const entityIds = extractEntityIds(row);
  if (entityIds.length === 0 || newer.length === 0) return true;
  const erased = new Set(newer.map(item => item.id));
  return erased.has(row.id) || entityIds.some(id => erased.has(id));
}

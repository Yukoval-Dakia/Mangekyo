import { factId, listFactsStatus, listTombstonedIds, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { fragmentTypes, learningMaterialIds } from '@mangekyo/module-content/views/recent-fragment-homing';
import { intakeIdFor } from './identity.ts';

/** 仅查凭据 ID。撤权、删除或暂缓的凭据不能让配对原件变成一份独立文本。 */
export async function permittedMaterialIds(
  tx: ReadTransaction, rows: Parameters<typeof learningMaterialIds>[0], asOfMs: number, held?: ReadonlySet<string>,
) {
  const materials = [];
  for (const row of rows) if (fragmentTypes.includes(row.type)) materials.push(row);
  const allowed = learningMaterialIds(materials, asOfMs, held);
  const missing = new Map<string, string>();
  for (const row of materials) {
    if (row.type !== 'activity.textMaterial' || !allowed.has(row.id)) continue;
    const doc = intakeIdFor(factId(row.id));
    if (!allowed.has(doc)) missing.set(doc, row.id);
  }
  // 物理擦除后只剩墓碑。两种记录均能证明原件曾有配对凭据。
  const ids = [...missing.keys()];
  const [documents, erased] = await Promise.all([
    listFactsStatus(tx, ids, intakeFactType), listTombstonedIds(tx, 'fact', ids),
  ]);
  for (const { id } of documents) allowed.delete(missing.get(id)!);
  for (const id of erased) allowed.delete(missing.get(id)!);
  return allowed;
}

import { factId, listFactIds, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { fragmentTypes, learningMaterialIds } from '@mangekyo/module-content/views/recent-fragment-homing';
import { intakeIdFor } from './identity.ts';

/** 仅查凭据 ID。撤权、删除或暂缓的凭据不能让配对原件变成一份独立文本。 */
export async function permittedMaterialIds(
  tx: ReadTransaction, rows: Parameters<typeof learningMaterialIds>[0], asOfMs: number, held?: ReadonlySet<string>,
) {
  const materials = [];
  for (const row of rows) if (fragmentTypes.includes(row.type)) materials.push(row);
  const allowed = learningMaterialIds(materials, asOfMs, held);
  if (!allowed.size) return allowed;
  const documents = new Set(await listFactIds(tx, { types: ['activity.intakeDocument'], includeRetracted: true }));
  for (const row of materials) {
    if (row.type !== 'activity.textMaterial') continue;
    const doc = intakeIdFor(factId(row.id));
    if (documents.has(doc) && !allowed.has(doc)) allowed.delete(row.id);
  }
  return allowed;
}

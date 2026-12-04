import { openOwnedOriginalFiles, resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { join } from 'node:path';
import { factId, type Db } from '../../kernel/src/host-api.ts';
import { workerStorage } from '../../kernel/src/schema.ts';
import { intakeFileLimit, intakeOriginal } from '../../modules/capture/intake-values.ts';
import { RequestError } from './endpoint-kit.ts';
import { studioHost } from './identity.ts';

export { digest } from '@mangekyo/executor-document-extraction/original';

export function openIntakeObjects(
  db: Db,
  options?: { maximumPages?: number; decode?: (value: unknown) => { name: string; mediaType: string; size: number; sha256: string } },
) {
  const root = resolveIntakeDataDir();
  const host = studioHost(db);
  return openOwnedOriginalFiles(root, {
    ephemeral: true,
    decode: options?.decode ?? intakeOriginal,
    maximumSize: intakeFileLimit,
    ...(options?.maximumPages === undefined ? {} : { maximumPages: options.maximumPages }),
    unavailable: () => new RequestError(404, '原件暂不可读取。'),
    conflict: () => new RequestError(409, '原件的存储归属或内容不匹配。'),
    unavailableOwner: error => error instanceof RequestError,
    locations: async materialId => {
      const id = factId(materialId);
      const store = factId(await workerStorage(db));
      return { owner: `${store}:${id}`, scoped: join(root, `${store}.${id}`), legacy: join(root, id) };
    },
    whenUncommitted: (id, undo) => host.lockedTx(async tx => {
      const { rowCount } = await tx.query(
        `SELECT id FROM facts WHERE learner_id=$1 AND id=$2 UNION ALL SELECT id FROM tombstones WHERE learner_id=$1 AND kind='fact' AND id=$2`,
        [tx.learner, id],
      );
      if (!rowCount) await undo();
    }),
  });
}

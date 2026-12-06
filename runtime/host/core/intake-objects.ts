import { openOwnedOriginalFiles, resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { join } from 'node:path';
import { factId, LifecycleError, listFactsStatus, type Db } from '../../../kernel/src/host-api.ts';
import { assertUnburned } from '../../../kernel/src/lifecycle.ts';
import { workerStorage } from '../../../kernel/src/schema.ts';
import { intakeFileLimit, intakeOriginal } from '../../../modules/capture/views/intake-document.ts';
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
    ephemeral: true, decode: options?.decode ?? intakeOriginal, maximumSize: intakeFileLimit,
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
      if ((await listFactsStatus(tx, [id])).length) return;
      if (!await assertUnburned(tx, 'fact', [id]).then(() => false, e => e instanceof LifecycleError ? true : Promise.reject(e))) await undo();
    }),
  });
}

import type { Db } from '../../kernel/src/host-api.ts';
import { readEmbeddingCoverage, syncRetrievalEmbeddings } from '../../executors/memory-engine/embedding-backfill.ts';
import { openSystemRelease } from '../../executors/release-updater/runtime.ts';
import type { RoutePack } from './context.ts';
import { requestError } from './endpoint-kit.ts';
import { studioLearner } from './identity.ts';

/** 极薄壳：版本/更新接口与向量索引覆盖率/回填接口；不触碰 modules/kernel。 */
export function systemReleaseRoutePack(db: Db): RoutePack {
  let schema: Promise<number | null> | undefined;
  const release = openSystemRelease({
    httpError: requestError,
    schemaVersion: () => schema ??= db.query<{ version: number | null }>('SELECT max(version)::int AS version FROM kernel_schema_migrations')
      .then(result => result.rows[0]?.version ?? null, () => null),
  });
  return kit => {
    kit.get('/api/system/version', () => release.version());
    kit.get('/api/system/updates', (_params, url) => release.updates(url.searchParams.get('refresh') === '1'));
    kit.post('/api/system/updates/apply', input => release.apply(input), 202);
    kit.post('/api/system/updates/rollback', input => release.rollback(input), 202);
    kit.get('/api/system/embeddings', () => readEmbeddingCoverage(db, studioLearner));
    kit.post('/api/system/embeddings/backfill', async () => {
      const result = await syncRetrievalEmbeddings(db, studioLearner);
      return { result, coverage: await readEmbeddingCoverage(db, studioLearner) };
    });
  };
}

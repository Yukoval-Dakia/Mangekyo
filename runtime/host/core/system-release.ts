import { readLatestSchemaMigration, type Db } from '../../../kernel/src/host-api.ts';
import { readEmbeddingCoverage, syncRetrievalEmbeddings } from '../../../executors/memory-engine/embedding-backfill.ts';
import { openSystemRelease } from '../../../ops/release-updater/runtime.ts';
import type { RoutePack } from './context.ts';
import { requestError } from './endpoint-kit.ts';
import { studioLearner } from './identity.ts';

export function systemReleaseRoutePack(db: Db): RoutePack {
  let schema: Promise<number | null> | undefined;
  const release = openSystemRelease({
    httpError: requestError,
    schemaVersion: () => (schema ??= readLatestSchemaMigration(db).catch(() => null)),
  });
  return kit => {
    kit.get('/api/system/version', () => release.version());
    kit.get('/api/system/updates', (_params, url) => release.updates(url.searchParams.get('refresh') === '1'));
    kit.post('/api/system/updates/apply', input => release.apply(input), 202);
    kit.post('/api/system/updates/rollback', input => release.rollback(input), 202);
    kit.get('/api/system/embeddings', () => readEmbeddingCoverage(db, studioLearner));
    kit.post('/api/system/embeddings/backfill', async () => ({
      result: await syncRetrievalEmbeddings(db, studioLearner),
      coverage: await readEmbeddingCoverage(db, studioLearner),
    }));
  };
}

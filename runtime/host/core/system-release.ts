import { readLatestSchemaMigration, type Db } from '@mangekyo/kernel/host-api';
import { readEmbeddingCoverage } from '@mangekyo/executor-memory-engine/embedding-backfill';
import { openSystemRelease } from '../../../ops/release-updater/runtime.ts';
import type { RoutePack } from './context.ts';
import { requestError } from './endpoint-kit.ts';
import { studioLearner } from './identity.ts';

export function systemReleaseRoutePack(db: Db): RoutePack {
  const release = openSystemRelease({
    httpError: requestError,
    // No permanent cache: a failed read is retried on the next request instead of sticking as null forever.
    schemaVersion: () => readLatestSchemaMigration(db).catch(() => null),
  });
  return kit => {
    // Identity only: this route stays 200 even while the database is down, and old probes keep working.
    kit.get('/api/system/version', () => release.identity());
    kit.get('/api/system/updates', (_params, url) => release.updates(url.searchParams.get('refresh') === '1'));
    kit.post('/api/system/updates/apply', input => release.apply(input), 202);
    kit.post('/api/system/updates/rollback', input => release.rollback(input), 202);
    kit.get('/api/system/embeddings', () => readEmbeddingCoverage(db, studioLearner));
  };
}

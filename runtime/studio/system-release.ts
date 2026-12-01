import type { Db } from '../../kernel/src/host-api.ts';
import { openSystemRelease } from '../../executors/release-updater/runtime.ts';
import { requestError, type RoutePack } from './endpoint-kit.ts';

/** 极薄壳：四个接口只读版本文件并经 UDS 交给独立更新协调器；不触碰 modules/kernel。 */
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
  };
}

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const BACKUP_SH = resolve('scripts/ops/backup.sh');
const RESTORE_SH = resolve('scripts/ops/restore.sh');

describe('ops backup.sh & restore.sh vault inclusion and D06 anti-resurrection guard', () => {
  const dirs = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

  function setupStubPgBin(root, stateFile) {
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const stub = (name, body) => {
      const target = join(binDir, name);
      writeFileSync(target, `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(target, 0o755);
      return target;
    };
    const pgDump = stub('pg_dump', 'printf "PGDMP-STUB-DATA"');
    const pgRestore = stub('pg_restore', 'exit 0');
    stub('psql', `sql=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -c|-tAc) sql="$2"; shift 2 ;;
    *) shift ;;
  esac
done
STATE_FILE="${stateFile}" SQL="$sql" python3 - <<'PY'
import json, os
sql, st = os.environ["SQL"], json.load(open(os.environ["STATE_FILE"], encoding="utf-8"))
if "kernel_schema_migrations" in sql and "max(version)" in sql: print(st.get("schemaVersion", 25))
elif "table_name IN ('tombstones','erasure_requests')" in sql: print(2 if st.get("hasD06", True) else 0)
elif "GREATEST" in sql and "erasure_requests" in sql: print(st.get("watermark", 0))
elif "SELECT count(*) FROM" in sql and ".tombstones" in sql: print(len(st.get("tombstones", [])))
elif "learner_id || '|' || kind || '|' || id || '|' || generation::text" in sql:
    for r in st.get("tombstones", []): print(f"{r['learner']}|{r['kind']}|{r['id']}|{r['generation']}")
elif "learner_id || ':' || kind || ':' || id" in sql:
    for r in st.get("tombstones", []): print(f"{r['learner']}:{r['kind']}:{r['id']}")
elif "information_schema.tables" in sql and "table_name='facts'" in sql: print(0)
elif "information_schema.tables" in sql: print(st.get("tableCount", 0))
else: print(0)
PY`);
    return { binDir, pgDump, pgRestore };
  }

  it('restores vault permissions and requires an explicit D06 rollback override', { timeout: 20_000 }, () => {
    const root = mkdtempSync(join(tmpdir(), 'mangekyo-ops-backup-'));
    dirs.push(root);
    const [blobDir, configDir, backupRoot, stateFile] = [
      join(root, 'intake'), join(root, 'config'), join(root, 'backups'), join(root, 'pg-state.json'),
    ];
    const vaultDir = join(configDir, 'vault');
    mkdirSync(blobDir, { recursive: true });
    mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(blobDir, 'orig.txt'), 'original-blob');
    writeFileSync(join(configDir, 'provider.json'), JSON.stringify({ version: 2 }));
    writeFileSync(join(vaultDir, 'master.key'), Buffer.alloc(32, 7), { mode: 0o600 });
    writeFileSync(join(vaultDir, 'llm-providers.enc'), Buffer.from('ciphertext-payload'), { mode: 0o600 });

    const erased = { learner: 'L1', kind: 'fact', id: 'FACT_ERASED_1', generation: 5 };
    const setState = (tableCount, watermark, tombstones) =>
      writeFileSync(stateFile, JSON.stringify({ schemaVersion: 25, hasD06: true, tableCount, watermark, tombstones }));
    setState(0, 5, [erased]);

    const { binDir, pgDump, pgRestore } = setupStubPgBin(root, stateFile);
    const env = {
      ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}`,
      PGHOST: '127.0.0.1', PGUSER: 'mangekyo', PGPASSWORD: 'secret', PGDATABASE: 'mangekyo',
    };
    execFileSync('bash', [
      BACKUP_SH, '--schema', 'mangekyo_studio', '--blob-dir', blobDir,
      '--config-dir', configDir, '--backup-root', backupRoot, '--pg-dump', pgDump,
    ], { env, stdio: 'pipe' });

    const expectedD06 = { deletionWatermark: '5', tombstoneCount: 1, tombstoneIds: ['L1:fact:FACT_ERASED_1'] };
    const fence = JSON.parse(readFileSync(join(backupRoot, '.d06-fence.json'), 'utf8'));
    const archiveDir = join(backupRoot, readdirSync(backupRoot).find(name => /^\d{8}T\d{6}Z$/.test(name)));
    const manifest = JSON.parse(readFileSync(join(archiveDir, 'manifest.json'), 'utf8'));
    expect([
      fence.schemas.mangekyo_studio, statSync(join(archiveDir, 'config.tar.gz')).mode & 0o777,
      manifest, Boolean(manifest.files['config.tar.gz']),
    ]).toMatchObject([expectedD06, 0o600, { vaultIncluded: true, d06: { verified: true, ...expectedD06 } }, true]);

    const [restoreBlob, restoreConfig] = [join(root, 'restored-intake'), join(root, 'restored-config')];
    const restore = (...options) => execFileSync('bash', [
      RESTORE_SH, '--archive', archiveDir, '--blob-dir', restoreBlob,
      '--config-dir', restoreConfig, '--pg-restore', pgRestore, '--yes', ...options,
    ], { env, stdio: 'pipe', encoding: 'utf8' });
    restore();
    expect([
      readFileSync(join(restoreConfig, 'provider.json'), 'utf8').includes('"version":2'),
      readFileSync(join(restoreConfig, 'vault', 'llm-providers.enc'), 'utf8'),
      statSync(join(restoreConfig, 'vault')).mode & 0o777,
      statSync(join(restoreConfig, 'vault', 'master.key')).mode & 0o777,
    ]).toEqual([true, 'ciphertext-payload', 0o700, 0o600]);

    setState(10, 9, [erased, { ...erased, id: 'FACT_ERASED_2', generation: 9 }]);
    expect(() => restore('--force')).toThrow(/D06 防复活校验失败/);
    expect(restore('--force', '--allow-d06-rollback')).toContain('--allow-d06-rollback');
  });
});

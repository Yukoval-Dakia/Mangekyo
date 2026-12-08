import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const BACKUP_SH = resolve('scripts/ops/backup.sh');
const RESTORE_SH = resolve('scripts/ops/restore.sh');

describe('ops backup.sh & restore.sh vault inclusion and D06 anti-resurrection guard', () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
  });

  function setupStubPgBin(root, stateFile) {
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });

    const pgDump = join(binDir, 'pg_dump');
    writeFileSync(pgDump, '#!/usr/bin/env bash\nprintf "PGDMP-STUB-DATA"\n');
    chmodSync(pgDump, 0o755);

    const pgRestore = join(binDir, 'pg_restore');
    writeFileSync(pgRestore, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(pgRestore, 0o755);

    const psql = join(binDir, 'psql');
    writeFileSync(
      psql,
      `#!/usr/bin/env bash
sql=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -c) sql="$2"; shift 2 ;;
    -tAc) sql="$2"; shift 2 ;;
    *) shift ;;
  esac
done
STATE_FILE="${stateFile}" SQL="$sql" python3 - <<'PY'
import json, os
sql = os.environ["SQL"]
with open(os.environ["STATE_FILE"], "r", encoding="utf-8") as fh:
    st = json.load(fh)
if "kernel_schema_migrations" in sql and "max(version)" in sql:
    print(st.get("schemaVersion", 25))
elif "table_name IN ('tombstones','erasure_requests')" in sql:
    print(2 if st.get("hasD06", True) else 0)
elif "GREATEST" in sql and "erasure_requests" in sql:
    print(st.get("watermark", 0))
elif "SELECT count(*) FROM" in sql and ".tombstones" in sql:
    print(len(st.get("tombstones", [])))
elif "learner_id || '|' || kind || '|' || id || '|' || generation::text" in sql:
    for row in st.get("tombstones", []):
        print(f"{row['learner']}|{row['kind']}|{row['id']}|{row['generation']}")
elif "learner_id || ':' || kind || ':' || id" in sql:
    for row in st.get("tombstones", []):
        print(f"{row['learner']}:{row['kind']}:{row['id']}")
elif "information_schema.tables" in sql and "table_name='facts'" in sql:
    print(0)
elif "information_schema.tables" in sql:
    print(st.get("tableCount", 0))
else:
    print(0)
PY
`,
    );
    chmodSync(psql, 0o755);
    return { binDir, pgDump, pgRestore };
  }

  it('archives config + encrypted vault, records D06 tombstones, and blocks D06 rollback unless explicitly overridden', { timeout: 20_000 }, () => {
    const root = mkdtempSync(join(tmpdir(), 'mangekyo-ops-backup-'));
    dirs.push(root);

    const blobDir = join(root, 'intake');
    const configDir = join(root, 'config');
    const vaultDir = join(configDir, 'vault');
    const backupRoot = join(root, 'backups');
    const stateFile = join(root, 'pg-state.json');

    mkdirSync(blobDir, { recursive: true });
    mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(blobDir, 'orig.txt'), 'original-blob');
    writeFileSync(join(configDir, 'provider.json'), JSON.stringify({ version: 2 }));
    writeFileSync(join(vaultDir, 'master.key'), Buffer.alloc(32, 7), { mode: 0o600 });
    writeFileSync(join(vaultDir, 'llm-providers.enc'), Buffer.from('ciphertext-payload'), { mode: 0o600 });

    writeFileSync(
      stateFile,
      JSON.stringify({
        schemaVersion: 25,
        hasD06: true,
        tableCount: 0,
        watermark: 5,
        tombstones: [{ learner: 'L1', kind: 'fact', id: 'FACT_ERASED_1', generation: 5 }],
      }),
    );

    const { binDir, pgDump, pgRestore } = setupStubPgBin(root, stateFile);
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      PGHOST: '127.0.0.1',
      PGUSER: 'mangekyo',
      PGPASSWORD: 'secret',
      PGDATABASE: 'mangekyo',
    };

    execFileSync(
      'bash',
      [
        BACKUP_SH,
        '--schema', 'mangekyo_studio',
        '--blob-dir', blobDir,
        '--config-dir', configDir,
        '--backup-root', backupRoot,
        '--pg-dump', pgDump,
      ],
      { env, stdio: 'pipe' },
    );

    const fenceFile = join(backupRoot, '.d06-fence.json');
    expect(existsSync(fenceFile)).toBe(true);
    const fence = JSON.parse(readFileSync(fenceFile, 'utf8'));
    expect(fence.schemas.mangekyo_studio).toMatchObject({
      deletionWatermark: '5',
      tombstoneCount: 1,
      tombstoneIds: ['L1:fact:FACT_ERASED_1'],
    });

    const archiveName = execFileSync('ls', ['-1', backupRoot], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .find(name => /^\d{8}T\d{6}Z$/.test(name));
    const archiveDir = join(backupRoot, archiveName);
    expect(existsSync(join(archiveDir, 'config.tar.gz'))).toBe(true);
    expect(statSync(join(archiveDir, 'config.tar.gz')).mode & 0o777).toBe(0o600);

    const manifest = JSON.parse(readFileSync(join(archiveDir, 'manifest.json'), 'utf8'));
    expect(manifest.vaultIncluded).toBe(true);
    expect(manifest.files['config.tar.gz']).toBeDefined();
    expect(manifest.d06).toMatchObject({
      verified: true,
      deletionWatermark: '5',
      tombstoneCount: 1,
      tombstoneIds: ['L1:fact:FACT_ERASED_1'],
    });

    const restoreBlob = join(root, 'restored-intake');
    const restoreConfig = join(root, 'restored-config');
    execFileSync(
      'bash',
      [
        RESTORE_SH,
        '--archive', archiveDir,
        '--blob-dir', restoreBlob,
        '--config-dir', restoreConfig,
        '--pg-restore', pgRestore,
        '--yes',
      ],
      { env, stdio: 'pipe' },
    );
    expect(readFileSync(join(restoreConfig, 'provider.json'), 'utf8')).toContain('"version":2');
    expect(readFileSync(join(restoreConfig, 'vault', 'llm-providers.enc'), 'utf8')).toBe('ciphertext-payload');
    expect(statSync(join(restoreConfig, 'vault')).mode & 0o777).toBe(0o700);
    expect(statSync(join(restoreConfig, 'vault', 'master.key')).mode & 0o777).toBe(0o600);

    writeFileSync(
      stateFile,
      JSON.stringify({
        schemaVersion: 25,
        hasD06: true,
        tableCount: 10,
        watermark: 9,
        tombstones: [
          { learner: 'L1', kind: 'fact', id: 'FACT_ERASED_1', generation: 5 },
          { learner: 'L1', kind: 'fact', id: 'FACT_ERASED_2', generation: 9 },
        ],
      }),
    );

    let blockedErr = '';
    try {
      execFileSync(
        'bash',
        [
          RESTORE_SH,
          '--archive', archiveDir,
          '--blob-dir', restoreBlob,
          '--config-dir', restoreConfig,
          '--pg-restore', pgRestore,
          '--force',
          '--yes',
        ],
        { env, stdio: 'pipe', encoding: 'utf8' },
      );
    } catch (err) {
      blockedErr = String(err.stderr ?? '');
    }
    expect(blockedErr).toContain('D06 防复活校验失败');

    const overrideOut = execFileSync(
      'bash',
      [
        RESTORE_SH,
        '--archive', archiveDir,
        '--blob-dir', restoreBlob,
        '--config-dir', restoreConfig,
        '--pg-restore', pgRestore,
        '--force',
        '--yes',
        '--allow-d06-rollback',
      ],
      { env, stdio: 'pipe', encoding: 'utf8' },
    );
    expect(overrideOut).toContain('--allow-d06-rollback');
  });
});

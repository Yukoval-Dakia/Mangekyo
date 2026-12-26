import { execFileSync } from 'node:child_process';
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { tempRepoFixture } from '../fixtures/temp-repo.mjs';

const psql = `#!/usr/bin/env python3
import json, sys
from pathlib import Path
sql = next((sys.argv[i+1] for i, flag in enumerate(sys.argv) if flag in ('-c', '-tAc')), '')
st = json.loads(Path(__file__).with_name('state.json').read_text())
if "kernel_schema_migrations" in sql and "max(version)" in sql: print(25)
elif "table_name IN ('tombstones','erasure_requests')" in sql: print(2)
elif "GREATEST" in sql and "erasure_requests" in sql: print(st["watermark"])
elif "SELECT count(*) FROM" in sql and ".tombstones" in sql: print(len(st["tombstones"]))
elif "learner_id || '|' || kind || '|' || id || '|' || generation::text" in sql:
    for r in st.get("tombstones", []): print(f"{r['learner']}|{r['kind']}|{r['id']}|{r['generation']}")
elif "learner_id || ':' || kind || ':' || id" in sql:
    for r in st.get("tombstones", []): print(f"{r['learner']}:{r['kind']}:{r['id']}")
elif "information_schema.tables" in sql and "table_name='facts'" in sql: print(0)
elif "information_schema.tables" in sql: print(st.get("tableCount", 0))
else: print(0)
`;

it('restores vault permissions and requires an explicit D06 rollback override', { timeout: 20_000 }, () =>
  tempRepoFixture('mangekyo-ops-backup-')({
    'bin/pg_dump': '#!/bin/sh\nprintf "PGDMP-STUB-DATA"\n',
    'bin/pg_restore': '#!/bin/sh\necho restore >> "$(dirname "$0")/restores"\n',
    'bin/psql': psql,
    'intake/orig.txt': 'original-blob',
    'config/provider.json': JSON.stringify({ version: 2 }),
    'config/vault/master.key': Buffer.alloc(32, 7),
    'config/vault/llm-providers.enc': 'ciphertext-payload',
  }, async root => {
    const bin = join(root, 'bin'), backupRoot = join(root, 'backups');
    for (const name of ['pg_dump', 'pg_restore', 'psql']) chmodSync(join(bin, name), 0o755);
    const vault = join(root, 'config/vault');
    chmodSync(vault, 0o700);
    for (const file of ['master.key', 'llm-providers.enc']) chmodSync(join(vault, file), 0o600);
    const erased = { learner: 'L1', kind: 'fact', id: 'FACT_ERASED_1', generation: 5 };
    const setState = (tableCount, watermark, tombstones) =>
      writeFileSync(join(bin, 'state.json'), JSON.stringify({ tableCount, watermark, tombstones }));
    setState(0, 5, [erased]);
    const env = {
      ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`,
      PGHOST: '127.0.0.1', PGUSER: 'mangekyo', PGPASSWORD: 'secret', PGDATABASE: 'mangekyo',
    };
    const run = (script, ...args) =>
      execFileSync('bash', ['scripts/ops/' + script, ...args], { env, stdio: 'pipe', encoding: 'utf8' });
    run('backup.sh', '--schema', 'mangekyo_studio', '--blob-dir', join(root, 'intake'),
      '--config-dir', join(root, 'config'), '--backup-root', backupRoot, '--pg-dump', join(bin, 'pg_dump'));

    const expectedD06 = { deletionWatermark: '5', tombstoneCount: 1, tombstoneIds: ['L1:fact:FACT_ERASED_1'] };
    const fence = JSON.parse(readFileSync(join(backupRoot, '.d06-fence.json'), 'utf8'));
    const archiveDir = join(backupRoot, readdirSync(backupRoot).find(name => /^\d{8}T\d{6}Z$/.test(name)));
    const manifest = JSON.parse(readFileSync(join(archiveDir, 'manifest.json'), 'utf8'));
    expect([
      fence.schemas.mangekyo_studio, statSync(join(archiveDir, 'config.tar.gz')).mode & 0o777,
      manifest, Boolean(manifest.files['config.tar.gz']),
    ]).toMatchObject([expectedD06, 0o600, { vaultIncluded: true, d06: { verified: true, ...expectedD06 } }, true]);

    const restoreConfig = join(root, 'restored-config');
    const restore = (...options) => run('restore.sh', '--archive', archiveDir,
      '--blob-dir', join(root, 'restored-intake'), '--config-dir', restoreConfig,
      '--pg-restore', join(bin, 'pg_restore'), '--yes', ...options);
    const restores = () => readFileSync(join(bin, 'restores'), 'utf8').trim().split('\n');
    restore();
    expect([
      JSON.parse(readFileSync(join(restoreConfig, 'provider.json'), 'utf8')).version,
      readFileSync(join(restoreConfig, 'vault', 'llm-providers.enc'), 'utf8'),
      statSync(join(restoreConfig, 'vault')).mode & 0o777,
      statSync(join(restoreConfig, 'vault', 'master.key')).mode & 0o777,
    ]).toEqual([2, 'ciphertext-payload', 0o700, 0o600]);

    setState(10, 9, [erased, { ...erased, id: 'FACT_ERASED_2', generation: 9 }]);
    expect(() => restore('--force')).toThrow(/D06 防复活校验失败/);
    expect(restores()).toEqual(['restore']);
    expect(restore('--force', '--allow-d06-rollback')).toContain('--allow-d06-rollback');
    expect(restores()).toEqual(['restore', 'restore']);
  }));

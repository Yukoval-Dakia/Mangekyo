import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const buildDirs: readonly string[] = [
  'kernel/src',
  'kernel/dist',
  'modules/activity',
  'modules/capture',
  'modules/content',
  'modules/learner',
  'modules/plan',
  'surfaces/shared/presentation',
  'modules/companion',
  'executors/agent-platform',
  'executors/code-sandbox',
  'executors/connectors',
  'executors/document-extraction',
  'executors/llm-transport',
  'executors/memory-engine',
  'executors/python-deriver',
  'executors/teaching',
  'executors/temporal',
  'runtime',
];

export async function sourceBuildId(): Promise<string> {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const digest = createHash('sha256');
  const add = async (p: string) => {
    digest.update(relative(root, p)).update('\0').update(await readFile(p)).update('\0');
  };
  const scan = async (dir: string) => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name, 'en'),
    );
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (entry.isDirectory() && !['node_modules', 'dist', 'test'].includes(entry.name)) {
        await scan(p);
      }
      if (entry.isFile() && /\.(?:ts|js)$|^package\.json$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
        await add(p);
      }
    }
  };
  for (const dir of buildDirs) await scan(join(root, dir));
  await add(join(root, 'executors/document-extraction/extract-document.swift'));
  await add(join(root, 'pnpm-lock.yaml'));
  return 'dev-' + digest.digest('hex').slice(0, 20);
}

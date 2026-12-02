import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const sourceRoot = fileURLToPath(new URL('./', import.meta.url));

/**
 * Deterministic workflow-only Build ID: hashes only Temporal workflow/runtime
 * sources and @mangekyo/temporal package manifest so prompt/teaching/module
 * edits never rotate the Temporal Deployment Build ID and orphan sleeping runs.
 */
export async function workflowBuildId(): Promise<string> {
  const digest = createHash('sha256');
  async function addFile(path: string) {
    digest
      .update(relative(packageRoot, path))
      .update('\0')
      .update(await readFile(path))
      .update('\0');
  }
  async function scan(directory: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await scan(path);
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        await addFile(path);
      }
    }
  }
  await scan(sourceRoot);
  await addFile(join(packageRoot, 'package.json'));
  return 'wf-' + digest.digest('hex').slice(0, 20);
}

/**
 * Preserve explicit Build IDs (e.g. MANGEKYO_BUILD_ID or test IDs) while
 * decoupling automatic dev source hashes ('dev-*') onto the stable workflow Build ID.
 */
export async function resolveWorkflowBuildId(configuredBuildId?: string): Promise<string> {
  if (configuredBuildId && !configuredBuildId.startsWith('dev-')) {
    return configuredBuildId;
  }
  return workflowBuildId();
}

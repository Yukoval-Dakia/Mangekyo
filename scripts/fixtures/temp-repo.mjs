import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function writeFile(root, relativePath, text) {
  const file = path.join(root, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, 'utf8');
}

export function tempRepoFixture(prefix) {
  return async (files, run) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    try {
      for (const [name, text] of Object.entries(files)) await writeFile(root, name, text);
      return await run(root);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  };
}

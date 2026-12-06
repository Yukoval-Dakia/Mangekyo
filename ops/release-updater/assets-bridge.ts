import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { assertReleaseId, listFiles, ReleaseError, sha256File } from './manifest.ts';

export type BridgeResult = { root: string; files: number; retained: number };

const indexReferences = async (dist: string) =>
  [...new Set([...(await fs.readFile(path.join(dist, 'index.html'), 'utf8')).matchAll(/\/assets\/[A-Za-z0-9_.@/-]+/g)].map(m => m[0].slice(1)))]
    .filter(name => !name.endsWith('/'));

async function copyVerified(source: string, target: string) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(source, target);
  if (await sha256File(source) !== await sha256File(target)) throw new ReleaseError('assets_copy_mismatch', `复制后字节不一致：${target}`);
}

/** Strictly nested `<store>/assets-<releaseId>/assets/*` union of the target and the currently served hashed assets. */
export async function buildAssetsBridge(input: { store: string; targetReleaseId: string; targetDist: string; activeDist: string | null }): Promise<BridgeResult> {
  assertReleaseId(input.targetReleaseId);
  const root = path.join(input.store, 'assets-' + input.targetReleaseId);
  const staging = `${root}.staging-${randomUUID().slice(0, 8)}`;
  const assets = path.join(staging, 'assets');
  await fs.mkdir(assets, { recursive: true });
  try {
    const targetFiles = await listFiles(path.join(input.targetDist, 'assets'));
    for (const rel of targetFiles) await copyVerified(path.join(input.targetDist, 'assets', rel), path.join(assets, rel));
    let retained = 0;
    if (input.activeDist) {
      const existing = new Map(await Promise.all(targetFiles.map(async rel => [rel, await sha256File(path.join(assets, rel))] as const)));
      for (const rel of await listFiles(path.join(input.activeDist, 'assets'))) {
        const source = path.join(input.activeDist, 'assets', rel), target = path.join(assets, rel);
        const known = existing.get(rel);
        if (known !== undefined) {
          if (known !== await sha256File(source)) throw new ReleaseError('assets_conflict', `同路径资产字节冲突：assets/${rel}`);
          continue;
        }
        await copyVerified(source, target);
        retained += 1;
      }
    }
    for (const dist of [input.targetDist, input.activeDist].filter((d): d is string => !!d))
      for (const reference of await indexReferences(dist))
        if (!(await fs.stat(path.join(staging, reference)).catch(() => null))?.isFile())
          throw new ReleaseError('assets_incomplete', `首页引用的资产缺失：${reference}`);
    const files = await listFiles(assets);
    const previous = `${root}.previous-${randomUUID().slice(0, 8)}`;
    const replace = await fs.stat(root).catch(() => null);
    if (replace) await fs.rename(root, previous);
    await fs.rename(staging, root);
    if (replace) await fs.rm(previous, { recursive: true, force: true });
    return { root, files: files.length, retained };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

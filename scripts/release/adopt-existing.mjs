#!/usr/bin/env node
// Idempotently bring already-published releases (e.g. K1 584c0dc3) under releases.json management.
import { existsSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, isCommitSha, readJson, verifyRelease } from '../../executors/release-updater/manifest.ts';
import { buildAssetsBridge } from '../../executors/release-updater/assets-bridge.ts';
import { readRegistry, writeRegistry } from '../../executors/release-updater/state.ts';
import { packRelease } from './pack-release.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; };
const store = path.resolve(flag('--release-store', process.env.MANGEKYO_RELEASE_STORE ?? ''));
const sha = flag('--release', '584c0dc3c6b554e8d1888b7e2afbf88e2b8a3202');
const previousSha = flag('--previous', '10ef542a132a8ac445e6b9159dcc2807740baa3c');
const slot = flag('--slot', 'b'), port = Number(flag('--port', slot === 'a' ? 4336 : 4337));
const otherPort = Number(flag('--other-port', slot === 'a' ? 4337 : 4336));
if (!store) throw new Error('缺少 --release-store。');
if (!['a', 'b'].includes(slot)) throw new Error('--slot 只能是 a 或 b。');

async function adoption(commitSha, version, verificationFile, active) {
  if (!isCommitSha(commitSha)) throw new Error(`commitSha 无效：${commitSha}`);
  const releaseDir = path.join(store, 'releases', commitSha);
  if (!existsSync(path.join(releaseDir, 'surfaces/web/dist/index.html'))) throw new Error(`发布目录缺少已构建的 web：${releaseDir}`);
  if (!existsSync(path.join(releaseDir, 'release-meta.json')))
    await atomicWriteJson(path.join(releaseDir, 'release-meta.json'), {
      schemaVersion: 1, version, codename: commitSha.slice(0, 7), channel: 'stable', minSchemaVersion: 14,
      title: '既有发布（纳管）', highlights: [], fixes: [],
    });
  let verification = null;
  if (verificationFile) {
    const report = await readJson(path.resolve(verificationFile));
    const passes = (report.sha === commitSha || report.commitSha === commitSha) && !!report.gates && !report.failure;
    verification = { status: passes ? 'verified' : 'unverified', verifiedAt: report.verifiedAt ?? report.capturedAt ?? new Date().toISOString(), gates: { adopted: true, report: path.resolve(verificationFile), ...(report.gates ?? {}) } };
  }
  const manifest = existsSync(path.join(releaseDir, 'release-manifest.json')) && !verification
    ? await readJson(path.join(releaseDir, 'release-manifest.json'))
    : await packRelease({ releaseDir, commitSha, verification: verification ?? { status: 'unverified', verifiedAt: null, gates: { adopted: true } } });
  const check = await verifyRelease(releaseDir);
  return {
    releaseId: manifest.releaseId, commitSha, version: manifest.version, channel: manifest.channel, builtAt: manifest.builtAt, title: manifest.title,
    managementMode: 'readonly', manifestPath: path.relative(store, path.join(releaseDir, 'release-manifest.json')), maxSchemaVersion: manifest.maxSchemaVersion ?? null,
    verification: manifest.verification, temporalBuildId: manifest.temporalBuildId, verifiedNow: check.ok, releaseDir, active,
  };
}

const registry = await readRegistry(store);
if (registry.activeReleaseId && !args.includes('--force')) {
  console.log(JSON.stringify({ changed: false, reason: 'already_managed', activeReleaseId: registry.activeReleaseId }));
  process.exit(0);
}
const verificationFile = flag('--verification', path.join(store, 'logs/release-K1/release-K1-verification.json'));
const current = await adoption(sha, flag('--version', '0.11.0'), existsSync(verificationFile) ? verificationFile : null, true);
// the adopted release must serve its hashed assets through the same strict bridge layout as any future update
const bridge = await buildAssetsBridge({ store, targetReleaseId: current.releaseId, targetDist: path.join(current.releaseDir, 'surfaces/web/dist'), activeDist: null });
const previousExists = previousSha !== 'none' && existsSync(path.join(store, 'releases', previousSha, 'surfaces/web/dist/index.html'));
const previous = previousExists ? await adoption(previousSha, flag('--previous-version', '0.10.0'), null, false) : null;
const entry = ({ releaseId, commitSha, version, channel, builtAt, title, managementMode, manifestPath, verification, temporalBuildId, maxSchemaVersion }) =>
  ({ releaseId, commitSha, version, channel, builtAt, title, managementMode, manifestPath, verification, temporalBuildId, maxSchemaVersion });
const other = slot === 'a' ? 'b' : 'a';
await writeRegistry(store, {
  schemaVersion: 1, activeSlot: slot, activeReleaseId: current.releaseId, previousReleaseId: previous?.releaseId ?? null,
  slots: {
    [slot]: { releaseId: current.releaseId, webPort: port, state: 'active', labels: { web: flag('--web-label', undefined), worker: flag('--worker-label', undefined) } },
    [other]: { releaseId: null, webPort: otherPort, state: 'empty' },
  },
  releases: { ...registry.releases, [current.releaseId]: entry(current), ...(previous ? { [previous.releaseId]: entry(previous) } : {}) },
});
await fs.mkdir(path.join(store, 'logs'), { recursive: true });
console.log(JSON.stringify({ changed: true, store, activeReleaseId: current.releaseId, activeSlot: slot, previousReleaseId: previous?.releaseId ?? null,
  activeVerifiedNow: current.verifiedNow, previousVerifiedNow: previous?.verifiedNow ?? null, bridge: bridge.files,
  previousRollbackReady: !!previous && previous.verifiedNow && previous.verification.status === 'verified' }, null, 2));

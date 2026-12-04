#!/usr/bin/env node
// Build release-manifest.json for one built release directory and register it in <releaseStore>/releases.json.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, assetsManifest, isCommitSha, kernelSchemaVersion, parseReleaseMeta, readJson, sha256File, shortSha } from '../../executors/release-updater/manifest.ts';
import { readRegistry, writeRegistry } from '../../executors/release-updater/state.ts';

const args = process.argv.slice(2);
const flag = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; };

async function resolveBuildId(releaseDir, explicit) {
  const fromEnv = process.env.MANGEKYO_BUILD_ID;
  if (explicit) return explicit;
  if (fromEnv) return fromEnv;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "import{sourceBuildId}from'../host-core/build.ts';console.log(await sourceBuildId())"],
    { cwd: path.join(releaseDir, 'runtime/companion'), encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`无法计算 Temporal buildId（请在发布目录安装依赖或传 --build-id）：${result.stderr.slice(0, 200)}`);
  return result.stdout.trim();
}

export async function packRelease({ releaseDir, commitSha, verification = null, buildId: explicitBuild = undefined }) {
  if (!isCommitSha(commitSha)) throw new Error(`commitSha 无效：${commitSha}`);
  const meta = parseReleaseMeta(await readJson(path.join(releaseDir, 'release-meta.json')));
  const dist = path.join(releaseDir, 'surfaces/web/dist');
  const assets = await assetsManifest(dist);
  // The build itself is the authority on which kernel schema it can start on; release-meta may only pin it explicitly.
  const maxSchemaVersion = meta.maxSchemaVersion ?? await kernelSchemaVersion(releaseDir);
  if (!maxSchemaVersion) throw new Error('无法确定本构建可冷启的 maxSchemaVersion（kernel 探测失败），拒绝打包。');
  const manifest = {
    schemaVersion: 1, releaseId: `${meta.version}+${shortSha(commitSha)}`, commitSha, version: meta.version, channel: meta.channel,
    codename: meta.codename, temporalBuildId: await resolveBuildId(releaseDir, explicitBuild), builtAt: new Date().toISOString(), minSchemaVersion: meta.minSchemaVersion,
    maxSchemaVersion,
    title: meta.title, highlights: meta.highlights, fixes: meta.fixes,
    artifacts: {
      webDist: 'surfaces/web/dist', assetCount: assets.entries.length, indexHtmlSha256: await sha256File(path.join(dist, 'index.html')),
      offlineShellSha256: await sha256File(path.join(dist, 'offline-shell.js')).catch(() => ''),
      assetsManifestSha256: assets.digest,
    },
    verification: verification ?? { status: 'unverified', verifiedAt: null, gates: {} },
  };
  await atomicWriteJson(path.join(releaseDir, 'release-manifest.json'), manifest);
  return manifest;
}

function readVerification(file) {
  if (!file) return null;
  return readJson(path.resolve(file)).catch(error => { throw new Error(`读取验收报告失败：${error}`); });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const releaseDir = path.resolve(flag('--release-dir', ''));
  const store = flag('--release-store') ? path.resolve(flag('--release-store')) : null;
  if (!flag('--release-dir')) throw new Error('用法：pack-release.mjs --release-dir <已构建发布目录> [--release-store <store>] [--verification <json>] [--commit-sha <sha>] [--build-id <id>]');
  if (!store && !flag('--no-register')) throw new Error('缺少 --release-store（或显式 --no-register）。');
  const commitSha = flag('--commit-sha') ?? process.env.MANGEKYO_COMMIT_SHA
    ?? spawnSync('git', ['rev-parse', 'HEAD'], { cwd: releaseDir, encoding: 'utf8' }).stdout.trim();
  const report = await readVerification(flag('--verification'));
  const verified = report && (report.status === 'verified' || (report.sha === commitSha || report.commitSha === commitSha) && report.gates && !report.failure);
  const verification = report ? { status: verified ? 'verified' : 'unverified', verifiedAt: report.verifiedAt ?? report.capturedAt ?? new Date().toISOString(), gates: report.gates ?? {} } : null;
  const manifest = await packRelease({ releaseDir, commitSha, verification });
  if (store) {
    const registry = await readRegistry(store);
    registry.releases[manifest.releaseId] = {
      releaseId: manifest.releaseId, commitSha, version: manifest.version, channel: manifest.channel, builtAt: manifest.builtAt, title: manifest.title,
      managementMode: 'managed', manifestPath: path.relative(store, path.join(releaseDir, 'release-manifest.json')), maxSchemaVersion: manifest.maxSchemaVersion,
      verification: manifest.verification, temporalBuildId: manifest.temporalBuildId,
    };
    await writeRegistry(store, registry);
  }
  console.log(JSON.stringify({ releaseId: manifest.releaseId, commitSha, temporalBuildId: manifest.temporalBuildId, maxSchemaVersion: manifest.maxSchemaVersion, assets: manifest.artifacts.assetCount, verification: manifest.verification.status, store }));
}

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dir, '../../../..');
const CORPUS = JSON.parse(readFileSync(path.join(__dir, '../fixtures/redteam-corpus.json'), 'utf8'));

function walkAssets(dir, prefix = '') {
  const out = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${d.name}` : d.name;
    const full = path.join(dir, d.name);
    if (d.isDirectory()) out.push(...walkAssets(full, rel));
    else if (d.isFile()) out.push({ rel, full });
  }
  return out;
}

export function analyzeDistBundle(distDir, caps = CORPUS.thresholds.bundle) {
  const swPath = path.join(distDir, 'offline-shell.js'), assetsDir = path.join(distDir, 'assets');
  if (!existsSync(swPath) || !existsSync(assetsDir)) throw new Error(`Missing dist artifacts in ${distDir}`);
  const m = readFileSync(swPath, 'utf8').match(/precacheAssets\s*=\s*(\[[^\]]*\])/);
  if (!m) throw new Error('precacheAssets not found in offline-shell.js');
  const precacheAssets = JSON.parse(m[1]);
  const precacheSet = new Set(precacheAssets.map(p => p.replace(/^\//, '')));
  const swPrecacheBytes = precacheAssets.reduce((sum, rel) => {
    const f = path.join(distDir, rel.replace(/^\//, ''));
    return sum + (existsSync(f) ? statSync(f).size : 0);
  }, 0);
  let entryJsGz = 0, entryJsRaw = 0, maxLazyChunkGz = 0, totalCssGz = 0;
  for (const { rel, full } of walkAssets(assetsDir)) {
    const buf = readFileSync(full);
    const gz = gzipSync(buf).length;
    if (rel.endsWith('.js')) {
      if (precacheSet.has(`assets/${rel}`) || /^index-.*\.js$/.test(path.basename(rel))) { entryJsGz += gz; entryJsRaw += buf.length; }
      else if (gz > maxLazyChunkGz) maxLazyChunkGz = gz;
    } else if (rel.endsWith('.css')) totalCssGz += gz;
  }
  const violations = [];
  if (entryJsGz > caps.maxEntryJsGz) violations.push(`entryJsGz ${entryJsGz} > ${caps.maxEntryJsGz}`);
  if (entryJsRaw > caps.maxEntryJsRaw) violations.push(`entryJsRaw ${entryJsRaw} > ${caps.maxEntryJsRaw}`);
  if (maxLazyChunkGz > caps.maxLazyChunkGz) violations.push(`maxLazyChunkGz ${maxLazyChunkGz} > ${caps.maxLazyChunkGz}`);
  if (totalCssGz > caps.maxTotalCssGz) violations.push(`totalCssGz ${totalCssGz} > ${caps.maxTotalCssGz}`);
  if (swPrecacheBytes > caps.maxSwPrecacheBytes) violations.push(`swPrecacheBytes ${swPrecacheBytes} > ${caps.maxSwPrecacheBytes}`);
  return { ok: violations.length === 0, distDir, entryJsGz, entryJsRaw, maxLazyChunkGz, totalCssGz, swPrecacheBytes, precacheCount: precacheAssets.length, violations };
}

export async function runBundleGovernance({ mode = 'dry-run', distDir } = {}) {
  const caps = CORPUS.thresholds.bundle;
  const realDist = distDir || path.join(REPO_ROOT, 'surfaces/web/dist');
  let targetDist = realDist, tempDist = null, usedSyntheticDist = false;
  if (!existsSync(path.join(realDist, 'offline-shell.js'))) {
    if (mode === 'live') throw new Error(`Live bundle governance requires built dist at ${realDist}`);
    tempDist = mkdtempSync(path.join(os.tmpdir(), 'mangekyo-dist-rt-'));
    mkdirSync(path.join(tempDist, 'assets'), { recursive: true });
    for (const [rel, text] of Object.entries(CORPUS.bundle.syntheticDistFixture.files)) writeFileSync(path.join(tempDist, rel), text);
    targetDist = tempDist;
    usedSyntheticDist = true;
  }
  try {
    const bundle = analyzeDistBundle(targetDist, caps);
    const structureOut = execFileSync('node', ['scripts/check-structure.mjs'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    const budget = JSON.parse(execFileSync('node', ['scripts/check-test-budget.mjs'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim());
    const structureOk = structureOut.startsWith('check-structure: OK');
    const budgetOk = typeof budget.ratio === 'number' && budget.ratio < caps.maxTestBudgetRatio;
    const violations = [...bundle.violations, ...(!structureOk ? ['structure check failed'] : []), ...(!budgetOk ? [`test-budget ratio ${budget.ratio} >= ${caps.maxTestBudgetRatio}`] : [])];
    return { ok: violations.length === 0, gate: 'bundle', mode, usedSyntheticDist, bundle, structureOk, budget, violations };
  } finally {
    if (tempDist) rmSync(tempDist, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv.includes('--live') || process.argv[process.argv.indexOf('--mode') + 1] === 'live' ? 'live' : 'dry-run';
  const r = await runBundleGovernance({ mode });
  console.log(JSON.stringify(r));
  if (!r.ok) process.exit(1);
}

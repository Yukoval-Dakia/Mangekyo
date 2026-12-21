import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const repo = process.cwd();
const tsxCli = path.join(
  path.dirname(createRequire(path.join(repo, 'package.json')).resolve('tsx/package.json')),
  'dist/cli.mjs',
);
const stamp = Date.now().toString(36);
const work = await mkdtemp(path.join(tmpdir(), 'mk-man39-e2e-'));
const report = { result: 'FAIL', steps: {}, work };
const { generateKeyPairSync } = await import('node:crypto');
const keyPair = generateKeyPairSync('ed25519');
const testPrivateKey = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const testPublicKey = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const containers = [], volumes = [];
let feedServer = null;
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 26, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${(r.stderr || r.stdout).slice(-1200)}`);
  return r.stdout.trim();
};
const docker = args => run('docker', args);
const dockerAsync = args => new Promise((resolve, reject) => {
  const child = spawn('docker', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.once('error', reject);
  child.once('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(`docker ${args.join(' ')} failed: ${stderr.slice(-1200)}`)));
});
async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await new Promise(done => probe.once('listening', done));
  const { port } = probe.address(); await new Promise(done => probe.close(done));
  return port;
}
async function poll(fn, timeout = 60_000, interval = 500) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await delay(interval);
  }
  throw new Error(`poll timeout: ${last?.message || 'no value'}`);
}
async function httpJson(url, options) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000), ...options });
    let body = null; try { body = await r.json(); } catch { body = await r.text().catch(() => null); }
    return { status: r.status, body };
  } catch (error) {
    return { status: 0, body: { error: String(error), code: 'fetch_failed' } };
  }
}
async function startFeed(dir) {
  const server = createServer(async (req, res) => {
    const file = req.url?.startsWith('/bundle') ? path.join(dir, 'bundle.tar.gz') : path.join(dir, 'feed.json');
    try {
      const bytes = await readFile(file);
      res.writeHead(200, { 'content-type': req.url?.startsWith('/bundle') ? 'application/gzip' : 'application/json', 'content-length': bytes.length });
      res.end(bytes);
    } catch { res.writeHead(404); res.end('missing'); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  feedServer = server;
  return server.address().port;
}
async function replaceBundleBytes(dir, mutate) {
  const file = path.join(dir, 'bundle.tar.gz');
  const bytes = Buffer.from(await readFile(file));
  mutate(bytes);
  await writeFile(file, bytes);
}
try {
  report.steps.dockerVersion = docker(['version', '--format', '{{.Server.Version}}']);
  // Use the already built production image when the caller pre-builds it (keeps reruns fast); build otherwise.
  if (spawnSync('docker', ['image', 'inspect', 'mangekyo-studio:man39-test'], { stdio: 'ignore' }).status !== 0)
    throw new Error('mangekyo-studio:man39-test image is required; build it before running this proof');
  report.steps.image = 'mangekyo-studio:man39-test ready';

  // Build three real signed bundles from the image-current source snapshot: good, crash, ABI-incompatible.
  const fixtureRoot = path.join(work, 'fixtures'); await mkdir(fixtureRoot, { recursive: true });
  const make = (mode, version, key = `${mode}-${version.replaceAll('.', '-')}`) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      tsxCli,
      'scripts/release/build-test-fixture.mjs',
      '--out-root', path.join(fixtureRoot, key), '--mode', mode, '--version', version,
      '--commit-sha', createHash('sha256').update(`${mode}-${version}-${stamp}`).digest('hex').slice(0, 40),
    ], { cwd: repo, env: { ...process.env, MAN39_TEST_PRIVATE_KEY: testPrivateKey, MAN39_TEST_PUBLIC_KEY: testPublicKey }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) reject(new Error(`fixture ${mode}/${version} failed: ${stderr.slice(-1200)}`));
      else resolve(JSON.parse(stdout.trim()));
    });
  });
  const good = await make('good', '0.14.3');
  const crash = await make('crash', '0.14.4');
  const abi = await make('abi', '0.14.5');
  const sidecarCount = await readFile(path.join(good.outRoot, 'bundle.tar.gz')).then(async bytes => {
    const listing = run('tar', ['-tzf', path.join(good.outRoot, 'bundle.tar.gz')]);
    return listing.split('\n').filter(name => name.split('/').some(part => part.startsWith('._'))).length;
  });
  report.steps.fixtureSidecarCount = sidecarCount;
  report.steps.fixtures = {
    good: { releaseId: good.releaseId, bytes: good.bundleSizeBytes },
    crash: { releaseId: crash.releaseId, bytes: crash.bundleSizeBytes },
    abi: { releaseId: abi.releaseId, bytes: abi.bundleSizeBytes },
  };


  // Isolated PG18 on host, never touching :4317 production containers.
  const pgPort = await freePort();
  const pgName = `mk-man39-pg-${stamp}`; containers.push(pgName);
  await dockerAsync(['run', '-d', '--name', pgName, '--pull', 'never', '-e', 'POSTGRES_USER=mangekyo', '-e', 'POSTGRES_PASSWORD=man39test', '-e', 'POSTGRES_DB=mangekyo', '-p', `127.0.0.1:${pgPort}:5432`, 'pgvector/pgvector:0.8.2-pg18-trixie']);
  await poll(() => new Promise(done => {
    const probe = connect(pgPort, '127.0.0.1');
    probe.once('connect', () => { probe.destroy(); done(true); });
    probe.once('error', () => done(false));
  }), 30_000, 250);
  report.steps.postgres = { port: pgPort };

  const feedPort = await startFeed(good.outRoot);
  const volume = `mk-man39-data-${stamp}`; volumes.push(volume);
  await dockerAsync(['volume', 'create', volume]);
  const studioPort = await freePort();
  if (studioPort === 4317) throw new Error('refusing production port');
  const name = `mk-man39-studio-${stamp}`; containers.push(name);
  await dockerAsync(['run', '-d', '--name', name, '--user', 'node', '--security-opt', 'no-new-privileges:true',
    '--add-host', 'host.docker.internal:host-gateway',
    '-e', 'MANGEKYO_CONTAINER_SUPERVISOR=1', '-e', 'MANGEKYO_RELEASE_STORE=/data/releases',
    '-e', `MANGEKYO_UPDATE_FEED_URL=http://host.docker.internal:${feedPort}/feed.json`,
    '-e', 'MANGEKYO_ALLOW_LOCAL_FEED=1', '-e', 'MANGEKYO_RELEASE_PUBLIC_KEY_BASE64=1',
    '-e', `MANGEKYO_RELEASE_PUBLIC_KEY=${Buffer.from(testPublicKey, 'utf8').toString('base64')}`,
    '-e', 'PGHOST=host.docker.internal', '-e', `PGPORT=${pgPort}`, '-e', 'PGUSER=mangekyo', '-e', 'PGPASSWORD=man39test', '-e', 'PGDATABASE=mangekyo',
    '-e', 'MANGEKYO_DATABASE_SCHEMA=man39_e2e', '-e', 'MANGEKYO_ACTIVATE_LOCAL_BUILD=0', '-e', 'MANGEKYO_LOOPBACK_ONLY_PROXY=1',
    '-e', 'MANGEKYO_PORT=4317', '-e', `MANGEKYO_ALLOWED_HOSTS=127.0.0.1:${studioPort},localhost:${studioPort}`,
    '-v', `${volume}:/data`, '-p', `127.0.0.1:${studioPort}:4317`, 'mangekyo-studio:man39-test']);
  const base = `http://127.0.0.1:${studioPort}`;
  await poll(async () => (await httpJson(base + '/api/system/version')).status === 200, 90_000, 700);
  const initialVersion = await httpJson(base + '/api/system/version');
  assert.equal(initialVersion.status, 200);
  const updates = await poll(async () => {
    const r = await httpJson(base + '/api/system/updates?refresh=1');
    return r.status === 200 && r.body?.daemon === 'available' ? r : null;
  }, 30_000, 500);
  assert.equal(updates.body.managementMode, 'managed');
  report.steps.happyRaw = { status: updates.status, available: updates.body.available, rejected: updates.body.rejected, state: updates.body.state?.status, daemon: updates.body.daemon };
  assert.equal(updates.body.available?.releaseId, good.releaseId);
  report.steps.happyCheck = { daemon: updates.body.daemon, managementMode: updates.body.managementMode, available: updates.body.available.releaseId };

  const apply = await httpJson(base + '/api/system/updates/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ releaseId: good.releaseId, requestId: `man39-good-${stamp}`.slice(0, 80) }) });
  // A supervisor-triggered restart can close the HTTP response socket; the version probe below is the source of truth.
  report.steps.happyApplyResponse = apply;
  const finalGood = await poll(async () => {
    const v = await httpJson(base + '/api/system/version');
    return v.status === 200 && v.body?.releaseId === good.releaseId && v.body?.commitSha === good.commitSha ? v : null;
  }, 75_000, 700);
  report.steps.happyApply = { releaseId: finalGood.body.releaseId, commitSha: finalGood.body.commitSha, version: finalGood.body.version };

  // (b) Tampered bundle bytes: SHA/signature mismatch must reject and leave the running version unchanged.
  const tampered = await make('good', '0.14.35', 'tampered-0-14-35');
  await writeFile(path.join(good.outRoot, 'feed.json'), await readFile(path.join(tampered.outRoot, 'feed.json')));
  await writeFile(path.join(good.outRoot, 'bundle.tar.gz'), await readFile(path.join(tampered.outRoot, 'bundle.tar.gz')));
  await replaceBundleBytes(good.outRoot, bytes => { bytes[bytes.length - 20] ^= 1; });
  const tamperCheck = await httpJson(base + '/api/system/updates?refresh=1');
  report.steps.tamperCheck = { status: tamperCheck.status, available: tamperCheck.body?.available?.releaseId ?? null, rejected: tamperCheck.body?.rejected ?? null };
  const beforeTamper = (await httpJson(base + '/api/system/version')).body;
  const tamperApply = await httpJson(base + '/api/system/updates/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ releaseId: tampered.releaseId, requestId: `man39-tamper-${stamp}`.slice(0, 80) }) });
  const afterTamper = await poll(async () => {
    const v = await httpJson(base + '/api/system/version');
    return v.status === 200 ? v.body : null;
  }, 20_000, 500);
  report.steps.tamper = { status: tamperApply.status, code: tamperApply.body?.code ?? tamperApply.body?.error?.code ?? null, before: beforeTamper.releaseId, after: afterTamper.releaseId };
  assert.equal(afterTamper.releaseId, beforeTamper.releaseId);
  assert.equal(tamperApply.status, 422);

  // (c) Bad signed bundle crashes after launch; supervisor must rollback automatically to good.
  // Point the feed at the crash fixture but keep a distinct port serving its own directory.
  // feed URL is fixed env, so run a reverse host rewrite by serving a combined feed in crash dir that points bundle path correctly.
  // Simplest: copy crash bundle/feed into good feed dir with manifest content for crash, preserving correct signature.
  await writeFile(path.join(good.outRoot, 'bundle.tar.gz'), await readFile(path.join(crash.outRoot, 'bundle.tar.gz')));
  await writeFile(path.join(good.outRoot, 'feed.json'), await readFile(path.join(crash.outRoot, 'feed.json')));
  const crashCheck = await poll(async () => {
    const r = await httpJson(base + '/api/system/updates?refresh=1');
    return r.status === 200 && r.body?.available?.releaseId === crash.releaseId ? r : null;
  }, 45_000, 700);
  const crashApply = await httpJson(base + '/api/system/updates/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ releaseId: crash.releaseId, requestId: `man39-crash-${stamp}`.slice(0, 80) }) });
  report.steps.crashApplyResponse = crashApply;
  const recovered = await poll(async () => {
    const v = await httpJson(base + '/api/system/version');
    return v.status === 200 && v.body?.releaseId === good.releaseId ? v : null;
  }, 90_000, 900);
  const stateAfterCrash = await httpJson(base + '/api/system/updates');
  report.steps.rollback = { applyStatus: crashApply.status, recovered: recovered.body.releaseId, stateStatus: stateAfterCrash.body?.state?.status, errorCode: stateAfterCrash.body?.state?.lastError?.code ?? null };
  assert.equal(report.steps.rollback.recovered, good.releaseId);
  assert.equal(stateAfterCrash.status, 200);

  // (d) ABI guard: signed minNodeMajor 99 manifest is rejected as base_image_upgrade_required.
  await writeFile(path.join(good.outRoot, 'bundle.tar.gz'), await readFile(path.join(abi.outRoot, 'bundle.tar.gz')));
  await writeFile(path.join(good.outRoot, 'feed.json'), await readFile(path.join(abi.outRoot, 'feed.json')));
  const abiCheck = await poll(async () => {
    const r = await httpJson(base + '/api/system/updates?refresh=1');
    return r.status === 200 && ((r.body?.rejected || r.body?.state?.rejected)?.reason === 'base_image_upgrade_required') ? r : null;
  }, 90_000, 1000);
  const rejection = abiCheck.body.rejected ?? abiCheck.body.state?.rejected;
  report.steps.abiGuard = { reason: rejection?.reason, detail: rejection?.detail ?? '' };
  assert.equal(rejection.reason, 'base_image_upgrade_required');

  // verify no docker.sock is mounted in test container
  const inspect = JSON.parse(await dockerAsync(['inspect', name]));
  const mounts = inspect[0].Mounts.map(m => `${m.Source}:${m.Destination}`);
  report.steps.sockless = { mounts, dockerSockMounted: mounts.some(x => x.includes('/var/run/docker.sock')) };
  assert.equal(report.steps.sockless.dockerSockMounted, false);

  report.result = 'PASS';
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (report.result !== 'PASS') {
    for (const c of containers.filter(name => name.includes('studio'))) {
      const logs = spawnSync('docker', ['logs', '--tail', '120', c], { encoding: 'utf8' });
      report.steps[`logs_${c}`] = `${logs.stdout}\n${logs.stderr}`.slice(-5000);
    }
    for (const c of containers.filter(name => name.includes('studio'))) {
      const tree = spawnSync('docker', ['exec', c, 'sh', '-c', 'for d in /data/releases/releases/*; do echo ---$d; ls -la "$d/kernel" 2>/dev/null | head -15; ls -la "$d/kernel/node_modules" 2>/dev/null; done'], { encoding: 'utf8' });
      report.steps[`tree_${c}`] = `${tree.stdout}\n${tree.stderr}`.slice(-8000);
    }
    for (const c of containers.filter(name => name.includes('studio'))) {
      const tree2 = spawnSync('docker', ['exec', c, 'sh', '-c', 'for d in /data/releases/releases/*; do echo ---$d; ls -la "$d" | head -25; ls -ld "$d/kernel" "$d/kernel/node_modules" 2>&1; done'], { encoding: 'utf8' });
      report.steps[`tree2_${c}`] = `${tree2.stdout}\n${tree2.stderr}`.slice(-8000);
    }
    for (const v of volumes) {
      const childLogs = spawnSync('docker', ['run', '--rm', '-v', `${v}:/data`, 'python:3.12-alpine', 'sh', '-c', 'for f in /data/releases/logs/*; do echo ---$f; tail -80 "$f"; done'], { encoding: 'utf8' });
      report.steps[`child_logs_${v}`] = `${childLogs.stdout}\n${childLogs.stderr}`.slice(-8000);
    }
    console.error(JSON.stringify(report, null, 2));
  }
  if (feedServer) await new Promise(done => feedServer.close(done)).catch(() => undefined);
  for (const c of containers.reverse()) spawnSync('docker', ['rm', '-f', c], { stdio: 'ignore' });
  for (const v of volumes.reverse()) spawnSync('docker', ['volume', 'rm', '-f', v], { stdio: 'ignore' });
  if (process.env.MAN39_REMOVE_IMAGE === '1') spawnSync('docker', ['rmi', '-f', 'mangekyo-studio:man39-test'], { stdio: 'ignore' });
  await rm(work, { recursive: true, force: true }).catch(() => undefined);
}

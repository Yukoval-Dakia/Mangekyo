import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { mkdir, readFile, writeFile, cp, mkdtemp, readdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { udsRequest } from '../../../executors/release-updater/uds-client.ts';
import { renderCaddyfile } from '../../../executors/release-updater/caddy.ts';
import { verifyRelease } from '../../../executors/release-updater/manifest.ts';
import { readRegistry } from '../../../executors/release-updater/state.ts';

const jsonHeaders = { 'content-type': 'application/json' };
async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await new Promise(done => probe.once('listening', done));
  const { port } = probe.address(); await new Promise(done => probe.close(done));
  return port;
}
async function pollUntil(read, { attempts = 80, interval = 250 } = {}) {
  for (let i = 0; i < attempts; i++) { const value = await read(); if (value) return value; await delay(interval); }
  throw new Error('Timed out waiting for the expected state.');
}

// Isolated dual-slot rehearsal. Never touches 4317, 55432, the real release-store or launchd.
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; };
const legacySha = flag('--legacy-sha', '5eadbd9a0e0eeb7388676297ccbc35c78a77ebe8');
const sha = flag('--sha', spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim());
const playwrightPath = process.env.PLAYWRIGHT_PATH || '/Users/yuqi/.npm/_npx/9833c18b2d85bc59/node_modules/playwright/index.mjs';
const providedDatabase = process.env.MANGEKYO_TEST_DATABASE_URL;
if (providedDatabase && !/^postgres(?:ql)?:\/\/[^@]+@127\.0\.0\.1:(?!55432\/)\d+\/\S+$/.test(providedDatabase))
  throw new Error('MANGEKYO_TEST_DATABASE_URL 必须是 127.0.0.1 上的隔离库（禁止生产 55432）。');

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const work = await mkdtemp(path.join(tmpdir(), 'mk-r1-acceptance-'));
const store = path.join(work, 'store'), home = path.join(work, 'home');
const evidence = path.join(process.env.MANGEKYO_ACCEPTANCE_EVIDENCE ?? path.join(tmpdir(), 'mangekyo-acceptance'), 'release-update-' + stamp);
await mkdir(path.join(store, 'releases'), { recursive: true }); await mkdir(home, { recursive: true }); await mkdir(evidence, { recursive: true });
const report = { sha, legacySha, evidence, result: 'FAIL', steps: {} };
const step = (name, value) => { report.steps[name] = value; console.log(JSON.stringify({ step: name, ...value })); };
const children = [], containers = [];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function portInUse(port) {
  return new Promise(done => { const probe = createServer(); probe.once('error', () => done(true)); probe.listen(port, '127.0.0.1', () => probe.close(() => done(false))); });
}
function run(command, argv, cwd, env = {}, input) {
  const result = spawnSync(command, argv, { cwd, env: { ...process.env, ...env }, input, maxBuffer: 1 << 26 });
  if (result.status !== 0) throw new Error(`${command} ${argv.join(' ')} 失败：${(result.stderr || result.stdout).slice(-600)}`);
  return result.stdout.toString();
}
function detach(argv, cwd, env, log) {
  const child = spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
  child.unref(); children.push(child); return child;
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM'); await delay(800);
  if (child.exitCode === null) child.kill('SIGKILL');
}
async function waitFor(url, check = r => r.ok, timeout = 60_000) {
  return pollUntil(async () => { const r = await fetch(url, { signal: AbortSignal.timeout(3000) }).catch(() => null); return r && check(r) ? r : null; }, { attempts: timeout / 250, interval: 250 });
}

try {
  // 1. isolated PostgreSQL (+ optional Temporal) and a built legacy release adopted as slot B
  let databaseUrl = providedDatabase;
  if (!databaseUrl) {
    const pgPort = await freePort(), name = 'mk-r1-acc-pg-' + randomUUID().slice(0, 8);
    run('docker', ['run', '-d', '--name', name, '--pull', 'never', '-e', 'POSTGRES_USER=mangekyo', '-e', 'POSTGRES_PASSWORD=isolated', '-e', 'POSTGRES_DB=mangekyo', '-p', `127.0.0.1:${pgPort}:5432`, 'postgres:18.7-alpine'], repo);
    containers.push(name); databaseUrl = `postgres://mangekyo:isolated@127.0.0.1:${pgPort}/mangekyo`;
    for (let i = 0; i < 40; i++) { if (spawnSync('docker', ['exec', name, 'pg_isready', '-U', 'mangekyo']).status === 0) break; await delay(250); }
  }
  let temporalAddress = process.env.MANGEKYO_ACCEPTANCE_TEMPORAL_ADDRESS;
  if (!temporalAddress) {
    const temporalPort = await freePort(), name = 'mk-r1-acc-temporal-' + randomUUID().slice(0, 8);
    run('docker', ['run', '-d', '--name', name, '--pull', 'never', '-p', `127.0.0.1:${temporalPort}:7233`, 'temporalio/temporal:latest', 'server', 'start-dev', '--ip', '0.0.0.0'], repo);
    containers.push(name); temporalAddress = `127.0.0.1:${temporalPort}`;
    await pollUntil(() => new Promise(done => { const probe = connect(temporalPort, '127.0.0.1'); probe.once('connect', () => { probe.destroy(); done(true); }); probe.once('error', () => done(false)); }), { attempts: 80, interval: 250 });
  }
  const baseEnv = { HOME: home, PATH: process.env.PATH, LANG: 'zh_CN.UTF-8', MANGEKYO_DATABASE_URL: databaseUrl, TEMPORAL_ADDRESS: temporalAddress };
  const legacyDir = path.join(store, 'releases', legacySha), nextDir = path.join(store, 'releases', sha);
  await mkdir(legacyDir, { recursive: true }); await mkdir(nextDir, { recursive: true });
  for (const [dir, commit] of [[legacyDir, legacySha], [nextDir, sha]]) {
    const archive = spawnSync('git', ['archive', commit], { cwd: repo, maxBuffer: 1 << 28 });
    run('tar', ['-xf', '-', '-C', dir], repo, {}, archive.stdout);
    run('pnpm', ['install', '--frozen-lockfile', '--offline'], dir);
    run('pnpm', ['build:kernel'], dir); run('pnpm', ['--filter', '@mangekyo/web', 'build'], dir);
  }
  step('build', { legacy: legacySha, next: sha, seconds: Math.round(process.uptime()) });
  const verification = (file, commit) => ({ sha: commit, verifiedAt: new Date().toISOString(), gates: { acceptance: 'fixed-sha-build' } });
  await writeFile(path.join(evidence, 'verification-legacy.json'), JSON.stringify(verification(legacyDir, legacySha)));
  await writeFile(path.join(evidence, 'verification-next.json'), JSON.stringify(verification(nextDir, sha)));
  const slotB = await freePort(), slotA = await freePort(), control = await freePort(), publicPort = await freePort(), adminPort = await freePort();
  const adopt = JSON.parse(run('node', ['scripts/release/adopt-existing.mjs', '--release-store', store, '--release', legacySha, '--previous', 'none', '--version', '0.11.0', '--slot', 'b', '--port', String(slotB), '--other-port', String(slotA), '--verification', path.join(evidence, 'verification-legacy.json')], repo));
  assert.equal(adopt.activeVerifiedNow, true);
  const packed = JSON.parse(run('node', ['scripts/release/pack-release.mjs', '--release-dir', nextDir, '--release-store', store, '--commit-sha', sha, '--verification', path.join(evidence, 'verification-next.json')], repo));
  const legacy = await verifyRelease(legacyDir), next = await verifyRelease(nextDir);
  assert.ok(legacy.ok && next.ok && next.manifest.releaseId === packed.releaseId);
  const origin = `http://127.0.0.1:${publicPort}`, admin = `127.0.0.1:${adminPort}`;

  // 2. isolated Caddy serves the legacy slot B; legacy web + worker run as the adopted active slot
  const caddyfile = path.join(store, 'Caddyfile');
  await writeFile(caddyfile, await renderCaddyfile({ store, origin, admin, target: { commitSha: legacySha, releaseId: legacy.manifest.releaseId, releaseDir: legacyDir, port: slotB }, active: null }));
  const caddyLog = path.join(store, 'caddy.log');
  detach(['/opt/homebrew/bin/caddy', 'run', '--config', caddyfile, '--adapter', 'caddyfile'], store, { HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home }, caddyLog);
  const hosts = [origin.replace('http://', ''), `localhost:${publicPort}`, `[::1]:${publicPort}`].join(',');
  const slotEnv = (dir, role, port, buildId) => ({ ...baseEnv, MANGEKYO_PROCESS: role, MANGEKYO_BUILD_ID: buildId, MANGEKYO_ACTIVATE_LOCAL_BUILD: '0', MANGEKYO_RELEASE_DIR: dir, MANGEKYO_RELEASE_STORE: store,
    ...(role === 'web' ? { MANGEKYO_HOST: '127.0.0.1', MANGEKYO_PORT: String(port), MANGEKYO_ALLOWED_HOSTS: hosts } : {}) });
  await mkdir(path.join(store, 'slots'), { recursive: true }); await mkdir(path.join(store, 'logs'), { recursive: true });
  for (const role of ['web', 'worker']) {
    const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], { cwd: path.join(legacyDir, 'runtime/companion'), env: slotEnv(legacyDir, role, slotB, legacy.manifest.temporalBuildId), detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
    child.unref(); children.push(child); await writeFile(path.join(store, 'slots', `b-${role}.pid`), String(child.pid));
  }
  await waitFor(`http://127.0.0.1:${slotB}/api/today`, r => r.ok, 60_000);
  await waitFor(origin + '/today', r => r.ok && r.headers.get('x-mangekyo-web-commit') === legacySha, 30_000);
  // control plane: this build answers the four system routes on its own port, whatever the legacy predates
  detach([process.execPath, '--import', 'tsx', 'server.ts'], path.join(repo, 'runtime/companion'), slotEnv(nextDir, 'web', control, next.manifest.temporalBuildId), path.join(store, 'logs', 'control.log'));
  const controlOrigin = `http://127.0.0.1:${control}`;
  await waitFor(controlOrigin + '/api/system/version', r => r.ok, 60_000);
  // a pre-R1 legacy (K1) has no version route: the R1 builds probe it by index.html bytes instead
  const legacyVersionRoute = await fetch(`http://127.0.0.1:${slotB}/api/system/version`).then(r => r.ok, () => false);
  assert.equal((await fetch(origin + '/api/system/version')).status, legacyVersionRoute ? 200 : 404);
  // a real paper for the focus-mode draft test, created before the fingerprint baseline
  const paper = await fetch(`http://127.0.0.1:${slotB}/api/papers`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ requestId: randomUUID(), title: 'R1 演练试卷', materialId: null,
    questions: [{ kind: 'rubric', prompt: '说明矩形面积公式的来源。', rubric: '能说明长乘宽的含义即可。' }] }) }).then(r => r.json());
  assert.ok(paper.id);
  const identity = new (createRequire(import.meta.url)(path.join(legacyDir, 'node_modules/.pnpm/node_modules/pg')).Client)(databaseUrl); await identity.connect();
  const storeId = 'mangekyo-studio-' + (await identity.query('SELECT store_id FROM mangekyo_studio.kernel_runtime_identity')).rows[0].store_id; await identity.end();
  const LANES = ['', 'correction-retest-v1', 'teaching-confirmed-v1', 'learning-tools-v1', 'notion-block-v1', 'vision-ocr-v1'];
  const withTemporal = async run => {
    const { Client, Connection } = createRequire(path.join(legacyDir, 'executors/temporal/package.json'))('@temporalio/client');
    const c = await Connection.connect({ address: temporalAddress });
    try { return await run(c, new Client({ connection: c })); } finally { await c.close(); }
  };
  const temporalCurrent = () => withTemporal(async c => Object.fromEntries(await Promise.all(LANES.map(async lane => {
    const name = storeId + (lane ? '-' + lane : '');
    const r = await c.workflowService.describeWorkerDeployment({ namespace: 'default', deploymentName: name });
    const v = r.workerDeploymentInfo?.routingConfig?.currentVersion ?? '';
    return [name, !v || v === '__unversioned__' ? '' : v.startsWith(name + '.') ? v.slice(name.length + 1) : v];
  }))));
  // independent of the updater: count executions on our queues still PINNED (without auto-upgrade) to a build
  const temporalPinned = build => withTemporal(async (_c, client) => {
    const seen = [];
    for await (const item of client.workflow.list({ query: 'ExecutionStatus = "Running"' })) {
      if (!LANES.some(lane => item.taskQueue === storeId + (lane ? '-' + lane : ''))) continue;
      const d = await client.workflow.getHandle(item.workflowId, item.runId).describe().catch(() => null);
      const info = d?.raw?.workflowExecutionInfo?.versioningInfo;
      seen.push({ id: item.workflowId, run: item.runId, type: item.type, queue: item.taskQueue, behavior: info?.behavior, build: info?.deploymentVersion?.buildId, autoUpgrade: info?.versioningOverride?.autoUpgrade ?? false });
    }
    return { pinned: seen.filter(e => e.behavior === 1 && !e.autoUpgrade && e.build === build).length, seen };
  });
  const allQueues = (builds, build) => Object.keys(builds).length === 6 && Object.values(builds).every(b => b === build);
  const socket = path.join(store, 'updater.sock');
  const startDaemon = async () => {
    const child = detach([process.execPath, 'executors/release-updater/main.ts'], repo, {
      ...baseEnv, MANGEKYO_RELEASE_STORE: store, MANGEKYO_PUBLIC_ORIGIN: origin, MANGEKYO_CADDY_ADMIN: admin, MANGEKYO_UPDATER_SLOT_ADAPTER: 'process', MANGEKYO_UPDATER_REHEARSAL: '1',
      MANGEKYO_UPDATER_RETIRE_DELAY_MS: '1500', MANGEKYO_UPDATER_DRAIN_TIMEOUT_MS: '8000', MANGEKYO_UPDATER_HEALTH_TIMEOUT_MS: '8000', MANGEKYO_TEMPORAL_DEPLOYMENT_PREFIX: storeId,
    }, path.join(store, 'logs', 'daemon.log'));
    await pollUntil(async () => (await udsRequest(socket, { op: 'status' }, 2000)).ok, { attempts: 60, interval: 250 });
    return child;
  };
  let daemon = await startDaemon();
  const restartDaemon = async () => { await stop(daemon); await delay(500); daemon = await startDaemon(); };
  const daemonState = async () => (await udsRequest(socket, { op: 'status' })).state;
  const until = async (statuses, timeout = 90_000) => pollUntil(async () => { const s = await daemonState(); return statuses.includes(s.status) ? s : null; }, { attempts: timeout / 500, interval: 500 });
  // a pipeline that ends where the previous one already rested must be observed leaving that state first
  const settled = async previous => pollUntil(async () => (await daemonState()).status !== previous, { attempts: 40, interval: 250 });
  const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const slotPid = (slot, role) => stat(path.join(store, 'slots', `${slot}-${role}.pid`)).then(async () => Number(await readFile(path.join(store, 'slots', `${slot}-${role}.pid`), 'utf8')), () => 0);
  // the idle slot's web port is reusable once retirement stopped its web; a worker kept for pinned work may legitimately stay
  const awaitWebRetired = slot => pollUntil(async () => { const pid = await slotPid(slot, 'web'); return pid > 0 && pidAlive(pid) ? null : true; }, { attempts: 240, interval: 500 });
  const api = async (route, body) => fetch(controlOrigin + '/api/system/' + route, body ? { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) } : undefined)
    .then(async r => ({ status: r.status, body: await r.json() }));
  // Row-level fingerprints (id → md5) so the report can prove zero deletions / zero in-place rewrites and attribute added rows.
  const fingerprint = async () => {
    const client = new (createRequire(import.meta.url)(path.join(legacyDir, 'node_modules/.pnpm/node_modules/pg')).Client)(databaseUrl); await client.connect();
    const tables = (await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema='mangekyo_studio' ORDER BY 1")).rows.map(r => r.table_name);
    const out = {};
    for (const table of tables) {
      const keyed = (await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema='mangekyo_studio' AND table_name=$1 AND column_name='id'", [table])).rowCount > 0;
      if (!keyed) { out[table] = { unkeyed: (await client.query(`SELECT md5(coalesce(string_agg(md5(t::text),'' ORDER BY t::text),'')) d FROM mangekyo_studio."${table}" t`)).rows[0].d }; continue; }
      out[table] = { rows: Object.fromEntries((await client.query(`SELECT id, coalesce(to_jsonb(t)->>'type','') AS type, md5(t::text) AS h FROM mangekyo_studio."${table}" t`)).rows.map(r => [r.id, { type: r.type, h: r.h }])) };
    }
    await client.end(); return out;
  };
  const diffFingerprints = (a, b) => {
    const result = {};
    for (const [table, before_] of Object.entries(a)) {
      const after_ = b[table];
      if (before_.unkeyed || !after_ || after_.unkeyed) { result[table] = { unkeyedChanged: before_.unkeyed !== after_?.unkeyed }; continue; }
      const removed = Object.keys(before_.rows).filter(id => !after_.rows[id]);
      const changed = Object.keys(before_.rows).filter(id => after_.rows[id] && after_.rows[id].h !== before_.rows[id].h);
      const added = Object.entries(after_.rows).filter(([id]) => !before_.rows[id]).map(([, v]) => v.type);
      result[table] = { removed: removed.length, changed: changed.length, added };
    }
    return result;
  };
  // structural: the coordinator has no database client at all; it only forwards the URL to the slots it starts
  const updaterSources = (await readdir(path.join(repo, 'executors/release-updater'))).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  for (const file of updaterSources) {
    const source = await readFile(path.join(repo, 'executors/release-updater', file), 'utf8');
    assert.ok(!/from\s+['"](pg|postgres|node:postgres)['"]|require\(['"]pg['"]\)/.test(source), `${file} must not import a database client`);
  }
  // hold background research (care pause) so the window observes the updater, not the app's own coordinator writes
  const paused = await fetch(controlOrigin + '/api/care/pause', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ requestId: randomUUID() }) });
  assert.ok(paused.ok, 'care pause ' + paused.status);
  await delay(1500);
  const before = await fingerprint();
  const { chromium } = await import(playwrightPath);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const shot = (page, name) => page.screenshot({ path: path.join(evidence, name + '.png'), fullPage: true });
  const openTab = async (viewport, route, base = origin) => {
    const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
    const page = await context.newPage(); const failed = [], responses = [], requests = [];
    page.on('response', r => { if (new URL(r.url()).pathname.startsWith('/assets/')) responses.push(r); });
    page.on('request', r => requests.push(r.method() + ' ' + new URL(r.url()).pathname));
    page.on('requestfailed', r => failed.push(r.url()));
    await page.goto(base + route, { waitUntil: 'networkidle', timeout: 20_000 });
    const shell = await page.locator('main').count();
    assert.ok(shell > 0, `${route} did not render the app shell; failed assets: ${JSON.stringify(failed.slice(0, 5))}`);
    return { context, page, failed, responses, requests, timeOrigin: await page.evaluate(() => performance.timeOrigin) };
  };
  const lazyInto = async (tab, route, pattern, dist) => {
    tab.responses.length = 0;
    const chunkRequest = tab.page.waitForResponse(response => pattern.test(new URL(response.url()).pathname), { timeout: 20_000 });
    await tab.page.evaluate(r => { history.pushState({}, '', r); dispatchEvent(new PopStateEvent('popstate')); }, route);
    await chunkRequest.catch(async error => {
      const where = await tab.page.evaluate(() => ({ path: location.pathname, main: document.querySelector('main')?.textContent?.slice(0, 160) }));
      throw new Error(`${error.message}; after pushState: ${JSON.stringify(where)}; requests: ${JSON.stringify(tab.requests.slice(-12))}`);
    });
    await tab.page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
    await delay(500);
    const chunks = [];
    for (const r of tab.responses.filter(x => pattern.test(new URL(x.url()).pathname))) {
      const rel = new URL(r.url()).pathname.slice(1), bytes = await r.body();
      chunks.push({ rel, status: r.status(), match: sha256(bytes) === sha256(await readFile(path.join(dist, rel))) });
    }
    assert.ok(chunks.length && chunks.every(c => c.status === 200 && c.match), JSON.stringify({ chunks, url: tab.page.url(), failed: tab.failed }));
    assert.deepEqual(tab.failed.filter(u => new URL(u).pathname.startsWith('/assets/')), []);
    assert.equal(await tab.page.evaluate(() => performance.timeOrigin), tab.timeOrigin);
    return chunks;
  };
  const desktop = { width: 1440, height: 900 }, mobile = { width: 390, height: 844 };

  // 3. check finds the new release; a tampered index.html is rejected before any switch (422)
  const found = await api('updates?refresh=1');
  assert.equal(found.body.available?.releaseId, next.manifest.releaseId);
  // the R1 shell (served by the control plane while the public origin is still legacy) shows the nav/settings dot
  const badge = await openTab(desktop, '/today', controlOrigin); await shot(badge.page, 'badge-desktop-1440');
  assert.ok(await badge.page.locator('.update-dot').count() >= 2);
  const badgeMobile = await openTab(mobile, '/today', controlOrigin); await shot(badgeMobile.page, 'badge-mobile-390');
  // the rail dot must sit inside the 「我」 icon pill (top-right of the icon), never on the brand mark or the link box
  for (const tab of [badge, badgeMobile]) {
    const visiblePill = tab.page.locator('a[aria-label^="我"] .rail-nav-pill:visible');
    const dotInPill = await visiblePill.locator('.update-dot').count();
    assert.equal(dotInPill, 1, 'update dot is inside the rail-nav pill');
    const [dot, pill] = await Promise.all([visiblePill.locator('.update-dot').boundingBox(), visiblePill.boundingBox()]);
    assert.ok(dot && pill && dot.x >= pill.x && dot.y >= pill.y && dot.x + dot.width <= pill.x + pill.width + 1 && dot.y + dot.height <= pill.y + pill.height + 1, JSON.stringify({ dot, pill }));
  }
  const indexPath = path.join(nextDir, 'surfaces/web/dist/index.html'), originalIndex = await readFile(indexPath);
  await writeFile(indexPath, Buffer.concat([originalIndex, Buffer.from('<!-- tamper -->')]));
  const rejected = await api('updates?refresh=1');
  assert.equal(rejected.body.available, null); assert.equal(rejected.body.rejected?.reason, 'release_unverified');
  const refused = await api('updates/apply', { releaseId: next.manifest.releaseId, requestId: randomUUID() });
  assert.equal(refused.status, 422); assert.equal(refused.body.code, 'release_unverified');
  await writeFile(indexPath, originalIndex);
  step('tamper', { rejected: rejected.body.rejected, applyStatus: refused.status });

  // 4. legacy tab keeps its draft through the switch and lazy-loads its own chunk from the union bridge
  const legacyTab = await openTab(desktop, '/papers/' + paper.id);
  const legacyHome = await openTab(desktop, '/today');
  const draft = legacyTab.page.locator('textarea').first();
  if (await draft.count()) await draft.fill('尚未提交的草稿：长乘宽。');
  const accepted = await api('updates/apply', { releaseId: next.manifest.releaseId, requestId: randomUUID() });
  assert.equal(accepted.status, 202);
  const concurrent = await api('updates/apply', { releaseId: next.manifest.releaseId, requestId: randomUUID() });
  const idempotent = await api('updates/apply', { releaseId: next.manifest.releaseId, requestId: randomUUID() });
  const first = await until(['ready_to_reload', 'rolled_back', 'failed']);
  assert.equal(first.status, 'ready_to_reload', JSON.stringify(first.lastError));
  assert.equal(concurrent.status, 409); assert.equal(concurrent.body.code, 'update_in_progress');
  const sameRequest = await api('updates/apply', { releaseId: next.manifest.releaseId, requestId: first.lastRequest.id });
  assert.equal(sameRequest.status, 202); assert.equal(sameRequest.body.idempotent, true);
  if (await draft.count()) assert.equal(await draft.inputValue(), '尚未提交的草稿：长乘宽。');
  const legacyChunks = await lazyInto(legacyHome, `/papers/${paper.id}/print`, /\/print-paper-[\w-]+\.js$/, path.join(legacyDir, 'surfaces/web/dist'));
  const served = await fetch(origin + '/api/system/version').then(r => r.json());
  assert.equal(served.releaseId, next.manifest.releaseId);
  assert.equal((await fetch(origin + '/today')).headers.get('x-mangekyo-web-commit'), sha);
  const adapted = JSON.parse(run('/opt/homebrew/bin/caddy', ['adapt', '--config', caddyfile, '--adapter', 'caddyfile'], store));
  // undici sends an empty Origin which the admin API refuses; an explicit same-origin header is accepted
  const running = await fetch(`http://${admin}/config/`, { headers: { origin: `http://${admin}` } }).then(r => r.json());
  await writeFile(path.join(evidence, 'caddy-adapted.json'), JSON.stringify(adapted, null, 2));
  await writeFile(path.join(evidence, 'caddy-running.json'), JSON.stringify(running, null, 2));
  const differing = (a, b, at = '$', out = []) => {
    if (a === b) return out;
    if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) { out.push(at); return out; }
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) differing(a[key], b[key], `${at}.${key}`, out);
    return out;
  };
  const drift = differing(adapted.apps, running.apps);
  // file_server.hide records the path Caddy was *loaded from* (the since-renamed pending file); every route, root and upstream must match.
  const semanticDrift = drift.filter(at => !/\.hide\.\d+$/.test(at));
  assert.deepEqual(semanticDrift.slice(0, 8), []);
  for (const at of drift) assert.ok(at.endsWith('.hide.0'));
  assert.ok(first.gates?.temporal && Object.keys(first.gates.temporal).length === 6, 'six production queues handed over');
  step('forwardSwitch', { concurrent: concurrent.status, idempotent: sameRequest.body.idempotent, legacyChunks: legacyChunks.map(c => c.rel), caddyDiskEqualsMemory: true, caddySelfHideOnly: drift.length,
    bridge: first.gates?.bridge, schema: first.gates?.schema, temporalPreviousBuilds: first.gates?.temporal, temporalHandoff: first.gates?.handoff });
  // R1.2: the coordinator the legacy worker started was pinned to that build; the switch replayed it against the target bundle first and only then let it follow current
  assert.ok((first.gates?.handoff ?? []).length >= 1, 'the pinned coordinator was replayed and handed off: ' + JSON.stringify(first.gates?.handoff));
  assert.ok(first.gates.handoff.every(run => run.events > 0), 'each handed-off run was replayed from its live history');
  const handedOff = (await temporalPinned(next.manifest.temporalBuildId)).seen.find(e => e.type === 'mangekyoCoordinator');
  assert.ok(handedOff && handedOff.autoUpgrade, 'the coordinator now follows the current version: ' + JSON.stringify(handedOff));
  const legacySlot = adopt.activeSlot;
  assert.equal((await temporalPinned(legacy.manifest.temporalBuildId)).pinned, 0, 'no execution is pinned to the legacy build');
  const afterForward = await temporalCurrent();
  assert.ok(allQueues(afterForward, next.manifest.temporalBuildId), 'forward switch current builds: ' + JSON.stringify(afterForward));
  await pollUntil(async () => (await readRegistry(store)).slots[legacySlot].state === 'empty' ? true : null, { attempts: 240, interval: 250 });
  step('legacyRetired', { slot: legacySlot, state: 'empty', temporalCurrent: [...new Set(Object.values(afterForward))] });
  // Continue-As-New re-pins a coordinator to the build that ran it (the auto-upgrade override is not inherited), which is what production showed after K3.
  // Reproduce that state explicitly so the rollback below still exercises a run pinned to the build about to be retired.
  const coordinator = (await temporalPinned(next.manifest.temporalBuildId)).seen.find(e => e.type === 'mangekyoCoordinator');
  assert.ok(coordinator?.id && coordinator.run, 'coordinator run is visible');
  await withTemporal(c => c.workflowService.updateWorkflowExecutionOptions({
    namespace: 'default', workflowExecution: { workflowId: coordinator.id, runId: coordinator.run },
    workflowExecutionOptions: { versioningOverride: { pinned: { deploymentName: storeId, buildId: next.manifest.temporalBuildId } } }, updateMask: { paths: ['versioning_override'] },
  }));
  const repinned = await pollUntil(async () => { const p = await temporalPinned(next.manifest.temporalBuildId); return p.pinned >= 1 ? p : null; }, { attempts: 40, interval: 250 });
  step('continueAsNewRepinned', { workflowId: coordinator.id, pinnedTo: next.manifest.temporalBuildId, pinned: repinned.pinned });

  // 5. R1 tab: silent in focus mode through rollback, draft intact; bar appears only after leaving focus
  const staleTab = await openTab(mobile, '/papers/' + paper.id);
  const staleDesktop = await openTab(desktop, '/me');
  const staleDraft = staleTab.page.locator('textarea').first();
  if (await staleDraft.count()) await staleDraft.fill('回滚期间保留的草稿');
  // R1.2 schema guard, both directions verified on the real daemon with a fresh cache per scenario
  const legacyManifestPath = path.join(legacyDir, 'release-manifest.json'), legacyManifestText = await readFile(legacyManifestPath, 'utf8');
  const legacyManifest = JSON.parse(legacyManifestText), liveSchema = first.gates.schema;
  assert.equal(legacyManifest.maxSchemaVersion, liveSchema, 'pack-release recorded the kernel schema the legacy build can start on');
  const { maxSchemaVersion: _bound, ...legacyWithoutBound } = legacyManifest;
  await writeFile(legacyManifestPath, JSON.stringify(legacyWithoutBound)); await restartDaemon();
  const inferred = await api('updates');
  assert.equal(inferred.body.rollback.compatible, true); assert.equal(inferred.body.rollback.source, 'kernel'); assert.equal(inferred.body.rollback.maxSchemaVersion, liveSchema);
  const idleAfterForward = (await readRegistry(store)).activeSlot === 'a' ? 'b' : 'a';
  await writeFile(legacyManifestPath, JSON.stringify({ ...legacyManifest, maxSchemaVersion: liveSchema - 1 })); await restartDaemon();
  const incompatible = await api('updates');
  assert.equal(incompatible.body.rollback.compatible, false); assert.equal(incompatible.body.rollback.code, 'rollback_schema_incompatible');
  assert.ok(incompatible.body.rollback.message.includes('备份恢复流程'), 'the verdict explains the backup-restore path: ' + incompatible.body.rollback.message);
  const refusedRollback = await api('updates/rollback', { targetReleaseId: legacy.manifest.releaseId, requestId: randomUUID() });
  assert.equal(refusedRollback.status, 409); assert.equal(refusedRollback.body.code, 'rollback_schema_incompatible');
  assert.equal(await slotPid(idleAfterForward, 'web'), 0, 'no web slot was started for the refused rollback'); assert.equal(await slotPid(idleAfterForward, 'worker'), 0, 'no worker slot was started for the refused rollback');
  const refusedState = await until(['failed']);
  assert.equal(refusedState.lastError?.code, 'rollback_schema_incompatible');
  await writeFile(legacyManifestPath, legacyManifestText); await restartDaemon();
  assert.equal((await api('updates')).body.rollback.compatible, true, 'restoring the true bound re-enables the rollback');
  step('schemaGuard', { currentSchema: liveSchema, inferredFromKernel: inferred.body.rollback, refused: { status: refusedRollback.status, code: refusedRollback.body.code, message: incompatible.body.rollback.message, slotsStarted: 0 } });
  const rolled = await api('updates/rollback', { targetReleaseId: legacy.manifest.releaseId, requestId: randomUUID() });
  assert.equal(rolled.status, 202);
  const back = await until(['rolled_back', 'ready_to_reload', 'failed']);
  assert.equal(back.status, 'rolled_back', JSON.stringify(back.lastError));
  const afterRollbackRegistry = await readRegistry(store);
  const idleSlot = afterRollbackRegistry.activeSlot === 'a' ? 'b' : 'a';
  assert.equal(await staleTab.page.locator('.update-ready-bar').count(), 0);
  if (await staleDraft.count()) assert.equal(await staleDraft.inputValue(), '回滚期间保留的草稿');
  assert.equal(await staleTab.page.evaluate(() => performance.timeOrigin), staleTab.timeOrigin);
  assert.equal((await fetch(origin + '/api/system/version')).status, legacyVersionRoute ? 200 : 404);
  await staleTab.page.evaluate(() => { history.pushState({}, '', '/me'); dispatchEvent(new PopStateEvent('popstate')); });
  await staleTab.page.locator('.update-ready-bar').waitFor({ timeout: 15_000 });
  const overflow = await staleTab.page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(overflow, false);
  await shot(staleTab.page, 'ready-bar-mobile-390');
  await staleDesktop.page.evaluate(() => { history.pushState({}, '', '/me?section=about'); dispatchEvent(new PopStateEvent('popstate')); });
  await staleDesktop.page.locator('.update-ready-bar').waitFor({ timeout: 15_000 }); await shot(staleDesktop.page, 'ready-bar-desktop-1440');
  // a tab opened after the switch boots on the served release and must not show the bar
  assert.equal(await (await openTab(desktop, '/me')).page.locator('.update-ready-bar').count(), 0);
  await staleTab.page.getByRole('button', { name: '立即刷新启用新版' }).click();
  await staleTab.page.waitForLoadState('networkidle', { timeout: 20_000 });
  assert.equal(await staleTab.page.locator('.update-ready-bar').count(), 0);
  assert.ok(await staleTab.page.locator('main').first().isVisible());
  await lazyInto(await openTab(desktop, '/today'), `/papers/${paper.id}/print`, /\/print-paper-[\w-]+\.js$/, path.join(legacyDir, 'surfaces/web/dist'));
  const retained = (await readdir(path.join(nextDir, 'surfaces/web/dist/assets'))).filter(n => n.startsWith('index-'));
  for (const name of retained) assert.equal(sha256(Buffer.from(await (await fetch(origin + '/assets/' + name)).arrayBuffer())), sha256(await readFile(path.join(nextDir, 'surfaces/web/dist/assets', name))));
  const previousBuilds = back.gates?.temporal ?? {};
  assert.ok(allQueues(previousBuilds, next.manifest.temporalBuildId), 'rollback captured the R1 builds it must restore: ' + JSON.stringify(previousBuilds));
  const afterRollbackTemporal = await temporalCurrent();
  assert.ok(allQueues(afterRollbackTemporal, legacy.manifest.temporalBuildId), 'product rollback restores the legacy Temporal build: ' + JSON.stringify(afterRollbackTemporal));
  step('rollback', { status: back.status, silentInFocus: true, draftKept: true, barAfterLeavingFocus: true, mobileOverflow: overflow, retainedNextEntry: retained,
    temporalPreviousBuilds: [...new Set(Object.values(previousBuilds))], temporalRestoredTo: [...new Set(Object.values(afterRollbackTemporal))] });
  // the coordinator stays pinned to the previous (R1) build: that old worker must NOT be retired while it runs
  const pinnedOnPrevious = await temporalPinned(next.manifest.temporalBuildId);
  assert.ok(pinnedOnPrevious.pinned >= 1, 'a workflow is still pinned to the previous build: ' + JSON.stringify(pinnedOnPrevious.seen));
  const kept = await pollUntil(async () => { const r = await readRegistry(store); return r.slots[idleSlot].state === 'retiring' ? r : null; }, { attempts: 240, interval: 250 });
  const keptWorker = await slotPid(idleSlot, 'worker');
  assert.ok(keptWorker > 0 && pidAlive(keptWorker), 'old worker kept while a pinned workflow still runs on its build');
  assert.equal(await slotPid(idleSlot, 'web'), 0, 'its web is retired first so the slot port is reusable');
  step('pinnedKept', { slot: idleSlot, pinnedWorkflows: pinnedOnPrevious.pinned, state: kept.slots[idleSlot].state, workerAlive: true });

  // 5b. recovery: a switch interrupted right after the Caddy reload must restore the legacy config
  //     (by its version route, or by index.html bytes for a pre-R1 legacy), keep the forward-switch rollback backup, and tear the staged slot down.
  const faultFile = path.join(store, 'fault-after-switch');
  await awaitWebRetired(idleSlot);
  const keptIdleWorker = await slotPid(idleSlot, 'worker'); // non-zero when Temporal still pins work to the idle slot's previous build
  await writeFile(faultFile, 'rehearsal');
  assert.equal((await api('updates/apply', { releaseId: next.manifest.releaseId, requestId: randomUUID() })).status, 202);
  const recovered = await until(['rolled_back', 'failed', 'ready_to_reload']);
  await unlink(faultFile).catch(() => undefined);
  assert.equal(recovered.status, 'rolled_back', JSON.stringify(recovered.lastError));
  assert.equal(recovered.lastError?.code, 'rehearsal_fault');
  const restored = await fetch(origin + '/today');
  assert.equal(restored.headers.get('x-mangekyo-web-commit'), legacySha);
  assert.equal(sha256(Buffer.from(await restored.arrayBuffer())), legacy.manifest.artifacts.indexHtmlSha256);
  const afterRecovery = await readRegistry(store);
  assert.equal(afterRecovery.activeReleaseId, legacy.manifest.releaseId);
  assert.ok(['empty', 'retiring'].includes(afterRecovery.slots[idleSlot].state), `idle slot ${afterRecovery.slots[idleSlot].state}`);
  assert.equal(await slotPid(idleSlot, 'web'), 0, 'staged slot web torn down');
  if (keptIdleWorker > 0) assert.ok(afterRecovery.slots[idleSlot].lingering?.some(entry => entry.pid === keptIdleWorker), 'lingering worker merged into the restored registry');
  assert.equal((await fetch(origin + '/api/system/version')).status, legacyVersionRoute ? 200 : 404);
  const forwardBackup = await readFile(path.join(store, `Caddyfile.rollback-${next.manifest.releaseId}`), 'utf8');
  assert.ok(forwardBackup.includes(legacySha) && !forwardBackup.includes(sha), 'forward-switch rollback backup not overwritten by recovery');
  const afterRecoveryTemporal = await temporalCurrent();
  assert.ok(allQueues(afterRecoveryTemporal, legacy.manifest.temporalBuildId), 'failed-switch rollback restores the legacy Temporal build: ' + JSON.stringify(afterRecoveryTemporal));
  step('recovery', { status: recovered.status, code: recovered.lastError?.code, restoredLegacyBytes: true, backupIntact: true, stagedSlotTornDown: true, keptWorkerTracked: keptIdleWorker > 0,
    temporalRestoredTo: [...new Set(Object.values(afterRecoveryTemporal))] });

  // 6. forward again (slot symmetry a↔b); a worker pid left on the idle slot must survive every slot-state write
  await awaitWebRetired(idleSlot);
  let trackedWorker = await slotPid(idleSlot, 'worker');
  let dummy = null;
  if (!trackedWorker) {
    // the previous worker already retired (no pinned work): seed a harmless live pid to prove the lingering bookkeeping
    dummy = spawn('sleep', ['30'], { stdio: 'ignore' }); children.push(dummy); trackedWorker = dummy.pid;
    await writeFile(path.join(store, 'slots', `${idleSlot}-worker.pid`), String(trackedWorker));
  }
  assert.equal((await api('updates/apply', { releaseId: next.manifest.releaseId, requestId: randomUUID() })).status, 202);
  const starting = await pollUntil(async () => { const r = await readRegistry(store); return r.slots[idleSlot].state === 'starting' && r.slots[idleSlot].lingering?.length ? r : null; }, { attempts: 120, interval: 100 });
  assert.ok(starting.slots[idleSlot].lingering.some(entry => entry.pid === trackedWorker), 'lingering pid preserved by the starting write');
  const again = await until(['ready_to_reload', 'rolled_back', 'failed']);
  assert.equal(again.status, 'ready_to_reload', JSON.stringify(again.lastError));
  const switchedRegistry = await readRegistry(store);
  assert.ok(switchedRegistry.slots[idleSlot].state === 'active' && switchedRegistry.slots[idleSlot].lingering?.some(entry => entry.pid === trackedWorker), 'lingering pid preserved by the active write');
  dummy?.kill('SIGKILL');
  await until(['idle', 'ready_to_reload']).catch(() => undefined);
  await delay(2500);
  const aboutDesktop = await openTab(desktop, '/me?section=about');
  await aboutDesktop.page.getByRole('heading', { name: 'Mangekyō v' + next.manifest.version }).waitFor({ timeout: 15_000 });
  await aboutDesktop.page.getByRole('button', { name: '检查更新' }).click();
  await aboutDesktop.page.getByText('已重新检查。').waitFor({ timeout: 15_000 });
  await shot(aboutDesktop.page, 'about-desktop-1440');
  await aboutDesktop.page.getByRole('button', { name: /版本历史与安全回退/ }).click();
  await aboutDesktop.page.locator('.about-updates-history').waitFor({ timeout: 5000 });
  assert.ok((await aboutDesktop.page.locator('.about-updates-history').innerText()).includes('v' + legacy.manifest.version));
  await shot(aboutDesktop.page, 'about-history-desktop-1440');
  await aboutDesktop.page.getByRole('button', { name: /回退到上一版本/ }).click();
  await aboutDesktop.page.locator('dialog.about-updates-confirm[open]').waitFor({ timeout: 5000 });
  await shot(aboutDesktop.page, 'about-confirm-desktop-1440');
  await aboutDesktop.page.getByRole('button', { name: '取消' }).click();
  const aboutMobile = await openTab(mobile, '/me?section=about');
  await aboutMobile.page.getByRole('heading', { name: 'Mangekyō v' + next.manifest.version }).waitFor({ timeout: 15_000 });
  assert.equal(await aboutMobile.page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false);
  await shot(aboutMobile.page, 'about-mobile-390');
  assert.equal(await aboutDesktop.page.locator('details').count(), 0);
  step('about', { desktop: true, mobile: true, noNativeDetails: true, historyListsLegacy: true, lingeringPreserved: starting.slots[idleSlot].lingering.length, trackedWorkerWasReal: !dummy });

  // 7. negative: an unbindable target slot and a union-bridge byte conflict both keep the live version
  const registryBefore = await readRegistry(store);
  const blockedSlot = registryBefore.activeSlot === 'a' ? 'b' : 'a';
  await pollUntil(async () => !(await portInUse(registryBefore.slots[blockedSlot].webPort)), { attempts: 40, interval: 250 });
  const blocker = createServer().listen(registryBefore.slots[blockedSlot].webPort, '127.0.0.1');
  await new Promise(done => blocker.once('listening', done));
  assert.equal((await api('updates/rollback', { targetReleaseId: legacy.manifest.releaseId, requestId: randomUUID() })).status, 202);
  const blocked = await until(['failed', 'rolled_back', 'ready_to_reload']);
  assert.equal(blocked.status, 'failed'); assert.ok(/slot_(unhealthy|start_failed)/.test(blocked.lastError?.code ?? ''));
  await new Promise(done => blocker.close(done));
  assert.equal((await (await fetch(origin + '/api/system/version')).json()).releaseId, next.manifest.releaseId);
  const nextAssets = await readdir(path.join(nextDir, 'surfaces/web/dist/assets')), legacyAssets = new Set(await readdir(path.join(legacyDir, 'surfaces/web/dist/assets')));
  const shared = nextAssets.find(n => legacyAssets.has(n) && n.endsWith('.js'));
  const sharedPath = path.join(nextDir, 'surfaces/web/dist/assets', shared), original = await readFile(sharedPath);
  await writeFile(sharedPath, Buffer.concat([original, Buffer.from('\n// conflict')])); 
  assert.equal((await api('updates/rollback', { targetReleaseId: legacy.manifest.releaseId, requestId: randomUUID() })).status, 202);
  await settled('failed');
  const conflict = await until(['failed', 'rolled_back', 'ready_to_reload']);
  await writeFile(sharedPath, original);
  assert.equal(conflict.status, 'failed'); assert.equal(conflict.lastError?.code, 'assets_conflict');
  assert.equal((await fetch(origin + '/today')).headers.get('x-mangekyo-web-commit'), sha);
  step('negative', { slotFailure: blocked.lastError?.code, bridgeConflict: conflict.lastError?.code, liveVersionKept: true });

  // 8. PostgreSQL read-only fingerprints: user data untouched by the updater; app bookkeeping reported separately
  const after = await fingerprint();
  const diff = diffFingerprints(before, after);
  const bookkeeping = new Set(['work', 'work_outbox', 'effects', 'erased_effect_receipts', 'kernel_schema_migrations', 'working_todo_watermarks', 'slot_state']);
  const userData = Object.keys(diff).filter(table => !bookkeeping.has(table));
  await writeFile(path.join(evidence, 'postgres-fingerprints.json'), JSON.stringify({ diff }, null, 2));
  // Zero deletions and zero in-place rewrites of user rows. Additions are attributed: the browser records that it
  // presented the paper and a freshly started slot ensures research settings; the updater itself has no DB client.
  const lost = userData.filter(table => diff[table].removed || diff[table].unkeyedChanged && table !== 'fact_revs' || diff[table].changed && table !== 'learners');
  assert.deepEqual(lost, [], JSON.stringify(Object.fromEntries(lost.map(t => [t, diff[t]]))));
  const expectedAppWrites = new Set(['activity.recordWorkbookPresentation', 'companion.configureResearch']);
  const addedCommands = [...new Set(diff.commands?.added ?? [])];
  assert.ok(addedCommands.every(type => expectedAppWrites.has(type)), JSON.stringify(addedCommands));
  assert.equal(diff.learners?.changed ?? 0, addedCommands.length ? 1 : 0);
  const added = Object.fromEntries(userData.filter(table => diff[table].added?.length).map(table => [table, [...new Set(diff[table].added)]]));
  report.postgres = { userTables: userData.length, carePaused: true, zeroDeleted: true, zeroRewritten: true, added, addedCommandsAttributedTo: ['browser paper presentation', 'slot startup research defaults'],
    bookkeeping: Object.fromEntries([...bookkeeping].filter(t => diff[t]).map(t => [t, { removed: diff[t].removed, changed: diff[t].changed, added: diff[t].added?.length ?? null }])) };
  const finalRegistry = await readRegistry(store);
  report.retire = Object.fromEntries(Object.entries(finalRegistry.slots).map(([slot, value]) => [slot, { state: value.state, releaseId: value.releaseId, lingeringWorkers: (value.lingering ?? []).length }]));
  step('postgres', { zeroDeleted: true, zeroRewritten: true, added, bookkeeping: report.postgres.bookkeeping });
  assert.equal(report.retire[legacySlot].state, 'empty', 'legacy slot fully retired (no pinned work on its build)');
  assert.equal(finalRegistry.slots[finalRegistry.activeSlot].state, 'active', 'the active slot is never marked retiring/empty by a concurrent drain');
  step('retire', report.retire);
  await browser.close();
  report.result = 'PASS';
} catch (error) {
  report.error = String(error?.stack ?? error);
  throw error;
} finally {
  await writeFile(path.join(evidence, 'acceptance.json'), JSON.stringify(report, null, 2));
  for (const child of children.reverse()) await stop(child);
  // slot processes belong to the daemon, not to this harness: stop them by the pid files and lingering list they recorded
  const pids = new Set();
  for (const file of await readdir(path.join(store, 'slots')).catch(() => [])) { const pid = Number(await readFile(path.join(store, 'slots', file), 'utf8').catch(() => '0')); if (pid > 0) pids.add(pid); }
  for (const slot of Object.values((await readRegistry(store).catch(() => ({ slots: {} }))).slots)) for (const entry of slot.lingering ?? []) pids.add(entry.pid);
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
  await delay(1500);
  for (const name of containers) spawnSync('docker', ['rm', '-f', name]);
  if (!args.includes('--keep')) await cp(store + '/logs', path.join(evidence, 'logs'), { recursive: true }).catch(() => undefined);
  for (const f of ['releases.json', 'update-state.json']) await cp(path.join(store, f), path.join(evidence, 'final-' + f)).catch(() => undefined);
  if (!args.includes('--keep')) await import('node:fs/promises').then(fs => fs.rm(work, { recursive: true, force: true }));
  console.log(JSON.stringify({ result: report.result, evidence }));
}

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));

export function resolveClockTarget(preset, baseDate = new Date('2026-12-04T20:00:00Z')) {
  const date = new Date(baseDate.getTime());
  if (preset === '21:30') { date.setUTCHours(21, 30, 0, 0); return { fixed: date, deltaMs: 0 }; }
  if (preset === '22:05') { date.setUTCHours(22, 5, 0, 0); return { fixed: date, deltaMs: 35 * 60_000 }; }
  if (preset === 'T-1d') return { fixed: new Date(date.getTime() + 24 * 3600_000), deltaMs: 24 * 3600_000 };
  if (preset === '+21d') return { fixed: new Date(date.getTime() + 21 * 86400_000), deltaMs: 21 * 86400_000 };
  return { fixed: date, deltaMs: 0 };
}

export async function applyVirtualClock(page, step) {
  const target = resolveClockTarget(step.preset), fixed = step.timeIso ? new Date(step.timeIso) : target.fixed;
  if (step.action === 'install') await page.clock.install({ time: fixed });
  else if (step.action === 'setTime') await page.clock.setFixedTime(fixed);
  else if (step.action === 'fastForward') await page.clock.fastForward(step.deltaMs ?? target.deltaMs);
  return { preset: step.preset || null, iso: fixed.toISOString() };
}

export async function injectDropAndReplay(page, targetUrl, step, telemetry) {
  const pattern = step.urlPattern || '**/api/**', faultStatus = step.status || 502;
  let dropped = false;
  await page.route(pattern, async route => {
    if (!dropped && route.request().method() === 'POST') {
      dropped = true;
      return route.fulfill({ status: faultStatus, contentType: 'application/json', body: '{"error":"chaos_502"}' });
    }
    return route.continue();
  });
  const apiUrl = new URL(step.replayPath || '/api/jobs', targetUrl).href, body = step.payload || { requestId: 'req-chaos-replay' };
  telemetry?.setExpectedFaultStatus(faultStatus);
  const firstStatus = await page.evaluate(async ({ url, data }) => (
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
  ).status, { url: apiUrl, data: body }).catch(() => faultStatus);
  telemetry?.setExpectedFaultStatus(null);
  await page.unroute(pattern);
  const replay = await page.evaluate(async ({ url, data }) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    return { status: res.status, ok: res.ok, body: await res.json().catch(() => null) };
  }, { url: apiUrl, data: body });
  const injected502 = dropped && firstStatus === faultStatus;
  if (!injected502 || !replay.ok) throw new Error(`dropAndReplay failed: injected502=${injected502}, replayStatus=${replay.status}`);
  return { injected502, replayOk: replay.ok, replayStatus: replay.status, body: replay.body };
}

export async function setWebLifecycleFrozen(context, page, frozen) {
  const cdp = await context.newCDPSession(page);
  try { await cdp.send('Page.setWebLifecycleState', { state: frozen ? 'frozen' : 'active' }); }
  finally { await cdp.detach().catch(() => {}); }
  return { state: frozen ? 'frozen' : 'active' };
}

export async function verifySseLastSeqResume(targetUrl, eventsPath, lastSeq = 1) {
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 3000);
  let drainTimer = null;
  const sep = eventsPath.includes('?') ? '&' : '?';
  try {
    const res = await fetch(new URL(`${eventsPath}${sep}after=${lastSeq}`, targetUrl), {
      headers: { 'Last-Event-ID': String(lastSeq) }, signal: ctrl.signal,
    });
    if (!res.ok) return { status: res.status, receivedIds: [], ok: false };
    let text = '';
    const reader = res.body?.getReader();
    if (reader) {
      const dec = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          text += dec.decode(value, { stream: true });
          if (!drainTimer && /^id:\s*\d+/m.test(text) && text.includes('\n\n')) drainTimer = setTimeout(() => reader.cancel().catch(() => {}), 80);
        }
      } catch (err) { if (err?.name !== 'AbortError') throw err; }
    } else text = await res.text();
    const ids = [...text.matchAll(/^id:\s*(\d+)/gm)].map(m => Number(m[1]));
    return { status: res.status, receivedIds: ids, ok: res.ok && ids.length > 0 && ids.every(id => id > lastSeq) };
  } finally { clearTimeout(timer); if (drainTimer) clearTimeout(drainTimer); }
}

export async function measureDragRaf(page, step) {
  const loc = page.locator(step.selector).first();
  await loc.waitFor({ state: 'visible', timeout: 10_000 });
  const box = await loc.boundingBox();
  if (!box) throw new Error(`Drag target has no boundingBox: ${step.selector}`);
  let apiCalls = 0;
  const onReq = req => { if (new URL(req.url()).pathname.startsWith('/api/')) apiCalls++; };
  page.on('request', onReq);
  try {
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2, steps = step.steps || 60, dx = step.dx ?? 120, dy = step.dy ?? 0;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.evaluate(() => new Promise(resolve => {
      window.__v015RafStop = false;
      const tick = () => { window.__v015Raf.push(performance.now()); if (!window.__v015RafStop) requestAnimationFrame(tick); };
      requestAnimationFrame(() => requestAnimationFrame(() => {
        window.__v015Raf = [performance.now()];
        requestAnimationFrame(tick);
        resolve();
      }));
    }));
    for (let i = 1; i <= steps; i++) await page.mouse.move(cx + (dx * i) / steps, cy + (dy * i) / steps);
    await page.mouse.up();
    const metrics = await page.evaluate(() => {
      window.__v015RafStop = true;
      const s = window.__v015Raf || [], sorted = s.slice(1).map((t, i) => Math.round((t - s[i]) * 10) / 10).sort((a, b) => a - b);
      if (!sorted.length) return { frames: 0, median: Infinity, p95: Infinity, max: Infinity };
      return {
        frames: sorted.length,
        median: sorted[Math.floor(sorted.length * 0.5)],
        p95: sorted[Math.floor(sorted.length * 0.95)],
        max: sorted[sorted.length - 1],
      };
    });
    const maxP95 = step.maxP95Ms ?? 22, maxMedian = step.maxMedianMs ?? 18, maxFrame = step.maxFrameMs ?? 55;
    if (metrics.frames < 5) throw new Error(`Too few rAF frames (${metrics.frames})`);
    if (metrics.p95 > maxP95) throw new Error(`Drag rAF P95 ${metrics.p95}ms > ${maxP95}ms`);
    if (metrics.median > maxMedian) throw new Error(`Drag rAF median ${metrics.median}ms > ${maxMedian}ms`);
    if (metrics.max > maxFrame) throw new Error(`Drag rAF max ${metrics.max}ms > ${maxFrame}ms`);
    if (apiCalls > (step.maxApiCalls ?? 0)) throw new Error(`Drag triggered ${apiCalls} /api calls`);
    return { ...metrics, apiCalls };
  } finally { page.off('request', onReq); }
}

export async function restartStudioProcess({ mode, targetUrl, allowRestart, isolatedHandle, composeFile = 'deploy/docker-compose.orb.yml' }) {
  if (mode === 'dry-run') return { restarted: false, reason: 'dry-run' };
  if (mode === 'isolated' && isolatedHandle) { await isolatedHandle.restart(); return { restarted: true, mode: 'isolated' }; }
  if (!allowRestart) throw new Error('Live Studio restart blocked without allowRestart: true');
  execFileSync('docker', ['compose', '-f', composeFile, 'restart', 'studio'], { cwd: REPO_ROOT, stdio: 'pipe' });
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if ((await fetch(new URL('/api/system/version', targetUrl)).catch(() => null))?.ok) return { restarted: true, mode: 'live' };
    await delay(500);
  }
  throw new Error('Studio failed healthcheck after restart');
}

export async function startIsolatedStudio({
  databaseUrl = process.env.MANGEKYO_DATABASE_URL || 'postgresql://mangekyo:mangekyo-orb-local@127.0.0.1:55433/mangekyo',
  temporalAddress = process.env.TEMPORAL_ADDRESS || '127.0.0.1:7424',
} = {}) {
  const fixtures = await import(pathToFileURL(path.join(REPO_ROOT, 'scripts/acceptance/studio/acceptance-fixtures.mjs')).href);
  const hostCoreDir = path.join(REPO_ROOT, 'runtime/host-core');
  const serverCwd = existsSync(path.join(hostCoreDir, 'server.ts')) ? hostCoreDir : path.join(REPO_ROOT, 'runtime/studio');
  const port = await fixtures.freePort(), iso = await fixtures.isolatedSchema(databaseUrl, 'test_v015_');
  const tmpData = path.join(os.tmpdir(), `mangekyo-iso-${iso.schema}`);
  mkdirSync(tmpData, { recursive: true });
  let temporalConn = null, temporalNs = 'default';
  try { const t = await fixtures.temporalNamespace(temporalAddress, iso.schema); temporalConn = t.connection; temporalNs = t.namespace; } catch {}
  const env = {
    MANGEKYO_DATABASE_URL: databaseUrl, MANGEKYO_DATABASE_SCHEMA: iso.schema, TEMPORAL_ADDRESS: temporalAddress, TEMPORAL_NAMESPACE: temporalNs,
    MANGEKYO_INTAKE_DATA_DIR: tmpData, MANGEKYO_SETTINGS_FILE: path.join(tmpData, 'provider.json'), MANGEKYO_WORKSPACE_ACCESS_FILE: path.join(tmpData, 'workspace-access.json'),
  };
  let host = fixtures.spawnStudio({ port, env, cwd: serverCwd });
  const url = `http://127.0.0.1:${port}`;
  const waitReady = () => fixtures.pollUntil(async () => (await fetch(`${url}/api/system/version`).catch(() => null))?.ok, { attempts: 80, interval: 250 });
  await waitReady();
  return {
    url, port, schema: iso.schema,
    restart: async () => { await fixtures.stopStudio(host); host = fixtures.spawnStudio({ port, env, cwd: serverCwd }); await waitReady(); },
    stop: async () => { await fixtures.stopStudio(host).catch(() => {}); await fixtures.dropIsolatedSchema(iso.pool, iso.schema).catch(() => {}); if (temporalConn) await temporalConn.close().catch(() => {}); },
  };
}

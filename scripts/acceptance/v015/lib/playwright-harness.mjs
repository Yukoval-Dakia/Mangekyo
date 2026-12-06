import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const VIEWPORTS = {
  desktop: { name: 'desktop', width: 1440, height: 900, deviceScaleFactor: 2 },
  mobile: { name: 'mobile', width: 390, height: 844, hasTouch: true, isMobile: true },
  overflow375: { name: 'overflow375', width: 375, height: 812, hasTouch: true, isMobile: true },
};
const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));

export function resolvePlaywrightPath() {
  const direct = [process.env.PLAYWRIGHT_PATH, path.join(REPO_ROOT, 'node_modules/playwright/index.mjs'),
    '/Users/yuqi/.npm/_npx/9833c18b2d85bc59/node_modules/playwright/index.mjs'].filter(Boolean);
  for (const c of direct) if (existsSync(c)) return c;
  const npxRoot = path.join(os.homedir(), '.npm/_npx');
  if (existsSync(npxRoot)) {
    for (const dir of readdirSync(npxRoot)) {
      const c = path.join(npxRoot, dir, 'node_modules/playwright/index.mjs');
      if (existsSync(c)) return c;
    }
  }
  throw new Error('Playwright not found. Set PLAYWRIGHT_PATH or install playwright.');
}

export async function launchChromium() {
  const pwPath = resolvePlaywrightPath();
  const { chromium } = await import(pathToFileURL(pwPath).href);
  const channel = process.env.MANGEKYO_CHROME_CHANNEL || 'chrome';
  try { return { browser: await chromium.launch({ channel, headless: true }), pwPath, channel }; }
  catch { return { browser: await chromium.launch({ headless: true }), pwPath, channel: 'chromium_headless_shell' }; }
}

export function resolveEvidenceDir(customDir) {
  const dir = customDir || process.env.MANGEKYO_ACCEPTANCE_EVIDENCE || path.join(os.tmpdir(), `mangekyo-v015-evidence-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function attachPageTelemetry(page) {
  const data = { consoleErrors: [], pageErrors: [], http5xx: [], requestFailures: [], allowOfflineNetErr: false, expectedFaultStatus: null };
  page.on('console', msg => {
    if (msg.type() !== 'error') return;
    if (data.allowOfflineNetErr && msg.text().includes('ERR_INTERNET_DISCONNECTED')) return;
    if (data.expectedFaultStatus && msg.text().includes(String(data.expectedFaultStatus))) return;
    data.consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => { data.pageErrors.push(String(err?.message || err)); });
  page.on('response', res => {
    if (res.status() >= 500 && res.status() !== data.expectedFaultStatus) data.http5xx.push({ url: res.url(), status: res.status() });
  });
  page.on('requestfailed', req => { data.requestFailures.push({ url: req.url(), error: req.failure()?.errorText || 'failed' }); });
  return {
    setOfflineExpected: flag => { data.allowOfflineNetErr = Boolean(flag); },
    setExpectedFaultStatus: code => { data.expectedFaultStatus = code ?? null; },
    snapshot: () => ({ consoleErrors: [...data.consoleErrors], pageErrors: [...data.pageErrors], http5xx: [...data.http5xx], requestFailures: [...data.requestFailures] }),
  };
}

export function scanSpoilerKeys(value, forbiddenKeys = ['answer', 'solution', 'rubric', 'verified'], prefix = '$', hits = []) {
  if (Array.isArray(value)) { value.forEach((item, idx) => scanSpoilerKeys(item, forbiddenKeys, `${prefix}[${idx}]`, hits)); return hits; }
  if (value && typeof value === 'object') {
    const unlocked = value.revealed === true || value.submitted === true;
    for (const [key, child] of Object.entries(value)) {
      const next = `${prefix}.${key}`;
      if (!unlocked && forbiddenKeys.includes(key) && child !== null && child !== undefined && child !== '') hits.push(next);
      scanSpoilerKeys(child, forbiddenKeys, next, hits);
    }
  }
  return hits;
}

export async function checkOverflowAt375(page) {
  const prev = page.viewportSize() || VIEWPORTS.mobile;
  await page.setViewportSize({ width: 375, height: 812 });
  const m = await page.evaluate(() => ({
    scrollWidth: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0),
    docScrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
  }));
  await page.setViewportSize({ width: prev.width, height: prev.height });
  const ok = Math.max(m.scrollWidth, m.docScrollWidth) <= Math.min(m.clientWidth, 375);
  return { ok, scrollWidth: m.scrollWidth, clientWidth: m.clientWidth, innerWidth: m.innerWidth };
}

export async function openDualViewportSession(browser) {
  const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const [desktopPage, mobilePage] = await Promise.all([desktopCtx.newPage(), mobileCtx.newPage()]);
  return {
    desktop: { context: desktopCtx, page: desktopPage, telemetry: attachPageTelemetry(desktopPage) },
    mobile: { context: mobileCtx, page: mobilePage, telemetry: attachPageTelemetry(mobilePage) },
    close: () => Promise.all([desktopCtx.close(), mobileCtx.close()]),
  };
}

export const writeEvidenceReport = (dir, name, payload) => writeFile(path.join(dir, name), JSON.stringify(payload, null, 2));

function matchRoute(routes = {}, method, pathname) {
  const exact = routes[`${method} ${pathname}`] ?? routes[pathname];
  if (exact) return exact;
  for (const [key, val] of Object.entries(routes)) {
    const [m, pat] = key.includes(' ') ? key.split(' ', 2) : ['*', key];
    if ((m === '*' || m === method) && new RegExp(`^${pat.replace(/:[^/]+/g, '[^/]+')}$`).test(pathname)) return val;
  }
  return null;
}

export async function createDryRunSmokeServer(smokeData) {
  const revokedSources = new Set(), undoneTokens = new Set();
  const navLinks = (smokeData.navTabs || ['今天', '课堂', '同伴', '材料', '我'])
    .map((label, i) => `<a href="${smokeData.smokeRoutes?.[i]?.route || '/today'}" class="nav-tab">${label}</a>`).join('');
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1'), p = url.pathname, chunks = [];
    for await (const c of req) chunks.push(c);
    const body = (() => { try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; } })();
    const json = (status, data, hdrs = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...hdrs }); res.end(JSON.stringify(data)); };
    if (/^\/api\/jobs\/[^/]+\/events$/.test(p)) {
      const after = Number(url.searchParams.get('after') ?? req.headers['last-event-id'] ?? 0) || 0;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      return res.end(`id: ${after + 1}\nevent: progress\ndata: {"seq":${after + 1}}\n\nid: ${after + 2}\nevent: done\ndata: {"seq":${after + 2}}\n\n`);
    }
    const revMatch = /^\/api\/memory\/claims\/sources\/([^/]+)\/revoke$/.exec(p);
    if (req.method === 'POST' && revMatch) { revokedSources.add(revMatch[1]); return json(200, { ok: true, revoked: true, sourceId: revMatch[1] }); }
    if (p === '/api/memory/claims' && req.method === 'GET') {
      const claims = (smokeData.dryRunRoutes?.['GET /api/memory/claims']?.body?.claims || []).filter(c => !revokedSources.has(c.sourceId));
      return json(200, { ok: true, claims, sourceId: claims[0]?.sourceId || null });
    }
    if ((p === '/api/textbooks/undo' || /^\/api\/textbooks\/[^/]+\/undo$/.test(p)) && req.method === 'POST') {
      undoneTokens.add(body.undo_token || 'undo-dry-1');
      return json(200, { ok: true, rolledBack: true, undo_token: body.undo_token || 'undo-dry-1' });
    }
    if (p.startsWith('/api/')) {
      const hit = matchRoute(smokeData.dryRunRoutes, req.method, p);
      return hit ? json(hit.status || 200, hit.body ?? hit, { 'x-deletion-watermark': '1' }) : json(404, { error: 'not_found' });
    }
    const bodies = smokeData.dryRunRouteBodies || {};
    const routeHtml = (bodies[p] || bodies.default || '<section>Mangekyo v0.15</section>')
      .replace('{{CLAIMS_HTML}}', revokedSources.has('src-ext-01') ? '<p>仅保留未撤权记忆</p>' : '<p data-claim-src="src-ext-01">外部来源条目 src-ext-01</p>')
      .replace('{{UNDO_BLOCK_HTML}}', undoneTokens.size ? '' : '<div data-undo-target="true">可撤销补丁块</div>');
    const html = (smokeData.dryRunPageTemplate || '<nav>{{NAV}}</nav><main data-artifact-view="true">{{BODY}}</main>')
      .replace('{{NAV}}', navLinks).replace('{{BODY}}', routeHtml);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(done => server.close(done)) };
}

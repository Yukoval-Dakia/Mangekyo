// Run from the repository root with runtime/host/node_modules/.bin/tsx after building the kernel.
// npm install --prefix /tmp/man257 playwright@1.66.0-alpha-2026-11-18 js-tiktoken@1.0.21
// /tmp/man257/node_modules/.bin/playwright install chromium
// NODE_PATH=/tmp/man257/node_modules runtime/host/node_modules/.bin/tsx scripts/acceptance/teaching/mkx-phase1.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalSpaHttpServer } from '../../../runtime/host/core/http-kit.ts';
import { freePort, listenLoopback, closeServer, startMockServer } from '../../../runtime/host/companion/test/fixtures/studio-http.ts';
import { runCompanionTurn } from '../../../executors/teaching/skills/companion-skill.ts';
import { companionText } from '../../../executors/teaching/teaching-skills.ts';
import { presentationTool } from '../../../executors/teaching/workspace-tools.ts';
import { normalizeArtifact, verifyArtifactSecurityAndBindings } from '../../../packages/presentation-runtime/normalize.ts';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const codec = require('js-tiktoken').getEncoding('o200k_base');
const web = resolve('surfaces/web');
const { build } = await import(createRequire(web + '/package.json').resolve('vite'));
const title = '双杆电磁感应';
const fallback = '磁场和杆长均为一，右杆速度减去左杆速度就是感应电动势的数值。';
const rods = [
  [10, 20, 230, 20], [10, 90, 230, 90], [50, 20, 50, 90], [160, 20, 160, 90],
];
const lines = tag => rods.map(([x, y, a, b]) =>
  `<${tag} x1="${x}" y1="${y}" x2="${a}" y2="${b}"/>`).join('');
const mkx = [
  '```mkx id="rod" title="' + title + '" fallback="' + fallback + '"',
  '<Split><Stage viewBox="0 0 240 120">' + lines('Line'),
  '<Label x="50" y="58">1</Label><Label x="160" y="58">{v}</Label></Stage>',
  '<Stack><State name="v" initial={4}/><Derive name="emf" expr={v-1}/>',
  '<Slider label="右杆速度" bind="v" min={1} max={8}/><Metric label="电动势" value={emf} unit="V"/>',
  '</Stack></Split>', '```',
].join('\n');
const html = [
  '<svg viewBox="0 0 240 120" stroke="currentColor">' + lines('line'),
  '<text x="50" y="58">1</text><text x="160" y="58" id="speed">4</text></svg>',
  '<label>右杆速度<input id="v" type="range" min="1" max="8" value="4"></label>电动势 <output id="emf">3</output> V',
].join('');
const script = [
  'const v=document.getElementById("v");',
  'v.oninput=()=>{document.getElementById("speed").textContent=v.value;',
  'document.getElementById("emf").textContent=v.value-1;};',
].join('');
const canvas = { kind: 'micro_canvas', id: 'rods', label: title, html, script, fallback };
const view = { version: 2, id: 'rod', title, fallback, sections: [{ id: 'main', title, nodes: [canvas] }] };
const v2 = JSON.stringify({ view });
const anchor = '[[artifact:rod]]';
const measure = s => ({ tokens: codec.encode(s).length, bytes: Buffer.byteLength(s) });
const size = { v2: measure(v2), mkx: measure(mkx), anchor: measure(anchor), guide: measure(companionText('mkx')) };
assert(size.mkx.tokens < size.v2.tokens && size.mkx.bytes < size.v2.bytes && size.guide.tokens <= 1200);

// Feed both transports the same four-token cadence. Give V2 every real throttled preview, including partial HTML.
function chunks(text, stride) {
  const tokens = codec.encode(text);
  const out = [];
  let previous = '';
  for (let i = 0; i < tokens.length; i += stride) {
    const prefix = codec.decode(tokens.slice(0, i + stride)).replace(/�$/, '');
    out.push(prefix.slice(previous.length));
    previous = prefix;
  }
  assert.equal(out.join(''), text);
  return out;
}
const provider = await startMockServer(async (req, res, raw) => {
  const { messages } = JSON.parse(raw);
  const direct = messages.some(m => m.role === 'system' && m.content.includes('```mkx'));
  const tool = !direct && !messages.some(m => m.role === 'tool');
  const output = chunks(direct ? mkx : tool ? v2 : anchor, 4);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [i, content] of output.entries()) {
    await delay(16);
    const call = { index: 0, ...(!i && { id: 'diagram', type: 'function' }),
      function: { ...(!i && { name: 'mount_artifact' }), arguments: content } };
    const delta = tool ? { tool_calls: [call] } : { content };
    const end = i === output.length - 1 ? (tool ? 'tool_calls' : 'stop') : null;
    const frame = { model: 'replay', choices: [{ index: 0, delta, finish_reason: end }] };
    res.write('data: ' + JSON.stringify(frame) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});

const dir = await mkdtemp(resolve(tmpdir(), 'mkx-phase1-'));
const port = await freePort();
const server = createLocalSpaHttpServer({
  port, webDistRoot: dir, accessToken: '', spaPages: new Set(['/']), spaPageRegex: /^$/, routes: [],
  makeError: (_, message) => new Error(message), isExpectedRequestError: () => undefined,
  async beforeRoutes(_req, res, path) {
    if (!path.startsWith('/trial/')) return false;
    const direct = path === '/trial/mkx';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    const send = data => { res.write('data: ' + JSON.stringify(data) + '\n\n'); };
    try {
      let mounted;
      const result = await runCompanionTurn('画出双杆电磁感应，调节右杆速度。', [], undefined, {
        mkxCanary: direct, provider: { baseUrl: provider.origin + '/v1', model: 'replay' },
        runEffect: (step, invoke) => invoke(String(step.index)),
        tools: { workspace: {
          presentationOnly: true, presentationTool: presentationTool({}, ''), writes: () => [],
          execute: async (_, args) => {
            const normalized = normalizeArtifact(args.view);
            assert(normalized.ok && verifyArtifactSecurityAndBindings(normalized.view).ok);
            mounted = normalized.view;
            return JSON.stringify({ mountId: 'rod', state: 'done' });
          },
        } },
        onTextDelta: delta => send({ delta }),
        onActivity: activity => {
          if (activity.kind === 'artifact_preview') send({ ...activity, turnId: 'trial' });
        },
      });
      assert.equal(result.message, direct ? mkx : anchor);
      assert.equal(Boolean(mounted), !direct);
      send({ done: true, view: mounted });
    } catch (error) {
      send({ error: String(error) });
    }
    res.end();
    return true;
  },
});
let browser;
try {
  await build({
    root: web, configFile: false, logLevel: 'error', resolve: { dedupe: ['react', 'react-dom'] },
    build: { outDir: dir, cssCodeSplit: false, assetsInlineLimit: 0,
      rolldownOptions: { input: resolve(import.meta.dirname, 'mkx-browser.jsx'),
        output: { entryFileNames: 'app.js', assetFileNames: '[name][extname]' } } },
  });
  await writeFile(resolve(dir, 'index.html'), [
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">',
    '<link rel="stylesheet" href="/style.css"><main class="companion-turn"></main><script type="module" src="/app.js"></script>',
  ].join(''));
  await listenLoopback(server, port);
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.addInitScript(() => {
    if (window === parent) return;
    function observe() {
      if (document.querySelector('#mc-root svg line')?.getBoundingClientRect().width) {
        requestAnimationFrame(() => parent.postMessage('rod-painted', '*'));
      } else requestAnimationFrame(observe);
    }
    requestAnimationFrame(observe);
  });
  await page.goto('http://127.0.0.1:' + port);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const trial = mode => page.evaluate(m => window.runTrial(m), mode);
  const timings = { v2: [], mkx: [] };
  for (let i = 0; i < 6; i++) {
    for (const mode of i % 2 ? ['mkx', 'v2'] : ['v2', 'mkx']) {
      const ms = await trial(mode);
      if (i) timings[mode].push(ms);
      const surface = mode === 'mkx' ? page : page.frameLocator('iframe');
      const output = surface.locator(mode === 'mkx' ? '.mkx-Metric strong' : '#emf');
      assert.match(await output.innerText({ timeout: 3000 }), /^3\b/);
      const slider = surface.locator('input[type=range]');
      await slider.press('ArrowRight', { timeout: 3000 });
      assert.match(await output.innerText(), /^4\b/);
      await slider.press('ArrowLeft');
    }
  }
  const cuts = [];
  for (const parts of [[...mkx], chunks(mkx, 1)]) {
    let prefix = '';
    cuts.push(await page.evaluate(p => window.checkCuts(p), parts.map(part => prefix += part)));
  }
  const simple = await page.evaluate(m => window.checkSimple(m), mkx);
  console.log(JSON.stringify({ browser: browser.version(), size, timings, cuts, simple, errors }, null, 2));
  assert.equal(simple, fallback);
  const median = times => times.toSorted((a, b) => a - b)[2];
  assert(median(timings.mkx) < median(timings.v2));
  assert.equal(errors.length, 0);
  assert(cuts.every(c => !c.leaks && c.maxWidth <= 390 && c.columns === 1 && c.lines === 4));
} finally {
  await browser?.close();
  if (server.listening) await closeServer(server);
  await provider.close();
  await rm(dir, { recursive: true, force: true });
}

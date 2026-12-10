import { mkdir, writeFile } from 'node:fs/promises';
import { resolvePlaywrightPath } from '/private/tmp/mk-man213/scripts/acceptance/v015/lib/playwright-harness.mjs';

const [mode = 'before', materialId = 'F54EA1DFDD405B51911926B1C1'] = process.argv.slice(2);
const base = 'http://127.0.0.1:4327';
const dir = '/private/tmp/man213-data/dom';
await mkdir(dir, { recursive: true });
const { chromium } = await import(resolvePlaywrightPath());
const channel = process.env.MANGEKYO_CHROME_CHANNEL || 'chrome';
let browser;
try { browser = await chromium.launch({ channel, headless: true }); }
catch { browser = await chromium.launch({ headless: true }); }
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push(String(e?.message || e)));
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
const out = { mode, base, materialId, steps: [] };
const snap = async name => {
  const text = await page.locator('body').innerText();
  await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
  await writeFile(`${dir}/${name}.txt`, text);
  out.steps.push({ name, url: page.url(), text: text.slice(0, 4000) });
};
const settle = async () => { await page.waitForLoadState('networkidle').catch(() => {}); await page.waitForTimeout(800); };

try {
  if (mode === 'before' || mode === 'after' || mode === 'paper') {
    await page.goto(base + '/today', { waitUntil: 'domcontentloaded' });
    await settle();
    await snap(`today-${mode}`);
  }
  if (mode === 'before' || mode === 'correct' || mode === 'inspect') {
    await page.goto(`${base}/materials/saved/${materialId}`, { waitUntil: 'domcontentloaded' });
    await settle();
    await page.getByText('核对详情').first().click().catch(() => {});
    await page.waitForTimeout(500);
    await snap(`material-${mode}-initial`);
    if (mode === 'correct') {
      await page.getByRole('button', { name: '更正原答' }).first().click();
      const form = page.locator('form').filter({ hasText: '本人当时的作答' }).first();
      await form.locator('textarea, input[type="text"]').first().fill('B');
      await form.getByRole('button', { name: '保存原答' }).click();
      await page.getByText('本人已更正 · 核验正确').first().waitFor({ timeout: 20000 });
      await snap('material-correct-saved');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await settle();
      await snap('material-correct-reloaded');
    }
  }
} finally {
  out.errors = errors;
  await browser.close();
  console.log(JSON.stringify(out, null, 1));
}

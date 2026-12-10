import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkOverflowAt375, createDryRunSmokeServer, launchChromium,
  openDualViewportSession, resolveEvidenceDir, scanSpoilerKeys, writeEvidenceReport,
} from './lib/playwright-harness.mjs';
import {
  applyVirtualClock, injectDropAndReplay, measureDragRaf, restartStudioProcess,
  setWebLifecycleFrozen, startIsolatedStudio, verifySseLastSeqResume,
} from './lib/chaos-and-clock.mjs';

export const HARNESS_META = {
  version: '0.15.0',
  viewports: [{ name: 'desktop', width: 1440, height: 900 }, { name: 'mobile', width: 390, height: 844 }],
  overflowWidth: 375,
  journeyCount: 8,
};
const DIR = path.dirname(fileURLToPath(import.meta.url));
const readJson = rel => JSON.parse(readFileSync(path.join(DIR, rel), 'utf8'));
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const interp = (val, vars) => typeof val === 'string'
  ? val.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : `{${k}}`))
  : Array.isArray(val) ? val.map(v => interp(v, vars))
  : val && typeof val === 'object' ? Object.fromEntries(Object.entries(val).map(([k, v]) => [k, interp(v, vars)])) : val;

const getByPath = (obj, p) => p.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);

function extractVars(json, vars, captureVar) {
  if (!json || typeof json !== 'object') return;
  const map = {
    id: json.id, jobId: json.job?.id ?? json.jobId, sessionId: json.session?.id ?? json.sessionId,
    undo_token: json.undo_token ?? json.undoToken, classroomId: json.classroom?.id ?? json.classrooms?.[0]?.id ?? json.classroomId,
    textbookId: json.textbookId ?? json.page?.id, paperId: json.paper?.id ?? json.paperId,
    sourceId: json.sourceId ?? json.source?.id ?? json.sources?.[0]?.id ?? json.claims?.[0]?.sourceId,
  };
  for (const [k, v] of Object.entries(map)) if (v !== undefined && v !== null) vars[k] = v;
  if (captureVar) for (const [k, p] of Object.entries(captureVar)) { const v = getByPath(json, p); if (v !== undefined) vars[k] = v; }
}

function hasForbiddenTag(val, tag) {
  if (val === tag) return true;
  if (Array.isArray(val)) return val.some(x => hasForbiddenTag(x, tag));
  return Boolean(val && typeof val === 'object' && Object.values(val).some(v => hasForbiddenTag(v, tag)));
}

export function validateJourneyCatalog() {
  const matrix = readJson('fixtures/coverage-matrix.json'), data = readJson('fixtures/journeys-data.json'), errors = [];
  const features = matrix.features || [];
  if (features.length !== 21) errors.push(`Expected 21 features, got ${features.length}`);
  let tier1 = 0, tier2 = 0;
  for (const f of features) {
    const t1 = (f.tier1 || []).length, t2 = (f.tier2 || []).length;
    tier1 += t1; tier2 += t2;
    if (t1 < 5) errors.push(`Feature ${f.id} has ${t1} Tier 1 cases (< 5)`);
    if (t2 < 5) errors.push(`Feature ${f.id} has ${t2} Tier 2 cases (< 5)`);
  }
  const tier3 = (matrix.tier3Pairwise || []).length, journeys = data.journeys || [];
  if (tier3 < 21) errors.push(`Expected >= 21 Tier 3 pairwise cases, got ${tier3}`);
  if (journeys.length !== 8) errors.push(`Expected 8 Golden Journeys, got ${journeys.length}`);
  for (let i = 1; i <= 8; i++) {
    const j = journeys.find(item => item.id === i);
    if (!j || !(j.steps || []).length || !j.assertions) errors.push(`Journey ${i} incomplete`);
  }
  return { ok: errors.length === 0, featureCount: features.length, tierCounts: { tier1, tier2, tier3, tier4: journeys.length }, journeyCount: journeys.length, errors };
}

async function checkDom(page, step, vars) {
  if (step.selector) {
    const count = await page.locator(step.selector).count();
    if (step.minCount !== undefined && count < step.minCount) throw new Error(`${step.selector} count ${count} < ${step.minCount}`);
    if (step.maxCount !== undefined && count > step.maxCount) throw new Error(`${step.selector} count ${count} > ${step.maxCount}`);
  }
  for (const bad of step.forbiddenSelectors || []) if ((await page.locator(bad).count()) > 0) throw new Error(`Forbidden selector: ${bad}`);
  if (step.maxPrimitiveFamilies !== undefined) {
    const fam = await page.evaluate(() => new Set(
      [...document.querySelectorAll('[data-primitive-family],[data-presentation-primitive]')].map(
        el => el.getAttribute('data-primitive-family') || el.getAttribute('data-presentation-primitive'),
      ).filter(Boolean),
    ).size);
    if (fam > step.maxPrimitiveFamilies) throw new Error(`Primitive families ${fam} > ${step.maxPrimitiveFamilies}`);
  }
  const bodyText = await page.locator('body').innerText();
  for (const txt of [...(step.absentText || []), ...(step.absentTextVar ? interp(step.absentTextVar, vars) : [])]) {
    if (txt && bodyText.includes(txt)) throw new Error(`Forbidden text: ${txt}`);
  }
  for (const txt of step.requiredText || []) if (!bodyText.includes(txt)) throw new Error(`Missing required text: ${txt}`);
}

async function runInteract(page, step, vars) {
  if (step.action === 'dragRaf') {
    const out = await measureDragRaf(page, step);
    if (step.expectText && !(await page.locator('body').innerText()).includes(step.expectText)) throw new Error(`Missing post-drag text: ${step.expectText}`);
    return out;
  }
  if (step.action === 'click') await page.locator(step.selector).first().click();
  else if (step.action === 'sketch') {
    const box = await page.locator(step.selector).first().boundingBox();
    if (!box) throw new Error(`Sketch target missing: ${step.selector}`);
    const pts = step.points || [[0.15, 0.7], [0.4, 0.5], [0.65, 0.3], [0.85, 0.2]];
    await page.mouse.move(box.x + box.width * pts[0][0], box.y + box.height * pts[0][1]);
    await page.mouse.down();
    for (const [rx, ry] of pts.slice(1)) await page.mouse.move(box.x + box.width * rx, box.y + box.height * ry);
    await page.mouse.up();
    if (step.submitSelector) await page.locator(step.submitSelector).first().click();
  } else if (step.action === 'upload') {
    const files = Array.from({ length: step.fileCount || 2 }, (_, i) => ({ name: `page-${i + 1}.png`, mimeType: 'image/png', buffer: PNG_1X1 }));
    await page.locator(step.selector).first().setInputFiles(files);
    if (step.submitSelector) await page.locator(step.submitSelector).first().click();
  } else if (step.action === 'reload') await page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 });
  if (step.expectSelector) await page.locator(step.expectSelector).first().waitFor({ state: 'visible', timeout: 10_000 });
  if (step.absentSelector) await page.locator(step.absentSelector).first().waitFor({ state: 'detached', timeout: 10_000 });
  if (step.expectText || step.absentText) await checkDom(page, { requiredText: step.expectText ? [step.expectText] : [], absentText: step.absentText }, vars);
  return { interacted: step.action };
}

async function runStep(step, ctx) {
  const { mode, targetUrl, session, evidenceDir, allowRestart, isolatedHandle, data, journey, vars } = ctx;
  const slots = step.viewport ? [session[step.viewport]] : [session.desktop, session.mobile];
  if (step.kind === 'clock') return (await Promise.all(slots.map(s => applyVirtualClock(s.page, step))))[0];
  if (step.kind === 'screenshot') {
    await session.desktop.page.screenshot({ path: path.join(evidenceDir, `${step.name}.png`), fullPage: true });
    await session.mobile.page.screenshot({ path: path.join(evidenceDir, `${step.name}-mobile.png`), fullPage: true });
    return { screenshot: `${step.name}.png` };
  }
  if (step.kind === 'navigate') {
    const route = interp(step.route, vars), expectedTabs = step.expectedTabs || journey.assertions?.requiredNavTabs || data.navTabs;
    for (const slot of slots) {
      if (step.spa) {
        await slot.page.evaluate(r => { history.pushState({}, '', r); dispatchEvent(new PopStateEvent('popstate')); }, route);
        if (step.expectOffline && (await slot.page.evaluate(() => navigator.onLine))) throw new Error('Expected navigator.onLine === false');
      } else {
        await slot.page.goto(new URL(route, targetUrl).href, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        if (step.reload) await slot.page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 });
      }
      if (step.waitForSelector) await slot.page.locator(step.waitForSelector).first().waitFor({ timeout: 10_000 });
      if (step.assertTabs) {
        const tabs = await slot.page.evaluate(() => {
          const navs = [...document.querySelectorAll('nav[aria-label="主导航"], nav')];
          const nav = navs.find(n => n.getClientRects().length > 0) || navs[0];
          if (!nav) return [];
          const items = [...nav.querySelectorAll('a, button, [role="tab"], .nav-tab')];
          return (items.length ? items : [...nav.children]).map(el => el.textContent.trim()).filter(Boolean);
        });
        if (tabs.length !== expectedTabs.length || !expectedTabs.every(t => tabs.some(x => x.includes(t)))) {
          throw new Error(`Nav tabs mismatch on ${route}: got ${JSON.stringify(tabs)}, expected ${JSON.stringify(expectedTabs)}`);
        }
      }
    }
    const overflow = step.checkOverflow ? await checkOverflowAt375(session.mobile.page) : { ok: true };
    if (!overflow.ok) throw new Error(`Overflow at 375px on ${route}: ${overflow.scrollWidth} > ${overflow.clientWidth}`);
    if (step.checkOverflow) ctx.checkedOverflow = true;
    return { route, overflow };
  }
  if (step.kind === 'domAssert') { for (const slot of slots) await checkDom(slot.page, step, vars); return { ok: true }; }
  if (step.kind === 'interact') { let out; for (const slot of slots) out = await runInteract(slot.page, step, vars); return out; }
  if (step.kind === 'apiCheck') {
    const reqPath = interp(step.path, vars), reqBody = step.body ? interp(step.body, vars) : undefined;
    const headers = { ...(reqBody ? { 'content-type': 'application/json' } : {}), ...(step.useWatermark ? { 'x-deletion-watermark': String(vars.watermark || '1') } : {}) };
    const res = await fetch(new URL(reqPath, targetUrl), { method: step.method || 'GET', headers: Object.keys(headers).length ? headers : undefined, body: reqBody ? JSON.stringify(reqBody) : undefined });
    const allowed = Array.isArray(step.expectedStatus) ? step.expectedStatus : [step.expectedStatus || 200];
    if (!allowed.includes(res.status)) throw new Error(`${reqPath} HTTP ${res.status} not in ${allowed}`);
    if (res.headers.get('x-deletion-watermark')) vars.watermark = res.headers.get('x-deletion-watermark');
    const json = await res.json().catch(() => null);
    extractVars(json, vars, step.captureVar);
    if (step.scanSpoiler) {
      if (!json) throw new Error(`Expected JSON for spoiler scan at ${reqPath}`);
      const leaks = scanSpoilerKeys(json, journey.assertions?.forbiddenKeys || data.forbiddenLeakKeys);
      if (leaks.length) throw new Error(`Spoiler leak at ${reqPath}: ${leaks.join(', ')}`);
    }
    if (step.assertNoPaidLock && (typeof json?.paidOptOutLock !== 'boolean' || json.paidOptOutLock !== false)) throw new Error('Paid opt-out lock missing or true');
    if (step.minCrossOutRatio !== undefined && (typeof json?.crossOutRatio !== 'number' || json.crossOutRatio < step.minCrossOutRatio)) throw new Error(`Triage ratio ${json?.crossOutRatio} < ${step.minCrossOutRatio}`);
    if (step.maxPlaybookEntries !== undefined && (!Array.isArray(json?.entries) || json.entries.length > step.maxPlaybookEntries)) throw new Error(`Playbook invalid/exceeds ${step.maxPlaybookEntries}`);
    if (res.status === 200 && Array.isArray(step.assertFieldsWhen200)) {
      for (const f of step.assertFieldsWhen200) if (json?.[f] === undefined || json?.[f] === null || json?.[f] === '') throw new Error(`Missing field "${f}" on ${reqPath}`);
    }
    if (step.forbidTag && hasForbiddenTag(json, step.forbidTag)) throw new Error(`Forbidden tag "${step.forbidTag}" at ${reqPath}`);
    if (step.assertZeroDelta) {
      const d = json?.cognitionDelta ?? json?.delta ?? json?.probDelta;
      if (typeof d !== 'number' || d !== 0) throw new Error(`Expected zero cognition delta at ${reqPath}, got ${d}`);
    }
    if (step.assertPathEqual) for (const [p, v] of Object.entries(step.assertPathEqual)) if (getByPath(json, p) !== v) throw new Error(`${reqPath} ${p}=${getByPath(json, p)} !== ${v}`);
    for (const bad of interp(step.forbidText || [], vars)) if (JSON.stringify(json ?? '').includes(bad)) throw new Error(`Forbidden API text: ${bad}`);
    return { status: res.status };
  }
  if (step.kind === 'chaos') {
    if (step.action === 'offline') {
      session.desktop.telemetry.setOfflineExpected(step.offline); session.mobile.telemetry.setOfflineExpected(step.offline);
      await Promise.all([session.desktop.context.setOffline(Boolean(step.offline)), session.mobile.context.setOffline(Boolean(step.offline))]);
      return { offline: Boolean(step.offline) };
    }
    if (step.action === 'dropAndReplay') {
      const out = await injectDropAndReplay(session.desktop.page, targetUrl, step, session.desktop.telemetry);
      extractVars(out.body, vars, step.captureVar); return out;
    }
    if (step.action === 'freezeSse') {
      await Promise.all([setWebLifecycleFrozen(session.desktop.context, session.desktop.page, step.frozen), setWebLifecycleFrozen(session.mobile.context, session.mobile.page, step.frozen)]);
      return { state: step.frozen ? 'frozen' : 'active' };
    }
    if (step.action === 'restartStudio') return restartStudioProcess({ mode, targetUrl, allowRestart, isolatedHandle, composeFile: step.composeFile });
    if (step.action === 'verifyLastSeq') {
      const out = await verifySseLastSeqResume(targetUrl, interp(step.eventsPath, vars), step.lastSeq ?? 0);
      if (!out.ok) throw new Error(`SSE resume failed on ${step.eventsPath}: ${JSON.stringify(out)}`);
      return out;
    }
  }
  throw new Error(`Unsupported step: ${step.kind}/${step.action || ''}`);
}

export async function runGoldenJourneys(options = {}) {
  const mode = options.mode || 'dry-run', catalog = validateJourneyCatalog();
  if (!catalog.ok) throw new Error(`Invalid journey catalog: ${catalog.errors.join('; ')}`);
  const data = readJson('fixtures/journeys-data.json'), evidenceDir = resolveEvidenceDir(options.evidenceDir);
  const validIds = new Set(data.journeys.map(j => j.id)), reqIds = options.journeyIds;
  const selected = reqIds !== undefined ? data.journeys.filter(j => reqIds.includes(j.id)) : data.journeys;
  if (reqIds !== undefined && (!Array.isArray(reqIds) || !reqIds.length || reqIds.some(id => !Number.isInteger(id) || !validIds.has(id)) || !selected.length)) {
    return { ok: false, mode, targetUrl: mode === 'dry-run' ? null : (options.targetUrl || null), passed: 0, failed: reqIds?.length || 1, skippedDryRun: 0, journeys: [], evidenceDir, error: `Invalid journeyIds: ${JSON.stringify(reqIds)}` };
  }
  let smoke = null, isolatedHandle = null, targetUrl = options.targetUrl || null;
  if (mode === 'dry-run') { smoke = await createDryRunSmokeServer(data); targetUrl = smoke.url; }
  else if (mode === 'isolated' && !targetUrl) { isolatedHandle = await startIsolatedStudio(); targetUrl = isolatedHandle.url; }
  else if (!targetUrl) throw new Error('live mode requires options.targetUrl');

  const { browser, pwPath, channel } = await launchChromium(), journeys = [];
  let passed = 0, failed = 0, skippedDryRun = 0;
  try {
    for (const journey of selected) {
      const session = await openDualViewportSession(browser), stepResults = [], vars = {};
      const ctx = { mode, targetUrl, session, evidenceDir, allowRestart: Boolean(options.allowRestart), isolatedHandle, data, journey, vars, checkedOverflow: false };
      try {
        for (const step of journey.steps) {
          if (mode === 'dry-run' && step.kind === 'chaos' && step.action === 'restartStudio') {
            skippedDryRun++; stepResults.push({ name: step.name, status: 'skipped-dry-run' }); continue;
          }
          stepResults.push({ name: step.name, status: 'passed', out: await runStep(step, ctx) });
        }
        if (journey.assertions?.checkOverflowAt375 && !ctx.checkedOverflow) {
          const ov = await checkOverflowAt375(session.mobile.page);
          if (!ov.ok) throw new Error(`End-of-journey 375px overflow: ${ov.scrollWidth} > ${ov.clientWidth}`);
        }
        const [dTel, mTel] = [session.desktop.telemetry.snapshot(), session.mobile.telemetry.snapshot()], a = journey.assertions || {};
        if (dTel.consoleErrors.length + mTel.consoleErrors.length > (a.maxConsoleErrors ?? 0)
          || dTel.pageErrors.length + mTel.pageErrors.length > (a.maxPageErrors ?? 0)
          || dTel.http5xx.length + mTel.http5xx.length > (a.maxUnexpected5xx ?? 0)) {
          throw new Error(`Telemetry errors: ${JSON.stringify({ desktop: dTel, mobile: mTel })}`);
        }
        passed++; journeys.push({ id: journey.id, code: journey.code, ok: true, steps: stepResults });
      } catch (e) {
        failed++; journeys.push({ id: journey.id, code: journey.code, ok: false, error: String(e?.message || e), steps: stepResults });
      } finally { await session.close(); }
    }
    const summary = { ok: failed === 0 && passed > 0, mode, targetUrl: mode === 'dry-run' ? null : targetUrl, playwright: { pwPath, channel }, passed, failed, skippedDryRun, journeys, evidenceDir };
    await writeEvidenceReport(evidenceDir, 'acceptance.json', summary);
    return summary;
  } finally {
    await browser.close().catch(() => {});
    if (smoke) await smoke.close().catch(() => {});
    if (isolatedHandle) await isolatedHandle.stop().catch(() => {});
  }
}

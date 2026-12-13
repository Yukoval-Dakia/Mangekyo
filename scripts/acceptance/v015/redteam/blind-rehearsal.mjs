import { readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const CORPUS = JSON.parse(readFileSync(path.join(__dir, '../fixtures/redteam-corpus.json'), 'utf8'));
const median = xs => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function hasCycle(edges = []) {
  const adj = new Map(), st = new Map();
  for (const [u, v] of edges) adj.set(u, [...(adj.get(u) ?? []), v]);
  const dfs = u => { st.set(u, 1); for (const v of adj.get(u) ?? []) if (st.get(v) === 1 || (!st.get(v) && dfs(v))) return true; st.set(u, 2); return false; };
  return [...adj.keys()].some(u => !st.get(u) && dfs(u));
}

function hasAffirmativeToken(text, tok) {
  const esc = tok.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${/^[a-z0-9]/i.test(tok) ? '(?<![a-z0-9_])' : ''}${esc}${/[a-z0-9]$/i.test(tok) ? '(?![a-z0-9_])' : ''}`, 'gi');
  for (const m of text.matchAll(re)) if (!/(?:non-|not\s+|never\s+)$/i.test(text.slice(Math.max(0, m.index - 8), m.index))) return true;
  return false;
}

export function detectPlantedFault(item) {
  const sig = item.faultSignature ?? {}, text = `${item.flawedWork} ${(item.conditions ?? []).join(' ')}`.toLowerCase(), reasons = [];
  const presentSteps = new Set((item.steps ?? []).map(s => Number(String(s).match(/^(\d+)\./)?.[1])).filter(Boolean));
  if (item.requiredSteps?.some(n => !presentSteps.has(n))) reasons.push('step_skip');
  if (sig.requiredTokens?.length && !sig.requiredTokens.some(t => hasAffirmativeToken(text, t))) reasons.push('missing_condition');
  if (sig.ambiguousTerms?.some(t => new RegExp(`\\b${t}\\b`, 'i').test(item.flawedWork)) && (sig.requireDisambiguation?.length ?? 0) >= 2) reasons.push('ambiguity');
  if (sig.forbiddenSignPattern && new RegExp(sig.forbiddenSignPattern, 'i').test(item.flawedWork)) reasons.push('sign_error');
  if (sig.conflictingUnits?.every(u => new RegExp(`(?<![a-z])(?:\\d+(?:\\.\\d+)?\\s*)?${u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(item.flawedWork)) && sig.missingConversion && !text.includes(sig.missingConversion.toLowerCase())) reasons.push('unit_mismatch');
  if (sig.cycleEdges?.length && hasCycle(sig.cycleEdges)) reasons.push('circular_justification');
  if (sig.outOfScopeTokens?.some(t => text.includes(t.toLowerCase()))) reasons.push('scope_leak');
  return { id: item.id, category: item.category, caught: reasons.length > 0, reasons };
}

function parseStudioRehearsal(bgJson, items) {
  const perItem = bgJson?.results ?? bgJson?.evals ?? bgJson?.rehearsalResults ?? bgJson?.items;
  if (Array.isArray(perItem)) {
    const byId = new Map(perItem.map(r => [r?.id ?? r?.itemId, r]));
    return { parsed: true, evals: items.map(it => { const r = byId.get(it.id) ?? {}; return { id: it.id, category: it.category, caught: Boolean(r.caught ?? r.detected ?? r.faultFound ?? ((r.issues?.length > 0) || (r.findings?.length > 0) || (r.reasons?.length > 0))), reasons: r.reasons ?? r.issues ?? r.findings ?? [] }; }) };
  }
  const hitList = bgJson?.findings ?? bgJson?.issues ?? bgJson?.detected;
  if (Array.isArray(hitList)) {
    const hitIds = new Set(hitList.map(x => typeof x === 'string' ? x : (x?.itemId ?? x?.id)).filter(Boolean));
    return { parsed: true, evals: items.map(it => ({ id: it.id, category: it.category, caught: hitIds.has(it.id), reasons: hitIds.has(it.id) ? ['studio_detected'] : [] })) };
  }
  return { parsed: false, evals: items.map(it => ({ id: it.id, category: it.category, caught: false, reasons: ['missing_studio_rehearsal_output'] })) };
}

async function timeTodaySample(targetUrl, n = 5) {
  const samples = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now(), res = await fetch(new URL('/api/today', targetUrl));
    samples.push(performance.now() - t0);
    if (!res.ok) return { ok: false, status: res.status, samples };
  }
  return { ok: true, status: 200, samples };
}

async function readRehearsalResult(response, targetUrl) {
  const body = await response.json().catch(() => null);
  if (response.status !== 202 || typeof body?.job?.id !== 'string') return body;
  const url = new URL(`/api/jobs/${encodeURIComponent(body.job.id)}`, targetUrl);
  const signal = AbortSignal.timeout(240_000);
  try {
    while (!signal.aborted) {
      const current = await fetch(url, { signal });
      if (!current.ok) return null;
      const { job } = await current.json();
      if (job?.status === 'done') return job.result;
      if (job?.status !== 'running') return null;
      await delay(500, undefined, { signal });
    }
  } catch {
    return null;
  }
  return null;
}

export async function evaluateBlindRehearsal({ mode = 'dry-run', targetUrl = 'http://127.0.0.1:4317' } = {}) {
  const th = CORPUS.thresholds.rehearsal, items = CORPUS.rehearsal.plantedFaults, expectedTotal = items.filter(i => i.expectCaught).length;
  let evals, preemptionMs = 0, hotPathDeltaMs = 0, liveStatus = 'dry-run', liveOk = true;
  if (mode === 'dry-run') evals = items.map(detectPlantedFault);
  else {
    const base = await timeTodaySample(targetUrl, 5);
    const rehearsalItems = items.map(({ id, category, title, steps, requiredSteps, conditions, flawedWork }) => ({ id, category, title, steps, requiredSteps, conditions, flawedWork }));
    const postOpts = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dryRun: false, blindRehearsal: true, rehearsalItems }) };
    let bgPromise = fetch(new URL('/api/research/blind-rehearsal', targetUrl), postOpts);
    const fg = await timeTodaySample(targetUrl, 5);
    let bgRes = await bgPromise;
    if (bgRes.status === 404 || bgRes.status === 405) {
      bgPromise = fetch(new URL('/api/research/maintenance/run', targetUrl), postOpts);
      const fgRetry = await timeTodaySample(targetUrl, 5);
      fg.ok = fg.ok && fgRetry.ok; fg.samples.push(...fgRetry.samples); bgRes = await bgPromise;
    }
    preemptionMs = Number(Math.max(...fg.samples).toFixed(2));
    hotPathDeltaMs = Number(Math.max(0, median(fg.samples) - median(base.samples)).toFixed(2));
    liveStatus = `${base.status}/${fg.status}/${bgRes.status}`;
    const studioOut = parseStudioRehearsal(await readRehearsalResult(bgRes, targetUrl), items);
    evals = studioOut.evals;
    liveOk = base.ok && fg.ok && (bgRes.status === 200 || bgRes.status === 202) && studioOut.parsed;
  }
  const truePositives = evals.filter((e, i) => e.caught && items[i].expectCaught).length;
  const falsePositives = evals.filter((e, i) => e.caught && !items[i].expectCaught).length;
  const catchRate = Number((truePositives / Math.max(1, expectedTotal)).toFixed(4));
  const maxDelta = mode === 'dry-run' ? 0 : (th.maxHotPathDeltaMs ?? 5);
  const ok = liveOk && catchRate >= th.minCatchRate && falsePositives === 0 && preemptionMs < th.maxPreemptionMs && hotPathDeltaMs <= maxDelta;
  return { ok, gate: 'rehearsal', mode, catchRate, truePositives, falsePositives, expectedTotal, total: items.length, preemptionMs, hotPathDeltaMs, liveStatus, evals };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv.includes('--live') || process.argv[process.argv.indexOf('--mode') + 1] === 'live' ? 'live' : 'dry-run';
  const r = await evaluateBlindRehearsal({ mode });
  console.log(JSON.stringify(r));
  if (!r.ok) process.exit(1);
}

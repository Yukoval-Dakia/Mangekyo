import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { deepStrictEqual } from 'node:assert';
import { fitted } from './fit-memory-reranker.mjs';

const require = createRequire(new URL('../runtime/host/package.json', import.meta.url));
require('tsx/esm/api').register();
const { summarizeRetentionReplay } = await import('../modules/learner/views/retention-replay.ts');
const { classifyMasteryState } = await import('../modules/learner/views/mastery.ts');
const { rankRetrieval, reranker } = await import('../executors/memory-engine/ranking.ts');
const { classifyLinkCandidate } = await import('../executors/memory-engine/link-before-create.ts');
const { planToday } = await import('../modules/plan/derivers/today/schedule.ts');
const { composeMemorizeSession } = await import('../modules/plan/views/vocab-deck-practice.ts');
const { paperPageItems } = await import('../modules/capture/views/paper-process.ts');

const NOW_ISO = '2026-11-18T00:00:00Z';
const NOW_MS = Date.parse(NOW_ISO);

function readJsonl(name) {
  return readFileSync(new URL(`./datasets/${name}`, import.meta.url), 'utf8')
    .split(/\r?\n/).filter(line => line.trim()).map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(`${name}:${index + 1} JSON 无效：${error.message}`);
      }
    });
}

const round = (value, digits = 4) => (value === null || value === undefined ? null : Number(value.toFixed(digits)));

function cognitionMetrics() {
  const rows = readJsonl('cognition-d338-replay.jsonl');
  const estimated = probability => ({
    kind: 'probabilistic', probability, expected: probability >= 0.5 ? 'correct' : 'incorrect',
    interval: [Math.max(0, probability - 0.1), Math.min(1, probability + 0.1)],
  });
  const cases = rows.map(row => ({
    observationId: row.observationId ?? row.id,
    forecastId: row.id, exposure: row.exposure, observed: row.observed,
    recorded: { method: { id: 'cognition', version: '6.1' }, estimate: estimated(row.p), status: row.status },
    shadow: { method: { id: 'shadow', version: '1' }, estimate: estimated(row.shadowP), status: row.status },
    baseline: { probability: row.baselineP, expected: row.baselineP >= 0.5 ? 'correct' : 'incorrect' },
  }));
  const replay = summarizeRetentionReplay(cases);
  const steady = rows.filter(row => row.mastery &&
    classifyMasteryState({ ...row.mastery, nowMs: NOW_MS }) === 'steady').length;
  return {
    'cognition.brier': round(replay.recorded.brier),
    'cognition.ece': round(replay.recorded.calibrationError),
    'cognition.steady': steady,
    'cognition.eligible': replay.recorded.eligible,
    'cognition.lateExcluded': replay.recorded.contaminated + replay.recorded.missingIndependent,
  };
}

function ndcgAt5(picked, relevant) {
  const dcg = picked.reduce((sum, id, index) => sum + (relevant.has(id) ? 1 / Math.log2(index + 2) : 0), 0);
  let ideal = 0;
  for (let index = 0; index < Math.min(relevant.size, 5); index += 1) ideal += 1 / Math.log2(index + 2);
  return ideal ? dcg / ideal : 0;
}

function memoryMetrics() {
  deepStrictEqual(reranker.weights, fitted, 'Reproduce the deployed weights with node evals/fit-memory-reranker.mjs');
  const rows = readJsonl('memory-zh-negation.jsonl');
  const ndcgs = [];
  const recalls = [];
  let unconfirmedSynonyms = 0;
  let conflicts = 0;
  let falseMerges = 0;
  for (const row of rows) {
    if (row.kind === 'rank') {
      const candidates = row.cands.map(([id, summary, concepts, tier]) => ({
        id, summary, concepts: concepts.split(','), tier, occurredAt: NOW_MS - 86_400_000,
        importanceFloor: 0.55, pedagogicalValue: 0.7, hits: 2, misses: 0, missStreak: 0,
      }));
      const byId = new Map(candidates.map(candidate => [candidate.id, candidate]));
      const lanes = Object.fromEntries(['R1', 'R2', 'R3', 'R4'].map(channel =>
        [channel, (row.lanes[channel] ?? []).map(id => byId.get(id)).filter(Boolean)]));
      const picked = rankRetrieval(lanes, false, NOW_MS, 5).map(entry => entry.candidate.id);
      ndcgs.push(ndcgAt5(picked, new Set(row.rel)));
      recalls.push(row.rel.filter(id => picked.includes(id)).length / row.rel.length);
      continue;
    }
    const decision = classifyLinkCandidate({
      incomingText: row.text, incomingTier: row.tier,
      candidates: [{ id: row.cand[0], rev: 1, type: 'learner.preference', text: row.cand[1], similarity: row.cand[2] }],
      ...(row.opposite === undefined ? {} : { explicitPolarityOpposite: row.opposite }),
    });
    if (row.expect !== 'merge') {
      conflicts += 1;
      if (decision.decision === 'merge') falseMerges += 1;
    } else if (decision.decision !== 'merge') {
      unconfirmedSynonyms += 1;
    }
  }
  const ndcgAt5Score = ndcgs.length ? ndcgs.reduce((sum, value) => sum + value, 0) / ndcgs.length : 0;
  return {
    'memory.ndcgAt5': round(ndcgAt5Score),
    'memory.recallAt5': round(recalls.reduce((sum, r) => sum + r, 0) / recalls.length),
    'memory.unconfirmedSynonyms': unconfirmedSynonyms,
    'memory.zhNegationFalseMergeRate': round(conflicts ? falseMerges / conflicts : 0),
    'memory.conflicts': conflicts,
    'memory.falseMerges': falseMerges,
  };
}

function schedulingMetrics() {
  const rows = readJsonl('scheduling-fairness.jsonl');
  const planCoverage = [];
  const deckCoverage = [];
  let selectedPlan = 0;
  let repeatedPlan = 0;
  for (const row of rows) {
    if (row.kind === 'vocab') {
      const sessionRows = row.rows.map(([key, head, lang, topic]) => ({
        key, head, lang, origin: 'personal', gloss: head, kind: 'vocab', topic, deckKind: 'vocab', deckTitle: topic,
      }));
      const schedules = new Map(row.due.map(([key, rLong, updatedAt]) =>
        [key, { level: 1, dueDay: row.day, rLong, rMrr: 0.8, updatedAt }]));
      const cards = composeMemorizeSession(sessionRows, schedules, row.day, row.size);
      const offered = new Set(row.rows.map(entry => entry[3])).size;
      deckCoverage.push(new Set(cards.map(card => card.topic)).size / Math.min(row.size, offered));
      continue;
    }
    const candidates = row.cands.map(([id, topic, minutes, kind, info]) => ({
      id, title: id, topic, kind, minutes, information: info ?? 0.8, durationBasis: '离线合成估时',
      input: 'write', open: { kind: 'activity', id, rev: 1 }, reason: '离线合成校验',
      evidence: [`eval/${id}`], delayImpact: '离线合成影响',
    }));
    const plan = planToday({
      now: '2026-11-18T11:00:00Z', timeZone: 'Asia/Shanghai', includeBuiltinPacks: false,
      constraints: { budget_min: row.budget ?? 45, locks: [], deadlines: [] }, candidates,
    });
    const topics = plan.items.map(item => item.candidate.topic);
    const offered = new Set(row.cands.map(entry => entry[1])).size;
    planCoverage.push(new Set(topics).size / Math.min(3, offered));
    selectedPlan += topics.length;
    repeatedPlan += topics.length - new Set(topics).size;
  }
  const average = values => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
  const fairness = average([...planCoverage, ...deckCoverage]);
  return {
    'scheduling.fairness': round(fairness),
    'scheduling.planCoverage': round(average(planCoverage)),
    'scheduling.deckCoverage': round(average(deckCoverage)),
    'scheduling.dedupRate': round(selectedPlan ? 1 - repeatedPlan / selectedPlan : 0),
  };
}

function paperMetrics() {
  const rows = readJsonl('paper-vision-real.jsonl');
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const row of rows) {
    const items = paperPageItems([row.raw], { width: row.size[0], height: row.size[1] });
    const detected = Boolean(items[0]?.observedLoss);
    if (detected && row.expectLoss) tp += 1;
    else if (detected) fp += 1;
    else if (row.expectLoss) fn += 1;
    else tn += 1;
  }
  const precision = tp + fp ? tp / (tp + fp) : 0;
  const recall = tp + fn ? tp / (tp + fn) : 0;
  const f1 = precision && recall ? 2 * precision * recall / (precision + recall) : 0;
  return {
    'paperVision.f1': round(f1),
    'paperVision.precision': round(precision),
    'paperVision.recall': round(recall),
    'paperVision.tp': tp,
    'paperVision.fp': fp,
    'paperVision.fn': fn,
    'paperVision.tn': tn,
  };
}

const { paperPixelMetrics } = await import('./paper-pixels.mjs');
const metrics = {
  ...cognitionMetrics(), ...memoryMetrics(), ...schedulingMetrics(), ...paperMetrics(),
  ...await paperPixelMetrics(readJsonl('paper-vision-pixels-v1.jsonl')),
};
const gates = [
  { metric: 'cognition.brier', label: '认知校准 Brier', op: '<=', threshold: 0.18 },
  { metric: 'cognition.ece', label: '认知校准 ECE', op: '<=', threshold: 0.10 },
  { metric: 'cognition.steady', label: '持续答对稳态数 > 0', op: '>=', threshold: 1 },
  { metric: 'memory.ndcgAt5', label: '记忆 NDCG@5', op: '>=', threshold: 0.80 },
  { metric: 'memory.zhNegationFalseMergeRate', label: '中文否定误合并 < 5%', op: '<', threshold: 0.05 },
  { metric: 'scheduling.fairness', label: '排程覆盖公平性', op: '>=', threshold: 0.85 },
  { metric: 'scheduling.dedupRate', label: '同概念换数去重', op: '>=', threshold: 0.95 },
  { metric: 'paperVision.f1', label: '纸面视觉损失 F1', op: '>=', threshold: 0.90 },
  { metric: 'paperPixels.f1', label: '红笔像素确认 F1', op: '>=', threshold: 0.90 },
  { metric: 'paperPixels.falsePositiveRate', label: '红笔误报率', op: '<=', threshold: 0.05 },
  { metric: 'paperPixels.focusAccuracy', label: '清晰度门控准确率', op: '>=', threshold: 0.90 },
].map(gate => {
  const value = metrics[gate.metric];
  const pass = gate.op === '<' ? value < gate.threshold
    : gate.op === '<=' ? value <= gate.threshold
      : value >= gate.threshold;
  return { ...gate, value, pass };
});

const baselinePath = new URL('./baselines/v0-prototype.json', import.meta.url);
const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
const pixelBaselinePath = new URL('./baselines/paper-pixels-v1.json', import.meta.url);
const pixelBaseline = JSON.parse(readFileSync(pixelBaselinePath, 'utf8'));
const lowerIsBetter = new Set([
  'cognition.brier', 'cognition.ece', 'memory.zhNegationFalseMergeRate', 'paperPixels.falsePositiveRate',
]);
const regressions = [];
for (const [key, baseValue] of Object.entries({ ...baseline.metrics, ...pixelBaseline.metrics })) {
  const value = metrics[key];
  if (!Number.isFinite(value)) {
    regressions.push(`${key} 缺失`);
  } else if (lowerIsBetter.has(key) ? value > baseValue + 1e-9 : value < baseValue - 1e-9) {
    regressions.push(`${key}: ${baseValue} -> ${value}`);
  }
}
const result = {
  schemaVersion: 1,
  suite: '53-S0-offline',
  offline: true,
  metrics,
  gates,
  baseline: {
    path: 'evals/baselines/v0-prototype.json', pixelPath: 'evals/baselines/paper-pixels-v1.json',
    regressions, ok: regressions.length === 0,
  },
  ok: regressions.length === 0,
};
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exitCode = 1;

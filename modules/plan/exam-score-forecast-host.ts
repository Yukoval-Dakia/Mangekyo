import {
  createCommandReadContext, createPropagationHooks, derivationId, factId, listActiveFactsByTypes,
  parseManifest, revalidateManifest, readEffectiveDerivation, readLearnerClock, readable, stableId, storeSettledValue,
  type CriterionObservationV2, type DbTransaction, type FactId, type FactSnapshot, type ManifestInput, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import { eventAttributedKcIds, eventKcPartialScore } from '@mangekyo/module-learner/facts/evidence-slice-v2';
import { estimateCalibratedExamScoreInterval, type ExamScoreForecastInput } from './exam-score-forecast.ts';
import { microDrillDayFor } from './micro-drill-host.ts';
import { planRule, planRuleType } from './rules.ts';

const forecastSlot = 'predict.forecast';
const reconciliationSlot = 'predict.reconciliation';
const method = 'plan/weighted-exam-score@1';
const hooks = createPropagationHooks([]);

type BasisRef = { id: FactId; rev: Revision; type: string };
type Attempt = {
  conceptId: FactId; submission: BasisRef; questionId: FactId; itemId?: string; occurredAt: string;
  outcome: 'correct' | 'incorrect' | 'partial' | 'unknown'; scoreNorm?: number; exposure: string;
  criteria?: readonly CriterionObservationV2[]; basisRefs: readonly BasisRef[];
};
type Reconciliation = {
  view: { id: string; key: string; kind: string; forecastId?: string; status?: string;
    observation?: { result: string; exposure: string }; evidence: readonly { id: string }[] };
  forecast: { estimate: { kind: string; probability?: number; bucket?: { kcId: string } }; input: {
    target: { itemId: string; dimensions?: { kcId?: string } };
  }; method: { id: string; version: string } };
  facts: readonly { input: Extract<ManifestInput, { kind: 'fact' }> }[];
};
type Evidence = {
  read: Pick<ReturnType<typeof createCommandReadContext>, 'fact'>;
  graph: { nodes: readonly { id: FactId; rev: Revision; factType: string; title: string; aliases: readonly string[] }[] };
  attempts: readonly Attempt[];
  mastery: ReadonlyMap<FactId, { status: string }>;
  retention: { reconciliations: readonly Reconciliation[] };
};

export async function readExamForecastTarget(tx: ReadTransaction, day: string) {
  const read = createCommandReadContext(tx, 'storage');
  const exams = [];
  let afterId: FactId | undefined;
  while (true) {
    const { rows } = await listActiveFactsByTypes(tx, { types: [planRuleType], purpose: 'storage', ...(afterId ? { afterId } : {}) });
    if (!rows.length) break;
    afterId = rows.at(-1)!.id;
    for (const row of rows) {
      const fact = await readable(() => read.fact(factId(row.id), { mode: 'following' }));
      if (!fact || fact.type !== planRuleType) continue;
      const exam = planRule(fact.value);
      if (exam.kind === 'exam' && exam.date >= day) exams.push({ exam, fact });
    }
  }
  return exams.sort((a, b) => a.exam.date.localeCompare(b.exam.date) ||
    a.fact.ref.id.localeCompare(b.fact.ref.id))[0];
}
type Target = NonNullable<Awaited<ReturnType<typeof readExamForecastTarget>>>;

const factBasis = (fact: FactSnapshot, mode: 'following' | 'pinned'): ManifestInput =>
  ({ kind: 'fact', id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, mode });

export async function gatherExamScoreForecast(tx: ReadTransaction, asOf: string, target: Target | undefined, load: () => Promise<Evidence>) {
  const empty = { exam: { title: '', scope: [], weights: [] }, mastery: [], calibration: [] };
  if (!target) return { forecast: { kind: 'unknown' as const, reason: 'missing_exam_weights' as const, detail: '暂无已配置的待考考试。' } };
  if (!target.exam.weights.some(row => row.weight > 0))
    return { forecast: estimateCalibratedExamScoreInterval(empty) };
  const { fact, exam } = target;
  const evidence = await load();
  const scope = exam.scope.map(topic => {
    const exact = evidence.graph.nodes.find(node => node.id === topic);
    const matches = exact ? [exact] : evidence.graph.nodes.filter(node => node.title === topic || node.aliases.includes(topic));
    return { topic, conceptIds: matches.length === 1 ? [matches[0]!.id] : [] };
  });
  const weightedTopics = new Set(exam.weights.filter(row => row.weight > 0).map(row => row.topic));
  const conceptIds = new Set(scope.filter(row => weightedTopics.has(row.topic)).flatMap(row => row.conceptIds));
  const witnesses: ManifestInput[] = [factBasis(fact, 'following')];
  const open = (ref: BasisRef) => evidence.read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
  const mastery: ExamScoreForecastInput['mastery'][number][] = [];
  for (const id of conceptIds) {
    const status = evidence.mastery.get(id)?.status;
    if (!status || status === 'unknown') continue;
    const node = evidence.graph.nodes.find(row => row.id === id)!;
    const concept = await readable(() => evidence.read.fact(id, { mode: 'following' }));
    if (!concept || concept.ref.rev !== node.rev || concept.type !== node.factType) continue;
    const attempts = new Map<string, number>();
    for (const row of evidence.attempts) {
      if (row.conceptId !== id || row.exposure !== 'independent' || !(Date.parse(row.occurredAt) <= Date.parse(asOf))) continue;
      if (row.outcome === 'unknown') continue;
      const score = row.outcome === 'correct' ? 1 : row.outcome === 'incorrect' ? 0
        : eventAttributedKcIds(row) === null ? row.scoreNorm : eventKcPartialScore(row, id);
      if (score === undefined || !Number.isFinite(score) || score < 0 || score > 1) continue;
      const key = JSON.stringify([row.submission.id, row.questionId, row.itemId ?? '']);
      if (attempts.has(key)) continue;
      const refs = [row.submission, ...row.basisRefs];
      const opened = await Promise.all(refs.map(ref => readable(() => open(ref))));
      if (opened.some((source, index) => !source || source.type !== refs[index]?.type)) continue;
      attempts.set(key, score);
      witnesses.push(...opened.flatMap(source => source ? [factBasis(source, 'pinned')] : []));
    }
    if (!attempts.size) continue;
    const mean = (1 + [...attempts.values()].reduce((sum, score) => sum + score, 0)) / (attempts.size + 2);
    mastery.push({ conceptId: id, mean, uncertainty: Math.sqrt(mean * (1 - mean) / (attempts.size + 3)),
      independentAttemptCount: attempts.size, attemptIds: [...attempts.keys()] });
    witnesses.push(factBasis(concept, 'following'));
  }

  const calibration: ExamScoreForecastInput['calibration'][number][] = [];
  let calibrationMethod: string | undefined;
  for (const { view, forecast, facts } of evidence.retention.reconciliations) {
    const { estimate, input } = forecast;
    const conceptId = input.target.dimensions?.kcId ?? estimate.bucket?.kcId;
    const methodRef = `${forecast.method.id}@${forecast.method.version}`;
    // The authorized reconciliation projection appends the observed submission after its forecast basis.
    const submission = view.evidence.at(-1)?.id;
    if (view.kind !== 'reconciliation' || !view.forecastId || !submission ||
        !['matched', 'missed'].includes(view.status ?? '') || view.observation?.exposure !== 'independent' ||
        !['correct', 'incorrect'].includes(view.observation.result) || estimate.kind !== 'probabilistic' ||
        estimate.probability === undefined || !conceptIds.has(conceptId as FactId) ||
        (calibrationMethod !== undefined && calibrationMethod !== methodRef)) continue;
    calibrationMethod = methodRef;
    calibration.push({ forecastId: view.forecastId, observationId: JSON.stringify([submission, input.target.itemId]),
      conceptId: conceptId!, predicted: estimate.probability, observed: view.observation.result === 'correct' ? 1 : 0 });
    witnesses.push(...facts.map(({ input }) => input), { kind: 'slot', slotType: reconciliationSlot, slotKey: view.key,
      derivationId: derivationId(view.id), mode: 'following' });
  }
  const input = { exam: { title: exam.title ?? `${exam.date} · ${exam.scope.join('、')}`,
    ...(exam.maximumScore === undefined ? {} : { maximumScore: exam.maximumScore }), scope, weights: exam.weights }, mastery, calibration };
  const forecast = estimateCalibratedExamScoreInterval(input);
  if (forecast.kind !== 'interval') return { forecast };
  const inputs = [...new Map(witnesses.map(witness => [JSON.stringify(witness), witness])).values()];
  const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: 'storage', gatherTick: await readLearnerClock(tx), inputs });
  return { forecast, interval: forecast, input, manifest, target, calibrationMethod };
}

export async function freezeExamScoreForecast(tx: DbTransaction, asOf: string, gathered: Awaited<ReturnType<typeof gatherExamScoreForecast>>) {
  if (!gathered.interval) return gathered.forecast;
  const { manifest, input, interval, target, calibrationMethod } = gathered;
  if ((await revalidateManifest(tx, manifest)).kind !== 'valid')
    return { kind: 'unknown' as const, reason: 'insufficient_scope_coverage' as const, detail: '部分预测依据已变化，请刷新后重试。' };
  const key = stableId('exam-score-forecast', target.fact.ref.id, String(target.fact.ref.rev));
  const digest = stableId(method, JSON.stringify(input), JSON.stringify(manifest.inputs));
  const current = await readEffectiveDerivation(tx, { slotType: forecastSlot, slotKey: key, requireCurrent: true });
  if ((current?.value as { value?: { digest?: string } } | undefined)?.value?.digest === digest) return interval;
  await tx.withLearnerWrite(async tick => { await storeSettledValue(tx, tick, {
    kind: 'publish', previous: current ? derivationId(current.id) : null,
    id: derivationId(stableId(key, String(tick))), key, slotType: forecastSlot, deriver: method,
    scope: { examRuleId: target.fact.ref.id, examRuleRev: target.fact.ref.rev },
    value: { kind: 'value', value: { digest, exam: target.exam, frozenAt: asOf, calibrationMethod: calibrationMethod ?? '', input, interval } },
    manifest,
  }, hooks); });
  return interval;
}

export function readAndFreezeExamScoreForecast<Check>(
  read: <P, T>(
    gather: (tx: ReadTransaction, check: Check) => Promise<P>,
    publish: (tx: DbTransaction, check: Check) => Promise<T>,
  ) => Promise<T>,
  load: (tx: ReadTransaction, check: Check, asOf: string) => Promise<Evidence>,
) {
  const asOf = new Date().toISOString();
  const day = microDrillDayFor(asOf);
  const gather = async (tx: ReadTransaction, check: Check) => gatherExamScoreForecast(tx, asOf,
    await readExamForecastTarget(tx, day), () => load(tx, check, asOf));
  return read(gather, async (tx, check) => freezeExamScoreForecast(tx, asOf, await gather(tx, check)));
}

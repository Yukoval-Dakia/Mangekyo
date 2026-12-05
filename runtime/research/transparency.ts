import { projectArtifactMountTrace } from '../../executors/teaching/artifact-trace.ts';
import {
  createCommandReadContext, createPropagationHooks, derivationId, factId, isFactUnavailable, listActiveFactsByTypes,
  manifestFactInputs, parseManifest, readable, readEffectiveDerivation, readLearnerClock, revalidateManifest,
  snapshotFactReaders, stableId, storeSettledValue,
  type BusWitness, type CriterionObservationV2, type Db, type DbTransaction, type FactId, type FactSnapshot,
  type LearnerId, type ManifestInput, type ReadTransaction, type Revision, type Tick,
} from '../../kernel/src/host-api.ts';
import { effectBudgetUsage } from '../../kernel/src/work/effects.ts';
import { mapConceptForecastInputs, readConceptAttemptEvidence } from '../../modules/activity/concept-evidence.ts';
import { projectGraphMastery, withCapturedPaperReview } from '../../modules/activity/graph-mastery-evidence.ts';
import { studyTurn } from '../../modules/activity/values.ts';
import type { ExternalSourceCheck } from '../../kernel/src/host-api.ts';
import { readActiveExternalSelectionSummary } from '../../modules/capture/external-source.ts';
import { projectRetentionHandoff, readAiActivity } from '../../modules/companion/ai-activity.ts';
import { openObjectiveCitations } from '../host-core/studio-reads.ts';
import type { MemoryNetworkView } from '../../modules/companion/memory-network.ts';
import { authorizeResearchTodoSpec, readActiveMisconceptionConceptIds, readMemoryOverview } from '../../modules/companion/memory-overview.ts';
import { researchPurpose } from '../../modules/companion/research.ts';
import { gatherWeaknessOverview } from '../../modules/companion/weakness-overview.ts';
import { projectPastWorkContrastPairs } from '../../modules/content/archetype-folding.ts';
import { composeKnowledgeGraphResponse, openPendingTextbookProposal, readAuthorizedKnowledgeGraph } from '../../modules/content/knowledge-graph-overview.ts';
import { extractProbabilisticForecastInputs } from '../../modules/learner/diagnosis-slice.ts';
import { eventAttributedKcIds, eventKcPartialScore } from '../../modules/learner/evidence-slice-v2.ts';
import { extractConceptForecastSignals, projectBatchConceptMastery, projectCalibrationSummary, type CalibrationInputRecord } from '../../modules/learner/knowledge-mastery.ts';
import { foldingInputsFromSnapshots, type QuestionPastWorkMetadata } from '../../modules/plan/archetype-folding-input.ts';
import { estimateCalibratedExamScoreInterval, type ExamScoreForecastInput } from '../../modules/plan/exam-score-forecast.ts';
import { computeFireCredit, projectFireFreshnessEdges, type SynthesisStepEvidence, type VerifiedPrereqEdge } from '../../modules/plan/fire-credit.ts';
import { applyStrategicBlankDimming, projectCrossDomainMotifs, projectExamDayDecay } from '../../modules/plan/knowledge-graph-motif.ts';
import { projectMetacognitivePatterns } from '../../modules/plan/metacognitive-patterns.ts';
import { planRule, planRuleType } from '../../modules/plan/rules.ts';
import { microDrillDayFor } from '../../modules/plan/views/micro-drill.ts';
import { requireService, type StudioCrossDomainServices } from '../host-core/context.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { claimUndoToken, purpose as teachingPurpose, slotType, studioLearner } from '../host-core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../host-core/record-flow.ts';
import { readCurrentQuestionVerification } from '../knowledge/iqdb-verification.ts';
import { createKnowledgeGraphAccess } from '../knowledge/knowledge-graph.ts';
import { openStrategicAlignment } from '../knowledge/strategic-alignment.ts';
import {
  createExternalSourceReader, externalSourceReadScope, hasRemoteExternalSource, savedExternalSourceWitnesses, verifyExternalSourceFact,
} from '../host-core/external-source-host.ts';
import type { TextbookPulseHost } from '../knowledge/textbook-pulse.ts';
import { readAuthorizedRetention } from './learner-radar.ts';
import { readWorksheetById, researchReader } from './research-sources.ts';
import { openUnderstandingCitations } from './research-understanding.ts';

const examForecastSlot = 'predict.forecast';
const examReconciliationSlot = 'predict.reconciliation';
const examForecastMethod = 'plan/weighted-exam-score@1';
const examHooks = createPropagationHooks([]);

type BasisRef = { id: FactId; rev: Revision; type: string };
type ExamAttempt = {
  conceptId: FactId;
  submission: BasisRef;
  questionId: FactId;
  itemId?: string;
  occurredAt: string;
  outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  scoreNorm?: number;
  exposure: string;
  criteria?: readonly CriterionObservationV2[];
  basisRefs: readonly BasisRef[];
};
type ExamReconciliation = {
  view: {
    id: string;
    key: string;
    kind: string;
    forecastId?: string;
    status?: string;
    observation?: { result: string; exposure: string };
    evidence: readonly { id: string }[];
  };
  forecast: {
    estimate: { kind: string; probability?: number; bucket?: { kcId: string } };
    input: { target: { itemId: string; dimensions?: { kcId?: string } } };
    method: { id: string; version: string };
  };
  facts: readonly { input: Extract<ManifestInput, { kind: 'fact' }> }[];
};
type ExamEvidence = {
  read: Pick<ReturnType<typeof createCommandReadContext>, 'fact'>;
  graph: { nodes: readonly { id: FactId; rev: Revision; factType: string; title: string; aliases: readonly string[] }[] };
  attempts: readonly ExamAttempt[];
  mastery: ReadonlyMap<FactId, { status: string }>;
  retention: { reconciliations: readonly ExamReconciliation[] };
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
  return exams.sort((a, b) => a.exam.date.localeCompare(b.exam.date) || a.fact.ref.id.localeCompare(b.fact.ref.id))[0];
}

type ExamTarget = NonNullable<Awaited<ReturnType<typeof readExamForecastTarget>>>;

const factBasis = (fact: FactSnapshot, mode: 'following' | 'pinned'): ManifestInput => ({
  kind: 'fact',
  id: fact.ref.id,
  rev: fact.ref.rev,
  accessEpoch: fact.accessEpoch,
  mode,
});

export async function gatherExamScoreForecast(
  tx: ReadTransaction,
  asOf: string,
  target: ExamTarget | undefined,
  load: () => Promise<ExamEvidence>,
) {
  const empty = { exam: { title: '', scope: [], weights: [] }, mastery: [], calibration: [] };
  if (!target) return { forecast: { kind: 'unknown' as const, reason: 'missing_exam_weights' as const, detail: '暂无已配置的待考考试。' } };
  if (!target.exam.weights.some(row => row.weight > 0)) {
    return { forecast: estimateCalibratedExamScoreInterval(empty) };
  }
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
      const score = row.outcome === 'correct'
        ? 1
        : row.outcome === 'incorrect'
          ? 0
          : eventAttributedKcIds(row) === null
            ? row.scoreNorm
            : eventKcPartialScore(row, id);
      if (score === undefined || !Number.isFinite(score) || score < 0 || score > 1) continue;
      const key = JSON.stringify([row.submission.id, row.questionId, row.itemId ?? '']);
      if (attempts.has(key)) continue;
      const refs = [row.submission, ...row.basisRefs];
      const opened = await Promise.all(refs.map(ref => readable(() => open(ref))));
      if (opened.some((source, index) => !source || source.type !== refs[index]?.type)) continue;
      attempts.set(key, score);
      witnesses.push(...opened.flatMap(source => (source ? [factBasis(source, 'pinned')] : [])));
    }
    if (!attempts.size) continue;
    const mean = (1 + [...attempts.values()].reduce((sum, score) => sum + score, 0)) / (attempts.size + 2);
    mastery.push({
      conceptId: id,
      mean,
      uncertainty: Math.sqrt((mean * (1 - mean)) / (attempts.size + 3)),
      independentAttemptCount: attempts.size,
      attemptIds: [...attempts.keys()],
    });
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
    if (
      view.kind !== 'reconciliation' ||
      !view.forecastId ||
      !submission ||
      !['matched', 'missed'].includes(view.status ?? '') ||
      view.observation?.exposure !== 'independent' ||
      !['correct', 'incorrect'].includes(view.observation.result) ||
      estimate.kind !== 'probabilistic' ||
      estimate.probability === undefined ||
      !conceptIds.has(conceptId as FactId) ||
      (calibrationMethod !== undefined && calibrationMethod !== methodRef)
    ) continue;
    calibrationMethod = methodRef;
    calibration.push({
      forecastId: view.forecastId,
      observationId: JSON.stringify([submission, input.target.itemId]),
      conceptId: conceptId!,
      predicted: estimate.probability,
      observed: view.observation.result === 'correct' ? 1 : 0,
    });
    witnesses.push(
      ...facts.map(({ input: factInput }) => factInput),
      { kind: 'slot', slotType: examReconciliationSlot, slotKey: view.key, derivationId: derivationId(view.id), mode: 'following' },
    );
  }
  const input: ExamScoreForecastInput = {
    exam: {
      title: exam.title ?? `${exam.date} · ${exam.scope.join('、')}`,
      ...(exam.maximumScore === undefined ? {} : { maximumScore: exam.maximumScore }),
      scope,
      weights: exam.weights,
    },
    mastery,
    calibration,
  };
  const forecast = estimateCalibratedExamScoreInterval(input);
  if (forecast.kind !== 'interval') return { forecast };
  const inputs = [...new Map(witnesses.map(witness => [JSON.stringify(witness), witness])).values()];
  const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: 'storage', gatherTick: await readLearnerClock(tx), inputs });
  return { forecast, interval: forecast, input, manifest, target, calibrationMethod };
}

export async function freezeExamScoreForecast(
  tx: DbTransaction,
  asOf: string,
  gathered: Awaited<ReturnType<typeof gatherExamScoreForecast>>,
) {
  if (!gathered.interval) return gathered.forecast;
  const { manifest, input, interval, target, calibrationMethod } = gathered;
  if ((await revalidateManifest(tx, manifest)).kind !== 'valid') {
    return { kind: 'unknown' as const, reason: 'insufficient_scope_coverage' as const, detail: '部分预测依据已变化，请刷新后重试。' };
  }
  const key = stableId('exam-score-forecast', target.fact.ref.id, String(target.fact.ref.rev));
  const digest = stableId(examForecastMethod, JSON.stringify(input), JSON.stringify(manifest.inputs));
  const current = await readEffectiveDerivation(tx, { slotType: examForecastSlot, slotKey: key, requireCurrent: true });
  if ((current?.value as { value?: { digest?: string } } | undefined)?.value?.digest === digest) return interval;
  await tx.withLearnerWrite(async tick => {
    await storeSettledValue(tx, tick, {
      kind: 'publish',
      previous: current ? derivationId(current.id) : null,
      id: derivationId(stableId(key, String(tick))),
      key,
      slotType: examForecastSlot,
      deriver: examForecastMethod,
      scope: { examRuleId: target.fact.ref.id, examRuleRev: target.fact.ref.rev },
      value: { kind: 'value', value: { digest, exam: target.exam, frozenAt: asOf, calibrationMethod: calibrationMethod ?? '', input, interval } },
      manifest,
    }, examHooks);
  });
  return interval;
}

export function openTransparency(
  db: Db,
  pulseHost?: TextbookPulseHost,
  learner: LearnerId = studioLearner,
  extras?: {
    readonly gardening?: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<unknown>;
    readonly services?: StudioCrossDomainServices;
  },
) {
  const settingsId = factId(stableId('research-settings', learner));
  const readScope = <T>(run: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<T>) =>
    externalSourceReadScope(db, learner, { readOnly: true }).read(run);
  const readFactsClock = async (tx: ReadTransaction) =>
    ((await tx.query<{ clock: string | null }>('SELECT max(changed_tick)::text AS clock FROM facts WHERE learner_id=$1', [tx.learner])).rows[0]?.clock ?? '0') as Tick;
  const gatedReader = (tx: ReadTransaction, readers: ReturnType<typeof snapshotFactReaders>, use: string, check: ExternalSourceCheck) =>
    createExternalSourceReader(tx, { purpose: use, check, remoteOnly: true, base: readers(use, () => true) });
  const externalCheck = (tx: ReadTransaction, use: string, check: ExternalSourceCheck) => async (fact: FactSnapshot) =>
    Boolean(await readable(() => verifyExternalSourceFact(tx, fact, use, check, true)));
  const hypothesisCheck = (check: ExternalSourceCheck): ExternalSourceCheck => async fact => {
    if (hasRemoteExternalSource()) await check(fact);
  };
  const hypothesisReaders = (tx: ReadTransaction, check: ExternalSourceCheck) => ({
    openHypothesisObject: (data: unknown) =>
      requireService(extras?.services, 'openHypothesisObject')(tx, data, () => true, hypothesisCheck(check)) as Promise<
        Awaited<ReturnType<Parameters<typeof readMemoryOverview>[2]['openHypothesisObject']>>
      >,
    openObjectiveCitations: (refs: Parameters<typeof openObjectiveCitations>[1]) =>
      openObjectiveCitations(tx, refs, teachingPurpose, () => true),
  });
  const graphAccess = (tx: ReadTransaction, read: ReturnType<typeof gatedReader>, use: string, check: ExternalSourceCheck) =>
    createKnowledgeGraphAccess(tx, read, use, check, read.preloadFollowing);
  const readRetention = (tx: ReadTransaction, check: ExternalSourceCheck, callerPurpose = teachingPurpose) =>
    readAuthorizedRetention(tx, { callerPurpose, maySend: () => true }, externalCheck(tx, callerPurpose, check));

  async function readMasterySnapshot(tx: ReadTransaction, use: string, check: ExternalSourceCheck, asOf: string, retentionUse = teachingPurpose) {
    const readers = snapshotFactReaders(tx);
    const read = gatedReader(tx, readers, use, check);
    const readCtx = { ...createCommandReadContext(tx, use), fact: read.fact };
    const graph = await readAuthorizedKnowledgeGraph(tx, graphAccess(tx, read, use, check));
    const misconceptions = await readActiveMisconceptionConceptIds(tx, {
      readStorage: read,
      isUnavailable: isFactUnavailable,
      ...hypothesisReaders(tx, check),
    });
    const { attempts, incompleteConceptIds } = await readConceptAttemptEvidence(tx, readCtx, graph.questionConceptLinks, isFactUnavailable);
    const retention = await readRetention(tx, check, retentionUse);
    const conceptIds = graph.nodes.map(node => node.id);
    let mastery;
    if (pulseHost) {
      const reopen = async (refs: readonly BusWitness[]) => {
        const opened: BusWitness[] = [];
        for (const ref of refs) {
          try {
            const fact = await read.reopen(ref);
            if (
              fact.ref.id === ref.id &&
              fact.ref.rev === ref.rev &&
              fact.accessEpoch === ref.accessEpoch &&
              (!ref.type || fact.type === ref.type)
            ) opened.push(ref);
          } catch {}
        }
        return opened;
      };
      const clock = await readFactsClock(tx);
      mastery = (await projectGraphMastery({
        tx,
        links: graph.questionConceptLinks,
        read,
        python: pulseHost.python,
        reopen,
        isUnavailable: isFactUnavailable,
        scope: { learner: tx.learner, purpose: use, recipientId: tx.learner, asOf, clockWatermark: clock },
        concepts: conceptIds,
        activeMisconceptionConceptIds: misconceptions,
      })).mastery;
    } else {
      const { rows, conceptsByQuestion } = mapConceptForecastInputs(
        extractProbabilisticForecastInputs(
          retention.forecasts as unknown as Parameters<typeof extractProbabilisticForecastInputs>[0],
        ) as unknown as Parameters<typeof mapConceptForecastInputs>[0],
        graph.questionConceptLinks,
      );
      mastery = projectBatchConceptMastery({
        asOf,
        conceptIds,
        attempts,
        forecasts: extractConceptForecastSignals(rows, new Set(conceptIds), conceptsByQuestion),
        incompleteConceptIds,
        activeMisconceptionConceptIds: misconceptions,
      });
    }
    return {
      readers,
      read,
      readCtx,
      graph,
      attempts,
      retention,
      mastery: await withCapturedPaperReview(tx, { ...readCtx, slot: readCurrentQuestionVerification(tx) }, use, graph.questionConceptLinks, mastery),
    };
  }

  return {
    masterySnapshot: (tx: ReadTransaction, check: ExternalSourceCheck, asOf: string) =>
      readMasterySnapshot(tx, 'storage', check, asOf, 'storage'),

    examForecast: () => {
      const asOf = new Date().toISOString();
      const day = microDrillDayFor(asOf);
      const gather = async (tx: ReadTransaction, check: ExternalSourceCheck) =>
        gatherExamScoreForecast(tx, asOf, await readExamForecastTarget(tx, day), async () => {
          const snap = await readMasterySnapshot(tx, 'storage', check, asOf, 'storage');
          return snap as unknown as ExamEvidence;
        });
      return externalSourceReadScope(db, learner).read(
        gather,
        async (tx, check) => freezeExamScoreForecast(tx, asOf, await gather(tx, check)),
      );
    },

    knowledgeGraph(query?: URLSearchParams) {
      const requested = query?.get('purpose');
      if (requested && requested !== 'storage' && requested !== teachingPurpose) {
        throw new RequestError(400, '图谱读取用途无效。');
      }
      const usePurpose = requested ?? 'storage';
      return readScope(async (tx, check) => {
        const asOf = new Date().toISOString();
        const { read, graph, attempts, retention, mastery } = await readMasterySnapshot(tx, usePurpose, check, asOf);
        const base = composeKnowledgeGraphResponse(asOf, graph, mastery);
        const blankScopes = await openStrategicAlignment(db, { learner }).readStrategicBlankScopes(tx);
        const triageEntries = [...blankScopes].map(scopeId => ({ scopeId, tier: 'parked' as const }));
        const { rows: forecastRows, conceptsByQuestion } = mapConceptForecastInputs(
          extractProbabilisticForecastInputs(
            retention.forecasts as unknown as Parameters<typeof extractProbabilisticForecastInputs>[0],
          ) as unknown as Parameters<typeof mapConceptForecastInputs>[0],
          graph.questionConceptLinks,
        );
        const forecastSignals = extractConceptForecastSignals(forecastRows, new Set(graph.nodes.map(n => n.id)), conceptsByQuestion);
        const crossingByConcept = new Map<FactId, string>();
        for (const signal of forecastSignals) {
          if (!signal.crossingAt) continue;
          const prev = crossingByConcept.get(signal.conceptId);
          if (!prev || signal.crossingAt < prev) crossingByConcept.set(signal.conceptId, signal.crossingAt);
        }
        const dimmedNodes = applyStrategicBlankDimming(
          base.nodes.map(node => ({
            ...node,
            crossingAt: crossingByConcept.get(node.id) ?? null,
            stabilityDays: null as number | null,
          })),
          triageEntries,
        );
        const targetExam = await readExamForecastTarget(tx, microDrillDayFor(asOf));
        const examTargetDate = query?.get('targetDate')
          ?? (targetExam ? `${targetExam.exam.date}T09:00:00.000Z` : new Date(Date.parse(asOf) + 14 * 86_400_000).toISOString());
        const examDecay = projectExamDayDecay(
          dimmedNodes.map(n => ({
            id: n.id,
            title: n.title,
            entityKind: n.entityKind,
            status: n.mastery.status,
            retrievability: n.mastery.retrievability,
            crossingAt: n.crossingAt,
            stabilityDays: n.stabilityDays,
            strategicState: n.strategicState,
          })),
          examTargetDate,
          asOf,
        );
        const crossDomainMotifs = projectCrossDomainMotifs(
          dimmedNodes.map(n => ({
            id: n.id,
            title: n.title,
            entityKind: n.entityKind,
            ...(n.discipline ? { discipline: n.discipline } : {}),
            notesCount: n.counts.notes,
            independentCount: n.mastery.independentCount,
            questionsCount: n.counts.questions,
          })),
          base.edges.map(e => ({
            id: e.id,
            kind: e.kind,
            fromId: e.fromId,
            toId: e.toId,
            scope: e.scope,
            verified: e.verified,
            ...(e.motifBridge ? { motifBridge: e.motifBridge } : {}),
          })),
        ).motifs;
        const verifiedPrereqEdges: VerifiedPrereqEdge[] = base.edges.map(e => ({
          edgeId: e.id,
          fromConceptId: e.fromId,
          toConceptId: e.toId,
          kind: e.kind,
          verified: e.verified,
        }));
        const conceptLabels = Object.fromEntries(dimmedNodes.map(n => [n.id, n.title]));
        const fireEvidence: SynthesisStepEvidence[] = attempts.map(a => {
          const rawHelp = String(a.helpLevel);
          const helpLevel: SynthesisStepEvidence['helpLevel'] = a.exposure === 'independent'
            ? 'independent'
            : rawHelp.includes('solution')
              ? 'solution_seen'
              : rawHelp.includes('hint')
                ? 'hinted'
                : 'unknown';
          const label = conceptLabels[a.conceptId];
          return {
            submissionId: a.submission.id,
            conceptId: a.conceptId,
            ...(label ? { conceptLabel: label } : {}),
            outcome: a.outcome,
            helpLevel,
            stepIds: [a.itemId ?? a.questionId],
            ...(a.scoreNorm !== undefined ? { scoreNorm: a.scoreNorm } : {}),
          };
        });
        const fireSummary = computeFireCredit({ edges: verifiedPrereqEdges, evidence: fireEvidence, conceptLabels });
        const fireEdges = projectFireFreshnessEdges(fireSummary, verifiedPrereqEdges);
        const snapshots = new Map<string, FactSnapshot>();
        const { rows: contrastRows } = await listActiveFactsByTypes(tx, {
          types: ['content.asset', 'content.knowledgeEdge', 'activity.intakeDocument', 'activity.workbookPaper'],
          purpose: usePurpose,
        });
        for (const row of contrastRows.slice(0, 512)) {
          const snap = await readable(() => read.fact(factId(row.id), { mode: 'following' }));
          if (snap) snapshots.set(snap.ref.id, snap);
        }
        const pastWorkMap = new Map<string, QuestionPastWorkMetadata>();
        for (const a of attempts) {
          if (!pastWorkMap.has(a.questionId)) {
            pastWorkMap.set(a.questionId, { attemptId: a.submission.id, occurredAt: a.occurredAt });
          }
        }
        const contrastPairs = projectPastWorkContrastPairs(foldingInputsFromSnapshots(snapshots, undefined, pastWorkMap));
        return {
          ...base,
          nodes: dimmedNodes,
          crossDomainMotifs,
          fireEdges,
          contrastPairs,
          examDecay,
          examTargetDate: examDecay.targetDateIso,
          calmShieldActive: examDecay.calmShieldActive,
          calmShieldNotice: examDecay.calmShieldNotice,
        };
      });
    },

    memoryOverview: () => readScope(async (tx, check) => {
      const asOf = new Date().toISOString();
      const { readers, read: readStorage, readCtx: storageCtx, graph, attempts, retention, mastery } =
        await readMasterySnapshot(tx, 'storage', check, asOf);
      const weaknessSummary = await gatherWeaknessOverview(tx, {
        asOf,
        read: storageCtx,
        attemptEvidence: attempts,
        nodes: graph.nodes,
        links: graph.questionConceptLinks,
        mastery,
        isUnavailable: isFactUnavailable,
        formalFor: async (paper, ref) => {
          const view = await requireService(extras?.services, 'readWorkbookAssessment')(tx, paper.assessmentRelease!, ref, { purpose: 'storage' }) as
            | { result?: unknown }
            | Record<string, unknown>;
          return 'result' in view ? (view.result as Awaited<ReturnType<NonNullable<Parameters<typeof gatherWeaknessOverview>[1]['formalFor']>>>) : undefined;
        },
      });
      const overview = await readMemoryOverview(tx, asOf, {
        readStorage,
        readTeaching: gatedReader(tx, readers, teachingPurpose, check),
        isUnavailable: isFactUnavailable,
        undoTokenFor: claimUndoToken,
        ...hypothesisReaders(tx, check),
        openUnderstandingCitations: refs => openUnderstandingCitations(tx, refs, 'storage'),
        checkObjectScopeFact: externalCheck(tx, 'storage', check),
        isRevocableCompanionTurn: fact =>
          fact.type === 'activity.studyTurn' && !fact.purpose.includes('all') && studyTurn(fact.value).caseId === 'companion',
        readCalibration: async () =>
          projectCalibrationSummary(retention.reconciliations.flatMap(({ view }) => (view.kind === 'reconciliation' ? [view as CalibrationInputRecord] : []))),
      });
      const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, {
        purpose: 'storage',
        include: async (_tx: ReadTransaction, fact: FactSnapshot) => externalCheck(tx, 'storage', check)(fact),
      });
      const networkHost = requireService(extras?.services, 'openMemoryNetwork')(db) as {
        readNetwork: (input: Record<string, unknown>) => Promise<MemoryNetworkView>;
      };
      const memoryNetwork = await networkHost.readNetwork({
        tx,
        snap,
        mastery,
        weaknessConceptIds: weaknessSummary.priorityConcepts.map(item => item.conceptId),
        overview,
        mayReadForTeaching: async (id: string) =>
          Boolean(await readable(() => readers(teachingPurpose, () => true).fact(factId(id), { mode: 'following' }))),
      });
      return {
        ...overview,
        weaknessSummary,
        ...projectMetacognitivePatterns({ snap, asOfAt: asOf }),
        memoryNetwork,
        ...(extras?.gardening ? { gardening: await extras.gardening(tx, check) } : {}),
      };
    }),

    aiActivity: () => readScope(async (tx, check) => {
      const asOf = new Date().toISOString();
      const readers = snapshotFactReaders(tx);
      const readResearch = researchReader(tx);
      const readStorage = gatedReader(tx, readers, 'storage', check);
      const readTeaching = gatedReader(tx, readers, teachingPurpose, check);
      return readAiActivity(tx, asOf, {
        feedbackSlotType: slotType,
        readStorage,
        readTeaching,
        isUnavailable: isFactUnavailable,
        readBankQuestion: { ...createCommandReadContext(tx, teachingPurpose), fact: readTeaching.fact, slot: readCurrentQuestionVerification(tx) },
        authorizeTodo: rawSpec => authorizeResearchTodoSpec(rawSpec, {
          settingsId,
          readResearch,
          isUnavailable: isFactUnavailable,
          verifyFact: externalCheck(tx, researchPurpose, check),
        }),
        projectTrace: projectArtifactMountTrace,
        async validateTurnManifest(rawManifest: unknown) {
          const manifest = await readable(async () => parseManifest(rawManifest)).catch(() => undefined);
          if (!manifest || (await revalidateManifest(tx, manifest, teachingPurpose)).kind !== 'valid') return undefined;
          for (const w of await savedExternalSourceWitnesses(tx, manifest.inputs)) {
            const f = await readable(() => readTeaching.fact(factId(w.id), { mode: 'pinned', rev: w.rev as Revision }));
            if (!f || f.accessEpoch !== w.epoch) return undefined;
          }
          return (await manifestFactInputs(tx, manifest.inputs)).map(input => input.id);
        },
        async openResearchWorksheet(id: string) {
          const opened = await readWorksheetById(tx, factId(id));
          return opened
            ? {
                title: opened.worksheet.title,
                summary: opened.worksheet.steps[0] ?? '后台教研复习单已就绪',
                basisCount: 1,
                href: opened.source ? `/api/papers/${opened.source.paperId}/attempts/${opened.worksheet.source.attemptId}/research` : null,
              }
            : undefined;
        },
        readRetentionHandoffs: async () => {
          const { forecasts, reconciliations } = await readRetention(tx, check);
          return [...forecasts, ...reconciliations].map(({ view }) => projectRetentionHandoff(view));
        },
        openExternalSelection: (selectionId: string) =>
          readActiveExternalSelectionSummary(
            tx,
            createCommandReadContext(tx, 'storage'),
            id => readable(() => readStorage.fact(id, { mode: 'following' })),
            selectionId,
          ),
        readBudgetUsage: () => effectBudgetUsage(tx),
        readGraphProposals: async () => (await readAuthorizedKnowledgeGraph(tx, graphAccess(tx, readStorage, 'storage', check))).pendingProposals,
        openTextbookProposal: (_proposalId: string, input: unknown) => openPendingTextbookProposal(readStorage, input, isFactUnavailable),
      });
    }),
  };
}

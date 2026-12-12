import {
  createCommandReadContext, createPropagationHooks, derivationId, factId, isFactUnavailable, listFactIds, parseManifest,
  readable, readEffectiveDerivation, readLearnerClock, revalidateManifest, snapshotFactReaders, stableId, storeSettledValue,
  type BusWitness, type CriterionObservationV2, type Db, type DbTransaction, type ExternalSourceCheck, type FactId,
  type FactSnapshot, type LearnerId, type ManifestInput, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  countPaperConceptQuestions, mapConceptForecastInputs, readConceptAttemptEvidence, type ConceptEvidenceRow,
} from '@mangekyo/module-activity/views/concept-evidence';
import { projectGraphMastery, withCapturedPaperReview } from '@mangekyo/module-activity/views/graph-mastery-evidence';
import { allAssessments } from '@mangekyo/module-activity/views/learning-attempt-read';
import { posttestIssuanceType, retentionPaperType } from '@mangekyo/module-activity/views/retention-posttest';
import { workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { workbookMistakes } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { readWorkbookCorrections, sameWorkbookCorrectionAttempt, workbookCorrectionItems } from '@mangekyo/module-activity/views/workbook-correction';
import { listWorkbookCorrectionIds } from '@mangekyo/module-activity/views/workbook-operations';
import { readWorkbookAttempts } from '@mangekyo/module-activity/views/workbook-views';
import { projectPastWorkContrastPairs } from '@mangekyo/module-content/views/archetype-folding';
import {
  composeKnowledgeGraphResponse, readAuthorizedKnowledgeGraph, type KnowledgeGraphNodeDraft, type QuestionConceptLink,
} from '@mangekyo/module-content/views/knowledge-graph-overview';
import { extractProbabilisticForecastInputs } from '@mangekyo/module-learner/views/diagnosis-slice';
import {
  extractConceptForecastSignals, projectBatchConceptMastery, projectCalibrationSummary,
  type CalibrationInputRecord, type ConceptMasteryView,
} from '@mangekyo/module-learner/views/knowledge-mastery';
import { eventAttributedKcIds, eventKcPartialScore } from '@mangekyo/module-learner/views/evidence-slice-v2';
import { widenedRevOr } from '@mangekyo/module-learner/views/widened-rev';
import { projectWeaknessAndErrorSummary, type ErrorStage, type WeaknessEvidenceRef } from '@mangekyo/module-learner/views/weakness-error-summary';
import { foldingInputsFromSnapshots, type QuestionPastWorkMetadata } from '@mangekyo/module-plan/views/archetype-folding-input';
import { estimateCalibratedExamScoreInterval, type ExamScoreForecastInput } from '@mangekyo/module-plan/views/exam-score-forecast';
import { computeFireCredit, projectFireFreshnessEdges, type SynthesisStepEvidence, type VerifiedPrereqEdge } from '@mangekyo/module-plan/views/fire-credit';
import { applyStrategicBlankDimming, projectCrossDomainMotifs, projectExamDayDecay } from '@mangekyo/module-plan/views/knowledge-graph-motif';
import { projectMetacognitivePatterns } from '@mangekyo/module-plan/views/metacognitive-patterns';
import { planRule, planRuleType } from '@mangekyo/module-plan/views/rules';
import { microDrillDayFor } from '@mangekyo/module-plan/views/micro-drill';
import { readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { openMemoryNetwork, type MemoryNetworkView } from './memory-network.ts';
import { readActiveMisconceptionConceptIds, readMemoryOverview } from './memory-overview.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { createExternalSourceReader, externalSourceReadScope, verifyExternalSourceFact } from '../core/external-source-host.ts';
import { purpose as teachingPurpose, studioLearner } from '../core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { readCurrentQuestionVerification } from '../knowledge/iqdb.ts';
import { createKnowledgeGraphAccess } from '../knowledge/source-read.ts';
import { openStrategicAlignment } from '../knowledge/strategic-alignment.ts';
import type { TextbookPulseHost } from '../knowledge/textbook.ts';
import { readAiActivity } from './ai-activity.ts';
import { readAuthorizedRetention } from '../knowledge/learner-radar.ts';
import { finiteProbability, MS_PER_DAY } from './research-shared.ts';

const paperTypes = new Set<string>([workbookPaperType, retentionPaperType, posttestIssuanceType]);

export async function gatherWeaknessOverview(
  tx: ReadTransaction,
  input: {
    readonly asOf: string;
    readonly read: ReadContext;
    readonly attemptEvidence: readonly ConceptEvidenceRow[];
    readonly nodes: readonly KnowledgeGraphNodeDraft[];
    readonly links: readonly QuestionConceptLink[];
    readonly mastery: ReadonlyMap<FactId, ConceptMasteryView>;
  },
) {
  const [attemptFacts, grades] = await Promise.all([readWorkbookAttempts(tx, input.read, isFactUnavailable), allAssessments(tx)]);
  const stageByKey = new Map<string, { readonly errorStage: ErrorStage; readonly itemId: string }>();
  const uncorrectedByConcept = new Map<FactId, number>();
  const uncorrectedRefsByConcept = new Map<FactId, WeaknessEvidenceRef[]>();
  const paperBySubmission = new Map<string, FactId>();
  const seen = new Set<string>();
  const conceptByQuestion = new Map<FactId, Map<Revision, FactId[]>>();
  for (const { questionId, questionRev, conceptId } of input.links) {
    const byRev = conceptByQuestion.get(questionId) ?? conceptByQuestion.set(questionId, new Map()).get(questionId)!;
    (byRev.get(questionRev) ?? byRev.set(questionRev, []).get(questionRev)!).push(conceptId);
  }
  for (const { id, rev, attempt, fact, appeals } of attemptFacts) {
    paperBySubmission.set(id, factId(attempt.paperId));
    const formal = attempt.paper.assessmentRelease
      ? await readWorkbookAssessment(tx, attempt.paper.assessmentRelease, { id, rev }, { purpose: 'storage' })
          .then(view => ('result' in view ? view.result : undefined))
          .catch(error => (isFactUnavailable(error) ? undefined : Promise.reject(error)))
      : undefined;
    const byItem = new Map(attempt.paper.questions.map(q => [q.id, q] as const));
    for (const entry of workbookMistakes(attempt, grades.get(id) ?? [], seen, formal, appeals)) {
      const q = byItem.get(entry.questionId);
      if (q && entry.errorStage) {
        stageByKey.set(`${id}:${q.sourceQuestionRef?.id ?? attempt.paperId}`, { errorStage: entry.errorStage, itemId: entry.questionId });
      }
    }
    const eligible = workbookCorrectionItems(attempt, grades.get(id) ?? [], formal, appeals).filter(itemId => {
      const q = byItem.get(itemId);
      return Boolean(q?.sourceQuestionRef || q?.conceptIds?.length);
    });
    if (!eligible.length) continue;
    const correctionIds = await listWorkbookCorrectionIds(tx, factId(attempt.paperId), id);
    const latestCorrectionByItem = new Map<string, { verdict?: string }>();
    for (const saved of correctionIds.length ? ((await readWorkbookCorrections(correctionIds, input.read, isFactUnavailable)).get(id) ?? []) : []) {
      if (sameWorkbookCorrectionAttempt(saved, fact as FactSnapshot)) latestCorrectionByItem.set(saved.itemId, saved);
    }
    const corrected = new Set([...latestCorrectionByItem].filter(([, s]) => s.verdict !== 'incorrect').map(([k]) => k));
    const counted = new Set<FactId>();
    for (const itemId of eligible) {
      if (corrected.has(itemId)) continue;
      const q = byItem.get(itemId)!;
      const source = q.sourceQuestionRef;
      const byRev = source ? conceptByQuestion.get(factId(source.id)) : undefined;
      let conceptIds = source ? (byRev?.get(source.rev) ?? []) : [];
      if (source && byRev) {
        for (const r of byRev.keys()) {
          if (!conceptIds.length && r > source.rev && (await widenedRevOr(input.read, factId(source.id), source.rev, r, isFactUnavailable))) {
            conceptIds = byRev.get(r)!;
          }
        }
      }
      const allConceptIds = [...new Set([...conceptIds, ...(q.conceptIds ?? [])])];
      for (const conceptId of allConceptIds) {
        if (!counted.has(conceptId)) {
          counted.add(conceptId);
          uncorrectedByConcept.set(conceptId, (uncorrectedByConcept.get(conceptId) ?? 0) + 1);
        }
        uncorrectedRefsByConcept.set(conceptId, [
          ...(uncorrectedRefsByConcept.get(conceptId) ?? []),
          { id, rev, itemId, href: `/papers/${attempt.paperId}` },
        ]);
      }
    }
  }
  for (const row of input.attemptEvidence) {
    const paper = row.basisRefs.find(ref => paperTypes.has(ref.type));
    if (paper) paperBySubmission.set(row.submission.id, paper.id);
  }
  return projectWeaknessAndErrorSummary({
    asOf: input.asOf,
    errorSamples: input.attemptEvidence.map(row => {
      const staged = stageByKey.get(`${row.submission.id}:${row.questionId}`);
      const paperId = row.basisRefs.find(ref => paperTypes.has(ref.type))?.id ?? paperBySubmission.get(row.submission.id);
      const itemId = staged?.itemId ?? row.itemId;
      return {
        evidenceRef: {
          id: row.submission.id,
          rev: row.submission.rev,
          ...(itemId === undefined ? {} : { itemId }),
          href: `/papers/${paperId ?? row.submission.id}`,
        },
        occurredAt: row.occurredAt,
        outcome: row.outcome,
        conceptId: row.conceptId,
        helpLevel: row.exposure === 'independent' ? 'independent' : row.exposure === 'exposed' ? 'hinted' : 'unknown',
        ...(staged?.errorStage === undefined ? {} : { errorStage: staged.errorStage }),
      };
    }),
    concepts: input.nodes.map(node => {
      const mastery = input.mastery.get(node.id);
      return {
        conceptId: node.id,
        title: node.title,
        status: mastery?.status ?? 'unknown',
        retrievability: mastery?.retrievability ?? null,
        hasPracticeQuestions: node.counts.questions > 0,
        independentAttempts: mastery?.independentCount ?? 0,
        uncorrectedErrorCount: uncorrectedByConcept.get(node.id) ?? 0,
        evidenceRefs: [
          ...(uncorrectedRefsByConcept.get(node.id) ?? []),
          ...(mastery?.basisRefs ?? []).map(ref => {
            const paperId = paperTypes.has(ref.type) ? ref.id : paperBySubmission.get(ref.id);
            return { id: ref.id, rev: ref.rev, ...(paperId ? { href: `/papers/${paperId}` } : {}) };
          }),
        ],
      };
    }),
  });
}

const examForecastSlot = 'predict.forecast';
const examReconciliationSlot = 'predict.reconciliation';
const examForecastMethod = 'plan/weighted-exam-score@1';
const examHooks = createPropagationHooks([]);

type BasisRef = { id: FactId; rev: Revision; type: string };
type ExamEvidence = {
  read: Pick<ReturnType<typeof createCommandReadContext>, 'fact'>;
  graph: { nodes: readonly { id: FactId; rev: Revision; factType: string; title: string; aliases: readonly string[] }[] };
  attempts: readonly {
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
  }[];
  mastery: ReadonlyMap<FactId, { status: string }>;
  retention: {
    reconciliations: readonly {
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
    }[];
  };
};

export async function readExamForecastTarget(tx: ReadTransaction, day: string) {
  const read = createCommandReadContext(tx, 'storage');
  const exams = [];
  for (const id of await listFactIds(tx, { types: [planRuleType], purpose: 'storage' })) {
    const fact = await readable(() => read.fact(id, { mode: 'following' }));
    const exam = fact?.type === planRuleType ? planRule(fact.value) : undefined;
    if (exam?.kind === 'exam' && exam.date >= day) exams.push({ exam, fact: fact! });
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

const conceptForecastSignals = (
  forecasts: unknown,
  links: Parameters<typeof mapConceptForecastInputs>[1],
  conceptIds: readonly FactId[],
) => {
  const { rows, conceptsByQuestion } = mapConceptForecastInputs(
    extractProbabilisticForecastInputs(forecasts as Parameters<typeof extractProbabilisticForecastInputs>[0]) as unknown as Parameters<
      typeof mapConceptForecastInputs
    >[0],
    links,
  );
  return extractConceptForecastSignals(rows, new Set(conceptIds), conceptsByQuestion);
};

export async function gatherExamScoreForecast(
  tx: ReadTransaction,
  asOf: string,
  target: ExamTarget | undefined,
  load: () => Promise<ExamEvidence>,
) {
  if (!target) return { forecast: { kind: 'unknown' as const, reason: 'missing_exam_weights' as const, detail: '暂无已配置的待考考试。' } };
  if (!target.exam.weights.some(r => r.weight > 0))
    return { forecast: estimateCalibratedExamScoreInterval({ exam: { title: '', scope: [], weights: [] }, mastery: [], calibration: [] }) };
  const { fact, exam } = target;
  const evidence = await load();
  const scope = exam.scope.map(topic => {
    const exact = evidence.graph.nodes.find(n => n.id === topic);
    const matches = exact ? [exact] : evidence.graph.nodes.filter(n => n.title === topic || n.aliases.includes(topic));
    return { topic, conceptIds: matches.length === 1 ? [matches[0]!.id] : [] };
  });
  const weightedTopics = new Set(exam.weights.filter(r => r.weight > 0).map(r => r.topic));
  const conceptIds = new Set(scope.filter(r => weightedTopics.has(r.topic)).flatMap(r => r.conceptIds));
  const witnesses: ManifestInput[] = [factBasis(fact, 'following')];
  const mastery: ExamScoreForecastInput['mastery'][number][] = [];
  for (const id of conceptIds) {
    const status = evidence.mastery.get(id)?.status;
    if (!status || status === 'unknown') continue;
    const node = evidence.graph.nodes.find(r => r.id === id)!;
    const concept = await readable(() => evidence.read.fact(id, { mode: 'following' }));
    if (!concept || concept.ref.rev !== node.rev || concept.type !== node.factType) continue;
    const attempts = new Map<string, number>();
    for (const row of evidence.attempts) {
      if (
        row.conceptId !== id ||
        row.exposure !== 'independent' ||
        !(Date.parse(row.occurredAt) <= Date.parse(asOf)) ||
        row.outcome === 'unknown'
      )
        continue;
      const score =
        row.outcome === 'correct'
          ? 1
          : row.outcome === 'incorrect'
            ? 0
            : eventAttributedKcIds(row) === null
              ? row.scoreNorm
              : eventKcPartialScore(row, id);
      const key = JSON.stringify([row.submission.id, row.questionId, row.itemId ?? '']);
      if (!finiteProbability(score) || attempts.has(key)) continue;
      const refs = [row.submission, ...row.basisRefs];
      const opened = await Promise.all(refs.map(ref => readable(() => evidence.read.fact(ref.id, { mode: 'pinned', rev: ref.rev }))));
      if (opened.some((source, i) => !source || source.type !== refs[i]?.type)) continue;
      attempts.set(key, score);
      witnesses.push(...opened.flatMap(s => (s ? [factBasis(s, 'pinned')] : [])));
    }
    if (!attempts.size) continue;
    const mean = (1 + [...attempts.values()].reduce((sum, s) => sum + s, 0)) / (attempts.size + 2);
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
    )
      continue;
    calibrationMethod = methodRef;
    calibration.push({
      forecastId: view.forecastId,
      observationId: JSON.stringify([submission, input.target.itemId]),
      conceptId: conceptId!,
      predicted: estimate.probability,
      observed: view.observation.result === 'correct' ? 1 : 0,
    });
    witnesses.push(...facts.map(({ input: f }) => f), {
      kind: 'slot',
      slotType: examReconciliationSlot,
      slotKey: view.key,
      derivationId: derivationId(view.id),
      mode: 'following',
    });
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
  const manifest = parseManifest({
    version: 1,
    learner: tx.learner,
    purpose: 'storage',
    gatherTick: await readLearnerClock(tx),
    inputs: [...new Map(witnesses.map(w => [JSON.stringify(w), w])).values()],
  });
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
  await tx.withLearnerWrite(tick =>
    storeSettledValue(
      tx,
      tick,
      {
        kind: 'publish',
        previous: current ? derivationId(current.id) : null,
        id: derivationId(stableId(key, String(tick))),
        key,
        slotType: examForecastSlot,
        deriver: examForecastMethod,
        scope: { examRuleId: target.fact.ref.id, examRuleRev: target.fact.ref.rev },
        value: {
          kind: 'value',
          value: { digest, exam: target.exam, frozenAt: asOf, calibrationMethod: calibrationMethod ?? '', input, interval },
        },
        manifest,
      },
      examHooks,
    ),
  );
  return interval;
}

export function openTransparency(
  db: Db,
  pulseHost?: TextbookPulseHost,
  learner: LearnerId = studioLearner,
  extras?: { readonly gardening?: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<unknown> },
) {
  const readScope = <T>(run: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<T>) =>
    externalSourceReadScope(db, learner, { readOnly: true }).read(run);
  const gatedReader = (tx: ReadTransaction, readers: ReturnType<typeof snapshotFactReaders>, use: string, check: ExternalSourceCheck) =>
    createExternalSourceReader(tx, { purpose: use, check, remoteOnly: true, base: readers(use, () => true) });
  const externalCheck = (tx: ReadTransaction, use: string, check: ExternalSourceCheck) => async (fact: FactSnapshot) =>
    Boolean(await readable(() => verifyExternalSourceFact(tx, fact, use, check, true)));
  const readRetention = (tx: ReadTransaction, check: ExternalSourceCheck, callerPurpose = teachingPurpose) =>
    readAuthorizedRetention(tx, { callerPurpose, maySend: () => true }, externalCheck(tx, callerPurpose, check));

  async function readMasterySnapshot(
    tx: ReadTransaction, use: string, check: ExternalSourceCheck, asOf: string, retentionUse = teachingPurpose,
  ) {
    const readers = snapshotFactReaders(tx);
    const read = gatedReader(tx, readers, use, check);
    const readCtx = { ...createCommandReadContext(tx, use), fact: read.fact };
    const graphRaw = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, use, check, read.preloadFollowing));
    const paperQuestionsByConcept = await countPaperConceptQuestions(tx, readCtx, isFactUnavailable);
    const linkedQByConcept = new Map<FactId, Set<string>>();
    for (const link of graphRaw.questionConceptLinks) {
      const set = linkedQByConcept.get(link.conceptId) ?? linkedQByConcept.set(link.conceptId, new Set()).get(link.conceptId)!;
      set.add(link.questionId);
    }
    const graph = {
      ...graphRaw,
      nodes: graphRaw.nodes.map(node => {
        const extra = paperQuestionsByConcept.get(node.id);
        if (!extra?.size) return node;
        const linked = linkedQByConcept.get(node.id);
        const added = [...extra].filter(k => !linked?.has(k)).length;
        return added ? { ...node, counts: { ...node.counts, questions: node.counts.questions + added } } : node;
      }),
    };
    const misconceptions = await readActiveMisconceptionConceptIds(tx, read, check);
    const { attempts, incompleteConceptIds } = await readConceptAttemptEvidence(tx, readCtx, graph.questionConceptLinks, isFactUnavailable);
    const retention = await readRetention(tx, check, retentionUse);
    const conceptIds = graph.nodes.map(n => n.id);
    const mastery = pulseHost
      ? (await projectGraphMastery({
          tx, links: graph.questionConceptLinks, read, python: pulseHost.python, isUnavailable: isFactUnavailable,
          evidence: { attempts, incompleteConceptIds },
          scope: { learner: tx.learner, purpose: use, recipientId: tx.learner, asOf, clockWatermark: await readLearnerClock(tx) },
          concepts: conceptIds, activeMisconceptionConceptIds: misconceptions,
          reopen: async (refs: readonly BusWitness[]) => {
            const opened: BusWitness[] = [];
            for (const ref of refs) {
              const f = await read.reopen(ref).catch(() => undefined);
              if (f && f.ref.id === ref.id && f.ref.rev === ref.rev && f.accessEpoch === ref.accessEpoch && (!ref.type || f.type === ref.type)) {
                opened.push(ref);
              }
            }
            return opened;
          },
        })).mastery
      : projectBatchConceptMastery({
          asOf, conceptIds, attempts,
          forecasts: conceptForecastSignals(retention.forecasts, graph.questionConceptLinks, conceptIds),
          incompleteConceptIds, activeMisconceptionConceptIds: misconceptions,
        });
    return {
      readers, read, readCtx, graph, attempts, retention,
      mastery: await withCapturedPaperReview(tx, { ...readCtx, slot: readCurrentQuestionVerification(tx) }, use, graph.questionConceptLinks, mastery),
    };
  }

  return {
    masterySnapshot: (tx: ReadTransaction, check: ExternalSourceCheck, asOf: string) =>
      readMasterySnapshot(tx, 'storage', check, asOf, 'storage'),

    examForecast() {
      const asOf = new Date().toISOString();
      const gather = async (tx: ReadTransaction, check: ExternalSourceCheck) =>
        gatherExamScoreForecast(
          tx,
          asOf,
          await readExamForecastTarget(tx, microDrillDayFor(asOf)),
          async () => (await readMasterySnapshot(tx, 'storage', check, asOf, 'storage')) as unknown as ExamEvidence,
        );
      return externalSourceReadScope(db, learner).read(gather, async (tx, check) =>
        freezeExamScoreForecast(tx, asOf, await gather(tx, check)),
      );
    },

    knowledgeGraph(query?: URLSearchParams) {
      const requested = query?.get('purpose');
      if (requested && requested !== 'storage' && requested !== teachingPurpose) throw new RequestError(400, '图谱读取用途无效。');
      const usePurpose = requested ?? 'storage';
      return readScope(async (tx, check) => {
        const asOf = new Date().toISOString();
        const { read, graph, attempts, mastery } = await readMasterySnapshot(tx, usePurpose, check, asOf);
        const base = composeKnowledgeGraphResponse(asOf, graph, mastery);
        const blankScopes = await openStrategicAlignment(db, { learner }).readStrategicBlankScopes(tx);
        const dimmedNodes = applyStrategicBlankDimming(
          base.nodes.map(n => ({ ...n, crossingAt: n.mastery.masteryCrossingAt ?? null })),
          [...blankScopes].map(scopeId => ({ scopeId, tier: 'parked' as const })),
        );
        const targetExam = await readExamForecastTarget(tx, microDrillDayFor(asOf));
        const examTargetDate =
          query?.get('targetDate') ??
          (targetExam ? `${targetExam.exam.date}T09:00:00.000Z` : new Date(Date.parse(asOf) + 14 * MS_PER_DAY).toISOString());
        const examDecay = projectExamDayDecay(
          dimmedNodes.map(n => ({
            id: n.id, title: n.title, entityKind: n.entityKind, status: n.mastery.status,
            retrievability: n.mastery.retrievability, crossingAt: n.crossingAt, strategicState: n.strategicState,
          })),
          examTargetDate, asOf,
        );
        const active = examDecay.nodes.filter(n => !n.suppressedByStrategicBlank);
        const crossings = active.flatMap(n => n.crossingAt ? [Date.parse(n.crossingAt)] : []).sort((a, b) => a - b);
        const currentUnknown = active.filter(n => n.currentRetrievability === null).length;
        let reached = 0;
        const daily = Array.from({ length: 31 }, (_, day) => {
          const until = Date.parse(asOf) + day * MS_PER_DAY;
          while (reached < crossings.length && crossings[reached]! <= until) reached++;
          const unknownCount = day === 0 ? currentUnknown : active.length - crossings.length;
          return { crossingBeforeTargetCount: unknownCount < active.length ? reached : null, unknownCount };
        });
        const crossDomainMotifs = projectCrossDomainMotifs(
          dimmedNodes.map(n => ({
            id: n.id, title: n.title, entityKind: n.entityKind, ...(n.discipline ? { discipline: n.discipline } : {}),
            notesCount: n.counts.notes, independentCount: n.mastery.independentCount, questionsCount: n.counts.questions,
          })),
          base.edges,
        ).motifs;
        const verifiedPrereqEdges: VerifiedPrereqEdge[] = base.edges.map(e => ({
          edgeId: e.id, fromConceptId: e.fromId, toConceptId: e.toId, kind: e.kind, verified: e.verified,
        }));
        const conceptLabels = Object.fromEntries(dimmedNodes.map(n => [n.id, n.title]));
        const fireEvidence: SynthesisStepEvidence[] = attempts.map(a => ({
          submissionId: a.submission.id, conceptId: a.conceptId,
          ...(conceptLabels[a.conceptId] ? { conceptLabel: conceptLabels[a.conceptId] } : {}),
          outcome: a.outcome, stepIds: [a.itemId ?? a.questionId],
          ...(a.scoreNorm !== undefined ? { scoreNorm: a.scoreNorm } : {}),
          helpLevel: a.exposure === 'independent' ? 'independent'
            : String(a.helpLevel).includes('solution') ? 'solution_seen'
            : String(a.helpLevel).includes('hint') ? 'hinted' : 'unknown',
        }));
        const snapshots = new Map<string, FactSnapshot>();
        for (const id of await listFactIds(tx, {
          types: ['content.asset', 'content.knowledgeEdge', 'activity.intakeDocument', 'activity.workbookPaper'],
          purpose: usePurpose, limit: 512,
        })) {
          const snap = await readable(() => read.fact(id, { mode: 'following' }));
          if (snap) snapshots.set(snap.ref.id, snap);
        }
        const pastWorkMap = new Map<string, QuestionPastWorkMetadata>();
        for (const a of attempts) {
          if (!pastWorkMap.has(a.questionId)) pastWorkMap.set(a.questionId, { attemptId: a.submission.id, occurredAt: a.occurredAt });
        }
        return {
          ...base, nodes: dimmedNodes, crossDomainMotifs,
          fireEdges: projectFireFreshnessEdges(computeFireCredit({ edges: verifiedPrereqEdges, evidence: fireEvidence, conceptLabels }), verifiedPrereqEdges),
          contrastPairs: projectPastWorkContrastPairs(foldingInputsFromSnapshots(snapshots, undefined, pastWorkMap)),
          examDecay: { ...examDecay, daily }, examTargetDate: examDecay.targetDateIso,
          calmShieldActive: examDecay.calmShieldActive, calmShieldNotice: examDecay.calmShieldNotice,
        };
      });
    },

    memoryOverview: () =>
      readScope(async (tx, check) => {
        const asOf = new Date().toISOString();
        const { readers, read: readStorage, readCtx: storageCtx, graph, attempts, retention, mastery } =
          await readMasterySnapshot(tx, 'storage', check, asOf);
        const weaknessSummary = await gatherWeaknessOverview(tx, {
          asOf, read: storageCtx, attemptEvidence: attempts, nodes: graph.nodes, links: graph.questionConceptLinks, mastery,
        });
        const calibration = projectCalibrationSummary(
          retention.reconciliations.flatMap(({ view }) => (view.kind === 'reconciliation' ? [view as CalibrationInputRecord] : [])),
        );
        const overview = await readMemoryOverview(tx, asOf, {
          readStorage, readTeaching: gatedReader(tx, readers, teachingPurpose, check), check, calibration,
        });
        const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, {
          purpose: 'storage', include: async (_tx, fact) => externalCheck(tx, 'storage', check)(fact),
        });
        const memoryNetwork: MemoryNetworkView = await openMemoryNetwork(db).readNetwork({
          tx, snap, mastery, weaknessConceptIds: weaknessSummary.priorityConcepts.map(i => i.conceptId), overview,
          mayReadForTeaching: async (id: string) =>
            Boolean(await readable(() => readers(teachingPurpose, () => true).fact(factId(id), { mode: 'following' }))),
        });
        return {
          ...overview, weaknessSummary, ...projectMetacognitivePatterns({ snap, asOfAt: asOf }), memoryNetwork,
          ...(extras?.gardening ? { gardening: await extras.gardening(tx, check) } : {}),
        };
      }),

    aiActivity: () => readScope((tx, check) => readAiActivity(tx, new Date().toISOString(), check)),
  };
}

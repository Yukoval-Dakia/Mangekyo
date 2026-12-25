import {
  createPropagationHooks, derivationId, factId, isFactUnavailable, listFactIds, parseManifest,
  readable, readEffectiveDerivation, readLearnerClock, revalidateManifest, snapshotFactReaders, stableId, storeSettledValue,
  revisionsOnlyChangeGrants, type Db, type DbTransaction, type ExternalSourceCheck, type FactId,
  type FactSnapshot, type LearnerId, type ManifestInput, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  matchConceptLinks, type ConceptEvidenceRow,
} from '@mangekyo/module-activity/views/concept-evidence';
import { allAssessments } from '@mangekyo/module-activity/views/learning-attempt-read';
import { posttestIssuanceType, retentionPaperType } from '@mangekyo/module-activity/views/retention-posttest';
import { workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { workbookMistakes } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { readFrozenWorkbookBank } from '@mangekyo/module-activity/views/workbook-bank';
import { historicalWorkbookMount, withWorkbookWorkspaceBasis } from '@mangekyo/module-activity/views/workbook-context-read';
import {
  correctionCompleted, personalWorkbookCorrections, readableCorrectionItems, readWorkbookCorrections, workbookCorrectionItems,
} from '@mangekyo/module-activity/views/workbook-correction';
import { listWorkbookCorrectionIds } from '@mangekyo/module-activity/views/workbook-operations';
import { isWorkbookUnavailable } from '@mangekyo/module-activity/views/workbook-read-helpers';
import { readWorkbookAttempts } from '@mangekyo/module-activity/views/workbook-views';
import { isNumericEquivalenceEvaluator } from '@mangekyo/module-content/views/assessment';
import { projectPastWorkContrastPairs } from '@mangekyo/module-content/views/archetype-folding';
import {
  composeKnowledgeGraphResponse, type KnowledgeGraphNodeDraft, type QuestionConceptLink,
} from '@mangekyo/module-content/views/knowledge-graph-overview';
import {
  projectCalibrationSummary, selectExamCalibration, examAttemptScore, projectExamMastery,
  type CalibrationEvidence, type ConceptMasteryView,
} from '@mangekyo/module-learner/views/knowledge-mastery';
import { reconciliationType } from '@mangekyo/module-learner/views/retention';
import type { GraphConceptMasteryView } from '@mangekyo/module-learner/views/graph-mastery';
import { catchUnavailable, pushToMap } from '@mangekyo/module-activity/views/validation';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { projectWeaknessAndErrorSummary, type ErrorStage, type WeaknessEvidenceRef } from '@mangekyo/module-learner/views/weakness-error-summary';
import { foldingInputsFromSnapshots, type QuestionPastWorkMetadata } from '@mangekyo/module-plan/views/archetype-folding-input';
import { estimateCalibratedExamScoreInterval, type ExamScoreForecastInput } from '@mangekyo/module-plan/views/exam-score-forecast';
import { computeFireCredit, projectFireFreshnessEdges, type SynthesisStepEvidence, type VerifiedPrereqEdge } from '@mangekyo/module-plan/views/fire-credit';
import {
  applyStrategicBlankDimming, decayTarget, projectCrossDomainMotifs, projectExamDayDecay,
} from '@mangekyo/module-plan/views/knowledge-graph-motif';
import { projectMetacognitivePatterns } from '@mangekyo/module-plan/views/metacognitive-patterns';
import rule from '@mangekyo/module-plan/facts/rule';
import type { PlanRule } from '@mangekyo/module-plan/views/rules';
import { isoDayAt } from '@mangekyo/module-plan/views/today-extras';
import { asRecord, safeTimeZone } from '@mangekyo/module-plan/views/validation';
import { readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { proposalReviewActions } from '../core/decisions.ts';
import { openMemoryNetwork, type MemoryNetworkView } from './memory-network.ts';
import { readMemoryOverview } from './memory-overview.ts';
import { readRecoveryGuard, readRecoveryRhythms } from '../knowledge/recovery-rhythm.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { externalSourceReadScope } from '../core/external-source-host.ts';
import { purpose as teachingPurpose, studioLearner } from '../core/identity.ts';
import { FLOW_DERIVATION_SLOT_TYPES } from '@mangekyo/module-learner/views/record-flow';
import { loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { readGrowthHolds, workWitnessReader } from './threshold-anthology.ts';
import { conceptTeachingReader } from '../knowledge/recent-fragments.ts';
import { readConceptEvolution } from '../knowledge/concept-evolution.ts';
import { graphEvidenceReader, motifEvidenceCounts, readMasterySnapshot } from '../knowledge/graph-mastery-read.ts';
import { openStrategicAlignment } from '../knowledge/strategic-alignment.ts';
import type { TextbookPulseHost } from '../knowledge/textbook.ts';
import { readAiActivity } from './ai-activity.ts';
import { finiteProbability, MS_PER_DAY } from './research-shared.ts';
import { openOvernightDigest } from './overnight-digest.ts';
import { openSilentActionReceipts } from './silent-action-receipts.ts';

type WorkWitness = NonNullable<Awaited<ReturnType<ReturnType<typeof workWitnessReader>>>>;

// 仅在发卷时独立核验的、同单位的精确数值题之间比较，不向图谱返回判分参数或答案。
function frozenConclusion({ attempt, question }: WorkWitness) {
  if (question.kind !== 'bank' || !question.verification.derivationId) return;
  const item = attempt.paper.assessmentRelease?.items.find(i => i.itemId === question.id);
  if (!item || item.criteria.length !== 1) return;
  const criterion = item.criteria[0]!;
  if (!isNumericEquivalenceEvaluator(criterion.evaluator)) return;
  const { expected, unit, tolerance } = asRecord(criterion.parameters);
  if (typeof unit !== 'string' || !unit.trim() || tolerance !== 0 ||
      (typeof expected !== 'string' && typeof expected !== 'number')) return;
  return { expected, unit };
}

async function pastWorkForGraph(
  attempts: readonly ConceptEvidenceRow[], snapshots: ReadonlyMap<string, FactSnapshot>,
  reopen: ReturnType<typeof workWitnessReader>,
) {
  const result = new Map<string, QuestionPastWorkMetadata>();
  const ordered = attempts.filter(a => a.itemId && a.evidenceKind !== 'correction' &&
    snapshots.get(a.questionId)?.ref.rev === a.questionRev).sort((a, b) =>
    Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || b.submission.id.localeCompare(a.submission.id) ||
    a.itemId!.localeCompare(b.itemId!));
  for (const row of ordered) {
    if (result.has(row.questionId)) continue;
    const witness = await reopen(row);
    if (!witness || !witness.question.sourceQuestionRef) continue;
    const verifiedConclusion = frozenConclusion(witness);
    const paperId = factId(witness.attempt.paperId);
    result.set(row.questionId, {
      sourcePaperId: paperId, sourcePaperTitle: witness.attempt.paper.title,
      work: {
        attemptId: row.submission.id, attemptRev: row.submission.rev, itemId: witness.question.id, paperId,
        occurredAt: witness.work.occurredAt,
        help: row.exposure === 'independent' && row.helpLevel === 'independent' ? 'independent'
          : row.exposure === 'exposed' ? 'assisted' : 'unknown',
      },
      ...(verifiedConclusion && { verifiedConclusion }),
    });
  }
  return result;
}

const paperTypes = new Set<string>([workbookPaperType, retentionPaperType, posttestIssuanceType]);

// 只核验讨论实际引用的旧版作答。更正过内容的版本不能借用原会话。
async function linkedGrantRevisions(tx: ReadTransaction, snap: FlowGraphSnapshot) {
  const verified = new Set<string>();
  for (const [id, turns] of snap.turnsByRef) {
    const attempt = snap.factsById.get(id);
    if (!attempt || attempt.rev <= 1) continue;
    const refs = turns.map(turn => asRecord(asRecord(turn.data).currentObject));
    for (const rev of new Set(refs.filter(ref => ref.kind === 'attempt' && ref.id === id).map(ref => ref.rev))) {
      if (typeof rev !== 'number' || rev < 1 || rev >= attempt.rev || !Number.isInteger(rev)) continue;
      if (await revisionsOnlyChangeGrants(tx, factId(id), rev as Revision, attempt.rev as Revision)) verified.add(`${id}:${rev}`);
    }
  }
  return verified;
}

export async function gatherWeaknessOverview(
  tx: ReadTransaction,
  input: {
    readonly asOf: string;
    readonly read: ReadContext;
    readonly attemptEvidence: readonly ConceptEvidenceRow[];
    readonly held: ReadonlySet<string>;
    readonly suppressedItems: ReadonlySet<string>;
    readonly nodes: readonly KnowledgeGraphNodeDraft[];
    readonly links: readonly QuestionConceptLink[];
    readonly mastery: ReadonlyMap<FactId, ConceptMasteryView>;
  },
) {
  const [attemptFacts, grades] = await Promise.all([readWorkbookAttempts(tx, input.read, isFactUnavailable), allAssessments(tx)]);
  const sources = withWorkbookWorkspaceBasis(input.read);
  const stageByKey = new Map<string, ErrorStage>();
  const uncorrectedRefsByConcept = new Map<FactId, WeaknessEvidenceRef[]>();
  const paperBySubmission = new Map<string, FactId>();
  const seen = new Set<string>();
  const match = matchConceptLinks(input.read, input.links, isFactUnavailable, tx);
  for (const { id, rev, attempt, fact, appeals } of attemptFacts) {
    if (input.held.has(id)) continue;
    const paperId = factId(attempt.paperId);
    paperBySubmission.set(id, paperId);
    const formal = attempt.paper.assessmentRelease
      ? await readWorkbookAssessment(tx, attempt.paper.assessmentRelease, { id, rev }, { purpose: 'storage' })
          .then(view => ('result' in view ? view.result : undefined))
          .catch(error => (isFactUnavailable(error) ? undefined : Promise.reject(error)))
      : undefined;
    const visible = (itemId: string) => !input.suppressedItems.has(`${id}:${itemId}`);
    const byItem = new Map(attempt.paper.questions.filter(q => visible(q.id)).map(q => [q.id, q] as const));
    if (!byItem.size) continue;
    const filtered = byItem.size === attempt.paper.questions.length ? attempt
      : { ...attempt, feedback: attempt.feedback.filter(f => visible(f.questionId)) };
    for (const entry of workbookMistakes(filtered, grades.get(id) ?? [], seen, formal, appeals)) {
      if (entry.errorStage) stageByKey.set(`${id}:${entry.questionId}`, entry.errorStage);
    }
    // 仅本人待订正题位沿用授权变更前的订正，独立错因和掌握依据仍取原证据。
    const eligible = workbookCorrectionItems(attempt, grades.get(id) ?? [], formal, appeals).filter(itemId => {
      const q = byItem.get(itemId);
      return Boolean(q?.sourceQuestionRef || q?.conceptIds?.length);
    });
    if (!eligible.length || !await historicalWorkbookMount(tx, paperId, fact, input.read, isWorkbookUnavailable)) continue;
    const items = await readableCorrectionItems(sources, attempt, new Set(eligible));
    if (!items.length) continue;
    const correctionIds = await listWorkbookCorrectionIds(tx, paperId, id);
    const rows = await readWorkbookCorrections(correctionIds, input.read, isFactUnavailable);
    const prior = await personalWorkbookCorrections(tx, fact, paperId, items, rows.get(id) ?? []);
    const latest = new Map(prior.map(saved => [saved.itemId, saved]));
    for (const itemId of items) {
      const saved = latest.get(itemId);
      if (saved && correctionCompleted(saved)) continue;
      const q = byItem.get(itemId)!;
      // 同卷无关题源不可读时，只退出该题。待订正项逐题复核冻结的题源、判分依据与共用材料。
      const openBank = () => readFrozenWorkbookBank(input.read, { ...attempt.paper, questions: [q] }).then(() => true);
      if (!await catchUnavailable(openBank, isWorkbookUnavailable)) continue;
      const matched = await match(q.sourceQuestionRef);
      for (const conceptId of new Set([...matched.map(link => link.conceptId), ...(q.conceptIds ?? [])])) {
        if (!input.held.has(conceptId)) {
          const href = `/papers/${paperId}?${new URLSearchParams({ attempt: id, item: itemId })}`;
          pushToMap(uncorrectedRefsByConcept, conceptId, { id, rev, itemId, href });
        }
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
      const errorStage = stageByKey.get(`${row.submission.id}:${row.itemId}`);
      const paperId = row.basisRefs.find(ref => paperTypes.has(ref.type))?.id ?? paperBySubmission.get(row.submission.id);
      const { itemId } = row;
      return {
        evidenceRef: {
          id: row.submission.id,
          rev: row.submission.rev,
          ...(itemId === undefined ? {} : { itemId }),
          ...(paperId && { href: itemId
            ? `/papers/${paperId}?${new URLSearchParams({ attempt: row.submission.id, item: itemId })}`
            : `/papers/${paperId}` }),
        },
        occurredAt: row.occurredAt,
        outcome: row.outcome,
        conceptId: row.conceptId,
        helpLevel: row.exposure === 'independent' ? 'independent' : row.exposure === 'exposed' ? 'hinted' : 'unknown',
        ...(errorStage === undefined ? {} : { errorStage }),
      };
    }),
    concepts: input.nodes.map(node => {
      const mastery = input.mastery.get(node.id);
      const uncorrected = uncorrectedRefsByConcept.get(node.id) ?? [];
      return {
        conceptId: node.id,
        title: node.title,
        status: mastery?.status ?? 'unknown',
        retrievability: mastery?.retrievability ?? null,
        hasPracticeQuestions: node.counts.questions > 0,
        independentAttempts: mastery?.independentCount ?? 0,
        uncorrectedErrorCount: uncorrected.length,
        evidenceRefs: [
          ...uncorrected,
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
const examForecastMethod = 'plan/weighted-exam-score@2';
const examHooks = createPropagationHooks([]);

type ExamEvidence = {
  read: Pick<ReadContext, 'fact'>;
  graph: { nodes: readonly Pick<KnowledgeGraphNodeDraft, 'id' | 'rev' | 'factType' | 'title' | 'aliases'>[] };
  attempts: readonly Pick<ConceptEvidenceRow, 'conceptId' | 'submission' | 'questionId' | 'itemId' | 'occurredAt'
    | 'outcome' | 'scoreNorm' | 'exposure' | 'criteria' | 'basisRefs'>[];
  mastery: ReadonlyMap<FactId, { status: string }>;
  cognition?: GraphConceptMasteryView;
  retention: {
    reconciliations: readonly (CalibrationEvidence & {
      facts: readonly { input: Extract<ManifestInput, { kind: 'fact' }> }[];
    })[];
  };
};

type ExamTarget = { exam: Extract<PlanRule, { kind: 'exam' }>; fact: FactSnapshot };

export async function readExamForecastTarget(tx: ReadTransaction, day: string) {
  const ids = await listFactIds(tx, { types: [rule.type], purpose: 'storage' });
  let target: ExamTarget | undefined;
  const batchSize = 128;
  for (let start = 0; start < ids.length; start += batchSize) {
    const read = snapshotFactReaders(tx)('storage', () => true);
    const batch = ids.slice(start, start + batchSize);
    await read.preloadFollowing(batch);
    for (const id of batch) {
      const fact = await readable(() => read.fact(id, { mode: 'following' }));
      if (fact?.type !== rule.type) continue;
      const exam = rule.schema.parse(fact.value);
      if (exam.kind !== 'exam' || exam.date < day) continue;
      if (!target || (exam.date.localeCompare(target.exam.date) || id.localeCompare(target.fact.ref.id)) < 0) target = { exam, fact };
    }
  }
  return target;
}

async function readDecayTarget(tx: ReadTransaction, asOf: string, timeZone: string, manual?: string | null) {
  const exam = await readExamForecastTarget(tx, isoDayAt(asOf, timeZone) ?? asOf.slice(0, 10));
  const target = decayTarget(asOf, timeZone, exam?.exam.date, manual);
  if (!target) throw new RequestError(400, '预览日期无效或已过。');
  return target;
}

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
  if (!target) return { forecast: { kind: 'unknown' as const, reason: 'missing_exam_weights' as const, detail: '暂无已配置的待考考试。' } };
  const { fact, exam } = target;
  const weightedTopics = new Set(exam.weights.filter(r => r.weight > 0).map(r => r.topic));
  if (!weightedTopics.size)
    return { forecast: estimateCalibratedExamScoreInterval({ exam: { title: '', scope: [], weights: [] }, mastery: [], calibration: [] }) };
  const evidence = await load();
  const nodesById = Map.groupBy(evidence.graph.nodes, (node): string => node.id);
  const scope = exam.scope.map(topic => {
    const exact = nodesById.get(topic)?.[0];
    const matches = exact ? [exact] : evidence.graph.nodes.filter(n => n.title === topic || n.aliases.includes(topic));
    return { topic, conceptIds: matches.length === 1 ? [matches[0]!.id] : [] };
  });
  const conceptIds = new Set(scope.filter(r => weightedTopics.has(r.topic)).flatMap(r => r.conceptIds));
  const witnesses: ManifestInput[] = [factBasis(fact, 'following')];
  const mastery: ExamScoreForecastInput['mastery'][number][] = [];
  const cognitionByConcept = evidence.cognition && !evidence.cognition.derivationUnavailable
    ? new Map(evidence.cognition.concepts.map(node => [node.conceptId, node])) : undefined;
  const byConcept = Map.groupBy(evidence.attempts, row => row.conceptId);
  const cutoff = Date.parse(asOf);
  for (const id of conceptIds) {
    const status = evidence.mastery.get(id)?.status;
    if (!status || status === 'unknown') continue;
    const node = nodesById.get(id)![0]!;
    const concept = await readable(() => evidence.read.fact(id, { mode: 'following' }));
    if (!concept || concept.ref.rev !== node.rev || concept.type !== node.factType) continue;
    const scores = new Map<string, number>();
    for (const row of byConcept.get(id) ?? []) {
      const score = examAttemptScore(row, cutoff);
      const key = JSON.stringify([row.submission.id, row.questionId, row.itemId ?? '']);
      if (!finiteProbability(score) || scores.has(key)) continue;
      const refs = [row.submission, ...row.basisRefs];
      const opened = await Promise.all(refs.map(ref => readable(() => evidence.read.fact(ref.id, { mode: 'pinned', rev: ref.rev }))));
      if (!opened.every((source, i): source is FactSnapshot => !!source && source.type === refs[i]?.type)) continue;
      scores.set(key, score);
      witnesses.push(...opened.map(s => factBasis(s, 'pinned')));
    }
    const estimate = projectExamMastery(id, scores);
    if (!estimate) continue;
    if (cognitionByConcept) {
      const observed = cognitionByConcept.get(id);
      if (!finiteProbability(observed?.masteryProbability) || !observed?.masteryInterval) continue;
      const [low, high] = observed.masteryInterval;
      if (!finiteProbability(low) || !finiteProbability(high) || high < low) continue;
      mastery.push({
        ...estimate, mean: observed.masteryProbability,
        // cognition@6.1 提供 95% 区间，考试估计器接收标准差。
        uncertainty: (high - low) / (2 * 1.96),
      });
    } else {
      mastery.push(estimate);
    }
    witnesses.push(factBasis(concept, 'following'));
  }
  for (const { id, rev, accessEpoch, mode } of evidence.cognition?.basis ?? []) {
    if (mode === 'following' || mode === 'pinned') witnesses.push({ kind: 'fact', id, rev, accessEpoch, mode });
  }

  const { selected, calibrationMethod } = selectExamCalibration(evidence.retention.reconciliations, conceptIds);
  for (const { row: { view, facts } } of selected) {
    witnesses.push(...facts.map(({ input }) => input), {
      kind: 'slot', slotType: reconciliationType, slotKey: view.key, derivationId: derivationId(view.id), mode: 'following',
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
    calibration: selected.map(entry => entry.sample),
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
  extras?: {
    readonly gardening?: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<unknown>;
    readonly carePaused?: (tx: ReadTransaction) => Promise<boolean>;
  },
) {
  const overnight = openOvernightDigest({ db, learner, ...(extras?.carePaused ? { carePaused: extras.carePaused } : {}) });
  const readScope = <T>(run: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<T>) =>
    externalSourceReadScope(db, learner, { readOnly: true }).read(run);
  const readMastery = (tx: ReadTransaction, use: string, check: ExternalSourceCheck, asOf: string, retentionUse?: string) =>
    readMasterySnapshot(tx, use, check, asOf, retentionUse, pulseHost?.python);

  return {
    examForecast() {
      const asOf = new Date().toISOString();
      const gather = async (tx: ReadTransaction, check: ExternalSourceCheck) =>
        gatherExamScoreForecast(
          tx,
          asOf,
          await readExamForecastTarget(tx, isoDayAt(asOf, 'Asia/Shanghai') ?? asOf.slice(0, 10)),
          () => readMastery(tx, 'storage', check, asOf, 'storage'),
        );
      return externalSourceReadScope(db, learner).read(gather, async (tx, check) =>
        freezeExamScoreForecast(tx, asOf, await gather(tx, check)),
      );
    },

    knowledgeGraph(query?: URLSearchParams) {
      const requested = query?.get('purpose');
      if (requested != null && requested !== 'storage' && requested !== teachingPurpose) {
        throw new RequestError(400, '图谱读取用途无效。');
      }
      const usePurpose: 'storage' | 'teaching' = requested === teachingPurpose ? 'teaching' : 'storage';
      return readScope(async (tx, check) => {
        const asOf = new Date().toISOString();
        const asOfMs = Date.parse(asOf);
        const readers = snapshotFactReaders(tx);
        const reader = await conceptTeachingReader(tx, readers, check, usePurpose, asOfMs);
        const { graph, read, attempts, mastery, paperCandidates } = await readMasterySnapshot(
          tx, usePurpose, check, asOf, teachingPurpose, pulseHost?.python, { readers, permits: reader.permitsGraphFact, held: reader.held },
        );
        const projection = graph.nodes.length ? await readConceptEvolution(tx, reader, check, asOfMs, paperCandidates) : undefined;
        const base = composeKnowledgeGraphResponse(asOf, graph, mastery);
        const strategic = openStrategicAlignment(db, { learner });
        const blankScopes = await strategic.readStrategicBlankScopes(tx);
        const timeZone = safeTimeZone(query?.get('timeZone') ?? undefined, Intl.DateTimeFormat().resolvedOptions().timeZone);
        const alignment = await strategic.getAlignmentInTx(tx, new URLSearchParams({ timeZone }), asOf);
        const dimmedNodes = applyStrategicBlankDimming(
          base.nodes.map(n => ({ ...n, crossingAt: n.mastery.masteryCrossingAt ?? null })),
          [...blankScopes].map(scopeId => ({ scopeId, tier: 'parked' as const })),
        );
        const target = await readDecayTarget(tx, asOf, timeZone, query?.get('targetDate'));
        const examDecay = projectExamDayDecay(
          dimmedNodes.map(n => ({
            id: n.id, title: n.title, entityKind: n.entityKind, status: n.mastery.status,
            retrievability: n.mastery.retrievability, crossingAt: n.crossingAt, strategicState: n.strategicState,
          })),
          target.targetDateIso, asOf,
          { calmShieldActive: alignment.campaignArc.policy.calmShield, examTarget: target.source === 'exam' },
        );
        const shielded = new Set(examDecay.nodes.filter(n => n.suppressedByCalmShield).map(n => n.id));
        const active = examDecay.nodes.filter(n => !n.suppressedByStrategicBlank);
        const crossings = active.flatMap(n => n.crossingAt ? [Date.parse(n.crossingAt)] : []).sort((a, b) => a - b);
        const currentUnknown = active.filter(n => n.currentRetrievability === null).length;
        let reached = 0;
        const daily = Array.from({ length: 31 }, (_, day) => {
          const until = Date.parse(asOf) + day * MS_PER_DAY;
          while (reached < crossings.length && crossings[reached]! <= until) reached++;
          const unknownCount = day === 0 ? currentUnknown : active.length - crossings.length;
          return {
            day: isoDayAt(new Date(until).toISOString(), timeZone),
            crossingBeforeTargetCount: unknownCount < active.length ? reached : null, unknownCount,
          };
        });
        const independent = motifEvidenceCounts(attempts);
        const crossDomainMotifs = projectCrossDomainMotifs(
          dimmedNodes.map(n => ({
            id: n.id, title: n.title, entityKind: n.entityKind, ...(n.discipline ? { discipline: n.discipline } : {}),
            notesCount: n.learnerNoteCount ?? 0, independentCount: independent(n.id),
          })),
          base.edges,
        ).motifs;
        const verifiedPrereqEdges: VerifiedPrereqEdge[] = base.edges.map(e => ({
          edgeId: e.id, fromConceptId: e.fromId, toConceptId: e.toId, kind: e.kind, verified: e.verified,
          ...(e.weight !== undefined && { weight: e.weight }),
        }));
        const conceptLabels = Object.fromEntries(dimmedNodes.map(n => [n.id, n.title]));
        const fireEvidence: SynthesisStepEvidence[] = attempts.filter(a => a.evidenceKind !== 'correction').map(a => ({
          submissionId: a.submission.id, submissionRev: a.submission.rev, conceptId: a.conceptId,
          ...(conceptLabels[a.conceptId] ? { conceptLabel: conceptLabels[a.conceptId] } : {}),
          outcome: a.outcome, stepIds: [a.itemId ?? a.questionId], occurredAt: a.occurredAt,
          ...(a.scoreNorm !== undefined ? { scoreNorm: a.scoreNorm } : {}),
          helpLevel: a.exposure === 'independent' && a.helpLevel === 'independent' ? 'independent'
            : String(a.helpLevel).includes('solution') ? 'solution_seen'
            : String(a.helpLevel).includes('hint') ? 'hinted' : 'unknown',
        }));
        const snapshots = graph.contrastFacts;
        const work = attempts.filter(a => a.itemId && a.evidenceKind !== 'correction' &&
          snapshots.get(a.questionId)?.ref.rev === a.questionRev);
        await read.preloadFollowing(work.map(a => a.submission.id));
        await read.preloadPinned(work.flatMap(a => [a.submission, ...a.basisRefs]));
        const reopen = workWitnessReader(read, reader.held, usePurpose);
        const pastWorkMap = await pastWorkForGraph(work, snapshots, reopen);
        const folding = foldingInputsFromSnapshots(snapshots, undefined, pastWorkMap, graph.contrastTargets);
        return {
          ...base, crossDomainMotifs,
          nodes: dimmedNodes.map(node => {
            const recentHomedFragments = projection?.groups.get(node.id);
            const { interferenceKind, ...rest } = node.mastery;
            const observed = rest.beliefState === 'observed' && rest.status !== 'unknown';
            const nextMastery: typeof node.mastery = observed && !shielded.has(node.id) && interferenceKind ? node.mastery : rest;
            return {
              ...node, evolution: projection?.evolution.get(node.id) ?? { mode: 'compact' as const },
              mastery: nextMastery,
              ...(recentHomedFragments && { recentHomedFragments }),
            };
          }),
          pendingProposals: base.pendingProposals.map(proposal => proposal.edgeKind
            ? { ...proposal, actions: proposalReviewActions(proposal.proposalId) } : proposal),
          fireEdges: projectFireFreshnessEdges(computeFireCredit({ edges: verifiedPrereqEdges, evidence: fireEvidence, conceptLabels }), verifiedPrereqEdges),
          contrastPairs: projectPastWorkContrastPairs(folding),
          examDecay: { ...examDecay, ...target, daily }, examTargetDate: examDecay.targetDateIso,
          calmShieldActive: examDecay.calmShieldActive, calmShieldNotice: examDecay.calmShieldNotice,
        };
      });
    },

    memoryOverview: (query?: URLSearchParams) => {
      const dismissedAnthologyIds = query
        ? [...new Set(query.getAll('dismissedAnthologyId').map(value => value.trim()).filter(Boolean))].slice(0, 100)
        : [];
      return readScope(async (tx, check) => {
        const asOf = new Date().toISOString();
        const { held, include, growth, excluded, suppressedItems, selectAttempts } = await readGrowthHolds(tx, check);
        const {
          readers, read: readStorage, graph, attempts, incompleteConceptIds, attemptsWindowTruncated,
          retention, mastery, cognition, shadowEvidence, unassistedRetries,
        } = await readMasterySnapshot(
          tx, 'storage', check, asOf, undefined, pulseHost?.python, { selectAttempts, held },
        );
        const calibration = projectCalibrationSummary(
          retention.reconciliations.flatMap(({ view }) => (view.kind === 'reconciliation' ? [view] : [])),
        );
        const timeZone = safeTimeZone(query?.get('timeZone') ?? undefined, Intl.DateTimeFormat().resolvedOptions().timeZone);
        const strategic = openStrategicAlignment(db, { learner });
        const alignment = await strategic.getAlignmentInTx(tx, new URLSearchParams({ timeZone }), asOf);
        // 管理视图保留暂缓项的恢复入口。成长线只取过滤后的见证。
        const { snap, snapshots } = await loadFlowDirectorySnapshot(tx, {
          purpose: 'storage', directory: 'planning',
          includeDerivations: FLOW_DERIVATION_SLOT_TYPES, includePosttestEvidence: true,
          include: async (scope, fact) =>
            (fact.type !== 'content.knowledgeEdge' || graph.visibleEdgeIds.has(fact.ref.id)) && include(scope, fact),
          workbookEvidence: { attempts, incompleteConceptIds, ...(unassistedRetries && { unassistedRetries }) },
        });
        const active = growth ? {
          ...growth, ...(snap.workbookEvidence && { workbookEvidence: snap.workbookEvidence }),
          suppressedConceptIds: excluded, suppressedErrorKeys: suppressedItems,
        } : snap;
        const metacognitivePatterns = projectMetacognitivePatterns({
          grantOnlyRevisions: await linkedGrantRevisions(tx, active), snap: active, asOfAt: asOf,
        });
        const weaknessSummary = await gatherWeaknessOverview(tx, {
          asOf, read: readStorage, links: graph.questionConceptLinks, mastery,
          nodes: graph.nodes.filter(node => !excluded.has(node.id)),
          attemptEvidence: attempts, held, suppressedItems,
        });
        const readTeaching = graphEvidenceReader(tx, readers, teachingPurpose, check);
        const overview = await readMemoryOverview(tx, asOf, {
          graph, readStorage, readTeaching, held,
          target: await readDecayTarget(tx, asOf, timeZone), blankScopes: await strategic.readStrategicBlankScopes(tx),
          calmShieldActive: alignment.campaignArc.policy.calmShield,
          check, calibration, attemptEvidence: attempts, snapshots, shadowEvidence, metacognitivePatterns, weaknessSummary,
          excluded, suppressedItems,
          ...(dismissedAnthologyIds.length ? { dismissedAnthologyIds } : {}),
          ...(cognition ? { cognition } : {}),
        });
        const carePaused = (await extras?.carePaused?.(tx)) ?? false;
        const calmShieldActive = overview.examDecay.calmShieldActive || alignment.campaignArc.policy.calmShield;
        const guard = await readRecoveryGuard(tx, asOf, timeZone, calmShieldActive, carePaused);
        const concepts = new Set(graph.nodes.map(node => node.id).filter(id => !incompleteConceptIds.has(id)));
        const recoveryRhythms = await readRecoveryRhythms(tx, readStorage, asOf, guard, attempts, concepts, attemptsWindowTruncated);
        const memoryNetwork: MemoryNetworkView = await openMemoryNetwork(db).readNetwork({
          tx, snap: growth ? { ...snap, hiddenAttemptItems: suppressedItems, suppressedConceptIds: excluded } : snap,
          readStorage, mastery, overview, recoveryRhythms,
          weaknessConceptIds: weaknessSummary.priorityConcepts.map(i => i.conceptId),
          mayReadForTeaching: async (id: string) =>
            Boolean(await readable(() => readers(teachingPurpose, () => true).fact(factId(id), { mode: 'following' }))),
        });
        return {
          ...overview, weaknessSummary, ...metacognitivePatterns, memoryNetwork,
          carePaused, calmShieldActive,
          ...(extras?.gardening ? { gardening: await extras.gardening(tx, check) } : {}),
        };
      });
    },

    aiActivity: () => readScope((tx, check) => readAiActivity(tx, new Date().toISOString(), check)),
    overnightDigest: overnight.read,
    silentActionReceipts: openSilentActionReceipts(db, learner, extras?.carePaused),
    undoOvernight: overnight.undo,
  };
}

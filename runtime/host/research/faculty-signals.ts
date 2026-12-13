import { composeConceptualSurgeryPrompt, shouldActivateConceptualSurgery } from '@mangekyo/teaching/skills/conceptual-surgery';
import { FACULTY_CHILD_JOB_KIND, reportActivityProgress } from '@mangekyo/temporal';
import {
  createAuthorizedFactReader, createPropagationHooks, derivationId, factId, gatherSnapshot, listLiveFactRows, readAvailable,
  readEffectiveDerivation, revalidateManifest, storeSettledValue,
  type Db, type DbTransaction, type DurableJobManager, type LiveFactRow, type ModelCompetitionOutputV1, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { isAssessmentErrorStage, type AssessmentErrorStage } from '@mangekyo/module-activity/views/assessment-values';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { busWitnessOf } from '@mangekyo/module-activity/views/pre-submit-revision';
import { asRecords, isNonEmptyString, optionalRecord, pushToMap, recordAt } from '@mangekyo/module-activity/views/validation';
import { workbookAttempt, workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { independentConceptMasteryFromSnap } from '@mangekyo/module-learner/views/question-selection';
import {
  extractMasteryBridgeInput, extractSpotTheFlawInput, type AdversarialRequestInput,
} from '@mangekyo/module-companion/views/adversarial-inputs';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { triggersModelCompetition, type ResearchChanges } from '@mangekyo/module-companion/views/maintenance-history';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import type { OpenedMisconception } from '@mangekyo/module-learner/views/misconception';
import { readMisconceptions } from '../knowledge/misconceptions.ts';
import { grantsPurpose } from '../core/read-support.ts';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { blackboardEntryType, recordBlackboardCommand } from '@mangekyo/module-companion/views/research-blackboard';
import {
  projectModelCompetitionView, type ModelCompetitionAttemptRef,
  type ModelCompetitionGatherData, type ModelCompetitionGatherKey,
} from '@mangekyo/module-learner/views/model-competition-engine';
import {
  isModelCompetitionOutput, modelCompetitionDeriver, modelCompetitionType, type ModelCompetitionValue,
} from '@mangekyo/module-learner/views/model-competition';
import type { RecurringErrorEvidence, RecurringErrorItemRef } from '@mangekyo/module-learner/views/recurring-error-cluster';
import modelCompetitionSlot from '@mangekyo/module-learner/slots/model-competition';
import type { PreSubmitPitfallRuleCandidate, WorkbookPreSubmitAuthority } from '../knowledge/workbook-pre-submit.ts';
import { loadedDeriver, stableId, studioHost, studioLearner, studioModule } from '../core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import {
  competitionPassReader, competitionQuestionKey, expandChallengeTimes, unspoiledVariantNeighbors, workbookCompetitionLoad,
} from '../knowledge/competition-evidence.ts';
import { openFactWith } from '../knowledge/claim-evidence.ts';
import { openKnowledgeEdge } from '../knowledge/source-read.ts';
import {
  compressionCandidateAllowed, gatherCompressionCandidates, gatherReinterpretationEvidence, scanStickyFactIds,
} from './research-maintenance.ts';
import { isRecord, listLiveFacts, parseLiveFacts, trySync } from './research-shared.ts';
import { studioWorkbookEvidence } from '../knowledge/posttest-reads.ts';

const normTopic = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '').slice(0, 80);
// workbookAttempt validates unique question IDs and restores paper order, but omits archived stages.
function feedbackStages(raw: unknown) {
  const stages = new Map<string, AssessmentErrorStage>();
  for (const { questionId, errorStage } of asRecords(optionalRecord(raw)?.feedback)) {
    if (typeof questionId === 'string' && isAssessmentErrorStage(errorStage)) stages.set(questionId, errorStage);
  }
  return stages;
}

export type FacultySignalDispatchResult = {
  readonly classroomPrepDispatched: number; readonly adversarialDispatched: number;
  readonly conceptualSurgeryRecorded: number; readonly livingMineDispatched: number;
};
export type SignalInquiryEntry = {
  readonly dedupKey: string; readonly kind: string; readonly rationale: string; readonly subjectIds?: readonly string[];
};

type WeakTopic = { readonly key: string; readonly topic: string; readonly conceptId?: string; readonly rationale: string };

function surgeryPlan(parsed: OpenedMisconception['value'], title: string, competition: ModelCompetitionOutputV1) {
  const { activeModel } = projectModelCompetitionView(competition);
  const key = `surgery:${parsed.conceptId}:${activeModel?.model_id ?? parsed.patternKey}:${competition.relapse_state}`;
  const prompt = composeConceptualSurgeryPrompt({
    conceptTitle: title, competition,
    anchor: {
      lureCue: parsed.rule.slice(0, 26), holdOldIntuition: '先停一下，核对核心前提', tenSecondCheck: '用特例或边界反查 10 秒',
      formatted: `[${parsed.rule.slice(0, 24)}] → [按住旧直觉] → [10 秒边界反查]`,
    },
  });
  return prompt ? { key, summary: `安静概念手术预案：${title}`, prompt } : undefined;
}

function practiceSignals(snap: FlowGraphSnapshot, topics: readonly WeakTopic[], dismissed: ReadonlySet<string>) {
  const weakTopics = [...topics];
  let adversarial: { dedupKey: string; payload: AdversarialRequestInput } | undefined;
  for (const { id, type, data } of snap.factsById.values()) {
    if (type !== workbookAttemptType) continue;
    const attempt = trySync(() => workbookAttempt(data));
    if (!attempt) continue;
    const wrongCount = attempt.feedback.filter(f => f.result === 'incorrect').length;
    const title = attempt.paper.title.trim();
    if (wrongCount >= 2 && title) {
      weakTopics.push({
        key: `attempt-${id}`, topic: title.slice(0, 120),
        rationale: `最近练习中该主题出现 ${wrongCount} 道错题，建议针对性补课`,
      });
    }
    if (adversarial) continue;
    const spot = extractSpotTheFlawInput(snap, { attemptId: id });
    if (!spot?.questionId) continue;
    const dedupKey = `adv-spot-${id}-${spot.questionId}`;
    if (dismissed.has(dedupKey)) continue;
    adversarial = {
      dedupKey,
      payload: {
        kind: 'spot_the_flaw', attemptId: id, questionId: spot.questionId,
        ...(spot.conceptId ? { conceptId: spot.conceptId } : {}),
      },
    };
  }
  return { weakTopics, adversarial: adversarial ?? masteryBridge(snap, topics, dismissed) };
}

function masteryBridge(snap: FlowGraphSnapshot, topics: readonly WeakTopic[], dismissed: ReadonlySet<string>) {
  const mastery = independentConceptMasteryFromSnap(snap, new Date().toISOString());
  for (const { conceptId, rationale } of topics) {
    if (!conceptId) continue;
    const bridge = extractMasteryBridgeInput(snap, conceptId, mastery);
    const dedupKey = `adv-bridge-${conceptId}`;
    if (!bridge?.masteredAnchors.length || dismissed.has(dedupKey)) continue;
    return {
      dedupKey,
      payload: { kind: 'mastery_bridge' as const, targetConceptId: conceptId, learnerStickingPoint: rationale.slice(0, 200) },
    };
  }
  return undefined;
}

export async function dispatchFacultySignals(input: {
  readonly db: Db; readonly jobs?: DurableJobManager; readonly cruiseKey: string; readonly dismissedKeys: readonly string[];
  readonly inquiryBacklog: readonly SignalInquiryEntry[]; readonly allowLlmDispatch: boolean; readonly budgetUsd: number;
  readonly zeroCostOnly: boolean; readonly signal: AbortSignal;
  readonly emit: (tx: DbTransaction, type: string, body: unknown, requestId: string) => Promise<unknown>;
}): Promise<FacultySignalDispatchResult> {
  const host = studioHost(input.db);
  const dismissed = new Set(input.dismissedKeys);
  const out = { classroomPrepDispatched: 0, adversarialDispatched: 0, conceptualSurgeryRecorded: 0, livingMineDispatched: 0 };
  if (input.signal.aborted) return out;
  reportActivityProgress();

  const scan = await host.snapshot(async tx => {
    const [crystals, classrooms, blackboardRows, stickyIds, flow] = await Promise.all([
      readMisconceptions(tx, fact => grantsPurpose(fact.purpose, researchPurpose)),
      listLiveFacts(tx, { types: ['activity.classroom'], jsonField: ['status', 'active'], limit: 24 }),
      listLiveFacts(tx, { types: [blackboardEntryType], jsonField: ['kind', 'finding'], limit: 60 }),
      scanStickyFactIds(tx),
      loadAuthorizedRecordFlowSnapshot(tx, { purpose: researchPurpose, workbookEvidence: true }),
    ]);
    const read = createAuthorizedFactReader(tx, researchPurpose, () => true);
    const activeTopics = new Set<string>();
    let preppedActiveCount = 0;
    for (const row of classrooms) {
      const topic = optionalRecord(row.value)?.topic;
      if (typeof topic === 'string') activeTopics.add(normTopic(topic));
      if (typeof recordAt(row.value, 'handout')?.preparedByJobId === 'string') preppedActiveCount += 1;
    }
    const existingSummaries = new Set(blackboardRows.map(r => optionalRecord(r.value)?.summary).filter(s => typeof s === 'string'));
    const titleOf = async (id: string) => {
      const snap = flow.snapshots.get(id) ?? await openFactWith(read, factId(id));
      const val = optionalRecord(snap?.value);
      const t = val?.title ?? val?.canonicalName;
      return typeof t === 'string' && t.trim() ? t.trim() : id;
    };

    const surgeries: (NonNullable<ReturnType<typeof surgeryPlan>> & { refs: readonly { id: string; rev: number }[] })[] = [];
    const topics: WeakTopic[] = [];
    const seenConcepts = new Set<string>();

    for (const { fact: { ref: { id, rev } }, value: parsed, sources } of crystals.items.slice(0, 24)) {
      if (seenConcepts.has(parsed.conceptId)) continue;
      seenConcepts.add(parsed.conceptId);
      const title = await titleOf(parsed.conceptId);
      const competition = parsed.competition;
      const active = isModelCompetitionOutput(competition) && shouldActivateConceptualSurgery(competition);
      const key = `${active ? 'comp' : 'crystal'}-${parsed.conceptId}`;
      topics.push({ key, topic: title, conceptId: parsed.conceptId, rationale: parsed.rule });
      if (!active) continue;
      const plan = surgeryPlan(parsed, title, competition);
      if (plan && !dismissed.has(plan.key) && !existingSummaries.has(plan.summary)) {
        surgeries.push({ ...plan, refs: [{ id, rev }, ...sources.map(s => ({ id: s.ref.id, rev: s.ref.rev }))] });
      }
    }

    for (const entry of input.inquiryBacklog) {
      if (entry.kind !== 'investigate_repeatedly_failing_concept') continue;
      const cid = entry.subjectIds?.[0];
      const topic = cid ? await titleOf(cid) : entry.rationale.slice(0, 60);
      topics.push({ key: `inq-${entry.dedupKey}`, topic, ...(cid ? { conceptId: cid } : {}), rationale: entry.rationale });
    }

    const { weakTopics, adversarial } = practiceSignals(flow.snap, topics, dismissed);
    const card = gatherCompressionCandidates(flow.snapshots, researchPurpose, stickyIds).find(compressionCandidateAllowed);
    const pattern = gatherReinterpretationEvidence(flow.snapshots, researchPurpose, stickyIds)?.pattern;
    const livingMine = card && !dismissed.has(`lm-${card.candidateKey}`)
      ? { key: card.candidateKey, goal: `压缩考前急救卡：${card.targetTitle}`, kind: 'emergency_card' as const, targetArtifactId: card.targetId }
      : pattern && !dismissed.has(`lm-${pattern.id}`)
        ? { key: pattern.id, goal: `跨科错因回溯再解读：${pattern.label}`, kind: 'reinterpretation' as const }
        : undefined;

    return { surgeries, weakTopics, activeTopics, preppedActiveCount, adversarial, livingMine };
  });

  for (const s of scan.surgeries.slice(0, 2)) {
    if (input.signal.aborted) break;
    out.conceptualSurgeryRecorded += await host.lockedTx(tx => input.emit(
      tx, recordBlackboardCommand,
      {
        action: 'append', id: factId(stableId('conceptual-surgery', String(studioLearner), s.key)),
        entry: {
          kind: 'finding', summary: s.summary, detail: s.prompt, refs: s.refs,
          ownerRunId: input.cruiseKey, entryVersion: 1,
        },
      },
      stableId('surgery-finding', s.key),
    )).then(() => 1, () => 0);
  }

  const { jobs } = input;
  if (!jobs || !input.allowLlmDispatch || input.signal.aborted) return out;
  const childBudget = input.zeroCostOnly ? 0 : Math.min(0.25, input.budgetUsd / 2);
  const startUniqueJob = async (kind: string, reqId: string, payload: Record<string, unknown>) => {
    const existing = await jobs.list({ kind }).catch(() => []);
    if (existing.some(j => j.requestId === reqId)) return 0;
    return jobs.start(kind, { requestId: reqId, ...payload }).then(() => 1, () => 0);
  };

  if (scan.preppedActiveCount < 3) {
    const existingPreps = await jobs.list({ kind: 'classroom_prep' }).catch(() => []);
    const requestIds = new Set<string>();
    for (const job of existingPreps) {
      requestIds.add(job.requestId);
      if (job.status === 'running') scan.activeTopics.add(typeof job.input?.topic === 'string' ? normTopic(job.input.topic) : '');
    }
    const chosen = scan.weakTopics.find(c => !dismissed.has(`classroom-prep:${c.key}`) &&
      !scan.activeTopics.has(normTopic(c.topic)) && !requestIds.has(stableId('faculty-cls-prep', c.key)));
    if (chosen) {
      out.classroomPrepDispatched = await jobs.start('classroom_prep', {
        requestId: stableId('faculty-cls-prep', chosen.key), topic: chosen.topic, minutes: 20,
        ...(chosen.conceptId ? { conceptId: chosen.conceptId } : {}),
        rationale: chosen.rationale, backgroundCruise: true, budgetUsd: childBudget,
      }).then(() => 1, () => 0);
    }
  }

  if (scan.adversarial) {
    const { dedupKey, payload } = scan.adversarial;
    out.adversarialDispatched = await startUniqueJob('adversarial_activity', stableId('faculty-adv', dedupKey), {
      ...payload, backgroundCruise: true, budgetUsd: childBudget,
    });
  }

  if (scan.livingMine) {
    const { key, goal, kind } = scan.livingMine;
    out.livingMineDispatched = await startUniqueJob(FACULTY_CHILD_JOB_KIND, stableId('faculty-lm', `lm-${key}`), {
      goal, scopeKey: `living_mine:${key}`, budgetUsd: childBudget, cruiseKey: input.cruiseKey,
      targetKind: 'living_mine', livingMineKind: kind, needsBlindReview: kind === 'emergency_card',
      ...(kind === 'emergency_card' ? { targetArtifactId: scan.livingMine.targetArtifactId } : {}),
      ...(input.zeroCostOnly ? { zeroCostOnly: true } : {}),
    });
  }
  return out;
}

function collectRuleConcepts(val: Record<string, unknown>) {
  const direct = Array.isArray(val.conceptIds) ? val.conceptIds : [];
  const ids = new Set(direct.filter(isNonEmptyString).map(id => id.trim()));
  const object = optionalRecord(val.scope)?.object;
  if (typeof object === 'string') ids.add(object);
  for (const link of asRecords(val.links)) {
    if (link.kind === 'concept' && typeof link.id === 'string') ids.add(link.id);
  }
  return [...ids];
}

function pitfallRules({ id, type, data }: LiveFactRow): PreSubmitPitfallRuleCandidate[] {
  if (!isRecord(data)) return [];
  const errorStage = data.errorStage ?? data.error_stage;
  if (!isAssessmentErrorStage(errorStage)) return [];
  const conceptIds = collectRuleConcepts(data);
  if (!conceptIds.length) return [];
  const rule = { id, errorStage, conceptIds };
  if (type === claimType) {
    return data.sticky === true && data.authority === 'directive' && data.valid_until === null ? [{ kind: 'sticky', ...rule }] : [];
  }
  if (!Array.isArray(data.evidence_refs) || !data.evidence_refs.length) return [];
  if (data.version === 2 && data.kind === 'observation' && optionalRecord(data.belief)?.forgotten === false) {
    return [{ kind: 'metacognitive_habit', stage: 'supported', ...rule }];
  }
  return [];
}

export function createStudioPreSubmitAuthority(db: Db): WorkbookPreSubmitAuthority {
  const host = studioHost(db);
  const witness = (learner: typeof studioLearner, row: LiveFactRow) => busWitnessOf({
    ref: { learner, id: row.id, rev: row.currentRev as Revision }, type: row.type, accessEpoch: row.accessEpoch,
  });
  return {
    async loadRules(tx, scope) {
      const recent = (type: string) => listLiveFactRows(tx, {
        types: [type], purposes: [scope.purpose], order: 'changed_desc', limit: 40,
      });
      const [claims, assertions] = await Promise.all([recent(claimType), recent(memoryAssertionType)]);
      const { items } = await readMisconceptions(tx, () => true);
      const rules = [...claims, ...assertions].flatMap(pitfallRules);
      for (const { fact, value, sources } of items) {
        if (!isAssessmentErrorStage(value.errorStage) || !value.sourceRefs.length) continue;
        rules.push({
          id: fact.ref.id, kind: 'misconception', stage: value.status === 'relapsed' ? 'relapsed' : 'supported',
          errorStage: value.errorStage, conceptIds: value.conceptIds, extraBasis: sources.map(s => busWitnessOf(s)),
        });
      }
      return rules;
    },
    async loadHistory(tx, scope, paperId) {
      const rows = await listLiveFactRows(tx, {
        types: [workbookAttemptType], purposes: [scope.purpose], order: 'created_desc', limit: 60,
      });
      const items: RecurringErrorItemRef[] = [];
      for (const row of rows) {
        const attempt = trySync(() => workbookAttempt(row.data));
        if (!attempt || attempt.paperId === paperId) continue;
        const submission = witness(tx.learner, row);
        const stages = feedbackStages(row.data);
        for (const fb of attempt.feedback) {
          if (fb.result === 'incorrect' && stages.has(fb.questionId)) items.push({ submission, itemId: fb.questionId });
        }
      }
      return items;
    },
    openItem: (scope, item, cutoff): Promise<RecurringErrorEvidence | undefined> =>
      host.snapshot(async tx => {
        const maySend = () => true;
        const read = createAuthorizedFactReader(tx, scope.purpose, maySend);
        const subSnap = await openFactWith(read, item.submission.id);
        const attempt = subSnap?.type === workbookAttemptType ? trySync(() => workbookAttempt(subSnap.value)) : undefined;
        if (!subSnap || !attempt || subSnap.ref.rev !== item.submission.rev) return undefined;
        const fb = attempt.feedback.find(f => f.questionId === item.itemId && f.result === 'incorrect');
        const errorStage = feedbackStages(subSnap.value).get(item.itemId);
        if (!fb || !errorStage) return undefined;
        const paperSnap = await openFactWith(read, factId(attempt.paperId));
        if (!paperSnap || paperSnap.type !== workbookPaperType) return undefined;
        const question = attempt.paper.questions.find(q => q.id === item.itemId);
        if (!question?.sourceQuestionRef) return undefined;
        const qSnap = await readAvailable(() =>
          read.fact(factId(question.sourceQuestionRef!.id), { mode: 'pinned', rev: question.sourceQuestionRef!.rev }),
        );
        const birth = qSnap ? await readActivitySubmissionBirth(tx, subSnap.ref, workbookAttemptType) : undefined;
        if (!qSnap || !birth) return undefined;
        const evidence = studioWorkbookEvidence(scope.purpose, maySend);
        const ind = await evidence.readPreSubmitIndependence(
          tx, { id: factId(attempt.paperId), rev: attempt.paperRev ?? paperSnap.ref.rev }, item.itemId,
          { learner: scope.learner, id: subSnap.ref.id, rev: subSnap.ref.rev }, cutoff.observedThrough,
        );
        if (!ind.independent) return undefined;
        const links = await evidence.readItemConceptLinks(tx, question.sourceQuestionRef, cutoff.observedThrough, edgeId =>
          openKnowledgeEdge(tx, edgeId, { recipient: 'workspace', purpose: scope.purpose, maySend }),
        );
        const conceptSnap = links[0] ? await openFactWith(read, factId(links[0].conceptId)) : undefined;
        if (!conceptSnap || !['content.asset', 'activity.workspaceEntry'].includes(conceptSnap.type)) return undefined;
        const activity = busWitnessOf(paperSnap);
        const source = { ref: busWitnessOf(qSnap, 'pinned'), itemId: 'question' };
        const grade = busWitnessOf(subSnap);
        const claims = await listLiveFactRows(tx, { types: [claimType], purpose: scope.purpose, order: 'id', limit: 24 });
        const sticky = claims.filter(row => isRecord(row.data) && row.data.sticky === true);
        return {
          submission: item.submission, itemId: item.itemId, activity, source, grade,
          admittedAt: birth.tick, basis: [activity, source.ref, ...sticky.map(row => witness(tx.learner, row))],
          event: {
            ref: subSnap.ref.id, rev: subSnap.ref.rev, occurred_at: attempt.submittedAt,
            concept_ids: [...new Set(links.map(l => factId(l.conceptId)))], item_novelty: 'same',
            help_level: 'independent', outcome: 'incorrect', claim_ids: sticky.map(row => row.id), error_stage: errorStage,
          },
          evaluation: { ref: grade, concept: busWitnessOf(conceptSnap), basis: [] },
        };
      }),
  };
}

async function gatherCompetitionPlan(tx: ReadTransaction) {
  const [attempts, crystals, edges, helps] = await Promise.all([
    parseLiveFacts(tx, { types: [workbookAttemptType], purpose: storagePurpose, order: 'created_desc', limit: 80 }, workbookAttempt),
    readMisconceptions(tx, () => true, undefined, { includeResolved: true }),
    listLiveFacts(tx, { types: ['content.knowledgeEdge'], jsonField: ['kind', 'targets_concept'], limit: 200 }),
    listLiveFacts(tx, { types: [helpExposureType], limit: 200 }),
  ]);
  const exposedKeys = new Set(helps.flatMap(({ value }) => {
    const mount = recordAt(value, 'mount');
    const activityId = mount?.activityId;
    const itemId = recordAt(mount, 'item')?.itemId;
    return typeof activityId === 'string' && activityId && typeof itemId === 'string' && itemId ? [`${activityId}:${itemId}`] : [];
  }));
  const conceptsByQuestion = new Map<string, string[]>();
  const endpoint = (edge: unknown, side: 'from' | 'to') => String(recordAt(edge, side, 'sourceUse')?.id ?? '');
  for (const { value } of edges) {
    const questionId = endpoint(value, 'from');
    const conceptId = endpoint(value, 'to');
    if (questionId && conceptId) pushToMap(conceptsByQuestion, questionId, conceptId);
  }
  const sources = crystals.items.flatMap(({ value: parsed }) => parsed.sourceRefs.map(ref => ({
    ...ref, conceptId: parsed.conceptId, signature: parsed.patternKey, label: parsed.rule,
  })));
  const byAttempt = Map.groupBy(sources, ref => ref.id);
  const challengesByConcept = new Map<string, Map<string, string>>();
  const pass = competitionPassReader(tx);
  const variantNeighbors = await unspoiledVariantNeighbors(tx, { purpose: storagePurpose });
  for (const { id, rev, parsed } of attempts) {
    for (const ref of byAttempt.get(id) ?? []) {
      if (ref.rev !== rev || !parsed.feedback.some(f => f.questionId === ref.itemId && f.result === 'incorrect')) continue;
      const item = parsed.paper.questions.find(q => q.id === ref.itemId);
      const key = item && competitionQuestionKey(item);
      if (key) {
        let map = challengesByConcept.get(ref.conceptId);
        if (!map) {
          map = new Map<string, string>();
          challengesByConcept.set(ref.conceptId, map);
        }
        if ((map.get(key) ?? parsed.submittedAt) >= parsed.submittedAt) map.set(key, parsed.submittedAt);
      }
    }
  }
  const challenges = new Map(
    [...challengesByConcept].map(([cid, seeds]) => [cid, expandChallengeTimes(seeds, variantNeighbors)]),
  );
  const byConcept = new Map<string, ModelCompetitionAttemptRef[]>();
  for (const { id, rev, parsed } of attempts) {
    const signatures = Map.groupBy((byAttempt.get(id) ?? []).filter(ref => ref.rev === rev), (ref): string => ref.conceptId);
    const linked = new Map(parsed.paper.questions.map(q => [
      q.id, new Set([...(q.conceptIds ?? []), ...(conceptsByQuestion.get(q.sourceQuestionRef?.id ?? '') ?? [])]),
    ]));
    const conceptIds = new Set([...signatures.keys(), ...[...linked.values()].flatMap(ids => [...ids])]);
    if (!conceptIds.size) continue;
    const independentByItem: Record<string, boolean> = {};
    for (const { questionId } of parsed.feedback) independentByItem[questionId] = !exposedKeys.has(`${parsed.paperId}:${questionId}`);
    for (const cid of conceptIds) {
      const items = signatures.get(cid);
      const signatureByItem = items && Object.fromEntries(
        items.map(({ itemId, signature, label }) => [itemId, { signature, label }]),
      );
      const questions = parsed.paper.questions.filter(q => linked.get(q.id)?.has(cid) || signatureByItem?.[q.id]);
      const zoneByItem: Record<string, 'bifurcation'> = {};
      for (const item of questions) {
        const key = competitionQuestionKey(item);
        const challengedAt = key && challenges.get(cid)?.get(key);
        if (!challengedAt || challengedAt >= parsed.submittedAt) continue;
        if (await pass({ learner: tx.learner, id, rev: rev as Revision }, parsed, item.id)) {
          independentByItem[item.id] = true;
          zoneByItem[item.id] = 'bifurcation';
        }
      }
      const loadTierByItem = Object.fromEntries(questions.map(q => [
        q.id, workbookCompetitionLoad(parsed.paper, q.id, linked.get(q.id)?.size ?? 0, Boolean(parsed.pacing)),
      ]));
      pushToMap(byConcept, cid, {
        id, rev: rev as Revision, independentByItem, loadTierByItem, zoneByItem, itemIds: questions.map(item => item.id),
        ...(signatureByItem ? { signatureByItem } : {}),
      });
    }
  }
  return byConcept;
}

export function createModelCompetitionScheduler(db: Db, options: { readonly debounceMs?: number } = {}) {
  const host = studioHost(db);
  const debounceMs = Math.max(20, options.debounceMs ?? 800);
  const propagation = createPropagationHooks([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let [inFlight, rerun, stopped] = [false, false, false];

  async function runNow(): Promise<readonly string[]> {
    if (stopped) return [];
    if (inFlight) {
      rerun = true;
      return [];
    }
    inFlight = true;
    const derivedConcepts: string[] = [];
    try {
      const plan = await host.snapshot(gatherCompetitionPlan);
      if (stopped || !plan.size) return derivedConcepts;
      const competition = loadedDeriver<ModelCompetitionGatherKey, ModelCompetitionGatherData, ModelCompetitionValue>(
        await studioModule('learner'), modelCompetitionDeriver, modelCompetitionType,
      );
      for (const [conceptId, attemptRefs] of plan) {
        if (stopped) break;
        const { manifest, plan: gathered } = await gatherSnapshot(db, { learner: studioLearner, purpose: storagePurpose }, ctx =>
          competition.gather(ctx, { conceptId, attemptRefs }),
        );
        if (gathered.kind !== 'input') continue;
        const outcome = await competition.derive(gathered.data as ModelCompetitionGatherData);
        if (outcome.kind !== 'value') continue;
        const accepted = modelCompetitionSlot.accept?.({ learner: studioLearner }, outcome, null);
        if (accepted && !accepted.ok) continue;
        const published = await host.lockedTx(async tx => {
          const valid = await revalidateManifest(tx, manifest);
          if (valid.kind !== 'valid' || valid.freshness !== 'current') return false;
          const prev = await readEffectiveDerivation(tx, { slotType: modelCompetitionType, slotKey: conceptId, requireCurrent: true });
          await tx.withLearnerWrite(tick => storeSettledValue(tx, tick, {
            kind: 'publish', previous: prev ? derivationId(prev.id) : null, slotType: modelCompetitionType, key: conceptId,
            id: derivationId(stableId('model-competition', conceptId, tick)), deriver: modelCompetitionDeriver,
            scope: { conceptId }, value: outcome.value, manifest,
          }, propagation));
          return true;
        });
        if (published) derivedConcepts.push(conceptId);
      }
      return derivedConcepts;
    } finally {
      inFlight = false;
      if (rerun && !stopped) {
        rerun = false;
        void runNow().catch(() => undefined);
      }
    }
  }

  return {
    notifyFactsChanged(changes: ResearchChanges) {
      if (stopped || !triggersModelCompetition(changes)) return false;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void runNow().catch(() => undefined);
      }, debounceMs);
      timer.unref?.();
      return true;
    },
    runNow,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

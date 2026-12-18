import { agentSources, schedule_agent_job } from './schedule-agent-job.ts';
import { acceptHook, hooks } from './event-hooks.ts';
import { composeConceptualSurgeryPrompt, shouldActivateConceptualSurgery } from '@mangekyo/teaching/teaching-skills';
import { FACULTY_CHILD_JOB_KIND, reportActivityProgress } from '@mangekyo/temporal';
import {
  canonicalJsonString, createAuthorizedFactReader, createPropagationHooks, derivationId, factId, gatherSnapshot,
  invalidateDerivationTree, listLiveFactRows, parseManifest, readAvailable, readFactRevHistory, readSlotDerivations,
  readSlotStatus, revalidateManifest, snapshotFactReaders, storeSettledValue,
  type Db, type DbTransaction, type DurableJobManager, type LiveFactRow, type ModelCompetitionOutputV1, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { isAssessmentErrorStage, type AssessmentErrorStage } from '@mangekyo/module-activity/views/assessment-values';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { busWitnessOf } from '@mangekyo/module-activity/views/pre-submit-revision';
import { asRecords, isNonEmptyString, optionalRecord, pushToMap, recordAt } from '@mangekyo/module-activity/views/validation';
import { workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workbookAttempt, workbookAttemptType, workbookFormalAssessmentType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { triggersModelCompetition } from '@mangekyo/module-companion/views/maintenance-history';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { mistakeCrystal, mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { contribution, misconceptionType, type OpenedMisconception } from '@mangekyo/module-learner/views/misconception';
import { misconceptionWitnesses, readMisconceptions } from '../knowledge/misconceptions.ts';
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
  livingMineTasks, scanStickyFactIds,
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
  readonly classroomPrepDispatched: number;
  readonly conceptualSurgeryRecorded: number; readonly livingMineDispatched: number;
};
export type SignalInquiryEntry = {
  readonly dedupKey: string; readonly kind: string; readonly rationale: string; readonly subjectIds?: readonly string[];
};

type WeakTopic = {
  readonly wrongCount?: number; readonly key: string; readonly topic: string; readonly conceptId?: string; readonly rationale: string;
};

function surgeryPlan(parsed: OpenedMisconception['value'], title: string, competition: ModelCompetitionOutputV1) {
  const { activeModel } = projectModelCompetitionView(competition);
  const key = `surgery:${parsed.conceptId}:${activeModel?.model_id ?? parsed.patternKey}:${competition.relapse_state}`;
  const prompt = composeConceptualSurgeryPrompt({
    conceptTitle: title, competition,
    anchor: parsed.rule,
  });
  return prompt ? { key, summary: `安静概念手术预案：${title}`, prompt } : undefined;
}

function practiceSignals(snap: FlowGraphSnapshot, topics: readonly WeakTopic[]) {
  const weakTopics = [...topics];
  for (const { id, type, data } of snap.factsById.values()) {
    if (type !== workbookAttemptType) continue;
    const attempt = trySync(() => workbookAttempt(data));
    if (!attempt) continue;
    const wrongCount = attempt.feedback.filter(f => f.result === 'incorrect').length;
    const title = attempt.paper.title.trim();
    if (title && wrongCount >= hooks.prep.when.minCount) {
      weakTopics.push({
        wrongCount, key: `attempt-${id}`, topic: title.slice(0, 120),
        rationale: `最近练习中该主题出现 ${wrongCount} 道错题，建议针对性补课`,
      });
    }
  }
  return weakTopics;
}

export async function dispatchFacultySignals(input: {
  readonly db: Db; readonly jobs?: DurableJobManager; readonly cruiseKey: string; readonly dismissedKeys: readonly string[];
  readonly inquiryBacklog: readonly SignalInquiryEntry[]; readonly allowLlmDispatch: boolean; readonly budgetUsd: number;
  readonly zeroCostOnly: boolean; readonly signal: AbortSignal;
  readonly emit: (tx: DbTransaction, type: string, body: unknown, requestId: string) => Promise<unknown>;
}): Promise<FacultySignalDispatchResult> {
  const host = studioHost(input.db);
  const dismissed = new Set(input.dismissedKeys);
  const out = { classroomPrepDispatched: 0, conceptualSurgeryRecorded: 0, livingMineDispatched: 0 };
  if (input.signal.aborted) return out;
  reportActivityProgress();

  const scan = await host.snapshot(async tx => {
    const [crystals, classrooms, blackboardRows, stickyIds, flow] = await Promise.all([
      readMisconceptions(tx, () => true, undefined, { purpose: researchPurpose }),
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

    for (const item of crystals.items.slice(0, 24)) {
      const parsed = item.value;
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
        surgeries.push({ ...plan, refs: misconceptionWitnesses(item, researchPurpose).map(s => ({ id: s.ref.id, rev: s.ref.rev })) });
      }
    }

    for (const entry of input.inquiryBacklog) {
      if (entry.kind !== 'investigate_repeatedly_failing_concept') continue;
      const cid = entry.subjectIds?.[0];
      const topic = cid ? await titleOf(cid) : entry.rationale.slice(0, 60);
      topics.push({ key: `inq-${entry.dedupKey}`, topic, ...(cid ? { conceptId: cid } : {}), rationale: entry.rationale });
    }

    const weakTopics = practiceSignals(flow.snap, topics);
    const mine = livingMineTasks(flow.snapshots, researchPurpose, stickyIds);
    const card = mine.card?.candidate;
    const pattern = mine.overlay?.evidence.pattern;
    const livingMine = card && !dismissed.has(`lm-${card.candidateKey}`)
      ? { key: card.candidateKey, goal: `压缩考前急救卡：${card.targetTitle}`, kind: 'emergency_card' as const, targetArtifactId: card.targetId }
      : pattern && !dismissed.has(`lm-${pattern.id}`)
        ? { key: pattern.id, goal: `跨科错因回溯再解读：${pattern.label}`, kind: 'reinterpretation' as const }
        : undefined;

    const sources = agentSources(flow.snapshots.values());
    return { surgeries, weakTopics, activeTopics, preppedActiveCount, livingMine, sources };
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
  if (scan.preppedActiveCount < 3) {
    const existingPreps = await jobs.list({ kind: 'classroom_prep' }).catch(() => []);
    const requestIds = new Set<string>();
    for (const job of existingPreps) {
      requestIds.add(job.requestId);
      if (job.status === 'running') scan.activeTopics.add(typeof job.input?.topic === 'string' ? normTopic(job.input.topic) : '');
    }
    const chosen = scan.weakTopics.find(c => !dismissed.has(`classroom-prep:${c.key}`) &&
      !scan.activeTopics.has(normTopic(c.topic)) && !requestIds.has(stableId('faculty-cls-prep', c.key)));
    const action = chosen?.wrongCount === undefined ? undefined : await host.lockedTx(tx =>
      tx.withLearnerWrite(tick => acceptHook(tx, tick, hooks.prep, 'attempt.submitted', chosen.wrongCount!, Date.now())));
    if (chosen && (chosen.wrongCount === undefined || (action?.kind === 'schedule_agent_job' && action.skillId === 'classroom-prep'))) {
      out.classroomPrepDispatched = await schedule_agent_job.enqueue(jobs, 'classroom_prep', {
        requestId: stableId('faculty-cls-prep', chosen.key), topic: chosen.topic, minutes: 20,
        ...(chosen.conceptId ? { conceptId: chosen.conceptId } : {}),
        sources: scan.sources, rationale: chosen.rationale, backgroundCruise: true, budgetUsd: childBudget,
      }).then(() => 1, () => 0);
    }
  }

  if (scan.livingMine) {
    const { key, goal, kind } = scan.livingMine;
    out.livingMineDispatched = await schedule_agent_job.enqueueOnce(jobs, FACULTY_CHILD_JOB_KIND, {
      sources: scan.sources, requestId: stableId('faculty-lm', `lm-${key}`),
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

export function createStudioPreSubmitAuthority(): WorkbookPreSubmitAuthority {
  const witness = (learner: typeof studioLearner, row: LiveFactRow) => busWitnessOf({
    ref: { learner, id: row.id, rev: row.currentRev as Revision }, type: row.type, accessEpoch: row.accessEpoch,
  });
  return {
    async loadRules(tx, scope, _paper, maySend) {
      const recent = (type: string) => listLiveFactRows(tx, {
        types: [type], purposes: [scope.purpose], order: 'changed_desc', limit: 40,
      });
      const [claims, assertions] = await Promise.all([recent(claimType), recent(memoryAssertionType)]);
      const use = scope.purpose;
      const rules = [...claims, ...assertions].flatMap(pitfallRules);
      if (use !== 'teaching' && use !== researchPurpose) return rules;
      const { items } = await readMisconceptions(tx, maySend, undefined, { purpose: use });
      for (const item of items) {
        const { value } = item;
        if (!isAssessmentErrorStage(value.errorStage) || !value.sourceRefs.length) continue;
        const sources = misconceptionWitnesses(item, use);
        rules.push({
          id: factId(value.id), kind: 'misconception', stage: value.status === 'relapsed' ? 'relapsed' : 'supported',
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
    async prepareHistory(tx, scope, history, maySend) {
      const read = snapshotFactReaders(tx)(scope.purpose, maySend);
      const ids = [...new Set(history.map(item => item.submission.id))];
      await read.preloadFollowing(ids);
      const attempts = await Promise.all(ids.map(async id => {
        const fact = await openFactWith(read, id);
        return fact?.type === workbookAttemptType ? trySync(() => workbookAttempt(fact.value)) : undefined;
      }));
      await read.preloadFollowing(attempts.flatMap(a => a ? [factId(a.paperId)] : []));
      await read.preloadPinned(attempts.flatMap(a => a?.paper.questions.flatMap(q =>
        q.sourceQuestionRef ? [{ id: factId(q.sourceQuestionRef.id), rev: q.sourceQuestionRef.rev }] : []) ?? []));
      const claims = await listLiveFactRows(tx, { types: [claimType], purpose: scope.purpose, order: 'id', limit: 24 });
      const sticky = claims.filter(row => isRecord(row.data) && row.data.sticky === true);
      return async (requested, item, cutoff): Promise<RecurringErrorEvidence | undefined> => {
        if (requested.learner !== tx.learner || requested.purpose !== scope.purpose || requested.recipient !== scope.recipient) return;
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
        if (!qSnap || !birth?.unchanged || BigInt(birth.tick) > BigInt(cutoff.observedThrough)) return undefined;
        const evidence = studioWorkbookEvidence(scope.purpose, maySend);
        const ind = await evidence.readPreSubmitIndependence(
          tx, { id: factId(attempt.paperId), rev: attempt.paperRev ?? paperSnap.ref.rev }, item.itemId,
          { learner: scope.learner, id: subSnap.ref.id, rev: subSnap.ref.rev }, birth.tick,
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
      };
    },
  };
}

async function readCompetitionConceptEdges(tx: ReadTransaction) {
  const edges = await listLiveFacts(tx, { types: [knowledgeEdgeType], jsonField: ['kind', 'targets_concept'], limit: 200 });
  const conceptsByQuestion = new Map<string, string[]>();
  const endpoint = (edge: unknown, side: 'from' | 'to') => String(recordAt(edge, side, 'sourceUse')?.id ?? '');
  for (const { value } of edges) {
    const questionId = endpoint(value, 'from');
    const conceptId = endpoint(value, 'to');
    if (questionId && conceptId) pushToMap(conceptsByQuestion, questionId, conceptId);
  }
  return conceptsByQuestion;
}

async function gatherCompetitionPlan(
  tx: ReadTransaction,
  conceptsByQuestion: ReadonlyMap<string, readonly string[]>,
  onlyConcepts?: ReadonlySet<string>,
) {
  const [attempts, crystals, helps] = await Promise.all([
    parseLiveFacts(tx, { types: [workbookAttemptType], purpose: storagePurpose, order: 'created_desc', limit: 80 }, workbookAttempt),
    readMisconceptions(tx, () => true, undefined, { includeResolved: true }),
    listLiveFacts(tx, { types: [helpExposureType], limit: 200 }),
  ]);
  const exposedKeys = new Set(helps.flatMap(({ value }) => {
    const mount = recordAt(value, 'mount');
    const activityId = mount?.activityId;
    const itemId = recordAt(mount, 'item')?.itemId;
    return typeof activityId === 'string' && activityId && typeof itemId === 'string' && itemId ? [`${activityId}:${itemId}`] : [];
  }));
  const sources = crystals.items.flatMap(({ value: parsed }) => !onlyConcepts || onlyConcepts.has(parsed.conceptId)
    ? parsed.sourceRefs.map(ref => ({ ...ref, conceptId: parsed.conceptId, signature: parsed.patternKey, label: parsed.rule }))
    : []);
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
      if (onlyConcepts && !onlyConcepts.has(cid)) continue;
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

export type ModelCompetitionChange = {
  readonly factType: string;
  readonly kind: string;
  readonly ref?: { readonly id: string; readonly rev?: number };
  readonly conceptIds?: readonly string[];
  readonly full?: boolean;
  readonly force?: boolean;
};
type ModelCompetitionScope = {
  readonly full: boolean;
  readonly conceptIds: ReadonlySet<string>;
  readonly forcedConceptIds: ReadonlySet<string>;
};
type ModelCompetitionRunOptions = {
  readonly full?: boolean;
  readonly conceptIds?: readonly string[];
  readonly force?: boolean;
};
type CompetitionSlotRow = Awaited<ReturnType<typeof readSlotDerivations>>[number];

const modelCompetitionScopedTypes = new Set<string>([
  workbookAttemptType, workbookCorrectionType, misconceptionType, mistakeCrystalType, memoryHoldType,
]);
const modelCompetitionFullTypes = new Set<string>([
  knowledgeEdgeType, assetType, workspaceEntryType, 'content.knowledgeEntity', workbookFormalAssessmentType, 'learner.evaluation',
]);
const isModelCompetitionChange = (change: ModelCompetitionChange) =>
  change.full === true || change.force === true || Boolean(change.conceptIds?.length) ||
  modelCompetitionScopedTypes.has(change.factType) || modelCompetitionFullTypes.has(change.factType) ||
  triggersModelCompetition([{ factType: change.factType, kind: change.kind }]);

async function resolveModelCompetitionScope(
  tx: ReadTransaction,
  changes: readonly ModelCompetitionChange[],
  edgesByQuestion: ReadonlyMap<string, readonly string[]>,
): Promise<ModelCompetitionScope> {
  const conceptIds = new Set<string>(), forcedConceptIds = new Set<string>();
  const full = (): ModelCompetitionScope => ({ full: true, conceptIds, forcedConceptIds });
  let slotConcepts: Promise<ReadonlyMap<string, readonly string[]>> | undefined;
  const conceptsReferencingFact = () => slotConcepts ??= (async () => {
    const rows = await readSlotDerivations(tx, {
      slotTypes: [modelCompetitionType], derivers: [modelCompetitionDeriver],
      lifecycles: ['effective', 'stale'], isShadow: false,
    });
    const references = new Map<string, string[]>();
    for (const row of rows) {
      const manifest = trySync(() => parseManifest(row.manifest));
      if (!manifest) continue;
      for (const input of manifest.inputs) {
        if (input.kind === 'fact') pushToMap(references, input.id, row.slotKey);
      }
    }
    return references;
  })();
  const latest = new Map<string, Promise<{ readonly factType: string; readonly data: unknown } | undefined>>();
  const readLatest = (id: string) => {
    let pending = latest.get(id);
    if (!pending) {
      pending = readFactRevHistory(tx, { factIds: [id], kind: 'value', order: 'rev_desc', limit: 1 })
        .then(rows => rows[0] ? { factType: rows[0].factType, data: rows[0].data } : undefined);
      latest.set(id, pending);
    }
    return pending;
  };
  const add = (conceptId: string, force: boolean) => {
    if (!conceptId) return;
    conceptIds.add(conceptId);
    if (force) forcedConceptIds.add(conceptId);
  };
  const resolveAttempt = (data: unknown, force: boolean) => {
    const attempt = trySync(() => workbookAttempt(data));
    if (!attempt) return false;
    for (const question of attempt.paper.questions) {
      for (const id of question.conceptIds ?? []) add(String(id), force);
      const sourceId = question.sourceQuestionRef?.id;
      if (sourceId) for (const id of edgesByQuestion.get(sourceId) ?? []) add(id, force);
    }
    return true;
  };
  const resolveFact = async (id: string, force: boolean, depth: number): Promise<boolean> => {
    if (depth > 3) return false;
    const row = await readLatest(id);
    if (!row) return false;
    if (row.factType === workbookAttemptType) return resolveAttempt(row.data, force);
    if (row.factType === misconceptionType) {
      const parsed = trySync(() => contribution(row.data));
      if (!parsed) return false;
      add(String(parsed.conceptId), force);
      return true;
    }
    if (row.factType === mistakeCrystalType) {
      const parsed = trySync(() => mistakeCrystal(row.data));
      if (!parsed) return false;
      add(String(parsed.conceptId), force);
      return true;
    }
    if (row.factType === workbookCorrectionType) {
      const attemptId = recordAt(row.data, 'attempt')?.id;
      if (typeof attemptId !== 'string') return false;
      return resolveFact(attemptId, force, depth + 1);
    }
    if (row.factType === memoryHoldType) {
      const target = optionalRecord(row.data)?.target;
      if (typeof target !== 'string') return false;
      const targetFact = await readLatest(target);
      if (!targetFact) return false;
      if ([workbookAttemptType, workbookCorrectionType, misconceptionType, mistakeCrystalType, memoryHoldType]
        .includes(targetFact.factType)) return resolveFact(target, true, depth + 1);
      if ([assetType, workspaceEntryType, 'content.knowledgeEntity'].includes(targetFact.factType)) {
        add(target, true);
        return true;
      }
      if (targetFact.factType === claimType || targetFact.factType === memoryAssertionType) {
        const affected = collectRuleConcepts(optionalRecord(targetFact.data) ?? {});
        if (!affected.length) return false;
        for (const conceptId of affected) add(conceptId, true);
        return true;
      }
      return false;
    }
    return false;
  };

  for (const change of changes) {
    if (change.full === true || modelCompetitionFullTypes.has(change.factType)) return full();
    const force = change.factType === memoryHoldType || change.force === true;
    if (change.conceptIds?.length) {
      for (const conceptId of change.conceptIds) add(String(conceptId), force);
      continue;
    }
    const id = change.ref?.id;
    if (typeof id !== 'string') return full();
    if (await resolveFact(id, force, 0)) continue;
    const referenced = (await conceptsReferencingFact()).get(id) ?? [];
    if (!referenced.length) return full();
    for (const conceptId of referenced) add(conceptId, force);
  }
  return { full: false, conceptIds, forcedConceptIds };
}

async function readCurrentCompetitionSlot(tx: ReadTransaction, conceptId: string) {
  const [row] = await readSlotDerivations(tx, {
    slotTypes: [modelCompetitionType], slotKeys: [conceptId],
    lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
  });
  if (!row || row.slotCurrentId !== row.id || row.selectionEndedTick !== null || row.freshness !== 'current' ||
      row.effectiveTick === null || BigInt(row.effectiveTick) < BigInt(row.gatherTick)) return;
  const status = await readSlotStatus(tx, modelCompetitionType, conceptId);
  if (!status || status.lastId !== row.id || status.lastError !== null) return;
  return row;
}

async function currentManifestValid(tx: ReadTransaction, manifest: ReturnType<typeof parseManifest>) {
  const valid = await revalidateManifest(tx, manifest);
  return valid.kind === 'valid' && valid.freshness === 'current';
}

async function previousManifestValid(tx: ReadTransaction, prev: CompetitionSlotRow) {
  const manifest = trySync(() => parseManifest(prev.manifest));
  return manifest ? currentManifestValid(tx, manifest) : false;
}

function sameCompetitionBasis(prev: CompetitionSlotRow, next: ReturnType<typeof parseManifest>, conceptId: string) {
  const previous = trySync(() => parseManifest(prev.manifest));
  if (!previous || prev.deriver !== modelCompetitionDeriver || optionalRecord(prev.scopeKeys)?.conceptId !== conceptId) return false;
  const normalize = (manifest: ReturnType<typeof parseManifest>) => canonicalJsonString({
    version: manifest.version, learner: manifest.learner, purpose: manifest.purpose,
    inputs: manifest.inputs.map(input => canonicalJsonString(input)).sort(),
  });
  return normalize(previous) === normalize(next);
}

function storedCompetitionValue(value: unknown) {
  const row = optionalRecord(value);
  return row?.kind === 'value' && isModelCompetitionOutput(row.value) ? row.value : value;
}

const sameCompetitionValue = (previous: unknown, next: unknown) =>
  canonicalJsonString(storedCompetitionValue(previous)) === canonicalJsonString(next);

export function createModelCompetitionScheduler(db: Db, options: { readonly debounceMs?: number } = {}) {
  const host = studioHost(db);
  const debounceMs = Math.max(20, options.debounceMs ?? 800);
  const propagation = createPropagationHooks([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let [inFlight, rerun, stopped] = [false, false, false];
  let pendingChanges: ModelCompetitionChange[] = [];
  let pendingFull = false;

  const takePending = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const changes = pendingChanges, full = pendingFull;
    pendingChanges = [];
    pendingFull = false;
    return { changes, full };
  };

  async function execute(
    runOptions: ModelCompetitionRunOptions | undefined,
    changes: readonly ModelCompetitionChange[],
    requestedFull: boolean,
  ): Promise<readonly string[]> {
    inFlight = true;
    const derivedConcepts: string[] = [];
    try {
      const planned = await host.snapshot(async tx => {
        const edgesByQuestion = await readCompetitionConceptEdges(tx);
        const explicit = runOptions !== undefined && (runOptions.full !== undefined || runOptions.conceptIds !== undefined);
        let scope: ModelCompetitionScope;
        if (explicit) {
          scope = {
            full: runOptions.full === true || runOptions.conceptIds === undefined,
            conceptIds: new Set(runOptions.conceptIds ?? []),
            forcedConceptIds: new Set(runOptions.force ? runOptions.conceptIds ?? [] : []),
          };
        } else {
          const resolved = await resolveModelCompetitionScope(tx, changes, edgesByQuestion);
          scope = requestedFull || resolved.full || changes.some(change => change.full === true)
            ? { ...resolved, full: true } : resolved;
        }
        if (scope.full) {
          const plan = await gatherCompetitionPlan(tx, edgesByQuestion);
          const active = await readSlotDerivations(tx, {
            slotTypes: [modelCompetitionType], lifecycles: ['effective'], currentOnly: true, onlyLive: true,
          });
          return { scope, plan, missing: active.filter(row => !plan.has(row.slotKey)).map(row => row.slotKey) };
        }
        if (!scope.conceptIds.size) return { scope, plan: new Map<string, ModelCompetitionAttemptRef[]>(), missing: [] };
        const plan = await gatherCompetitionPlan(tx, edgesByQuestion, scope.conceptIds);
        const active = await readSlotDerivations(tx, {
          slotTypes: [modelCompetitionType], slotKeys: [...scope.conceptIds],
          lifecycles: ['effective'], currentOnly: true, onlyLive: true,
        });
        return { scope, plan, missing: active.filter(row => !plan.has(row.slotKey)).map(row => row.slotKey) };
      });
      if (stopped) return derivedConcepts;
      if (planned.missing.length) {
        const invalidated = await host.lockedTx(async tx => {
          const current = await readSlotDerivations(tx, {
            slotTypes: [modelCompetitionType], slotKeys: planned.missing,
            lifecycles: ['effective'], currentOnly: true, onlyLive: true,
          });
          if (!current.length) return [];
          await tx.withLearnerWrite(tick => invalidateDerivationTree(
            tx, tick, current.map(row => derivationId(row.id)), 'model-competition-input-changed',
          ));
          return current.map(row => row.slotKey);
        });
        derivedConcepts.push(...invalidated);
      }
      if (!planned.plan.size) return [...new Set(derivedConcepts)];
      const competition = loadedDeriver<ModelCompetitionGatherKey, ModelCompetitionGatherData, ModelCompetitionValue>(
        await studioModule('learner'), modelCompetitionDeriver, modelCompetitionType,
      );
      for (const [conceptId, attemptRefs] of planned.plan) {
        if (stopped) break;
        const { manifest, plan: gathered } = await gatherSnapshot(db, { learner: studioLearner, purpose: storagePurpose }, ctx =>
          competition.gather(ctx, { conceptId, attemptRefs }),
        );
        if (gathered.kind !== 'input') continue;
        const outcome = await competition.derive(gathered.data as ModelCompetitionGatherData);
        if (outcome.kind !== 'value') continue;
        const accepted = modelCompetitionSlot.accept?.({ learner: studioLearner }, outcome, null);
        if (accepted && !accepted.ok) continue;
        const force = planned.scope.forcedConceptIds.has(conceptId);
        const unchanged = !force && await host.snapshot(async tx => {
          if (!await currentManifestValid(tx, manifest)) return false;
          const prev = await readCurrentCompetitionSlot(tx, conceptId);
          if (!prev || !sameCompetitionBasis(prev, manifest, conceptId) || !sameCompetitionValue(prev.value, outcome.value)) return false;
          return previousManifestValid(tx, prev);
        });
        if (unchanged) continue;
        const result = await host.lockedTx(async tx => {
          const valid = await currentManifestValid(tx, manifest);
          const prev = await readCurrentCompetitionSlot(tx, conceptId);
          if (!valid) {
            if (!prev || await previousManifestValid(tx, prev)) return 'unchanged' as const;
            await tx.withLearnerWrite(tick => invalidateDerivationTree(
              tx, tick, [derivationId(prev.id)], 'model-competition-input-changed',
            ));
            return 'invalidated' as const;
          }
          if (!force && prev && sameCompetitionBasis(prev, manifest, conceptId) &&
              sameCompetitionValue(prev.value, outcome.value) && await previousManifestValid(tx, prev)) return 'unchanged' as const;
          await tx.withLearnerWrite(tick => storeSettledValue(tx, tick, {
            kind: 'publish', previous: prev ? derivationId(prev.id) : null, slotType: modelCompetitionType, key: conceptId,
            id: derivationId(stableId('model-competition', conceptId, tick)), deriver: modelCompetitionDeriver,
            scope: { conceptId }, value: outcome.value, manifest,
          }, propagation));
          return 'published' as const;
        });
        if (result !== 'unchanged') derivedConcepts.push(conceptId);
      }
      return [...new Set(derivedConcepts)];
    } finally {
      inFlight = false;
      if (rerun && !stopped) {
        rerun = false;
        void runPending().catch(() => undefined);
      }
    }
  }

  async function runPending(): Promise<readonly string[]> {
    if (stopped) return [];
    if (inFlight) {
      rerun = true;
      return [];
    }
    const pending = takePending();
    if (!pending.changes.length && !pending.full) return [];
    return execute(undefined, pending.changes, pending.full);
  }

  async function runNow(runOptions?: ModelCompetitionRunOptions): Promise<readonly string[]> {
    if (stopped) return [];
    if (inFlight) {
      rerun = true;
      return [];
    }
    const pending = takePending();
    if (runOptions !== undefined || pending.changes.length || pending.full) {
      const explicit = runOptions !== undefined && (runOptions.full !== undefined || runOptions.conceptIds !== undefined);
      if (explicit) return execute(runOptions, [], pending.full || runOptions.full === true);
      return execute(undefined, pending.changes, pending.full);
    }
    return execute(undefined, [], true);
  }

  return {
    notifyFactsChanged(changes: readonly ModelCompetitionChange[], notifyOptions: { readonly full?: boolean } = {}) {
      if (stopped) return false;
      const relevant = changes.filter(isModelCompetitionChange);
      if (!relevant.length && !notifyOptions.full) return false;
      if (notifyOptions.full) pendingFull = true;
      pendingChanges.push(...relevant);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void runPending().catch(() => undefined);
      }, debounceMs);
      timer.unref?.();
      return true;
    },
    runNow,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      pendingChanges = [];
      pendingFull = false;
    },
  };
}

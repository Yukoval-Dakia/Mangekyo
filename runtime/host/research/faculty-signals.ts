import { agentSources, FACULTY_PREP_JOB_KIND, schedule_agent_job } from './schedule-agent-job.ts';
import { acceptHook, hooks } from './event-hooks.ts';
import { composeConceptualSurgeryPrompt, shouldActivateConceptualSurgery } from '@mangekyo/teaching/teaching-skills';
import { FACULTY_CHILD_JOB_KIND, reportActivityProgress } from '@mangekyo/temporal';
import {
  canonicalJsonString, createCommandReadContext, createPropagationHooks, derivationId, factId, gatherSnapshot, invalidateDerivationTree,
  listFactIds, listLiveFactRows, parseManifest, readAvailable, readFactRevHistory, readLearnerClock,
  readSlotDerivations, readSlotStatus, revalidateManifest, snapshotFactReaders, storeSettledValue,
  type Db, type DbTransaction, type DurableJobManager, type FactSnapshot, type LiveFactRow, type ManifestInput,
  type ModelCompetitionOutputV1, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { isAssessmentErrorStage, type AssessmentErrorStage } from '@mangekyo/module-activity/views/assessment-values';
import { openMountedWorkbookItems, readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { materialType, storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { busWitnessOf } from '@mangekyo/module-activity/views/pre-submit-revision';
import {
  posttestIssuanceType, posttestSubmissionType, retentionPaperType,
} from '@mangekyo/module-activity/views/retention-posttest';
import { studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { asRecords, isNonEmptyString, memoAsync, optionalRecord, pushToMap, recordAt } from '@mangekyo/module-activity/views/validation';
import { workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workbookPresentationType } from '@mangekyo/module-activity/views/workbook-presentation-values';
import {
  workbookAttempt, workbookAttemptType, workbookFormalAssessmentType, workbookPaper, workbookPaperType,
  workbookRubricAssessmentType,
} from '@mangekyo/module-activity/views/workbook-values';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import {
  knowledgeEdgeEvidenceType, knowledgeEdgeType, openOverviewEdge,
} from '@mangekyo/module-content/views/knowledge-edge';
import { cognitiveRebuttalType } from '@mangekyo/module-learner/views/cognitive-rebuttal-values';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { workbookAppealGradeType } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { triggersModelCompetition } from '@mangekyo/module-companion/views/maintenance-history';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { mistakeCrystal, mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { contribution, misconceptionType, type OpenedMisconception } from '@mangekyo/module-learner/views/misconception';
import { formatErrorStageLabel } from '@mangekyo/module-learner/views/mastery';
import {
  attemptGrantReader, gradedMistakeReader, misconceptionWitnesses, readMisconceptions,
} from '../knowledge/misconceptions.ts';
import { boundAssessmentPhotos } from '../core/workbook-assessment-read.ts';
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
import {
  preSubmitConceptReader, type PreSubmitPitfallRuleCandidate, type WorkbookPreSubmitAuthority,
} from '../knowledge/workbook-pre-submit.ts';
import { loadedDeriver, stableId, studioHost, studioLearner, studioModule } from '../core/identity.ts';
import { competitionInputsAvailable, syncMisconceptionStates } from '../core/misconception-state.ts';
import { FLOW_DERIVATION_SLOT_TYPES } from '@mangekyo/module-learner/views/record-flow';
import { loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import {
  competitionPassReader, workbookCompetitionLoad,
} from '../knowledge/competition-evidence.ts';
import { openFactWith } from '../knowledge/claim-evidence.ts';
import { scopedKnowledgeEdges, workbookQuestionReader } from '../knowledge/source-read.ts';
import {
  livingMineTasks, scanStickyFactIds,
} from './research-maintenance.ts';
import { isRecord, listLiveFacts, recheckFactBasis, trySync } from './research-shared.ts';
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
  readonly basis: readonly FactSnapshot[];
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
    const read = await recheckFactBasis(tx, researchPurpose, input.basis, () => true);
    const held = await listMemoryHolds(tx);
    const [crystals, classrooms, blackboardRows, stickyIds, flow] = await Promise.all([
      readMisconceptions(tx, f => !held.has(f.ref.id), undefined, { purpose: researchPurpose }),
      listLiveFacts(tx, { types: ['activity.classroom'], purpose: researchPurpose, jsonField: ['status', 'active'], limit: 24 }),
      listLiveFacts(tx, { types: [blackboardEntryType], purpose: researchPurpose, jsonField: ['kind', 'finding'], limit: 60 }),
      scanStickyFactIds(tx, researchPurpose),
      loadFlowDirectorySnapshot(tx, {
        purpose: researchPurpose, directory: 'catalog',
        includeDerivations: FLOW_DERIVATION_SLOT_TYPES, propagateHolds: true,
        excludedIds: held, questionLinkHolds: held, workbookEvidence: true,
      }),
    ]);
    const activeTopics = new Set<string>();
    let preppedActiveCount = 0;
    for (const row of classrooms) {
      if (held.has(row.id)) continue;
      const topic = optionalRecord(row.value)?.topic;
      if (typeof topic === 'string') activeTopics.add(normTopic(topic));
      if (typeof recordAt(row.value, 'handout')?.preparedByJobId === 'string') preppedActiveCount += 1;
    }
    const existingSummaries = new Set(blackboardRows.filter(r => !held.has(r.id)).map(r => optionalRecord(r.value)?.summary));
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
    const mine = await livingMineTasks(tx, flow.snapshots, researchPurpose, stickyIds, 'cruise');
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
    const existingPreps = await Promise.all(['classroom_prep', FACULTY_PREP_JOB_KIND].map(kind =>
      jobs.list({ kind }).catch(() => [])));
    const requestIds = new Set<string>();
    for (const job of existingPreps.flat()) {
      requestIds.add(job.requestId);
      if (job.status === 'running') scan.activeTopics.add(typeof job.input?.topic === 'string' ? normTopic(job.input.topic) : '');
    }
    const chosen = scan.weakTopics.find(c => !dismissed.has(`classroom-prep:${c.key}`) &&
      !scan.activeTopics.has(normTopic(c.topic)) && !requestIds.has(stableId('faculty-cls-prep', c.key)));
    const action = chosen?.wrongCount === undefined ? undefined : await host.lockedTx(tx =>
      tx.withLearnerWrite(tick => acceptHook(tx, tick, hooks.prep, 'attempt.submitted', chosen.wrongCount!, Date.now())));
    if (chosen && (chosen.wrongCount === undefined || (action?.kind === 'schedule_agent_job' && action.skillId === 'classroom-prep'))) {
      out.classroomPrepDispatched = await schedule_agent_job.enqueueOnce(input.db, jobs, FACULTY_PREP_JOB_KIND, {
        requestId: stableId('faculty-cls-prep', chosen.key), topic: chosen.topic, minutes: 20,
        ...(chosen.conceptId ? { conceptId: chosen.conceptId } : {}),
        sources: scan.sources, rationale: chosen.rationale, budgetUsd: childBudget,
      }).catch(() => 0);
    }
  }

  if (scan.livingMine) {
    const { key, goal, kind } = scan.livingMine;
    out.livingMineDispatched = await schedule_agent_job.enqueueOnce(input.db, jobs, FACULTY_CHILD_JOB_KIND, {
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
    async loadRules(tx, scope, _paper, maySend, causes) {
      const recent = (type: string) => listLiveFactRows(tx, {
        types: [type], purposes: [scope.purpose], order: 'changed_desc', limit: 40,
      });
      const [claims, assertions] = await Promise.all([recent(claimType), recent(memoryAssertionType)]);
      const use = scope.purpose;
      const rules = [...claims, ...assertions].flatMap(pitfallRules);
      if (use !== 'teaching' && use !== researchPurpose) return rules;
      const items = causes ? (await causes()).values() : (await readMisconceptions(tx, maySend, undefined, { purpose: use })).items;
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
    async prepareHistory(tx, scope, history, recipient) {
      const held = await listMemoryHolds(tx);
      const maySend = (fact: FactSnapshot) => !held.has(fact.ref.id) && recipient(fact);
      const readers = snapshotFactReaders(tx);
      const read = readers(scope.purpose, maySend);
      const openConcept = preSubmitConceptReader(tx, read, scope.purpose, maySend, held);
      const edge = scopedKnowledgeEdges(tx, { recipient: 'workspace', purpose: scope.purpose, maySend, held }, readers);
      const evidence = studioWorkbookEvidence(scope.purpose, maySend);
      const linksFor = memoAsync((source: Parameters<typeof evidence.readItemConceptLinks>[1], through: Tick) =>
        evidence.readItemConceptLinks(tx, source, through, edge));
      const ids = [...new Set(history.map(item => item.submission.id))];
      await read.preloadFollowing(ids);
      const stages = new Map<string, ReturnType<typeof feedbackStages>>();
      const attemptFor = memoAsync(async (id: ReturnType<typeof factId>) => {
        const fact = await openFactWith(read, id);
        if (fact?.type !== workbookAttemptType) return;
        stages.set(id, feedbackStages(fact.value));
        return trySync(() => workbookAttempt(fact.value));
      });
      const attempts = await Promise.all(ids.map(attemptFor));
      await read.preloadFollowing(attempts.flatMap(a => a
        ? [factId(a.paperId), ...a.paper.questions.flatMap(q => q.conceptIds ?? [])] : []));
      await read.preloadPinned(attempts.flatMap(a => a?.paper.questions.flatMap(q =>
        q.sourceQuestionRef ? [{ id: factId(q.sourceQuestionRef.id), rev: q.sourceQuestionRef.rev }] : []) ?? []));
      const claims = await listLiveFactRows(tx, { types: [claimType], purpose: scope.purpose, order: 'id', limit: 24 });
      const sticky = claims.filter(row => isRecord(row.data) && row.data.sticky === true);
      const grades = scope.purpose === 'teaching' || scope.purpose === researchPurpose
        ? gradedMistakeReader(tx, maySend, true, scope.purpose, false, held) : undefined;
      const review = scope.purpose === storagePurpose
        ? openMountedWorkbookItems(tx, createCommandReadContext(tx, storagePurpose), undefined, true) : undefined;
      if (review) {
        const diagnosed = attempts.flatMap((a, i) => {
          const diagnosedItems = stages.get(ids[i]!);
          return a?.paper.questions.some(q => !q.sourceQuestionRef && diagnosedItems?.has(q.id))
            ? [factId(a.paperId)] : [];
        });
        await review.preload(diagnosed);
      }
      const mount = memoAsync(async (id: ReturnType<typeof factId>) => {
        const submission = await openFactWith(read, id);
        return submission && workbookQuestionReader(tx, submission, { purpose: scope.purpose, held, maySend, track() {} });
      });
      const born = memoAsync((ref: FactSnapshot['ref']) => readActivitySubmissionBirth(tx, ref, workbookAttemptType));
      return async (requested, item, cutoff): Promise<RecurringErrorEvidence | undefined> => {
        if (requested.learner !== tx.learner || requested.purpose !== scope.purpose || requested.recipient !== scope.recipient) return;
        const subSnap = await openFactWith(read, item.submission.id);
        const attempt = await attemptFor(item.submission.id);
        if (!subSnap || !attempt || subSnap.ref.rev !== item.submission.rev ||
            subSnap.accessEpoch !== item.submission.accessEpoch || item.submission.learner !== tx.learner ||
            item.submission.type !== workbookAttemptType || (attempt.focusIds && !attempt.focusIds.includes(item.itemId))) return;
        const fb = attempt.feedback.find(f => f.questionId === item.itemId && f.result === 'incorrect');
        const errorStage = stages.get(subSnap.ref.id)?.get(item.itemId);
        if (!fb || !errorStage) return undefined;
        const paperSnap = await openFactWith(read, factId(attempt.paperId));
        if (!paperSnap || paperSnap.type !== workbookPaperType) return undefined;
        const question = attempt.paper.questions.find(q => q.id === item.itemId);
        if (!question || !Object.hasOwn(attempt.answers, item.itemId)) return;
        const reference = question.sourceQuestionRef;
        const qSnap = reference && await readAvailable(() => read.fact(factId(reference.id), { mode: 'pinned', rev: reference.rev }));
        if (reference && !qSnap) return;
        const mounted = grades ? undefined : await (await mount(subSnap.ref.id))?.(item.itemId);
        const birth = grades ? await born(subSnap.ref) : mounted?.birth;
        if (!birth?.unchanged || BigInt(birth.recordedAt) > BigInt(cutoff.observedThrough)) return;
        if (grades) {
          const result = await grades(subSnap, item.itemId);
          const wrong = result?.wrong.find(w => w.questionId === item.itemId);
          if (wrong?.result !== 'incorrect' || wrong.errorStage !== errorStage ||
              (wrong.helpLevel && wrong.helpLevel !== 'independent')) return;
        }
        const paper = { id: factId(attempt.paperId), rev: attempt.paperRev ?? paperSnap.ref.rev };
        const independent = review
          ? (await review(subSnap.ref, paper, item.itemId, birth.tick, undefined, question)).process.helpLevel === 'independent'
          : (await evidence.readPreSubmitIndependence(tx, paper, item.itemId, subSnap.ref, birth.tick)).independent;
        if (!independent) return;
        const links = await linksFor(reference, cutoff.observedThrough);
        const targets = new Set(links.map(l => factId(l.conceptId)));
        if (question.kind !== 'bank') for (const id of question.conceptIds ?? []) targets.add(id);
        const concepts = (await Promise.all([...targets].map(openConcept))).filter(c => c !== undefined);
        if (!concepts[0]) return;
        const activity = busWitnessOf(paperSnap);
        const source = qSnap ? { ref: busWitnessOf(qSnap, 'pinned'), itemId: 'question' } : { ref: activity, itemId: item.itemId };
        const grade = busWitnessOf(subSnap);
        return {
          submission: item.submission, itemId: item.itemId, activity, source, grade,
          admittedAt: birth.tick, basis: [activity, source.ref, ...sticky.map(row => witness(tx.learner, row))],
          event: {
            ref: subSnap.ref.id, rev: subSnap.ref.rev, occurred_at: attempt.submittedAt,
            concept_ids: concepts.map(c => c.ref.id), item_novelty: 'same',
            help_level: 'independent', outcome: 'incorrect', claim_ids: sticky.map(row => row.id), error_stage: errorStage,
          },
          evaluation: { ref: grade, concept: busWitnessOf(concepts[0]), basis: [],
            otherConcepts: concepts.slice(1).map(c => busWitnessOf(c)) },
        };
      };
    },
  };
}

type CompetitionRef = ModelCompetitionAttemptRef & { basis: ManifestInput[] };
const factInput = ({ ref, accessEpoch }: FactSnapshot, mode: 'following' | 'pinned' = 'following'): ManifestInput =>
  ({ kind: 'fact', id: ref.id, rev: ref.rev, accessEpoch, mode });

async function readCompetitionConceptEdges(tx: ReadTransaction) {
  const edges = await listFactIds(tx, {
    types: [knowledgeEdgeType], purpose: 'teaching', jsonField: ['kind', 'targets_concept'],
  });
  const held = await listMemoryHolds(tx);
  const maySend = (f: FactSnapshot) => !held.has(f.ref.id) && !optionalRecord(f.value)?.turnOnly &&
    !f.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'));
  const concepts = new Map<string, string[]>();
  const basis = new Map<string, ManifestInput[]>();
  const ctx = { learner: tx.learner, purpose: 'teaching', read: snapshotFactReaders(tx)('teaching', maySend) };
  await ctx.read.preloadFollowing(edges);
  for (const id of edges) {
    const edge = await openOverviewEdge(tx, ctx, id).catch(() => undefined);
    if (!edge || edge.projected.kind !== 'targets_concept') continue;
    const from = edge.projected.from.sourceUse.id, to = edge.projected.to.sourceUse.id;
    pushToMap(concepts, from, to);
    basis.set(from + to, [edge.fact, ...edge.basis].map(f => factInput(f)));
  }
  return { concepts, basis, held, maySend };
}

async function gatherCompetitionPlan(
  tx: ReadTransaction, edges: Awaited<ReturnType<typeof readCompetitionConceptEdges>>,
  onlyConcepts?: ReadonlySet<string>,
) {
  const { concepts: conceptsByQuestion, held, maySend } = edges;
  const [attemptIds, crystals, helps] = await Promise.all([
    listFactIds(tx, { types: [workbookAttemptType], purpose: storagePurpose }),
    readMisconceptions(tx, maySend, onlyConcepts && [...onlyConcepts], { includeResolved: true }),
    listLiveFacts(tx, { types: [helpExposureType], purpose: storagePurpose }),
  ]);
  const exposedKeys = new Set(helps.flatMap(({ value }) => {
    const mount = recordAt(value, 'mount');
    const activityId = mount?.activityId;
    const itemId = recordAt(mount, 'item')?.itemId;
    return typeof activityId === 'string' && activityId && typeof itemId === 'string' && itemId ? [`${activityId}:${itemId}`] : [];
  }));
  const sources = crystals.items.flatMap(({ value }) => value.sourceRefs.map(ref => ({
    ...ref, conceptId: value.conceptId, signature: value.patternKey,
    label: value.errorStage ? `常见${formatErrorStageLabel(value.errorStage)}误区` : value.rule,
  })));
  const byAttempt = Map.groupBy(sources, ref => ref.id);
  const independent = competitionPassReader(tx);
  const read = snapshotFactReaders(tx)('teaching', maySend);
  const grants = attemptGrantReader(tx);
  const assess = gradedMistakeReader(tx, maySend, true, 'teaching', true);
  const gatherTick = await readLearnerClock(tx);
  const byConcept = new Map<string, CompetitionRef[]>();
  async function* pages() {
    for (let i = 0; i < attemptIds.length; i += 64) {
      const ids = attemptIds.slice(i, i + 64);
      yield* await listLiveFactRows(tx, { ids, types: [workbookAttemptType], purpose: storagePurpose });
    }
  }
  for await (const { id, currentRev: rev, data } of pages()) {
    const parsed = trySync(() => workbookAttempt(data));
    if (!parsed) continue;
    const signatures = Map.groupBy((byAttempt.get(id) ?? []).filter(ref => ref.rev === rev), (ref): string => ref.conceptId);
    const linked = new Map(parsed.paper.questions.map(q => [
      q.id, new Set([...(q.conceptIds ?? []), ...(conceptsByQuestion.get(q.sourceQuestionRef?.id ?? '') ?? [])]),
    ]));
    const conceptIds = new Set([...signatures.keys(), ...[...linked.values()].flatMap(ids => [...ids])]);
    if (!conceptIds.size || (onlyConcepts && ![...conceptIds].some(cid => onlyConcepts.has(cid)))) continue;
    const fact = parsed.paperRev && await openFactWith(read, id);
    const paper = fact && await openFactWith(read, factId(parsed.paperId));
    const eligible = fact && paper && await grants(fact) && await grants(paper);
    for (const cid of conceptIds) {
      if (onlyConcepts && !onlyConcepts.has(cid)) continue;
      if (!byConcept.has(cid)) byConcept.set(cid, []);
      if (held.has(cid) || held.has(id) || held.has(parsed.paperId)) continue;
      const items = signatures.get(cid) ?? [];
      const signatureByItem = Object.fromEntries(Map.groupBy(items, item => item.itemId));
      const questions = parsed.paper.questions.filter(q => linked.get(q.id)?.has(cid) || signatureByItem[q.id]);
      if (questions.every(q => exposedKeys.has(parsed.paperId + ':' + q.id))) continue;
      const basis: ManifestInput[] = [];
      const independentByItem: Record<string, boolean> = {};
      const questionKeys: Record<string, string> = {};
      const judgments: Record<string, 'partial' | 'incorrect' | 'correct'> = {};
      const concept = eligible && await openFactWith(read, factId(cid));
      for (const q of questions) {
        const exposed = exposedKeys.has(parsed.paperId + ':' + q.id);
        if (!concept || !fact || !paper || exposed || (q.kind === 'exact' && q.selfCheck)) continue;
        if (!await boundAssessmentPhotos(tx, parsed, [q.id], held)) continue;
        const result = await assess(fact, q.id);
        const verdict = result?.judgments.get(q.id);
        if (!result || !verdict || (verdict !== 'correct' && !signatureByItem[q.id])) continue;
        if (!await independent(fact.ref, parsed, q.id, true)) continue;
        basis.push(factInput(concept), factInput(paper));
        const gradeId = result.gradeIds.get(q.id);
        const grade = result.grades.find(g => g.slot.derivationId === gradeId);
        if (grade) {
          // A photo can authorize local grading without belonging to a teaching manifest.
          const validity = await revalidateManifest(tx, {
            version: 1, learner: tx.learner, gatherTick, purpose: 'teaching', inputs: [grade.slot],
          });
          if (validity.kind === 'valid' && validity.freshness === 'current') basis.push(grade.slot);
          else basis.push(...grade.facts);
        } else if (result.staleFormal && result.staleFormal.derivationId === gradeId) {
          basis.push(...result.staleFormal.facts);
        }
        for (const [source, mode] of result.sources) {
          if (source.ref.id !== id && source.ref.id !== paper.ref.id) basis.push(factInput(source, mode));
        }
        const source = q.sourceQuestionRef?.id;
        if (source) basis.push(...edges.basis.get(source + cid) ?? []);
        questionKeys[q.id] = source ?? stableId('inline-item', q.prompt.trim());
        judgments[q.id] = verdict;
        independentByItem[q.id] = true;
      }
      const loadTierByItem = Object.fromEntries(questions.map(q => [
        q.id, workbookCompetitionLoad(parsed.paper, q.id, linked.get(q.id)?.size ?? 0, Boolean(parsed.pacing)),
      ]));
      pushToMap(byConcept, cid, {
        id, rev: rev as Revision, independentByItem, loadTierByItem, questionKeys, judgments, basis, signatureByItem,
        itemIds: questions.map(item => item.id),
      });
    }
  }
  for (const [cid, refs] of byConcept) {
    const verified = refs.filter(ref => ref.basis.length);
    if (verified.length) byConcept.set(cid, verified);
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
  readonly forceAll: boolean;
};
type ModelCompetitionRunOptions = {
  readonly full?: boolean;
  readonly conceptIds?: readonly string[];
  readonly force?: boolean;
};
type CompetitionSlotRow = Awaited<ReturnType<typeof readSlotDerivations>>[number];
type PendingCompetitionBatch = {
  readonly changes: ModelCompetitionChange[];
  readonly full: boolean;
  readonly forceAll: boolean;
  readonly conceptIds: string[];
  readonly forcedConceptIds: string[];
  readonly scheduled: boolean;
};

const modelCompetitionScopedTypes = new Set<string>([
  workbookAttemptType, workbookCorrectionType, workbookPaperType, workbookPresentationType, misconceptionType,
  mistakeCrystalType, memoryHoldType, memoryAssertionType, helpExposureType, workbookAppealGradeType,
  interactiveCheckType, studyTurnType, cognitiveRebuttalType,
]);
const modelCompetitionFullTypes = new Set<string>([
  knowledgeEdgeType, knowledgeEdgeEvidenceType, assetType, workspaceEntryType, 'content.knowledgeEntity',
  textbookPageType, captureSourceType, intakeFactType, materialType, workbookFormalAssessmentType, 'learner.evaluation',
  posttestIssuanceType, posttestSubmissionType, retentionPaperType, workbookRubricAssessmentType,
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
  const values = new Map<string, Promise<readonly { readonly factType: string; readonly data: unknown }[]>>();
  const readValues = (id: string) => {
    let pending = values.get(id);
    if (!pending) {
      pending = readFactRevHistory(tx, { factIds: [id], kind: 'value', order: 'rev_desc' })
        .then(rows => rows.map(row => ({ factType: row.factType, data: row.data })));
      values.set(id, pending);
    }
    return pending;
  };
  const readLatest = async (id: string) => (await readValues(id))[0];
  const add = (conceptId: string, force: boolean) => {
    if (!conceptId) return false;
    conceptIds.add(conceptId);
    if (force) forcedConceptIds.add(conceptId);
    return true;
  };
  const resolveQuestions = (
    questions: readonly { readonly conceptIds?: readonly string[]; readonly sourceQuestionRef?: { readonly id: string } }[],
    force: boolean,
  ) => {
    let found = false;
    for (const question of questions) {
      for (const id of question.conceptIds ?? []) found = add(String(id), force) || found;
      const sourceId = question.sourceQuestionRef?.id;
      if (sourceId) for (const id of edgesByQuestion.get(sourceId) ?? []) found = add(id, force) || found;
    }
    return found;
  };
  const resolveFact = async (id: string, force: boolean, depth: number): Promise<boolean> => {
    if (depth > 3) return false;
    const rows = await readValues(id);
    const row = rows[0];
    if (!row) return false;
    if (row.factType === workbookAttemptType) {
      for (const entry of rows) {
        const attempt = trySync(() => workbookAttempt(entry.data));
        if (!attempt || !resolveQuestions(attempt.paper.questions, force)) return false;
      }
      return true;
    }
    if (row.factType === workbookPaperType) {
      for (const entry of rows) {
        const paper = trySync(() => workbookPaper(entry.data));
        if (!paper || !resolveQuestions(paper.questions, force)) return false;
      }
      return true;
    }
    if (row.factType === workbookPresentationType) {
      for (const entry of rows) {
        const paperId = recordAt(entry.data, 'paper')?.id;
        if (typeof paperId !== 'string' || !await resolveFact(paperId, force, depth + 1)) return false;
      }
      return true;
    }
    if (row.factType === misconceptionType) {
      for (const entry of rows) {
        const parsed = trySync(() => contribution(entry.data));
        if (!parsed) return false;
        add(String(parsed.conceptId), force);
      }
      return true;
    }
    if (row.factType === mistakeCrystalType) {
      for (const entry of rows) {
        const parsed = trySync(() => mistakeCrystal(entry.data));
        if (!parsed) return false;
        add(String(parsed.conceptId), force);
      }
      return true;
    }
    if (row.factType === workbookCorrectionType) {
      for (const entry of rows) {
        const attemptId = recordAt(entry.data, 'attempt')?.id;
        if (typeof attemptId !== 'string' || !await resolveFact(attemptId, force, depth + 1)) return false;
      }
      return true;
    }
    if (row.factType === memoryAssertionType || row.factType === interactiveCheckType) {
      for (const entry of rows) {
        const concepts = collectRuleConcepts(optionalRecord(entry.data) ?? {});
        if (!concepts.length) return false;
        for (const conceptId of concepts) add(conceptId, force);
      }
      return true;
    }
    if (row.factType === cognitiveRebuttalType) {
      for (const entry of rows) {
        const conceptId = optionalRecord(entry.data)?.conceptId;
        if (typeof conceptId !== 'string' || !add(conceptId, force)) return false;
      }
      return true;
    }
    if (row.factType === studyTurnType) {
      for (const entry of rows) {
        const selection = optionalRecord(optionalRecord(entry.data)?.currentObject);
        if (selection?.kind !== 'attempt' || typeof selection.id !== 'string' ||
            !await resolveFact(selection.id, force, depth + 1)) return false;
      }
      return true;
    }
    if (row.factType === helpExposureType) {
      for (const entry of rows) {
        const target = [recordAt(entry.data, 'mount')?.activityId, recordAt(entry.data, 'target')?.activityId,
          recordAt(entry.data, 'answer', 'target')?.activityId].find(value => typeof value === 'string');
        if (typeof target !== 'string' || !await resolveFact(target, force, depth + 1)) return false;
      }
      return true;
    }
    if (row.factType === workbookAppealGradeType) {
      for (const entry of rows) {
        const attemptId = optionalRecord(entry.data)?.attemptId;
        if (typeof attemptId !== 'string' || !await resolveFact(attemptId, force, depth + 1)) return false;
      }
      return true;
    }
    if (row.factType === memoryHoldType) {
      for (const entry of rows) {
        const target = optionalRecord(entry.data)?.target;
        if (typeof target !== 'string') return false;
        const targetFact = await readLatest(target);
        if (!targetFact) return false;
        if ([workbookAttemptType, workbookCorrectionType, workbookPaperType, misconceptionType, mistakeCrystalType,
          memoryHoldType, memoryAssertionType, interactiveCheckType, studyTurnType, cognitiveRebuttalType,
          workbookAppealGradeType, helpExposureType].includes(targetFact.factType)) {
          if (!await resolveFact(target, true, depth + 1)) return false;
          continue;
        }
        const targetData = optionalRecord(targetFact.data);
        if (!['content.knowledgeEntity', assetType, workspaceEntryType].includes(targetFact.factType) ||
            targetData?.kind !== 'concept' || targetData.merged_into != null || targetData.mergedInto != null ||
            !add(target, true)) return false;
      }
      return true;
    }
    return false;
  };

  let fullRequired = false, forceAll = false;
  for (const change of changes) {
    const changeForce = change.factType === memoryHoldType || change.force === true;
    if (change.full === true || modelCompetitionFullTypes.has(change.factType)) {
      fullRequired = true;
      if (changeForce) forceAll = true;
      continue;
    }
    if (change.conceptIds?.length) {
      for (const conceptId of change.conceptIds) add(String(conceptId), changeForce);
      continue;
    }
    const id = change.ref?.id;
    if (typeof id !== 'string') {
      fullRequired = true;
      if (changeForce) forceAll = true;
      continue;
    }
    const resolved = await resolveFact(id, changeForce, 0);
    const referenced = (await conceptsReferencingFact()).get(id) ?? [];
    for (const conceptId of referenced) add(conceptId, changeForce);
    if (!resolved && !referenced.length) {
      fullRequired = true;
      if (changeForce) forceAll = true;
    }
  }
  return { full: fullRequired, conceptIds, forcedConceptIds, forceAll };
}

async function readActiveCompetitionSlot(tx: ReadTransaction, conceptId: string) {
  const [row] = await readSlotDerivations(tx, {
    slotTypes: [modelCompetitionType], slotKeys: [conceptId],
    lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
  });
  if (!row || row.slotCurrentId !== row.id || row.effectiveTick === null) return;
  return row;
}

async function isHealthyCurrentSlot(tx: ReadTransaction, prev: CompetitionSlotRow, conceptId: string) {
  if (prev.lifecycle !== 'effective' || prev.invalidatedTick !== null || prev.freshness !== 'current' ||
      prev.selectionEndedTick !== null || prev.effectiveTick === null ||
      BigInt(prev.effectiveTick) < BigInt(prev.gatherTick)) return false;
  const manifest = trySync(() => parseManifest(prev.manifest));
  if (!manifest || manifest.gatherTick !== prev.gatherTick) return false;
  const status = await readSlotStatus(tx, modelCompetitionType, conceptId);
  return Boolean(status && status.lastId === prev.id && status.lastError === null);
}

async function currentManifestValid(tx: ReadTransaction, manifest: ReturnType<typeof parseManifest>) {
  const valid = await revalidateManifest(tx, manifest);
  if (valid.kind !== 'valid' || valid.freshness !== 'current') return false;
  return manifest.purpose === storagePurpose ||
    await competitionInputsAvailable(tx, manifest.inputs, await listMemoryHolds(tx));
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
  let pendingForceAll = false;
  let pendingConceptIds: string[] = [];
  let pendingForcedConceptIds: string[] = [];
  let pendingDefaultFull = false;
  let pendingScheduled = false;
  let retryAttempt = 0;

  const schedulePending = (delay: number) => {
    if (stopped) return;
    pendingScheduled = true;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void runPending().catch(() => undefined);
    }, delay);
    timer.unref?.();
  };
  const nextRetryDelay = () => {
    const delay = Math.min(30_000, debounceMs * 2 ** Math.min(retryAttempt + 1, 10));
    retryAttempt += 1;
    return delay;
  };
  const mergeConceptIds = (ids: readonly string[], target: string[]) => {
    for (const id of ids) {
      const value = String(id);
      if (!target.includes(value)) target.push(value);
    }
  };
  const mergePending = (batch: PendingCompetitionBatch) => {
    pendingChanges.push(...batch.changes);
    pendingFull ||= batch.full;
    pendingForceAll ||= batch.forceAll;
    pendingScheduled ||= batch.scheduled;
    mergeConceptIds(batch.conceptIds, pendingConceptIds);
    mergeConceptIds(batch.forcedConceptIds, pendingForcedConceptIds);
  };
  const takePending = (): PendingCompetitionBatch => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const batch: PendingCompetitionBatch = {
      changes: pendingChanges,
      full: pendingFull,
      forceAll: pendingForceAll,
      conceptIds: pendingConceptIds,
      forcedConceptIds: pendingForcedConceptIds,
      scheduled: pendingScheduled,
    };
    pendingChanges = [];
    pendingFull = false;
    pendingForceAll = false;
    pendingConceptIds = [];
    pendingForcedConceptIds = [];
    pendingDefaultFull = false;
    pendingScheduled = false;
    return batch;
  };
  const hasPending = (batch: PendingCompetitionBatch) =>
    batch.changes.length > 0 || batch.full || batch.forceAll ||
    batch.conceptIds.length > 0 || batch.forcedConceptIds.length > 0;
  const queueRunOptions = (runOptions?: ModelCompetitionRunOptions) => {
    if (runOptions === undefined) return;
    if (runOptions.full === true) pendingFull = true;
    const ids = runOptions.conceptIds ?? [];
    mergeConceptIds(ids, pendingConceptIds);
    if (runOptions.force === true) {
      if (ids.length) mergeConceptIds(ids, pendingForcedConceptIds);
      else pendingForceAll = true;
    }
  };

  async function execute(batch: PendingCompetitionBatch, background: boolean): Promise<readonly string[]> {
    inFlight = true;
    const derivedConcepts: string[] = [];
    let failed = false;
    try {
      const planned = await host.snapshot(async tx => {
        const edgesByQuestion = await readCompetitionConceptEdges(tx);
        const resolved = await resolveModelCompetitionScope(tx, batch.changes, edgesByQuestion.concepts);
        const conceptIds = new Set([...resolved.conceptIds, ...batch.conceptIds]);
        const forceAll = resolved.forceAll || batch.forceAll;
        const scope: ModelCompetitionScope = {
          full: resolved.full || batch.full || (forceAll && batch.changes.length === 0 && conceptIds.size === 0),
          conceptIds,
          forcedConceptIds: new Set([...resolved.forcedConceptIds, ...batch.forcedConceptIds]),
          forceAll,
        };
        if (scope.full) {
          const plan = await gatherCompetitionPlan(tx, edgesByQuestion);
          const active = await readSlotDerivations(tx, {
            slotTypes: [modelCompetitionType], lifecycles: ['effective'], currentOnly: true, onlyLive: true,
          });
          return { scope, plan, missing: active.filter(row => !plan.has(row.slotKey)).map(row => row.slotKey) };
        }
        if (!scope.conceptIds.size) return { scope, plan: new Map<string, CompetitionRef[]>(), missing: [] };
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
        const { manifest: captured, plan: gathered } = await gatherSnapshot(db, {
          learner: studioLearner, purpose: attemptRefs.some(ref => ref.basis.length) ? 'teaching' : storagePurpose,
        }, ctx =>
          competition.gather(ctx, { conceptId, attemptRefs }),
        );
        if (gathered.kind !== 'input') continue;
        const inputs = [...captured.inputs, ...attemptRefs.flatMap(ref => ref.basis)];
        const unique = new Map(inputs.map(i => [canonicalJsonString(i), i]));
        const manifest = parseManifest({ ...captured, inputs: [...unique.values()] });
        const outcome = await competition.derive(gathered.data as ModelCompetitionGatherData);
        if (outcome.kind !== 'value') continue;
        const accepted = modelCompetitionSlot.accept?.({ learner: studioLearner }, outcome, null);
        if (accepted && !accepted.ok) continue;
        const force = planned.scope.forceAll || planned.scope.forcedConceptIds.has(conceptId);
        const unchanged = !force && await host.snapshot(async tx => {
          if (!await currentManifestValid(tx, manifest)) return false;
          const prev = await readActiveCompetitionSlot(tx, conceptId);
          if (!prev || !await isHealthyCurrentSlot(tx, prev, conceptId) ||
              !sameCompetitionBasis(prev, manifest, conceptId) || !sameCompetitionValue(prev.value, outcome.value)) return false;
          return previousManifestValid(tx, prev);
        });
        if (unchanged) continue;
        const result = await host.lockedTx(async tx => {
          const valid = await currentManifestValid(tx, manifest);
          const prev = await readActiveCompetitionSlot(tx, conceptId);
          if (!valid) {
            if (!prev) return 'unchanged' as const;
            if (await isHealthyCurrentSlot(tx, prev, conceptId) && await previousManifestValid(tx, prev)) return 'unchanged' as const;
            await tx.withLearnerWrite(tick => invalidateDerivationTree(
              tx, tick, [derivationId(prev.id)], 'model-competition-input-changed',
            ));
            return 'invalidated' as const;
          }
          if (!force && prev && await isHealthyCurrentSlot(tx, prev, conceptId) &&
              sameCompetitionBasis(prev, manifest, conceptId) &&
              sameCompetitionValue(prev.value, outcome.value) && await previousManifestValid(tx, prev)) return 'unchanged' as const;
          await tx.withLearnerWrite(async tick => {
            await storeSettledValue(tx, tick, {
              kind: 'publish', previous: prev ? derivationId(prev.id) : null, slotType: modelCompetitionType, key: conceptId,
              id: derivationId(stableId('model-competition', conceptId, tick)), deriver: modelCompetitionDeriver,
              scope: { conceptId }, value: { kind: 'value', value: outcome.value }, manifest,
            }, propagation);
            await syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [conceptId] });
          });
          return 'published' as const;
        });
        if (result !== 'unchanged') derivedConcepts.push(conceptId);
      }
      return [...new Set(derivedConcepts)];
    } catch (error) {
      failed = true;
      if (!stopped) mergePending(batch);
      throw error;
    } finally {
      inFlight = false;
      if (stopped) {
        rerun = false;
      } else if (failed) {
        const hadRerun = rerun;
        rerun = false;
        if (background || batch.scheduled) schedulePending(nextRetryDelay());
        else if (hadRerun) schedulePending(debounceMs);
      } else {
        retryAttempt = 0;
        if (rerun) {
          rerun = false;
          void runPending().catch(() => undefined);
        }
      }
    }
  }

  async function runPending(): Promise<readonly string[]> {
    if (stopped) return [];
    if (inFlight) {
      rerun = true;
      return [];
    }
    const defaultFull = pendingDefaultFull;
    const batch = takePending();
    if (!hasPending(batch)) {
      if (!defaultFull) return [];
      return execute({ changes: [], full: true, forceAll: false, conceptIds: [], forcedConceptIds: [], scheduled: false }, true);
    }
    return execute(batch, true);
  }

  async function runNow(runOptions?: ModelCompetitionRunOptions): Promise<readonly string[]> {
    if (stopped) return [];
    queueRunOptions(runOptions);
    if (inFlight) {
      rerun = true;
      if (runOptions === undefined) pendingDefaultFull = true;
      return [];
    }
    let batch = takePending();
    if (!hasPending(batch)) {
      if (runOptions !== undefined) return [];
      batch = { changes: [], full: true, forceAll: false, conceptIds: [], forcedConceptIds: [], scheduled: false };
    }
    return execute(batch, false);
  }

  return {
    notifyFactsChanged(
      changes: readonly ModelCompetitionChange[],
      notifyOptions: { readonly full?: boolean; readonly force?: boolean } = {},
    ) {
      if (stopped) return false;
      const relevant = changes.filter(isModelCompetitionChange);
      if (!relevant.length && !notifyOptions.full && !notifyOptions.force) return false;
      if (notifyOptions.full) pendingFull = true;
      if (notifyOptions.force) pendingForceAll = true;
      pendingChanges.push(...relevant);
      schedulePending(debounceMs);
      return true;
    },
    runNow,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      pendingChanges = [];
      pendingFull = false;
      pendingForceAll = false;
      pendingConceptIds = [];
      pendingForcedConceptIds = [];
      pendingDefaultFull = false;
      pendingScheduled = false;
      retryAttempt = 0;
    },
  };
}

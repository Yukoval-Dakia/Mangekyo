import { composeConceptualSurgeryPrompt, shouldActivateConceptualSurgery } from '@mangekyo/teaching/skills/conceptual-surgery';
import { FACULTY_CHILD_JOB_KIND, reportActivityProgress } from '@mangekyo/temporal';
import { gatherSnapshot } from '@mangekyo/kernel/host-api';
import {
  createAuthorizedFactReader, createPropagationHooks, derivationId, factId, listFactIds, readAvailable,
  readEffectiveDerivation, revalidateManifest, storeSettledValue,
  type Db, type DbTransaction, type DurableJobManager, type FactId, type Revision,
} from '@mangekyo/kernel/host-api';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { busWitnessOf } from '@mangekyo/module-activity/views/pre-submit-revision';
import { workbookAttempt, workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { independentConceptMasteryFromSnap } from '@mangekyo/module-learner/views/question-selection';
import { extractMasteryBridgeInput, extractSpotTheFlawInput } from '@mangekyo/module-companion/views/adversarial-inputs';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { mistakeCrystal, mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { blackboardEntryType, recordBlackboardCommand } from '@mangekyo/module-companion/views/research-blackboard';
import type {
  ModelCompetitionAttemptRef, ModelCompetitionGatherData, ModelCompetitionGatherKey,
} from '@mangekyo/module-learner/views/model-competition-engine';
import {
  isModelCompetitionOutput, modelCompetitionDeriver, modelCompetitionType, type ModelCompetitionValue,
} from '@mangekyo/module-learner/views/model-competition';
import type { RecurringErrorEvidence, RecurringErrorItemRef } from '@mangekyo/module-learner/views/recurring-error-cluster';
import modelCompetitionSlot from '@mangekyo/module-learner/slots/model-competition';
import type { PreSubmitPitfallRuleCandidate, WorkbookPreSubmitAuthority } from '../knowledge/workbook-pre-submit.ts';
import { loadedDeriver, stableId, studioHost, studioLearner, studioModule } from '../core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { openKnowledgeEdge } from '../knowledge/source-read.ts';
import {
  compressionCandidateAllowed, gatherCompressionCandidates, gatherReinterpretationEvidence, scanStickyFactIds,
} from './research-maintenance.ts';
import { isRecord, listLiveFacts, trySync } from './research-shared.ts';
import { studioWorkbookEvidence } from '../knowledge/posttest-reads.ts';

const PURPOSE = 'background-research';
const ERROR_STAGES = new Set(['reading', 'modeling', 'strategy', 'execution', 'expression'] as const);
type ValidErrorStage = 'reading' | 'modeling' | 'strategy' | 'execution' | 'expression';
const asErrorStage = (v: unknown): ValidErrorStage | undefined =>
  typeof v === 'string' && ERROR_STAGES.has(v as ValidErrorStage) ? (v as ValidErrorStage) : undefined;
const normTopic = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '').slice(0, 80);
const rawFeedbackStage = (raw: unknown, itemId: string): ValidErrorStage | undefined => {
  if (!isRecord(raw) || !Array.isArray(raw.feedback)) return undefined;
  const entry = raw.feedback.find(f => isRecord(f) && f.questionId === itemId);
  return isRecord(entry) ? asErrorStage(entry.errorStage) : undefined;
};
const addToSetMap = (map: Map<string, Set<string>>, key: string, val: string) => {
  const set = map.get(key) ?? new Set<string>();
  set.add(val);
  map.set(key, set);
};

export type FacultySignalDispatchResult = {
  readonly classroomPrepDispatched: number; readonly adversarialDispatched: number;
  readonly conceptualSurgeryRecorded: number; readonly livingMineDispatched: number;
};
export type SignalInquiryEntry = {
  readonly dedupKey: string; readonly kind: string; readonly rationale: string; readonly subjectIds?: readonly string[];
};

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
      listLiveFacts(tx, { types: [mistakeCrystalType], order: 'changed_desc', limit: 24 }),
      listLiveFacts(tx, { types: ['activity.classroom'], jsonField: ['status', 'active'], limit: 24 }),
      listLiveFacts(tx, { types: [blackboardEntryType], jsonField: ['kind', 'finding'], limit: 60 }),
      scanStickyFactIds(tx),
      loadAuthorizedRecordFlowSnapshot(tx, { purpose: PURPOSE, workbookEvidence: true }),
    ]);
    const read = createAuthorizedFactReader(tx, PURPOSE, () => true);
    const activeTopics = new Set<string>();
    let preppedActiveCount = 0;
    for (const row of classrooms) {
      const val = isRecord(row.value) ? row.value : undefined;
      if (typeof val?.topic === 'string') activeTopics.add(normTopic(val.topic));
      if (isRecord(val?.handout) && typeof val.handout.preparedByJobId === 'string') preppedActiveCount += 1;
    }
    const existingSummaries = new Set(
      blackboardRows.map(r => (isRecord(r.value) && typeof r.value.summary === 'string' ? r.value.summary : '')),
    );
    const titleOf = async (id: string) => {
      const snap = await readAvailable(() => read.fact(factId(id), { mode: 'following' }));
      const val = isRecord(snap?.value) ? snap.value : undefined;
      const t = val?.title ?? val?.canonicalName;
      return typeof t === 'string' && t.trim() ? t.trim() : id;
    };

    const surgeries: {
      readonly key: string; readonly conceptId: string; readonly title: string;
      readonly prompt: string; readonly refs: readonly { readonly id: string; readonly rev: number }[];
    }[] = [];
    const weakTopics: { readonly key: string; readonly topic: string; readonly conceptId?: string; readonly rationale: string }[] = [];
    const seenConcepts = new Set<string>();

    for (const row of crystals) {
      const parsed = trySync(() => mistakeCrystal(row.value));
      if (!parsed || parsed.withdrawn || seenConcepts.has(parsed.conceptId)) continue;
      seenConcepts.add(parsed.conceptId);
      const title = await titleOf(parsed.conceptId);
      const compRow = await readEffectiveDerivation(tx, {
        slotType: modelCompetitionType, slotKey: parsed.conceptId, requireCurrent: true,
      });
      if (compRow && isModelCompetitionOutput(compRow.value) && shouldActivateConceptualSurgery(compRow.value)) {
        const dominant = [...compRow.value.competing_models]
          .filter(m => m.sprt_state === 'dominant' || m.sprt_state === 'plausible')
          .sort((a, b) => b.log_likelihood_ratio - a.log_likelihood_ratio)[0];
        const sKey = `surgery:${parsed.conceptId}:${dominant?.model_id ?? parsed.patternKey}:${compRow.value.relapse_state}`;
        const prompt = composeConceptualSurgeryPrompt({
          conceptTitle: title, competition: compRow.value,
          anchor: {
            lureCue: parsed.rule.slice(0, 26), holdOldIntuition: '先停一下，核对核心前提', tenSecondCheck: '用特例或边界反查 10 秒',
            formatted: `[${parsed.rule.slice(0, 24)}] → [按住旧直觉] → [10 秒边界反查]`,
          },
        });
        if (prompt && !dismissed.has(sKey) && !existingSummaries.has(`安静概念手术预案：${title}`)) {
          surgeries.push({ key: sKey, conceptId: parsed.conceptId, title, prompt, refs: [{ id: row.id, rev: row.rev }] });
        }
        weakTopics.push({ key: `comp-${parsed.conceptId}`, topic: title, conceptId: parsed.conceptId, rationale: parsed.rule });
      } else {
        weakTopics.push({ key: `crystal-${parsed.conceptId}`, topic: title, conceptId: parsed.conceptId, rationale: parsed.rule });
      }
    }

    for (const entry of input.inquiryBacklog) {
      if (entry.kind !== 'investigate_repeatedly_failing_concept') continue;
      const cid = entry.subjectIds?.[0];
      const topic = cid ? await titleOf(cid) : entry.rationale.slice(0, 60);
      weakTopics.push({ key: `inq-${entry.dedupKey}`, topic, ...(cid ? { conceptId: cid } : {}), rationale: entry.rationale });
    }

    let adversarial: { readonly dedupKey: string; readonly payload: Record<string, unknown> } | undefined;
    for (const fact of flow.snap.factsById.values()) {
      if (fact.type !== workbookAttemptType) continue;
      const attempt = trySync(() => workbookAttempt(fact.data));
      if (attempt) {
        const wrongCount = attempt.feedback.filter(f => f.result === 'incorrect').length;
        if (wrongCount >= 2 && attempt.paper.title.trim()) {
          weakTopics.push({
            key: `attempt-${fact.id}`, topic: attempt.paper.title.trim().slice(0, 120),
            rationale: `最近练习中该主题出现 ${wrongCount} 道错题，建议针对性补课`,
          });
        }
      }
      if (adversarial) continue;
      const spot = extractSpotTheFlawInput(flow.snap, { attemptId: fact.id });
      const dedupKey = spot?.questionId ? `adv-spot-${fact.id}-${spot.questionId}` : '';
      if (spot?.questionId && !dismissed.has(dedupKey)) {
        adversarial = {
          dedupKey,
          payload: {
            kind: 'spot_the_flaw', attemptId: fact.id, questionId: spot.questionId,
            ...(spot.conceptId ? { conceptId: spot.conceptId } : {}),
          },
        };
      }
    }
    if (!adversarial) {
      const mastery = independentConceptMasteryFromSnap(flow.snap, new Date().toISOString());
      for (const candidate of weakTopics) {
        if (!candidate.conceptId) continue;
        const bridge = extractMasteryBridgeInput(flow.snap, candidate.conceptId, mastery);
        const dedupKey = `adv-bridge-${candidate.conceptId}`;
        if (bridge && bridge.masteredAnchors.length > 0 && !dismissed.has(dedupKey)) {
          adversarial = {
            dedupKey,
            payload: {
              kind: 'mastery_bridge', targetConceptId: candidate.conceptId, learnerStickingPoint: candidate.rationale.slice(0, 200),
            },
          };
          break;
        }
      }
    }

    const flowSnapshots = new Map(
      [...flow.snapshots.entries()].map(([id, snap]) => [id, { ref: snap.ref, type: snap.type, value: snap.value, purpose: snap.purpose }]),
    );
    const compressCand = gatherCompressionCandidates(flowSnapshots, PURPOSE, stickyIds).find(compressionCandidateAllowed);
    const reinterpEv = gatherReinterpretationEvidence(flowSnapshots, PURPOSE, stickyIds);
    const livingMine = compressCand && !dismissed.has(`lm-${compressCand.candidateKey}`)
      ? {
          dedupKey: `lm-${compressCand.candidateKey}`, livingMineKind: 'emergency_card' as const,
          goal: `压缩考前急救卡：${compressCand.targetTitle}`, scopeKey: `living_mine:${compressCand.candidateKey}`,
          targetArtifactId: compressCand.targetId,
        }
      : reinterpEv && !dismissed.has(`lm-${reinterpEv.pattern.id}`)
        ? {
            dedupKey: `lm-${reinterpEv.pattern.id}`, livingMineKind: 'reinterpretation' as const,
            goal: `跨科错因回溯再解读：${reinterpEv.pattern.label}`, scopeKey: `living_mine:${reinterpEv.pattern.id}`,
          }
        : undefined;

    return { surgeries, weakTopics, activeTopics, preppedActiveCount, adversarial, livingMine };
  });

  for (const s of scan.surgeries.slice(0, 2)) {
    if (input.signal.aborted) break;
    const ok = await host.lockedTx(tx => input.emit(
      tx, recordBlackboardCommand,
      {
        action: 'append', id: factId(stableId('conceptual-surgery', String(studioLearner), s.key)),
        entry: {
          kind: 'finding', summary: `安静概念手术预案：${s.title}`, detail: s.prompt, refs: s.refs,
          ownerRunId: input.cruiseKey, entryVersion: 1,
        },
      },
      stableId('surgery-finding', s.key),
    )).then(() => true, () => false);
    if (ok) out.conceptualSurgeryRecorded += 1;
  }

  if (!input.jobs || !input.allowLlmDispatch || input.signal.aborted) return out;
  const childBudget = input.zeroCostOnly ? 0 : Math.min(0.25, Math.max(0.05, input.budgetUsd / 2));
  const startUniqueJob = async (kind: string, reqId: string, payload: Record<string, unknown>) => {
    const existing = await input.jobs!.list({ kind }).catch(() => []);
    if (existing.some(j => j.requestId === reqId)) return false;
    return input.jobs!.start(kind, { requestId: reqId, ...payload }).then(() => true, () => false);
  };

  if (scan.preppedActiveCount < 3) {
    const existingPreps = await input.jobs.list({ kind: 'classroom_prep' }).catch(() => []);
    const inFlightTopics = new Set(
      existingPreps.filter(j => j.status === 'running').map(j => (typeof j.input?.topic === 'string' ? normTopic(j.input.topic) : '')),
    );
    const existingPrepReqIds = new Set(existingPreps.map(j => j.requestId));
    const chosen = scan.weakTopics.find(c => {
      const key = normTopic(c.topic);
      return !dismissed.has(`classroom-prep:${c.key}`) && !scan.activeTopics.has(key) &&
        !inFlightTopics.has(key) && !existingPrepReqIds.has(stableId('faculty-cls-prep', c.key));
    });
    if (chosen) {
      const ok = await input.jobs.start('classroom_prep', {
        requestId: stableId('faculty-cls-prep', chosen.key), topic: chosen.topic, minutes: 20,
        ...(chosen.conceptId ? { conceptId: chosen.conceptId } : {}),
        rationale: chosen.rationale, backgroundCruise: true, budgetUsd: childBudget,
      }).then(() => true, () => false);
      if (ok) out.classroomPrepDispatched += 1;
    }
  }

  if (scan.adversarial) {
    const ok = await startUniqueJob('adversarial_activity', stableId('faculty-adv', scan.adversarial.dedupKey), scan.adversarial.payload);
    if (ok) out.adversarialDispatched += 1;
  }

  if (scan.livingMine) {
    const ok = await startUniqueJob(FACULTY_CHILD_JOB_KIND, stableId('faculty-lm', scan.livingMine.dedupKey), {
      goal: scan.livingMine.goal, scopeKey: scan.livingMine.scopeKey, budgetUsd: childBudget, cruiseKey: input.cruiseKey,
      targetKind: 'living_mine', livingMineKind: scan.livingMine.livingMineKind,
      needsBlindReview: scan.livingMine.livingMineKind === 'emergency_card',
      ...(scan.livingMine.targetArtifactId ? { targetArtifactId: scan.livingMine.targetArtifactId } : {}),
      ...(input.zeroCostOnly ? { zeroCostOnly: true } : {}),
    });
    if (ok) out.livingMineDispatched += 1;
  }
  return out;
}

export function createStudioPreSubmitAuthority(db: Db): WorkbookPreSubmitAuthority {
  const host = studioHost(db);
  const inferStage = (val: Record<string, unknown>): ValidErrorStage | undefined => asErrorStage(val.errorStage ?? val.error_stage);
  const collectRuleConcepts = (val: Record<string, unknown>): string[] => {
    const ids = new Set<string>();
    if (Array.isArray(val.conceptIds)) for (const c of val.conceptIds) if (typeof c === 'string' && c.trim()) ids.add(c.trim());
    if (isRecord(val.scope) && typeof val.scope.object === 'string') ids.add(val.scope.object);
    if (Array.isArray(val.links)) {
      for (const l of val.links) if (isRecord(l) && l.kind === 'concept' && typeof l.id === 'string') ids.add(l.id);
    }
    return [...ids];
  };

  return {
    async loadRules(tx, scope) {
      const read = createAuthorizedFactReader(tx, scope.purpose, () => true);
      const [claimIds, assertionIds] = await Promise.all([
        listFactIds(tx, { types: [claimType], purpose: scope.purpose, order: 'changed_desc', limit: 40 }),
        listFactIds(tx, { types: [memoryAssertionType], purpose: scope.purpose, order: 'changed_desc', limit: 40 }),
      ]);
      const rules: PreSubmitPitfallRuleCandidate[] = [];
      for (const id of claimIds) {
        const snap = await readAvailable(() => read.fact(id, { mode: 'following' }));
        const v = isRecord(snap?.value) ? snap.value : undefined;
        if (!v || v.sticky !== true || v.authority !== 'directive' || v.valid_until !== null) continue;
        const [errorStage, conceptIds] = [inferStage(v), collectRuleConcepts(v)];
        if (errorStage && conceptIds.length) rules.push({ kind: 'sticky', id, errorStage, conceptIds });
      }
      for (const id of assertionIds) {
        const snap = await readAvailable(() => read.fact(id, { mode: 'following' }));
        const v = isRecord(snap?.value) ? snap.value : undefined;
        if (!v || !Array.isArray(v.evidence_refs) || !v.evidence_refs.length) continue;
        const [errorStage, conceptIds] = [inferStage(v), collectRuleConcepts(v)];
        if (!errorStage || !conceptIds.length) continue;
        if (v.kind === 'misconception') rules.push({ kind: 'misconception', stage: 'supported', id, errorStage, conceptIds });
        else if (v.version === 2 && v.kind === 'observation' && isRecord(v.belief) && v.belief.forgotten === false) {
          rules.push({ kind: 'metacognitive_habit', stage: 'supported', id, errorStage, conceptIds });
        }
      }
      return rules;
    },
    async loadHistory(tx, scope, paperId) {
      const read = createAuthorizedFactReader(tx, scope.purpose, () => true);
      const ids = await listFactIds(tx, { types: [workbookAttemptType], purpose: scope.purpose, order: 'created_desc', limit: 60 });
      const items: RecurringErrorItemRef[] = [];
      for (const id of ids) {
        const snap = await readAvailable(() => read.fact(id, { mode: 'following' }));
        const attempt = snap && trySync(() => workbookAttempt(snap.value));
        if (!snap || !attempt || attempt.paperId === paperId) continue;
        const witness = busWitnessOf(snap, 'following');
        for (const fb of attempt.feedback) {
          if (fb.result === 'incorrect' && rawFeedbackStage(snap.value, fb.questionId)) {
            items.push({ submission: witness, itemId: fb.questionId });
          }
        }
      }
      return items;
    },
    openItem: (scope, item, cutoff): Promise<RecurringErrorEvidence | undefined> =>
      host.snapshot(async tx => {
        const maySend = () => true;
        const read = createAuthorizedFactReader(tx, scope.purpose, maySend);
        const subSnap = await readAvailable(() => read.fact(item.submission.id, { mode: 'following' }));
        const attempt = subSnap?.type === workbookAttemptType ? trySync(() => workbookAttempt(subSnap.value)) : undefined;
        if (!subSnap || !attempt || subSnap.ref.rev !== item.submission.rev) return undefined;
        const fb = attempt.feedback.find(f => f.questionId === item.itemId && f.result === 'incorrect');
        const errorStage = rawFeedbackStage(subSnap.value, item.itemId);
        if (!fb || !errorStage) return undefined;
        const paperSnap = await readAvailable(() => read.fact(factId(attempt.paperId), { mode: 'following' }));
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
        const conceptSnap = links[0] ? await readAvailable(() => read.fact(factId(links[0]!.conceptId), { mode: 'following' })) : undefined;
        if (!conceptSnap || !['content.asset', 'activity.workspaceEntry'].includes(conceptSnap.type)) return undefined;
        const basis = [busWitnessOf(paperSnap, 'following'), busWitnessOf(qSnap, 'pinned')];
        const claimIds: FactId[] = [];
        for (const cid of await listFactIds(tx, { types: [claimType], purpose: scope.purpose, limit: 24 })) {
          const cSnap = await readAvailable(() => read.fact(cid, { mode: 'following' }));
          if (cSnap && isRecord(cSnap.value) && cSnap.value.sticky === true) {
            claimIds.push(cid);
            basis.push(busWitnessOf(cSnap, 'following'));
          }
        }
        return {
          submission: item.submission, itemId: item.itemId, activity: busWitnessOf(paperSnap, 'following'),
          source: { ref: busWitnessOf(qSnap, 'pinned'), itemId: 'question' }, grade: busWitnessOf(subSnap, 'following'),
          admittedAt: birth.tick, basis,
          event: {
            ref: subSnap.ref.id, rev: subSnap.ref.rev, occurred_at: attempt.submittedAt,
            concept_ids: [...new Set(links.map(l => factId(l.conceptId)))], item_novelty: 'same',
            help_level: 'independent', outcome: 'incorrect', claim_ids: claimIds, error_stage: errorStage,
          },
          evaluation: { ref: busWitnessOf(subSnap, 'following'), concept: busWitnessOf(conceptSnap, 'following'), basis: [] },
        };
      }),
  };
}

const MODEL_COMPETITION_TRIGGER_TYPES = new Set([
  workbookAttemptType, 'activity.workbookFormalAssessment', 'learner.evaluation', mistakeCrystalType,
]);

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
      const plan = await host.snapshot(async tx => {
        const [attempts, crystals, edges, helps] = await Promise.all([
          listLiveFacts(tx, { types: [workbookAttemptType], purpose: storagePurpose, order: 'created_desc', limit: 80 }),
          listLiveFacts(tx, { types: [mistakeCrystalType], purpose: storagePurpose, limit: 60 }),
          listLiveFacts(tx, { types: ['content.knowledgeEdge'], jsonField: ['kind', 'targets_concept'], limit: 200 }),
          listLiveFacts(tx, { types: [helpExposureType], limit: 200 }),
        ]);
        const exposedKeys = new Set<string>();
        for (const h of helps) {
          const mount = isRecord(h.value) && isRecord(h.value.mount) ? h.value.mount : undefined;
          const actId = typeof mount?.activityId === 'string' ? mount.activityId : undefined;
          const itemId = isRecord(mount?.item) && typeof mount.item.itemId === 'string' ? mount.item.itemId : undefined;
          if (actId && itemId) exposedKeys.add(`${actId}:${itemId}`);
        }
        const conceptsByQuestion = new Map<string, Set<string>>();
        for (const e of edges) {
          const val = isRecord(e.value) ? e.value : undefined;
          const qId = isRecord(val?.from) && isRecord(val.from.sourceUse) ? String(val.from.sourceUse.id ?? '') : '';
          const cId = isRecord(val?.to) && isRecord(val.to.sourceUse) ? String(val.to.sourceUse.id ?? '') : '';
          if (qId && cId) addToSetMap(conceptsByQuestion, qId, cId);
        }
        const sigByAttemptConcept = new Map<string, Map<string, { signature: string; label: string }>>();
        const byConcept = new Map<string, Map<string, ModelCompetitionAttemptRef>>();
        const crystalConceptsByAttempt = new Map<string, Set<string>>();
        for (const c of crystals) {
          const parsed = trySync(() => mistakeCrystal(c.value));
          if (!parsed || parsed.withdrawn) continue;
          for (const ref of parsed.sourceRefs) {
            addToSetMap(crystalConceptsByAttempt, ref.id, parsed.conceptId);
            const key = `${parsed.conceptId}:${ref.id}`;
            const sigMap = sigByAttemptConcept.get(key) ?? new Map<string, { signature: string; label: string }>();
            sigMap.set(ref.itemId, { signature: parsed.patternKey, label: parsed.rule });
            sigByAttemptConcept.set(key, sigMap);
          }
        }
        for (const row of attempts) {
          const parsed = trySync(() => workbookAttempt(row.value));
          if (!parsed) continue;
          const conceptIds = new Set<string>(crystalConceptsByAttempt.get(row.id) ?? []);
          for (const q of parsed.paper.questions) {
            if (q.sourceQuestionRef?.id) for (const cid of conceptsByQuestion.get(q.sourceQuestionRef.id) ?? []) conceptIds.add(cid);
          }
          if (!conceptIds.size) continue;
          const independentByItem: Record<string, boolean> = {};
          for (const fb of parsed.feedback) independentByItem[fb.questionId] = !exposedKeys.has(`${parsed.paperId}:${fb.questionId}`);
          const loadTier = parsed.pacing || parsed.paper.questions.length >= 4 ? ('high_load' as const) : ('low_load' as const);
          for (const cid of conceptIds) {
            const sigMap = sigByAttemptConcept.get(`${cid}:${row.id}`);
            const signatureByItem = sigMap ? Object.fromEntries(sigMap.entries()) : undefined;
            const refs = byConcept.get(cid) ?? new Map<string, ModelCompetitionAttemptRef>();
            refs.set(row.id, {
              id: row.id, rev: row.rev as Revision, independentByItem, loadTier,
              ...(signatureByItem ? { signatureByItem } : {}),
            });
            byConcept.set(cid, refs);
          }
        }
        return [...byConcept.entries()].map(([conceptId, map]) => ({ conceptId, attemptRefs: [...map.values()] }));
      });
      if (stopped || !plan.length) return derivedConcepts;
      const competition = loadedDeriver<ModelCompetitionGatherKey, ModelCompetitionGatherData, ModelCompetitionValue>(
        await studioModule('learner'), modelCompetitionDeriver, modelCompetitionType,
      );
      for (const item of plan) {
        if (stopped || !item.attemptRefs.length) continue;
        const { manifest, plan: gathered } = await gatherSnapshot(db, { learner: studioLearner, purpose: storagePurpose }, ctx =>
          competition.gather(ctx, item),
        );
        if (gathered.kind !== 'input') continue;
        const outcome = await competition.derive(gathered.data as ModelCompetitionGatherData);
        if (outcome.kind !== 'value') continue;
        const accepted = modelCompetitionSlot.accept?.({ learner: studioLearner }, outcome, null);
        if (accepted && !accepted.ok) continue;
        const published = await host.lockedTx(async tx => {
          const valid = await revalidateManifest(tx, manifest);
          if (valid.kind !== 'valid' || valid.freshness !== 'current') return false;
          const prev = await readEffectiveDerivation(tx, { slotType: modelCompetitionType, slotKey: item.conceptId, requireCurrent: true });
          await tx.withLearnerWrite(tick => storeSettledValue(tx, tick, {
            kind: 'publish', previous: prev ? derivationId(prev.id) : null, slotType: modelCompetitionType, key: item.conceptId,
            id: derivationId(stableId('model-competition', item.conceptId, tick)), deriver: modelCompetitionDeriver,
            scope: { conceptId: item.conceptId }, value: outcome.value, manifest,
          }, propagation));
          return true;
        });
        if (published) derivedConcepts.push(item.conceptId);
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
    notifyFactsChanged(changes: readonly { readonly factType: string; readonly kind: string }[]) {
      if (stopped || !changes.some(c => c.kind !== 'retract' && MODEL_COMPETITION_TRIGGER_TYPES.has(c.factType))) return false;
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

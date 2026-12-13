import {
  matchesRef, openFactWith, openClaimEvidence, openClaimScope, openEvidenceWith, parseStoredClaim, readMemoryClaimOrigin,
} from '../knowledge/claim-evidence.ts';
import {
  createCommandReadContext, factId, isFactUnavailable, listLiveFactRows, parseManifest, readable,
  readCommandsLog, readCurrentValueDerivations, readFactRevHistory, readFactsWithRevs, type LiveFactRow,
  revalidateManifest, type ConclusionTier, type ExternalSourceCheck, type FactId, type FactSnapshot,
  type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import type { ConceptEvidenceRow } from '@mangekyo/module-activity/views/concept-evidence';
import { readThresholdAnthology } from './threshold-anthology.ts';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import { workbookAttempt, workbookAttemptType, type WorkbookAttempt } from '@mangekyo/module-activity/views/workbook-values';
import {
  hypothesisStatus, managedUnderstanding, recallClaimEvidence, saveBeliefCommand, type memoryReceipt,
} from '@mangekyo/module-companion/views/belief';
import {
  ClaimInputError, claimType, manageClaimCommand, type ClaimRef,
} from '@mangekyo/module-companion/views/claim';
import {
  hiddenMemoryPurpose, manageMemoryAssertionCommand, memoryAssertion, memoryAssertionType,
} from '@mangekyo/module-companion/views/memory-assertion';
import { buildTurnMemoryLookupKeys, groupRecoveredTurnReceipts } from '@mangekyo/module-companion/views/memory-slice';
import {
  claimUnderstanding, extractedUnderstanding, inferConclusionTier, isExtractedUnderstanding, workbookUnderstanding,
  reviewUnderstanding, type ExtractedUnderstanding,
} from '@mangekyo/module-companion/views/understanding';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import type { CalibrationSummary } from '@mangekyo/module-learner/views/knowledge-mastery';
import {
  projectQuietMasteryMirror, type MirrorPastWitness, type MirrorPresentWitness,
} from '@mangekyo/module-learner/views/mastery-mirror';
import type { RefusalBoundary } from '@mangekyo/module-learner/views/cognition';
import { playbookType } from '@mangekyo/module-learner/views/playbook';
import { learnerPreferenceType, preferenceUnderstanding } from '@mangekyo/module-learner/views/understanding';
import { classifyMasteryState, DAY_MS, masteryCrossing, num, toConceptMasteryStatus } from '@mangekyo/module-learner/views/mastery';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import {
  forecastType, readParameterFitStatus, type CognitionPriorBeliefMeta, type ParameterFitStatus, type RetentionForecast,
} from '@mangekyo/module-learner/views/retention';
import {
  projectWeaknessAndErrorSummary, type WeaknessAndErrorSummaryView, type WeaknessErrorSample,
} from '@mangekyo/module-learner/views/weakness-error-summary';
import {
  computeFireCredit, projectFireFreshnessEdges, type SynthesisStepEvidence, type VerifiedPrereqEdge,
} from '@mangekyo/module-plan/views/fire-credit';
import { projectExamDayDecay, type ExamDecayNodeInput, type KnowledgeHubKind } from '@mangekyo/module-plan/views/knowledge-graph-motif';
import {
  projectMetacognitivePatterns, type MetacognitiveObservation, type MetacognitivePatternView,
} from '@mangekyo/module-plan/views/metacognitive-patterns';
import rule from '@mangekyo/module-plan/facts/rule';
import { microDrillDayFor } from '@mangekyo/module-plan/views/micro-drill';
import { hasRemoteExternalSource, verifyExternalSourceFact } from '../core/external-source-host.ts';
import { claimUndoToken, purpose as teachingPurpose, stableId } from '../core/identity.ts';
import { claimTurn, collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { openObjectiveCitations } from '@mangekyo/module-companion/views/objective-evidence';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { purposeAllows, trySync } from '../core/read-support.ts';
import { openUnderstandingCitations } from '../knowledge/understanding-read.ts';
import { openHypothesisObject } from '../knowledge/current-learning-object.ts';

export type ConceptBeliefState = 'observed' | 'prior_belief' | 'unknown';
export type ConceptBeliefProfile = {
  readonly conceptId: FactId; readonly title: string; readonly beliefState: ConceptBeliefState;
  readonly priorBelief: CognitionPriorBeliefMeta | null; readonly stabilityDays: number | null;
  readonly retrievability: number | null; readonly crossingAt: string | null; readonly independentCount: number;
  readonly masteryInterval?: readonly [number, number];
  readonly fitStatus?: ParameterFitStatus;
  readonly fireBadge: string | null; readonly examProjectedRetrievability: number | null;
  readonly examWillCrossBeforeTarget: boolean | null;
  readonly evidenceRefs: readonly { readonly id: string; readonly rev: number; readonly href?: string }[];
};
type MemoryCategory = 'preference' | 'claim' | 'state' | 'refusal';
type MemoryActionSpec = { readonly method: 'POST'; readonly path: string; readonly body: Record<string, unknown> };
type MemoryRevokeSourceAction = MemoryActionSpec & { readonly sourceId: FactId };
type RefHead = { readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick };
type MemoryBasisEntry =
  | (RefHead & { readonly kind: 'turn-quote'; readonly excerpt: string; readonly start: number })
  | (RefHead & { readonly kind: 'scope-object'; readonly type?: string })
  | (RefHead & {
      readonly kind: 'activity-citation'; readonly anchor: string;
      readonly direction: 'support' | 'contradict' | 'unresolved'; readonly excerpt: string;
    })
  | (RefHead & { readonly kind: 'learner-declaration' });
type MemoryItemActions = {
  readonly correct?: MemoryActionSpec; readonly forget?: MemoryActionSpec; readonly undo?: MemoryActionSpec;
  readonly toggleSticky?: MemoryActionSpec; readonly masteredMute?: MemoryActionSpec;
  readonly revokeSources?: readonly MemoryRevokeSourceAction[];
};
type MemoryHypothesisItem = RefHead & {
  readonly factType: 'companion.memoryAssertion'; readonly kind: string; readonly status: string; readonly text: string;
  readonly recordedTick: Tick; readonly history?: readonly string[]; readonly scope: unknown; readonly sticky: boolean;
  readonly ttl: string | null; readonly conclusionTier?: ConclusionTier; readonly cognitiveState?: string;
  readonly provenanceLabel?: string; readonly sourceIds?: readonly string[];
  readonly review: 'supported' | 'contradicted' | 'unresolved' | 'unknown';
  readonly basis: readonly MemoryBasisEntry[]; readonly actions: MemoryItemActions;
};
type MemoryOverviewItem = RefHead & {
  readonly factType: 'companion.claim' | 'learner.preference'; readonly category: MemoryCategory; readonly text: string;
  readonly origin: 'turn' | 'learner'; readonly authority: 'directive' | null; readonly sticky: boolean; readonly scope: unknown;
  readonly validUntil: string | null; readonly expired: boolean; readonly mayTeach: boolean;
  readonly refusal: RefusalBoundary | null; readonly recordedTick: Tick;
  readonly basis: readonly MemoryBasisEntry[]; readonly actions: MemoryItemActions;
};
export type MemoryOverviewResponse = Awaited<ReturnType<typeof readMemoryOverview>>;

const EMPTY_FLOW_SNAP = indexRecordFlowSnapshot([], []);
const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const parseJsonInput = (v: unknown) => asRecord(typeof v === 'string' ? JSON.parse(v) : v);
const cmpKey = (a: string | bigint, b: string | bigint) => (a < b ? -1 : a > b ? 1 : 0);
const claimAction = (id: FactId, action: string, extra: Record<string, unknown> = {}): MemoryActionSpec => ({
  method: 'POST', path: `/api/memory/claims/${id}`, body: { action, ...extra },
});
const claimUndoAction = (id: FactId, undo_token: string): MemoryActionSpec => ({
  method: 'POST', path: `/api/memory/claims/${id}/undo`, body: { undo_token },
});
const claimBaseActions = ({ id, rev, accessEpoch }: RefHead) => ({
  correct: claimAction(id, 'correct', { rev, accessEpoch }),
  forget: claimAction(id, 'forget', { rev, accessEpoch }),
});

export async function readHiddenAssertionUndo(tx: ReadTransaction, id: string, accepts: (commandId: string) => boolean) {
  const [fact] = await readFactsWithRevs(tx, { ids: [id], types: [memoryAssertionType], limit: 1 });
  if (!fact || fact.currentRev <= 1 || fact.purpose.length !== 1 || fact.purpose[0] !== hiddenMemoryPurpose) return;
  const revs = await readFactRevHistory(tx, { factIds: [id], revs: [fact.currentRev - 1, fact.currentRev] });
  const curRev = revs.find(r => r.rev === fact.currentRev);
  const prevRev = revs.find(r => r.rev === fact.currentRev - 1);
  if (!curRev || !prevRev || !accepts(curRev.commandId)) return;
  const [cmd] = await readCommandsLog(tx, { ids: [curRev.commandId], types: [manageMemoryAssertionCommand], states: ['done'], limit: 1 });
  const cmdInput = parseJsonInput(cmd?.input) as { input?: { action?: unknown } } | null;
  if (!cmd || cmdInput?.input?.action !== 'hide-for-undo') return;
  return { action: 'restore-hidden', id, rev: fact.currentRev, accessEpoch: fact.accessEpoch, purposes: [...prevRev.purpose] };
}

export async function queryCurrentMemoryClaims(
  tx: ReadTransaction,
  options: { ownTurn?: string | undefined; management?: boolean; query?: string; before?: string; learner?: boolean; type?: string },
) {
  const { ownTurn, management, query, before, learner, type = claimType } = options;
  const live = await listLiveFactRows(tx, { types: [type], order: 'created_desc_id_desc' });
  const superseded = collectSupersededClaimIds(live, { ownTurn }).get(type);
  const needle = query?.toLowerCase();
  const filtered = live.filter(row => {
    const d = asRecord(row.data);
    if (type !== claimType && (!d || !('belief' in d))) return false;
    if (ownTurn !== undefined && claimTurn(d) === ownTurn) return false;
    if (superseded?.has(row.id)) return false;
    if (needle !== undefined && !String(d?.text ?? d?.quote ?? '').toLowerCase().includes(needle)) return false;
    if (before !== undefined && !(row.id < before)) return false;
    if (!learner) {
      const beliefForgotten = (d?.belief as { forgotten?: unknown } | undefined)?.forgotten;
      if (d?.action === 'forget' || beliefForgotten === true || String(beliefForgotten) === 'true') return false;
      if (!purposeAllows(row.purpose, 'teaching')) return false;
    }
    return true;
  });
  if (learner) filtered.sort((a, b) => cmpKey(b.id, a.id));
  return filtered.slice(0, learner || management ? 51 : 24).map(row => ({ id: row.id as ClaimRef['id'], tick: row.createdTick }));
}

const overviewSourceCheck = (check: ExternalSourceCheck): ExternalSourceCheck => async fact => {
  if (hasRemoteExternalSource()) await check(fact);
};

export async function openUnderstandingEvidence(tx: ReadTransaction, data: ExtractedUnderstanding, check: ExternalSourceCheck) {
  const objectBasis = data.belief ? await openHypothesisObject(tx, data, () => true, check) : [];
  if (!objectBasis) return null;
  const sources = data.belief
    ? await openObjectiveCitations(tx, data.evidence_refs, teachingPurpose, () => true)
    : await openUnderstandingCitations(tx, data.evidence_refs, 'storage');
  return sources.length === data.evidence_refs.length ? { objectBasis, sources } : null;
}

type OverviewReader = Pick<ReadContext, 'fact'> & { preloadFollowing?: (ids: readonly FactId[]) => Promise<void> };
type OverviewOptions = {
  readonly readStorage: OverviewReader;
  readonly readTeaching: Pick<ReadContext, 'fact'>;
  readonly check: ExternalSourceCheck;
  readonly calibration: CalibrationSummary;
  readonly cognition?: import('@mangekyo/module-learner/views/graph-mastery').GraphConceptMasteryView;
  readonly weaknessSummary?: WeaknessAndErrorSummaryView;
  readonly metacognitivePatterns?: MetacognitivePatternView;
  readonly lastMirrorShownAt?: string;
  readonly attemptEvidence?: readonly ConceptEvidenceRow[];
  readonly dismissedAnthologyIds?: readonly string[];
};

// Preloading only fills the snapshot reader. Each fact must still pass its purpose and external source checks.
async function* openOverviewFacts<T extends { id: FactId }>(read: OverviewReader, rows: readonly T[]) {
  if (rows.length) await read.preloadFollowing?.(rows.map(row => row.id));
  for (const row of rows) {
    const fact = await openFactWith(read, row.id);
    if (fact) yield { row, fact };
  }
}

async function readGlassBoxInputs(tx: ReadTransaction, asOf: string, readStorage: OverviewReader) {
  const [rows, derivations] = await Promise.all([
    listLiveFactRows(tx, {
      types: [assetType, knowledgeEdgeType, workbookAttemptType, posttestSubmissionType, rule.type],
      order: 'changed_desc',
    }),
    readCurrentValueDerivations<RetentionForecast>(tx, forecastType, 64).catch(() => []),
  ]);
  const concepts = new Map<FactId, { title: string; entityKind: KnowledgeHubKind }>();
  const qConcepts = new Map<string, Set<FactId>>();
  const prereqEdges: VerifiedPrereqEdge[] = [];
  const attempts: { fact: FactSnapshot; attempt: WorkbookAttempt }[] = [];
  let examDate: string | undefined;
  const todayDay = microDrillDayFor(asOf);

  for await (const { fact } of openOverviewFacts(readStorage, rows)) {
    if (fact.type === assetType) {
      const raw = asRecord(fact.value);
      const kind = raw?.kind;
      if (raw && (kind === 'concept' || kind === 'method' || kind === 'archetype') && raw.merged_into == null && raw.mergedInto == null) {
        const title = String(raw.canonicalName ?? raw.title ?? fact.ref.id).trim() || fact.ref.id;
        concepts.set(fact.ref.id, { title, entityKind: kind });
      }
    } else if (fact.type === knowledgeEdgeType) {
      const edge = trySync(() => parseKnowledgeEdge(fact.value));
      if (!edge) continue;
      const edgeKind = String(edge.kind);
      if (edge.kind === 'targets_concept') {
        const question = edge.from.sourceUse.id;
        const targets = qConcepts.get(question) ?? new Set<FactId>();
        qConcepts.set(question, targets.add(edge.to.sourceUse.id));
      } else if (edgeKind === 'prereq_of' || edgeKind === 'encompasses' || edgeKind === 'subskill_of') {
        const verified = Boolean(edge.verification && (await openFactWith(readStorage, edge.verification.id)));
        prereqEdges.push({
          edgeId: fact.ref.id, fromConceptId: edge.from.sourceUse.id, toConceptId: edge.to.sourceUse.id,
          kind: edgeKind, verified, ...(edge.weight !== undefined ? { weight: edge.weight } : {}),
        });
      }
    } else if (fact.type === rule.type) {
      const parsed = trySync(() => rule.schema.parse(fact.value));
      if (parsed?.kind === 'exam' && parsed.date >= todayDay && (!examDate || parsed.date < examDate)) examDate = parsed.date;
    } else if (fact.type === workbookAttemptType || fact.type === posttestSubmissionType) {
      const parsed = trySync(() => workbookAttempt(fact.value));
      if (parsed) attempts.push({ fact, attempt: parsed });
    }
  }

  return { concepts, qConcepts, prereqEdges, attempts, examDate, derivations };
}

type GlassBoxInputs = Awaited<ReturnType<typeof readGlassBoxInputs>>;

async function readOverviewForecasts(
  tx: ReadTransaction, { concepts, derivations }: GlassBoxInputs, { readStorage, readTeaching, cognition }: OverviewOptions,
) {
  const forecasts = new Map<FactId, Pick<ConceptBeliefProfile,
    'beliefState' | 'priorBelief' | 'retrievability' | 'stabilityDays' | 'crossingAt' | 'masteryInterval' | 'fitStatus'>>();
  for (const row of derivations) {
    if (row.value.kind !== 'value') continue;
    const m = trySync(() => parseManifest(row.manifest));
    if (!m || (await revalidateManifest(tx, m, teachingPurpose)).kind !== 'valid') continue;
    const factsOk = await Promise.all(m.inputs.filter(i => i.kind === 'fact').map(i => openFactWith(readTeaching, i.id)));
    if (!factsOk.every(Boolean)) continue;
    const est = row.value.value.estimate;
    const rawKc = (est.kind === 'probabilistic' ? est.bucket?.kcId : undefined) ?? row.value.value.input.target.dimensions?.kcId;
    if (!rawKc) continue;
    const kcId = factId(rawKc);
    if (forecasts.has(kcId) || (!concepts.has(kcId) && !(await openFactWith(readStorage, kcId)))) continue;
    if (est.kind === 'probabilistic') {
      const fitStatus = readParameterFitStatus(est.fitStatus);
      forecasts.set(kcId, {
        beliefState: 'observed', priorBelief: null, retrievability: est.probability,
        stabilityDays: num(est.stabilityDays),
        crossingAt: masteryCrossing(est.crossingAt, est.controlState?.r_mrr) ?? null,
        ...(fitStatus ? { fitStatus } : {}),
      });
    } else if (est.kind === 'unknown' && est.priorBelief) {
      forecasts.set(kcId, {
        beliefState: 'prior_belief', priorBelief: est.priorBelief,
        retrievability: null, stabilityDays: null, crossingAt: null,
      });
    }
  }

  for (const node of cognition?.concepts ?? []) {
    if (node.status === 'unknown') continue;
    forecasts.set(factId(node.conceptId), {
      beliefState: 'observed', priorBelief: null, retrievability: node.retrievability,
      stabilityDays: node.stabilityDays ?? null, crossingAt: node.masteryCrossingAt ?? null,
      ...(node.masteryInterval ? { masteryInterval: node.masteryInterval } : {}),
      ...(node.fitStatus ? { fitStatus: node.fitStatus } : {}),
    });
  }
  return forecasts;
}

function questionFeedback(fb: WorkbookAttempt['feedback'][number] | undefined, rawHelp: unknown) {
  const result = fb?.result;
  const outcome = result === 'correct' || result === 'incorrect' || result === 'partial' ? result : 'unknown';
  const itemHelp = asRecord(fb)?.helpLevel;
  const help = typeof itemHelp === 'string' ? itemHelp : typeof rawHelp === 'string' ? rawHelp : '';
  const helpLevel = help.includes('solution') ? 'solution_seen' : help.includes('hint') ? 'hinted' : 'independent';
  return { outcome, helpLevel, error: fb?.errorStage ? { errorStage: fb.errorStage } : {} } as const;
}

function* linkedQuestionEvidence({ attempts, qConcepts }: GlassBoxInputs) {
  for (const { fact, attempt } of attempts) {
    const rawHelp = asRecord(fact.value)?.helpLevel;
    const submittedMs = Date.parse(attempt.submittedAt) || 0;
    const ref = { id: fact.ref.id, rev: fact.ref.rev, href: `/papers/${attempt.paperId}` };
    for (const [index, q] of attempt.paper.questions.entries()) {
      const linked = qConcepts.get(q.sourceQuestionRef?.id ?? q.id);
      if (!linked) continue;
      // workbookAttempt restores feedback to paper order.
      const feedback = questionFeedback(attempt.feedback[index], rawHelp);
      const excerpt = (q.prompt || attempt.paper.title || '').trim();
      const item = { itemId: q.id, occurredAt: attempt.submittedAt, paperId: attempt.paperId, excerpt, ...feedback };
      for (const cid of linked) yield { ref, cid, submittedMs, item };
    }
  }
}

function collectAttemptEvidence(inputs: GlassBoxInputs, overrides: OverviewOptions) {
  const stats = new Map<FactId, {
    count: number; latestAt: number; latestOutcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
    refs: { id: string; rev: number; href?: string }[];
  }>();
  const fireEvidence: SynthesisStepEvidence[] = [];
  const pastWitnesses: MirrorPastWitness[] = [];
  const presentWitnesses: MirrorPresentWitness[] = [];
  const weaknessSamples: WeaknessErrorSample[] = [];
  const metaObservations: MetacognitiveObservation[] = [];

  for (const { ref, cid, submittedMs, item } of linkedQuestionEvidence(inputs)) {
    const { itemId, occurredAt, paperId, excerpt, outcome, helpLevel, error } = item;
    const workRefId = `${ref.id}:${itemId}`;
    const title = inputs.concepts.get(cid)?.title ?? cid;
    const st = stats.get(cid) ?? { count: 0, latestAt: -1, latestOutcome: 'unknown', refs: [] };
    if (helpLevel === 'independent' && outcome !== 'unknown') {
      st.count += 1;
      if (submittedMs >= st.latestAt) {
        st.latestAt = submittedMs;
        st.latestOutcome = outcome;
      }
    }
    if (st.refs.length < 4 && !st.refs.some(r => r.id === ref.id && r.rev === ref.rev)) st.refs.push(ref);
    stats.set(cid, st);
    fireEvidence.push({ submissionId: ref.id, conceptId: cid, conceptLabel: title, outcome, helpLevel, stepIds: [itemId] });
    if (!overrides.weaknessSummary) weaknessSamples.push({
      evidenceRef: { ...ref, itemId }, occurredAt, outcome, conceptId: cid, helpLevel, ...error,
    });
    if (!overrides.metacognitivePatterns) metaObservations.push({
      id: workRefId, attemptId: ref.id, itemId, paperId, conceptId: cid, conceptTitle: title, verdict: outcome,
      helpLevel, occurredAt, ...error, ...(excerpt ? { promptExcerpt: excerpt } : {}),
    });
    const work = { workRefId, conceptId: cid, occurredAt, href: ref.href };
    if (outcome === 'incorrect' || outcome === 'partial') {
      pastWitnesses.push({ ...work, conceptTitle: title, stuckExcerpt: excerpt || title });
    } else if (outcome === 'correct' && helpLevel === 'independent') {
      presentWitnesses.push({ ...work, independentStepExcerpt: excerpt || title, unprompted: true });
    }
  }
  return { stats, fireEvidence, pastWitnesses, presentWitnesses, weaknessSamples, metaObservations };
}

async function readGlassBoxOverview(tx: ReadTransaction, asOf: string, nowMs: number, overrides: OverviewOptions) {
  const inputs = await readGlassBoxInputs(tx, asOf, overrides.readStorage);
  const forecasts = await readOverviewForecasts(tx, inputs, overrides);
  const { concepts, prereqEdges, examDate } = inputs;
  const { stats, fireEvidence, pastWitnesses, presentWitnesses, weaknessSamples, metaObservations } =
    collectAttemptEvidence(inputs, overrides);
  const conceptLabels = Object.fromEntries([...concepts].map(([id, c]) => [id, c.title]));
  const fireSummary = computeFireCredit({ edges: prereqEdges, evidence: fireEvidence, conceptLabels });
  const fireEdges = projectFireFreshnessEdges(fireSummary, prereqEdges);
  const fireCreditByPrereq = new Map(fireSummary.credits.map(c => [c.prereqConceptId, c]));
  const fireBadgeByPrereq = new Map(fireEdges.map(e => [e.prereqConceptId, e.badgeLabel]));
  const decayInputs: ExamDecayNodeInput[] = [];
  const drafts = [...new Set<FactId>([...concepts.keys(), ...forecasts.keys()])].map(id => {
    const fc = forecasts.get(id);
    const st = stats.get(id);
    const credit = fireCreditByPrereq.get(id);
    const independentCount = st?.count ?? 0;
    const observed = fc?.beliefState === 'observed' || independentCount > 0;
    const priorBelief: CognitionPriorBeliefMeta | null = observed ? null : fc?.priorBelief ?? (credit ? {
      priorReason: 'fire',
      probability: Number(Math.min(0.85, Math.max(0.35, credit.implicitCredit)).toFixed(4)),
      basisRefs: credit.sources.map(s => ({ id: s.submissionId, rev: 1 })),
    } : null);
    const beliefState: ConceptBeliefState = observed ? 'observed' : priorBelief ? 'prior_belief' : 'unknown';
    const { retrievability = null, stabilityDays = null, crossingAt = null } = fc ?? {};
    const status = retrievability === null ? 'unknown' : toConceptMasteryStatus(classifyMasteryState({
      isWeak: st?.latestOutcome === 'incorrect', retrievability, nowMs, crossingAt: crossingAt ?? undefined,
    }));
    const { title = id, entityKind = 'concept' } = concepts.get(id) ?? {};
    const mastery = { title, status, retrievability, stabilityDays, crossingAt };
    decayInputs.push({ id, entityKind, ...mastery });
    return {
      conceptId: id, ...mastery, beliefState, priorBelief, independentCount,
      ...(fc?.masteryInterval ? { masteryInterval: fc.masteryInterval } : {}),
      ...(fc?.fitStatus ? { fitStatus: fc.fitStatus } : {}),
      fireBadge: fireBadgeByPrereq.get(id) ?? null, evidenceRefs: st?.refs ?? [],
    };
  });

  const examTargetDate = examDate ? `${examDate}T09:00:00.000Z` : new Date(nowMs + 14 * DAY_MS).toISOString();
  const examDecay = projectExamDayDecay(decayInputs, examTargetDate, asOf);
  const decayById = new Map(examDecay.nodes.map(n => [n.id, n]));
  const conceptProfiles: ConceptBeliefProfile[] = drafts.map(({ status: _s, ...d }) => {
    const decay = decayById.get(d.conceptId);
    return {
      ...d, examProjectedRetrievability: decay?.projectedRetrievability ?? null,
      examWillCrossBeforeTarget: decay?.willCrossBeforeTarget ?? null,
    };
  });
  const weaknessSummary = overrides.weaknessSummary ?? projectWeaknessAndErrorSummary({
    asOf, errorSamples: weaknessSamples,
    concepts: drafts.map(d => ({
      conceptId: d.conceptId, title: d.title, status: d.status, retrievability: d.retrievability,
      independentAttempts: d.independentCount, evidenceRefs: d.evidenceRefs,
    })),
  });
  const metacognitivePatterns =
    overrides.metacognitivePatterns ??
    projectMetacognitivePatterns({ snap: EMPTY_FLOW_SNAP, observations: metaObservations, asOfAt: asOf });
  const quietMasteryMirror = projectQuietMasteryMirror({
    pastWitnesses, presentWitnesses, nowIso: asOf,
    ...(overrides.lastMirrorShownAt ? { lastShownAt: overrides.lastMirrorShownAt } : {}),
  });
  return {
    conceptProfiles,
    beliefState: Object.fromEntries(conceptProfiles.map(c => [c.conceptId, c.beliefState])) as Record<string, ConceptBeliefState>,
    stabilityDays: Object.fromEntries(conceptProfiles.filter(c => c.stabilityDays !== null).map(c => [c.conceptId, c.stabilityDays!])),
    weaknessSummary, metacognitivePatterns, examDecay, fireEdges, quietMasteryMirror,
  };
}

async function openRuleEvidence(
  tx: ReadTransaction, parsed: NonNullable<ReturnType<typeof parseStoredClaim>>, head: RefHead,
  { readStorage, readTeaching, check }: OverviewOptions,
) {
  const provenance = await readMemoryClaimOrigin(parsed, sourceId => openFactWith(readStorage, sourceId));
  if (!provenance) return;
  const objects = await openClaimScope(parsed, ref => openFactWith(readTeaching, ref),
    obj => readable(() => verifyExternalSourceFact(tx, obj, 'storage', check, true)));
  if (!objects) return;
  const basis: MemoryBasisEntry[] = objects.map(obj => ({ kind: 'scope-object', ...claimWitness(obj), type: obj.type }));
  const revokeSources: MemoryRevokeSourceAction[] = [];
  const { evidence, excerpt, start } = recallClaimEvidence(provenance.origin);
  if (evidence && excerpt) {
    const src = await openEvidenceWith(tx, readTeaching, evidence, excerpt, start);
    if (!src) return;
    const { id, rev, accessEpoch } = evidence;
    basis.push({ kind: 'turn-quote', id, rev, accessEpoch, excerpt, start });
    if (src.type === 'activity.studyTurn' && !src.purpose.includes('all') && studyTurn(src.value).caseId === 'companion') {
      revokeSources.push({
        sourceId: src.ref.id, method: 'POST', path: `/api/memory/claims/sources/${src.ref.id}/revoke`,
        body: { expectedRev: src.ref.rev, purpose: 'teaching' },
      });
    }
  } else if (parsed.version === 0) return;
  if (parsed.version === 1 && parsed.origin === 'learner' && !basis.length) basis.push({ kind: 'learner-declaration', ...head });
  return { basis, revokeSources };
}

async function readRuleItems(
  tx: ReadTransaction, page: Awaited<ReturnType<typeof queryCurrentMemoryClaims>>, preferenceRows: readonly LiveFactRow[],
  asOf: string, now: number, options: OverviewOptions,
) {
  const { readStorage } = options;
  const births = await readFactRevHistory(tx, { factIds: page.map(row => row.id), rev: 1 });
  const completed = await readCommandsLog(tx, {
    ids: [...new Set(births.map(row => row.commandId))], types: [manageClaimCommand, saveBeliefCommand], states: ['done'],
  });
  const accepted = new Set(completed.map(cmd => {
    // Preserve readFactCommandBirth's rejection of malformed serialized command input.
    if (typeof cmd.input === 'string') JSON.parse(cmd.input);
    return cmd.id;
  }));
  const birthCommands = new Map(births.filter(row => accepted.has(row.commandId)).map(row => [row.factId, row.commandId]));

  const categories: Record<MemoryCategory, MemoryOverviewItem[]> = { preference: [], claim: [], state: [], refusal: [] };
  for await (const { fact, row } of openOverviewFacts(readStorage, page)) {
    const parsed = parseStoredClaim(fact.value);
    if (!parsed) continue;
    const { kind: category, text, scope, sticky, ttl: validUntil } = claimUnderstanding(parsed);
    if (text === null) continue;
    const head = claimWitness(fact);
    const opened = await openRuleEvidence(tx, parsed, head, options);
    if (!opened) continue;
    const { basis, revokeSources } = opened;
    const expired = validUntil !== null && Number.isFinite(now) && Date.parse(validUntil) <= now;
    const birthCommand = head.rev === 1 ? birthCommands.get(head.id) : undefined;
    const current = parsed.version === 1 ? parsed : null;
    const reopen = current?.refusal?.reopen_condition;
    categories[category].push({
      ...head, factType: 'companion.claim', category, text, sticky, validUntil, expired,
      origin: current?.origin ?? 'turn', authority: current?.authority ?? null,
      scope: scope.kind === 'object' ? { kind: 'object', object: scope.object } : scope,
      mayTeach: !expired && purposeAllows(fact.purpose, 'teaching') &&
        (!current || (current.scope.kind === 'general' && (reopen?.kind !== 'at' || reopen.at > asOf))),
      refusal: current?.refusal ?? null, recordedTick: row.tick, basis,
      actions: {
        ...claimBaseActions(head),
        ...(birthCommand ? { undo: claimUndoAction(head.id, claimUndoToken(birthCommand, head.id)) } : {}),
        ...(revokeSources.length ? { revokeSources } : {}),
      },
    });
  }

  for await (const { fact, row } of openOverviewFacts(readStorage, preferenceRows)) {
    if (fact.type !== learnerPreferenceType) continue;
    const projected = trySync(() => preferenceUnderstanding(fact.value));
    if (!projected) continue;
    const head = claimWitness(fact);
    categories.preference.push({
      ...head, factType: learnerPreferenceType, category: 'preference', text: projected.text,
      origin: 'learner', authority: 'directive', sticky: true, scope: projected.scope, validUntil: null, expired: false,
      refusal: null, recordedTick: row.createdTick, actions: {},
      mayTeach: purposeAllows(fact.purpose, 'teaching') && !Object.keys(projected.scope).length,
      basis: [{ kind: 'learner-declaration', ...head }],
    });
  }
  return categories;
}

async function openWorkbookHypothesis(fact: FactSnapshot, read: OverviewReader) {
  const legacy = trySync(() => workbookUnderstanding(memoryAssertion(fact.value)));
  if (!legacy) return;
  const { evidence_refs, ...fields } = legacy;
  const basis: MemoryBasisEntry[] = [];
  for (const { itemId, ...ref } of evidence_refs) {
    if (!matchesRef(await openFactWith(read, ref.id), ref)) return;
    basis.push({ kind: 'activity-citation', ...ref, anchor: itemId, excerpt: '' });
  }
  return { ...fields, basis };
}

async function openHypothesisHistory(
  tx: ReadTransaction, id: FactId, current: Revision, data: ExtractedUnderstanding, { readStorage, check }: OverviewOptions,
) {
  const verify = overviewSourceCheck(check);
  const history: string[] = [];
  for (let rev = current - 1; rev > 0 && rev >= current - 3; rev -= 1) {
    try {
      const previous = await readStorage.fact(id, { mode: 'pinned', rev: rev as Revision });
      const hist = extractedUnderstanding(previous.value);
      if (hist.text === data.text || hist.belief?.forgotten || history.includes(hist.text)) continue;
      if (await openUnderstandingEvidence(tx, hist, verify)) history.push(hist.text);
    } catch (error) {
      if (!isFactUnavailable(error) && !(error instanceof ClaimInputError)) throw error;
    }
  }
  return history;
}

async function readHypotheses(tx: ReadTransaction, assertionRows: readonly LiveFactRow[], options: OverviewOptions) {
  const { readStorage, check } = options;
  const verify = overviewSourceCheck(check);
  const hypotheses: MemoryHypothesisItem[] = [];
  // A successor outside the display window still supersedes an entry in it.
  const superseded = collectSupersededClaimIds(assertionRows).get(memoryAssertionType);
  for await (const { row, fact } of openOverviewFacts(readStorage, assertionRows.slice(0, 64))) {
    if (fact.type !== memoryAssertionType) continue;
    const head = { ...claimWitness(fact), factType: memoryAssertionType, recordedTick: row.changedTick } as const;
    const actions = claimBaseActions(head);
    if (!isExtractedUnderstanding(fact.value)) {
      const legacy = await openWorkbookHypothesis(fact, readStorage);
      if (legacy) hypotheses.push({ ...head, ...legacy, status: 'learner-corrected', review: 'unknown', actions });
      continue;
    }
    const data = trySync(() => extractedUnderstanding(fact.value));
    if (!data || data.belief?.forgotten) continue;
    if (data.belief && superseded?.has(row.id)) continue;
    const evidence = await openUnderstandingEvidence(tx, data, verify);
    if (!evidence) continue;
    const { objectBasis, sources } = evidence;
    const { understanding } = managedUnderstanding(fact.ref.id, data, sources);
    if (understanding.text === null) continue;
    const { review, kind, text, evidence_refs } = understanding;
    const history = data.sticky ? await openHypothesisHistory(tx, row.id, fact.ref.rev, data, options) : [];
    const status = hypothesisStatus(data);
    hypotheses.push({
      ...head, kind, text, status: data.belief ? status : data.sticky ? 'learner-corrected' : 'tentative',
      ...(history.length ? { history } : {}), scope: data.scope, sticky: data.sticky, ttl: data.ttl,
      conclusionTier: inferConclusionTier(data),
      cognitiveState: data.cognitive_state ?? (status === 'disputed' ? 'disputed' : 'active'),
      provenanceLabel: data.sticky ? '本人声明' : data.evidence_refs.some(r => Boolean(r.span)) ? '对话确认' : 'AI 实证推断',
      sourceIds: data.source_ids ?? data.evidence_refs.map(r => r.id),
      review: review.kind === 'value' ? review.value.outcome.kind : 'unknown',
      basis: [
        ...evidence_refs.map(ref => ({
          kind: 'activity-citation' as const, id: ref.id, rev: ref.rev, accessEpoch: ref.accessEpoch,
          anchor: ref.anchor, direction: ref.direction, excerpt: ref.excerpt ?? '',
        })),
        ...objectBasis.map(item => ({
          kind: 'scope-object' as const, id: factId(item.id), rev: item.rev as Revision,
          accessEpoch: item.epoch as Tick, type: item.type,
        })),
      ],
      actions: {
        ...actions,
        toggleSticky: claimAction(head.id, 'toggle_sticky', { rev: head.rev, accessEpoch: head.accessEpoch, sticky: !data.sticky }),
        masteredMute: claimAction(head.id, 'mastered_mute'),
        ...(!data.sticky && data.undo_token ? { undo: claimUndoAction(head.id, data.undo_token) } : {}),
      },
    });
  }
  return hypotheses;
}

async function readPlaybooks(tx: ReadTransaction) {
  const labels = { verified: 'AI 实证推断', anti_pattern: '反面教训', candidate: '候选讲法' };
  const strings = (v: unknown) => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
  const heldTargets = await listMemoryHolds(tx);
  const rows = await listLiveFactRows(tx, { types: [playbookType], order: 'changed_desc' });
  return rows.filter(r => {
    const withdrawn = asRecord(r.data)?.withdrawn;
    return withdrawn !== true && withdrawn !== 'true';
  }).slice(0, 32).map(r => {
    const d = asRecord(r.data) ?? {};
    const counterexamples = strings(d.counterexamples);
    const status: 'verified' | 'anti_pattern' | 'candidate' =
      d.status === 'anti_pattern' || d.status === 'retired' || counterexamples.length > 0
        ? 'anti_pattern' : d.status === 'verified' ? 'verified' : 'candidate';
    const reflection = asRecord(d.reflection) ?? {};
    return {
      id: r.id, rev: r.currentRev as Revision,
      strategyId: typeof d.strategyId === 'string' && d.strategyId.trim() ? d.strategyId.trim() : r.id.slice(0, 8),
      steps: strings(d.strategy_steps), counterexamples, status,
      rationale: typeof reflection.rationale === 'string' ? reflection.rationale : '',
      provenanceLabel: labels[status],
      conclusionTier: 'deductive' as const, held: heldTargets.has(r.id),
    };
  });
}

export async function readMemoryOverview(tx: ReadTransaction, asOf: string, options: OverviewOptions) {
  const now = Date.parse(asOf);
  const [claims, preferences, assertions] = await Promise.all([
    queryCurrentMemoryClaims(tx, { learner: true }),
    listLiveFactRows(tx, { types: [learnerPreferenceType], order: 'created_desc', limit: 50 }),
    listLiveFactRows(tx, { types: [memoryAssertionType], order: 'changed_desc' }),
  ]);
  const categories = await readRuleItems(tx, claims.slice(0, 50), preferences, asOf, now, options);
  const hypotheses = await readHypotheses(tx, assertions, options);
  const stickyDirectives = Object.values(categories).flat()
    .filter(item => !item.expired && (item.sticky || item.authority === 'directive'));
  stickyDirectives.sort((l, r) => cmpKey(BigInt(r.recordedTick), BigInt(l.recordedTick)) || r.id.localeCompare(l.id));
  const nowMs = now || Date.now();
  const playbooks = await readPlaybooks(tx);
  const rules = [...categories.preference, ...categories.refusal, ...categories.claim, ...categories.state.filter(s => !s.expired)].map(
    item => ({
      ...item,
      provenanceLabel: item.origin === 'learner' ? '本人声明' : '对话确认',
      remainingTtlMs: item.validUntil ? Math.max(0, Date.parse(item.validUntil) - nowMs) : null,
    }),
  );
  const glassBox = await readGlassBoxOverview(tx, asOf, nowMs, options);
  const thresholdAnthology = await readThresholdAnthology(
    tx, options.readTeaching, asOf, options.attemptEvidence ?? [], options.dismissedAnthologyIds ?? [],
  );
  return {
    asOf, categories, stickyDirectives, hypotheses, calibration: options.calibration,
    lanes: { rules, growth: hypotheses, playbooks }, ...glassBox, thresholdAnthology,
  };
}

export async function readActiveMisconceptionConceptIds(
  tx: ReadTransaction, readStorage: OverviewReader, check: ExternalSourceCheck,
): Promise<ReadonlySet<string>> {
  const active = new Set<string>();
  const live = await listLiveFactRows(tx, { types: [memoryAssertionType], order: 'changed_desc' });
  const superseded = collectSupersededClaimIds(live).get(memoryAssertionType);
  const rows = live.filter(r => {
    const d = asRecord(r.data);
    return Boolean(d && String(d.version) === '2' && d.kind === 'misconception' && 'belief' in d);
  });
  const current = rows.slice(0, 64).filter(row => !superseded?.has(row.id));
  const verify = overviewSourceCheck(check);
  for await (const { fact } of openOverviewFacts(readStorage, current)) {
    const data = trySync(() => extractedUnderstanding(fact.value));
    if (!data?.belief || data.belief.forgotten || data.scope.kind !== 'object') continue;
    if (hypothesisStatus(data) === 'disputed') continue;
    const evidence = await openUnderstandingEvidence(tx, data, verify);
    if (!evidence) continue;
    const reviewed = reviewUnderstanding(fact.ref.id, data, evidence.sources);
    if (reviewed.kind === 'value' && reviewed.value.outcome.kind === 'supported') active.add(data.scope.object);
  }
  return active;
}

export { claimUndoToken };
export const claimWitness = (fact: FactSnapshot): ClaimRef => ({ id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
export const turnMemoryKey = (turn: string, belief: boolean) => stableId(belief ? 'turn-belief-command' : 'turn-memory-command', turn);
export const openClaimFact = (tx: ReadTransaction, id: ClaimRef['id'], callerPurpose = teachingPurpose) =>
  openFactWith(createCommandReadContext(tx, callerPurpose), id);
export async function managedClaimEvidence(tx: ReadTransaction, claim: ReturnType<typeof parseStoredClaim>) {
  if (!claim) return 'unknown';
  if (claim.version === 0) return 'unavailable';
  if (!(await openClaimScope(claim, id => openClaimFact(tx, id)))) return 'unavailable';
  for (const ref of claim.evidence_refs) if (!(await openClaimEvidence(tx, ref, ref.excerpt, ref.start))) return 'unavailable';
  return claim.evidence_refs.length ? 'current' : 'unknown';
}

export async function recoverTurnMemoryReceipts(tx: ReadTransaction, turns: string[]) {
  const keys = turns.length ? buildTurnMemoryLookupKeys(turns, turnMemoryKey) : [];
  if (!keys.length) return new Map<string, ReturnType<typeof memoryReceipt>[]>();
  const cmds = await readCommandsLog(tx, { ids: [...new Set(keys.map(k => k.key))], states: ['done'] });
  const matched = new Map<string, Array<{ turn: string; command: string; type: string }>>();
  for (const k of keys) {
    for (const c of cmds) {
      if (c.id !== k.key || c.type !== k.type) continue;
      const ci = parseJsonInput(c.input) as { actor?: unknown; purpose?: unknown; input?: { turn?: unknown } } | null;
      if (ci?.actor !== 'companion' || ci.purpose !== teachingPurpose) continue;
      if (c.type === saveBeliefCommand && ci.input?.turn !== k.turn) continue;
      let list = matched.get(c.id);
      if (!list) matched.set(c.id, (list = []));
      list.push({ turn: k.turn, command: c.id, type: c.type });
    }
  }
  if (!matched.size) return new Map<string, ReturnType<typeof memoryReceipt>[]>();
  const revs = await readFactRevHistory(tx, {
    commandIds: [...matched.keys()], types: [claimType, memoryAssertionType], rev: 1, author: 'companion',
  });
  const rows: Array<{
    turn: string; command: string; id: string; rev: number; action: Parameters<typeof memoryReceipt>[2]; tick: bigint;
  }> = [];
  for (const r of revs) {
    const d = asRecord(r.data);
    if (!d) continue;
    const ev0 = Array.isArray(d.evidence_refs) ? (d.evidence_refs[0] as { id?: unknown } | undefined)?.id : undefined;
    const belief = asRecord(d.belief);
    for (const m of matched.get(r.commandId) ?? []) {
      const isClaim = r.factType === claimType && String(d.version) === '1' && ev0 === m.turn;
      const isBelief =
        r.factType === memoryAssertionType && m.type === saveBeliefCommand && String(d.version) === '2' && belief?.turn === m.turn;
      if (!isClaim && !isBelief) continue;
      const action = (
        isClaim ? String(d.action ?? '')
          : String(belief?.forgotten) === 'true' ? 'forget'
          : (belief?.supersedes as { id?: unknown } | undefined)?.id != null ? 'correct' : 'remember'
      ) as Parameters<typeof memoryReceipt>[2];
      rows.push({ turn: m.turn, command: m.command, id: r.factId, rev: r.rev, action, tick: BigInt(r.tick) });
    }
  }
  rows.sort((a, b) => cmpKey(a.turn, b.turn) || cmpKey(a.command, b.command) || cmpKey(a.tick, b.tick) || cmpKey(a.id, b.id));
  return groupRecoveredTurnReceipts(rows, claimUndoToken);
}

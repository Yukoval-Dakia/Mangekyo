import { knowledgeEntityKinds } from '@mangekyo/module-content/views/knowledge-entity';
import {
  queryCurrentMemoryClaims, matchesRef, openFactWith, openClaimEvidence, openClaimScope, openEvidenceWith,
  openPersonalTakeawayScope, parseStoredClaim, readMemoryClaimOrigin, type PersonalTakeawayOptions,
} from '../knowledge/claim-evidence.ts';
import {
  createCommandReadContext, factId, isFactUnavailable, iterateObjectCatalog, parseManifest, readable,
  readCommandsLog, readCurrentValueDerivations, readFactRevHistory, readFactsWithRevs, readObjectCatalog,
  readSupersedingFacts, type LiveFactRow,
  revalidateManifest, type ConclusionTier, type ExternalSourceCheck, type FactId, type FactSnapshot,
  type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import type { ConceptEvidenceRow } from '@mangekyo/module-activity/views/concept-evidence';
import { readThresholdAnthology, workWitnessReader } from './threshold-anthology.ts';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { snapshotItemReader } from '../core/record-flow.ts';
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
import { activityReceipt, recordSurfaceActivity } from '@mangekyo/module-companion/views/surface-activity';
import { offeringSources, readOffering } from '@mangekyo/module-companion/views/offering';
import {
  claimUnderstanding, extractedUnderstanding, inferConclusionTier, isExtractedUnderstanding, workbookUnderstanding,
  type ExtractedUnderstanding,
} from '@mangekyo/module-companion/views/understanding';
import type { AuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import type { CalibrationSummary } from '@mangekyo/module-learner/views/knowledge-mastery';
import {
  projectQuietMasteryMirror, type MirrorPastWitness, type MirrorPresentWitness,
} from '@mangekyo/module-learner/views/mastery-mirror';
import type { RefusalBoundary } from '@mangekyo/module-learner/views/cognition';
import { playbookType } from '@mangekyo/module-learner/views/playbook';
import { learnerPreferenceType, preferenceUnderstanding, textbookDogEarActivity } from '@mangekyo/module-learner/views/understanding';
import {
  classifyMasteryState, masteryCrossing, num, projectInterference, toConceptMasteryStatus,
} from '@mangekyo/module-learner/views/mastery';
import { attemptGrantReader } from '../knowledge/misconceptions.ts';
import { contribution, contributionId, misconceptionType } from '@mangekyo/module-learner/views/misconception';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import {
  forecastType, readParameterFitStatus, type CognitionPriorBeliefMeta, type ParameterFitStatus, type RetentionForecast,
} from '@mangekyo/module-learner/views/retention';
import type { WeaknessAndErrorSummaryView } from '@mangekyo/module-learner/views/weakness-error-summary';
import {
  computeFireCredit, projectFireFreshnessEdges, type SynthesisStepEvidence, type VerifiedPrereqEdge,
} from '@mangekyo/module-plan/views/fire-credit';
import { projectExamDayDecay, type ExamDecayNodeInput, type KnowledgeHubKind } from '@mangekyo/module-plan/views/knowledge-graph-motif';
import type { MetacognitivePatternView } from '@mangekyo/module-plan/views/metacognitive-patterns';
import type { decayTarget } from '@mangekyo/module-plan/views/knowledge-graph-motif';
import { verifyExternalSourceFact } from '../core/external-source-host.ts';
import { claimUndoToken, purpose as teachingPurpose, stableId, ulidExact } from '../core/identity.ts';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { purposeAllows, trySync } from '../core/read-support.ts';
import {
  openOverviewFacts, openUnderstandingEvidence, overviewSourceCheck, type OverviewReader,
} from '../knowledge/misconception-read.ts';

export type ConceptBeliefState = 'observed' | 'prior_belief' | 'unknown';
export type ConceptBeliefProfile = {
  readonly conceptId: FactId; readonly title: string; readonly beliefState: ConceptBeliefState;
  readonly priorBelief: CognitionPriorBeliefMeta | null; readonly stabilityDays: number | null;
  readonly retrievability: number | null; readonly crossingAt: string | null; readonly independentCount: number;
  readonly masteryInterval?: readonly [number, number];
  readonly crammingRisk?: boolean;
  readonly interferenceKind?: 'retrieval' | 'encoding';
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
  | (RefHead & { readonly kind: 'turn-quote'; readonly excerpt: string; readonly start: number;
      readonly steer?: { step: string; index: number } })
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
  readonly origin: 'turn' | 'learner' | 'onboarding'; readonly authority: 'directive' | null; readonly sticky: boolean;
  readonly scope: unknown; readonly generatedOn?: string;
  readonly feedback?: { at: number; surface: string; title?: string };
  readonly validUntil: string | null; readonly expired: boolean; readonly mayTeach: boolean;
  readonly refusal: RefusalBoundary | null; readonly recordedTick: Tick;
  readonly basis: readonly MemoryBasisEntry[]; readonly actions: MemoryItemActions;
};
export type MemoryOverviewResponse = Awaited<ReturnType<typeof readMemoryOverview>>;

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

type OverviewOptions = {
  readonly graph: AuthorizedKnowledgeGraph;
  readonly target: NonNullable<ReturnType<typeof decayTarget>>;
  readonly blankScopes: ReadonlySet<string>;
  readonly readStorage: OverviewReader;
  readonly readTeaching: Pick<ReadContext, 'fact'>;
  readonly check: ExternalSourceCheck;
  readonly calibration: CalibrationSummary;
  readonly calmShieldActive?: boolean;
  readonly cognition?: import('@mangekyo/module-learner/views/graph-mastery').GraphConceptMasteryView;
  readonly weaknessSummary: WeaknessAndErrorSummaryView;
  readonly metacognitivePatterns: MetacognitivePatternView;
  readonly lastMirrorShownAt?: string;
  readonly attemptEvidence: readonly ConceptEvidenceRow[];
  readonly snapshots: ReadonlyMap<string, FactSnapshot>;
  readonly held?: ReadonlySet<string>;
  readonly excluded: ReadonlySet<string>;
  readonly suppressedItems: ReadonlySet<string>;
  readonly dismissedAnthologyIds?: readonly string[];
  readonly shadowEvidence?: readonly import('../knowledge/shadow-observations.ts').AuthorizedShadowEvidence[];
};

async function readGlassBoxInputs(tx: ReadTransaction, { graph }: OverviewOptions) {
  const derivations = await readCurrentValueDerivations<RetentionForecast>(tx, forecastType, 64).catch(() => []);
  const concepts = new Map<FactId, { title: string; entityKind: KnowledgeHubKind }>();
  for (const { id, title, entityKind } of graph.nodes) concepts.set(id, { title, entityKind });
  const prereqEdges: VerifiedPrereqEdge[] = graph.edges.map(edge => ({
    edgeId: edge.id, fromConceptId: edge.fromId, toConceptId: edge.toId,
    kind: edge.kind, verified: edge.verified, ...(edge.weight !== undefined && { weight: edge.weight }),
  }));
  return { concepts, prereqEdges, derivations };
}

type GlassBoxInputs = Awaited<ReturnType<typeof readGlassBoxInputs>>;

export type OverviewForecast = Pick<ConceptBeliefProfile,
  'beliefState' | 'priorBelief' | 'retrievability' | 'stabilityDays' | 'crossingAt' |
  'masteryInterval' | 'fitStatus' | 'crammingRisk' | 'interferenceKind'> & {
  readonly fallbackStatus?: 'steady' | 'fading' | 'fragile';
};

type CognitionForecastNode = import('@mangekyo/module-learner/views/graph-mastery').GraphConceptMasteryNode;

export function mergeCognitionOverviewForecast(
  existing: OverviewForecast | undefined,
  node: CognitionForecastNode,
  derivationUnavailable: boolean,
): OverviewForecast {
  const fallbackStatus = node.status === 'solid' ? 'steady' as const
    : node.status === 'fading' ? 'fading' as const : 'fragile' as const;
  if (derivationUnavailable && node.retrievability !== null && existing?.beliefState === 'observed' &&
      existing.retrievability === node.retrievability) {
    return {
      ...existing,
      retrievability: node.retrievability,
      stabilityDays: node.stabilityDays ?? existing.stabilityDays ?? null,
      crossingAt: node.masteryCrossingAt ?? existing.crossingAt ?? null,
      ...(node.masteryInterval ? { masteryInterval: node.masteryInterval }
        : existing.masteryInterval ? { masteryInterval: existing.masteryInterval } : {}),
      ...(node.fitStatus ? { fitStatus: node.fitStatus } : existing.fitStatus ? { fitStatus: existing.fitStatus } : {}),
      fallbackStatus,
      ...(existing.crammingRisk === undefined && node.crammingRisk === true ? { crammingRisk: true } : {}),
      ...(existing.interferenceKind === undefined && node.beliefState === 'observed' && node.interferenceKind
        ? { interferenceKind: node.interferenceKind } : {}),
    };
  }
  return {
    beliefState: 'observed', priorBelief: null, retrievability: node.retrievability,
    ...(node.crammingRisk === true ? { crammingRisk: true } : {}),
    ...(node.beliefState === 'observed' && node.interferenceKind ? { interferenceKind: node.interferenceKind } : {}),
    fallbackStatus,
    stabilityDays: node.stabilityDays ?? null, crossingAt: node.masteryCrossingAt ?? null,
    ...(node.masteryInterval ? { masteryInterval: node.masteryInterval } : {}),
    ...(node.fitStatus ? { fitStatus: node.fitStatus } : {}),
  };
}

async function readOverviewForecasts(
  tx: ReadTransaction, { concepts, derivations }: GlassBoxInputs,
  { readTeaching, cognition, excluded }: OverviewOptions,
) {
  const forecasts = new Map<FactId, OverviewForecast>();
  const derivationUnavailable = cognition?.derivationUnavailable === true;
  const cognitionByConcept = cognition ? new Map(cognition.concepts.map(node => [node.conceptId, node])) : undefined;
  for (const row of derivations) {
    if (row.value.kind !== 'value') continue;
    const m = trySync(() => parseManifest(row.manifest));
    if (!m || (await revalidateManifest(tx, m, teachingPurpose)).kind !== 'valid') continue;
    if (m.inputs.some(input => input.kind === 'fact' && excluded.has(input.id))) continue;
    const factsOk = await Promise.all(m.inputs.filter(i => i.kind === 'fact').map(i => openFactWith(readTeaching, i.id)));
    if (!factsOk.every(Boolean)) continue;
    const est = row.value.value.estimate;
    const rawKc = (est.kind === 'probabilistic' ? est.bucket?.kcId : undefined) ?? row.value.value.input.target.dimensions?.kcId;
    if (!rawKc) continue;
    const kcId = factId(rawKc);
    if (forecasts.has(kcId) || !concepts.has(kcId) || excluded.has(kcId)) continue;
    if (derivationUnavailable) {
      const node = cognitionByConcept?.get(kcId);
      if (!node || node.retrievability === null) continue;
    }
    if (est.kind === 'probabilistic') {
      const fitStatus = readParameterFitStatus(est.fitStatus);
      forecasts.set(kcId, {
        beliefState: 'observed', priorBelief: null, retrievability: est.probability,
        stabilityDays: num(est.stabilityDays), masteryInterval: est.interval,
        ...(est.controlState?.cramming_risk === true ? { crammingRisk: true } : {}),
        ...projectInterference(est.controlState),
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
    const id = factId(node.conceptId);
    forecasts.set(id, mergeCognitionOverviewForecast(forecasts.get(id), node, derivationUnavailable));
  }
  return forecasts;
}

async function* independentItems(options: OverviewOptions) {
  const { attemptEvidence, snapshots, excluded, suppressedItems } = options;
  const readableItem = snapshotItemReader(snapshots, excluded);
  for (const [id, rows] of Map.groupBy(attemptEvidence, row => row.submission.id)) {
    const fact = snapshots.get(id);
    if (!fact || excluded.has(id)) continue;
    const attempt = trySync(() => workbookAttempt(fact.value));
    if (!attempt || excluded.has(attempt.paperId)) continue;
    const questions = new Map(attempt.paper.questions.map(q => [q.id, q]));
    const readableByItem = new Map<string, boolean>();
    const seen = new Set<string>();
    for (const row of rows) {
      const { submission, itemId, conceptId, outcome, occurredAt } = row;
      // 后测的 paperId 是发放记录，原卷见证也在 basisRefs 中，二者都受暂缓约束。
      if (row.evidenceKind === 'correction' || submission.rev !== fact.ref.rev || submission.type !== fact.type ||
          !itemId || outcome === 'unknown' || row.basisRefs.some(basis => excluded.has(basis.id)) ||
          row.exposure !== 'independent' || row.helpLevel !== 'independent' || excluded.has(conceptId)) continue;
      const q = questions.get(itemId);
      if (!q || suppressedItems.has(`${id}:${itemId}`) || q.conceptIds?.some(cid => excluded.has(cid))) continue;
      const version = `${itemId}:${row.questionRev}`;
      if (!readableByItem.has(version)) readableByItem.set(version, await readableItem(attempt, q, row.questionRev));
      if (!readableByItem.get(version)) continue;
      const key = `${conceptId}:${itemId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const href = `/papers/${attempt.paperId}?${new URLSearchParams({ attempt: id, item: itemId })}`;
      yield {
        ref: { id, rev: fact.ref.rev, href }, cid: conceptId, itemId, occurredAt, outcome, row,
        recordedTick: row.recordedTick,
      };
    }
  }
}

async function collectAttemptEvidence(inputs: GlassBoxInputs, overrides: OverviewOptions) {
  const stats = new Map<FactId, {
    count: number; latestAt: number; latestTick: Tick; latestOutcome: 'correct' | 'incorrect' | 'partial';
    refs: { at: number; ref: { id: string; rev: number; href: string } }[];
  }>();
  const fireEvidence: SynthesisStepEvidence[] = [];
  const pastWitnesses: MirrorPastWitness[] = [];
  const presentWitnesses: MirrorPresentWitness[] = [];

  const reopen = workWitnessReader(overrides.readTeaching, overrides.excluded, 'teaching');
  for await (const { ref, cid, itemId, occurredAt, outcome, row, recordedTick } of independentItems(overrides)) {
    const submittedMs = Date.parse(occurredAt);
    const title = inputs.concepts.get(cid)?.title ?? cid;
    const st = stats.get(cid) ?? { count: 0, latestAt: submittedMs, latestTick: recordedTick, latestOutcome: outcome, refs: [] };
    st.count += 1;
    if (submittedMs > st.latestAt || (submittedMs === st.latestAt && BigInt(recordedTick) > BigInt(st.latestTick))) {
      st.latestAt = submittedMs;
      st.latestTick = recordedTick;
      st.latestOutcome = outcome;
    }
    // 证据按题源批量重开，返回顺序不等于作答顺序。只保留最近四份不同提交。
    if (!st.refs.some(r => r.ref.id === ref.id && r.ref.rev === ref.rev)) {
      st.refs.push({ at: submittedMs, ref });
      st.refs.sort((a, b) => b.at - a.at || b.ref.id.localeCompare(a.ref.id));
      if (st.refs.length > 4) st.refs.pop();
    }
    stats.set(cid, st);
    fireEvidence.push({
      submissionId: ref.id, submissionRev: ref.rev, conceptId: cid, conceptLabel: title, outcome,
      helpLevel: 'independent', stepIds: [itemId], occurredAt,
      ...(row.scoreNorm !== undefined && { scoreNorm: row.scoreNorm }),
    });
    const witness = await reopen(row);
    if (!witness) {
      // 已核实的独立失误仍应收起较早的成功结论，空摘录不会成为展示候选。
      if (outcome !== 'correct') pastWitnesses.push({
        workRefId: `${ref.id}:${itemId}`, conceptId: cid, conceptTitle: title, occurredAt, stuckExcerpt: '',
      });
      continue;
    }
    const excerpt = Array.from(String(witness.answer).replace(/\s+/gu, ' ').trim()).slice(0, 120).join('');
    const source = witness.question.sourceQuestionRef;
    const work = {
      ...witness.work,
      questionKey: source ? `source:${source.id}:${source.rev}` : `item:${witness.attempt.paperId}:${itemId}`,
    };
    if (outcome === 'incorrect' || outcome === 'partial') {
      pastWitnesses.push({ ...work, conceptTitle: title, stuckExcerpt: excerpt });
    } else {
      presentWitnesses.push({ ...work, independentStepExcerpt: excerpt, unprompted: true });
    }
  }
  return { stats, fireEvidence, pastWitnesses, presentWitnesses };
}

async function readGlassBoxOverview(tx: ReadTransaction, asOf: string, nowMs: number, overrides: OverviewOptions) {
  const inputs = await readGlassBoxInputs(tx, overrides);
  const forecasts = await readOverviewForecasts(tx, inputs, overrides);
  const { concepts, prereqEdges } = inputs;
  const { stats, fireEvidence, pastWitnesses, presentWitnesses } = await collectAttemptEvidence(inputs, overrides);
  const conceptLabels = Object.fromEntries([...concepts].map(([id, c]) => [id, c.title]));
  const fireSummary = computeFireCredit({ edges: prereqEdges, evidence: fireEvidence, conceptLabels });
  const fireEdges = projectFireFreshnessEdges(fireSummary, prereqEdges);
  const fireBadgeByPrereq = new Set(fireEdges.map(edge => edge.prereqConceptId));
  const decayInputs: ExamDecayNodeInput[] = [];
  const drafts = [...new Set<FactId>([...concepts.keys(), ...forecasts.keys()])].map(id => {
    const fc = forecasts.get(id);
    const st = stats.get(id);
    const independentCount = st?.count ?? 0;
    const observed = fc?.beliefState === 'observed' || independentCount > 0;
    const priorBelief = observed ? null : fc?.priorBelief ?? null;
    const beliefState: ConceptBeliefState = observed ? 'observed' : priorBelief ? 'prior_belief' : 'unknown';
    const { retrievability = null, stabilityDays = null, crossingAt = null } = fc ?? {};
    const status = retrievability === null ? (fc?.fallbackStatus ?? 'unknown')
      : toConceptMasteryStatus(classifyMasteryState({
        isWeak: st?.latestOutcome === 'incorrect', retrievability, nowMs, crossingAt: crossingAt ?? undefined,
        interval: fc?.masteryInterval,
      }));
    const { title = id, entityKind = 'concept' } = concepts.get(id) ?? {};
    const mastery = { title, status, retrievability, stabilityDays, crossingAt };
    decayInputs.push({ id, entityKind, ...mastery, strategicState: overrides.blankScopes.has(id) ? 'parked' : 'core' });
    return {
      conceptId: id, ...mastery, beliefState, priorBelief, independentCount,
      ...(beliefState === 'observed' && fc?.crammingRisk === true ? { crammingRisk: true } : {}),
      ...(fc?.masteryInterval ? { masteryInterval: fc.masteryInterval } : {}),
      ...(fc?.fitStatus ? { fitStatus: fc.fitStatus } : {}),
      fireBadge: fireBadgeByPrereq.has(id) ? '独立练习关联了这个基础点' : null, evidenceRefs: st?.refs.map(r => r.ref) ?? [],
    };
  });

  const { target } = overrides;
  const examDecay = {
    ...projectExamDayDecay(decayInputs, target.targetDateIso, asOf, {
      calmShieldActive: !!overrides.calmShieldActive, examTarget: target.source === 'exam',
    }),
    ...target,
  };
  const decayById = new Map(examDecay.nodes.map(n => [n.id, n]));
  const conceptProfiles: ConceptBeliefProfile[] = drafts.map(({ status: _s, ...d }) => {
    const decay = target.source === 'exam' ? decayById.get(d.conceptId) : undefined;
    const kind = forecasts.get(d.conceptId)?.interferenceKind;
    return {
      ...d, examProjectedRetrievability: decay?.projectedRetrievability ?? null,
      ...(kind && d.beliefState === 'observed' && !overrides.calmShieldActive && !decay?.suppressedByCalmShield
        ? { interferenceKind: kind } : {}),
      examWillCrossBeforeTarget: decay?.willCrossBeforeTarget ?? null,
    };
  });
  // The personal management view keeps a neutral resume row. No graph inputs, labels or decay totals.
  for (const id of overrides.excluded) {
    const fact = overrides.snapshots.get(id);
    const value = asRecord(fact?.value);
    if (!fact || (fact.type !== 'content.asset' && fact.type !== 'activity.workspaceEntry')) continue;
    if (!value || !knowledgeEntityKinds.some(kind => value.kind === kind) || value.merged_into || value.mergedInto ||
        concepts.has(fact.ref.id)) continue;
    conceptProfiles.push({
      conceptId: fact.ref.id, title: '已暂缓', beliefState: 'unknown', independentCount: 0, evidenceRefs: [],
      priorBelief: null, stabilityDays: null, retrievability: null, crossingAt: null, fireBadge: null,
      examProjectedRetrievability: null, examWillCrossBeforeTarget: null,
    });
  }
  const { weaknessSummary, metacognitivePatterns } = overrides;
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
  { readStorage, readTeaching, check }: OverviewOptions, held: ReadonlySet<string>,
) {
  const provenance = await readMemoryClaimOrigin(parsed, sourceId => openFactWith(readStorage, sourceId));
  if (!provenance) return;
  const personal = await openPersonalTakeawayScope(tx, parsed, {
    claimId: head.id, readStorage, held, provenance,
  });
  const objects = personal.matched
    ? personal.objects
    : await openClaimScope(
        parsed,
        ref => openFactWith(readTeaching, ref),
        obj => readable(() => verifyExternalSourceFact(tx, obj, 'storage', check, true)),
      );
  if (!objects) return;
  const basis: MemoryBasisEntry[] = objects.map(obj => ({ kind: 'scope-object', ...claimWitness(obj), type: obj.type }));
  const revokeSources: MemoryRevokeSourceAction[] = [];
  const { evidence, excerpt, start } = recallClaimEvidence(provenance.origin);
  if (evidence && excerpt) {
    const src = await openEvidenceWith(tx, readTeaching, evidence, excerpt, start);
    if (!src) return;
    basis.push({ kind: 'turn-quote', ...evidence, excerpt, start });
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

export const undoableClaimCommands = [manageClaimCommand, saveBeliefCommand, recordSurfaceActivity];

async function feedbackContext(
  tx: ReadTransaction, head: RefHead, refusal: RefusalBoundary, source: string, now: number,
  options: OverviewOptions, held: ReadonlySet<string>,
) {
  if (!ulidExact.test(source) || held.has(source) || held.has(head.id)) return;
  const receipt = await activityReceipt(tx, factId(source));
  if (!receipt || (receipt.action !== 'reject' && receipt.action !== 'later') || receipt.directiveId !== head.id) return;
  const reopen = refusal.reopen_condition;
  if ((reopen.kind === 'at' ? Date.parse(reopen.at) : null) !== receipt.reopenAt) return;
  const fallback = { at: receipt.at, surface: receipt.surface };
  if (held.has(receipt.id)) return fallback;
  const item = await readOffering(tx, receipt.id, now);
  if (!item || item.revision !== receipt.revision || item.goal !== refusal.goal || item.intentKey !== refusal.intent_key ||
      held.has(item.goal) || offeringSources(item.manifest).facts.some(ref => held.has(ref.id))) return fallback;
  const target = await openFactWith(options.readTeaching, item.target);
  if (!target || !await readable(() => verifyExternalSourceFact(tx, target, 'teaching', options.check, true))) return fallback;
  const title = asRecord(target.value)?.title;
  return typeof title === 'string' && title.trim() && !ulidExact.test(title.trim())
    ? { ...fallback, title: title.trim() } : fallback;
}

async function readRuleItems(
  tx: ReadTransaction, page: Awaited<ReturnType<typeof queryCurrentMemoryClaims>>, preferenceRows: readonly LiveFactRow[],
  asOf: string, now: number, options: OverviewOptions, held: ReadonlySet<string>,
) {
  const { readStorage } = options;
  const births = await readFactRevHistory(tx, { factIds: page.map(row => row.id), rev: 1 });
  const completed = await readCommandsLog(tx, {
    ids: [...new Set(births.map(row => row.commandId))], types: undoableClaimCommands, states: ['done'],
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
    const opened = await openRuleEvidence(tx, parsed, head, options, held);
    if (!opened) continue;
    const { basis, revokeSources } = opened;
    const birthCommand = head.rev === 1 ? birthCommands.get(head.id) : undefined;
    const current = parsed.version === 1 ? parsed : null;
    const reopen = current?.refusal?.reopen_condition;
    const expired = (validUntil !== null && Date.parse(validUntil) <= now) ||
      (reopen?.kind === 'at' && Date.parse(reopen.at) <= now);
    const feedback = current?.refusal && current.source_ids?.[0] &&
      completed.some(cmd => cmd.id === birthCommand && cmd.type === recordSurfaceActivity)
      ? await feedbackContext(tx, head, current.refusal, current.source_ids[0], now, options, held) : undefined;
    categories[category].push({
      ...head, factType: 'companion.claim', category, text, sticky, validUntil, expired,
      ...(feedback && { feedback }),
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
    const tags = asRecord(fact.value)?.tags;
    const day = !projected.sticky && Array.isArray(tags)
      ? tags.find(tag => typeof tag === 'string' && /^onboarding-day:\d{4}-\d{2}-\d{2}$/.test(tag)) : undefined;
    categories.preference.push({
      ...head, factType: learnerPreferenceType, category: 'preference', text: projected.text,
      origin: projected.sticky ? 'learner' : 'onboarding', authority: projected.sticky ? 'directive' : null,
      ...(day && { generatedOn: day.slice('onboarding-day:'.length) }),
      sticky: projected.sticky, scope: projected.scope, validUntil: null, expired: false,
      refusal: null, recordedTick: row.createdTick, actions: {},
      mayTeach: projected.sticky && purposeAllows(fact.purpose, 'teaching') && !Object.keys(projected.scope).length,
      basis: projected.sticky ? [{ kind: 'learner-declaration', ...head }] : [],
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
  const page = assertionRows.slice(0, 64);
  const superseding = page.length
    ? await readSupersedingFacts(tx, { types: [memoryAssertionType], targets: page.map(r => r.id) })
    : [];
  const superseded = collectSupersededClaimIds(superseding).get(memoryAssertionType);
  for await (const { row, fact } of openOverviewFacts(readStorage, page)) {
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

async function readPlaybooks(tx: ReadTransaction, heldTargets: ReadonlySet<string>) {
  const labels = { verified: 'AI 实证推断', anti_pattern: '反面教训', candidate: '候选讲法' };
  const strings = (v: unknown) => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
  const rows: LiveFactRow[] = [];
  for await (const r of iterateObjectCatalog(tx, {
    types: [playbookType], order: 'changed_desc', pageSize: 32,
  })) {
    const withdrawn = asRecord(r.data)?.withdrawn;
    if (withdrawn === true || withdrawn === 'true') continue;
    rows.push(r);
    if (rows.length === 32) break;
  }
  return rows.map(r => {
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

// 新暂缓始终针对概念。恢复旧暂缓时，按当前作答版本与授权版本核对 error:<作答>:<题位> 对应的事实。
export async function resolveThreadHoldTarget(
  tx: ReadTransaction, read: OverviewReader, snap: FlowGraphSnapshot, held: ReadonlySet<string>, conceptId: string, primary?: string,
) {
  if (!primary || !held.size || held.has(conceptId)) return conceptId;
  if (ulidExact.test(primary)) {
    const type = snap.factsById.get(primary)?.type;
    return held.has(primary) && (type === memoryAssertionType || type === misconceptionType) ? primary : conceptId;
  }
  if (!primary.startsWith('error:')) return conceptId;
  const [, attemptId, ...parts] = primary.split(':');
  const itemId = parts.join(':');
  if (!itemId || !attemptId || !ulidExact.test(attemptId)) return conceptId;
  if (snap.factsById.get(attemptId)?.type !== workbookAttemptType) return conceptId;
  const attempt = await openFactWith(read, factId(attemptId));
  if (attempt?.type !== workbookAttemptType) return conceptId;
  if (held.has(attemptId)) return attemptId;
  const grants = attemptGrantReader(tx);
  for (const id of held) {
    if (!ulidExact.test(id)) continue;
    const fact = await openFactWith(read, factId(id));
    const row = fact?.type === misconceptionType && trySync(() => contribution(fact.value));
    if (row && row.origin === attempt.type && row.itemId === itemId && row.conceptId === conceptId &&
        contributionId(row) === id && await grants(attempt, row.source)) return id;
  }
  return conceptId;
}

export async function readMemoryOverview(tx: ReadTransaction, asOf: string, options: OverviewOptions) {
  const now = Date.parse(asOf);
  const readVisiblePreferences = async () => {
    const picked: LiveFactRow[] = [];
    for await (const row of iterateObjectCatalog(tx, {
      types: [learnerPreferenceType], order: 'created_desc', pageSize: 64,
    })) {
      if (asRecord(asRecord(row.data)?.scope)?.activity === textbookDogEarActivity) continue;
      picked.push(row);
      if (picked.length === 50) break;
    }
    return picked;
  };
  const [claims, visible, assertions] = await Promise.all([
    queryCurrentMemoryClaims(tx, { learner: true }),
    readVisiblePreferences(),
    readObjectCatalog(tx, { types: [memoryAssertionType], order: 'changed_desc', limit: 64 }),
  ]);
  const held = options.held ?? await listMemoryHolds(tx);
  const categories = await readRuleItems(tx, claims.slice(0, 50), visible, asOf, now, options, held);
  const hypotheses = await readHypotheses(tx, assertions, options);
  const stickyDirectives = Object.values(categories).flat()
    .filter(item => !item.expired && (item.sticky || item.authority === 'directive'));
  stickyDirectives.sort((l, r) => cmpKey(BigInt(r.recordedTick), BigInt(l.recordedTick)) || r.id.localeCompare(l.id));
  const nowMs = now || Date.now();
  const playbooks = await readPlaybooks(tx, held);
  const rules = [...categories.preference, ...categories.refusal, ...categories.claim, ...categories.state.filter(s => !s.expired)].map(
    item => ({
      ...item,
      provenanceLabel: item.origin === 'onboarding' ? '建档生成建议' : item.origin === 'learner' ? '本人声明' : '对话确认',
      remainingTtlMs: item.validUntil ? Math.max(0, Date.parse(item.validUntil) - nowMs) : null,
    }),
  );
  const glassBox = await readGlassBoxOverview(tx, asOf, nowMs, options);
  const thresholdAnthology = await readThresholdAnthology(
    tx, options.readTeaching, asOf, options.attemptEvidence, options.dismissedAnthologyIds ?? [], options.excluded,
  );
  const shadowSources = (options.shadowEvidence ?? []).slice(0, 5).map(({ evidence, href }) => ({
    ref: evidence.ref, label: evidence.sourceLabel, sentence: evidence.sentence, rating: evidence.ratingLabel,
    recordedAt: evidence.recordedAt, href,
  }));
  return {
    asOf, categories, stickyDirectives, hypotheses, calibration: options.calibration,
    lanes: { rules, growth: hypotheses, playbooks }, ...glassBox, thresholdAnthology,
    ...(shadowSources.length ? { shadowSources } : {}),
  };
}

export { claimUndoToken, openUnderstandingEvidence };
export { readActiveMisconceptionConceptIds } from '../knowledge/misconception-read.ts';
export const claimWitness = (fact: FactSnapshot): ClaimRef => ({ id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
export const turnMemoryKey = (turn: string, belief: boolean) => stableId(belief ? 'turn-belief-command' : 'turn-memory-command', turn);
export const openClaimFact = (tx: ReadTransaction, id: ClaimRef['id'], callerPurpose = teachingPurpose) =>
  openFactWith(createCommandReadContext(tx, callerPurpose), id);
export async function managedClaimEvidence(
  tx: ReadTransaction,
  claim: ReturnType<typeof parseStoredClaim>,
  personal?: PersonalTakeawayOptions & { readonly check?: ExternalSourceCheck },
) {
  if (!claim) return 'unknown';
  if (claim.version === 0) return 'unavailable';
  const takeaway = personal ? await openPersonalTakeawayScope(tx, claim, personal) : undefined;
  if (takeaway?.matched) return takeaway.objects ? 'unknown' : 'unavailable';
  const check = personal?.check;
  const allowed = check
    ? (obj: FactSnapshot) => readable(() => verifyExternalSourceFact(tx, obj, 'storage', check, true))
    : undefined;
  if (!(await openClaimScope(claim, id => openClaimFact(tx, id), allowed))) return 'unavailable';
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

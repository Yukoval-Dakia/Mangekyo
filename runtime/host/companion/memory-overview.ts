import { isDeepStrictEqual } from 'node:util';
import { manifestFactInputs, readCurrentValueDerivations } from '../../../kernel/src/derivations/revalidate.ts';
import {
  createCommandReadContext, factId, isFactUnavailable, listFactsStatus, listLiveFactRows, parseManifest, readable,
  readAvailable, readCommandsLog, readFactCommandBirth, readFactOrigin, readFactRevHistory, readFactsWithRevs,
  revalidateManifest, type ConclusionTier, type ExternalSourceCheck, type FactId, type FactSnapshot, type LiveFactRow,
  type Manifest, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '../../../kernel/src/host-api.ts';
import { readLocalReceiptBases } from '../../../kernel/src/work/local-read-basis.ts';
import { studyTurn } from '../../../modules/activity/values.ts';
import type { StudyObjectWitness } from '../../../modules/activity/views/current-object.ts';
import { posttestSubmissionType } from '../../../modules/activity/views/retention-posttest.ts';
import { workbookAttempt, workbookAttemptType } from '../../../modules/activity/views/workbook-values.ts';
import { hypothesisStatus, managedUnderstanding, saveBeliefCommand, type memoryReceipt } from '../../../modules/companion/belief.ts';
import {
  ClaimInputError, claimType, claimValue, manageClaimCommand, matchesClaimEvidence, type ClaimRef,
} from '../../../modules/companion/claim.ts';
import {
  hiddenMemoryPurpose, manageMemoryAssertionCommand, memoryAssertion, memoryAssertionType,
} from '../../../modules/companion/memory-assertion.ts';
import { buildTurnMemoryLookupKeys, groupRecoveredTurnReceipts } from '../../../modules/companion/memory-slice.ts';
import {
  citationExcerpt, extractedUnderstanding, inferConclusionTier, isExtractedUnderstanding,
  reviewUnderstanding, understandingPresentation, understandingProjection, type ExtractedUnderstanding,
} from '../../../modules/companion/understanding.ts';
import { assetType } from '../../../modules/content/views/asset-contract.ts';
import { knowledgeEdgeType, parseKnowledgeEdge } from '../../../modules/content/views/knowledge-edge.ts';
import type { CalibrationSummary } from '../../../modules/learner/knowledge-mastery.ts';
import { projectQuietMasteryMirror, type MirrorPastWitness, type MirrorPresentWitness } from '../../../modules/learner/mastery-mirror.ts';
import type { RefusalBoundary } from '../../../modules/learner/views/cognition.ts';
import { DAY_MS } from '../../../modules/learner/views/mastery.ts';
import type { FlowGraphSnapshot } from '../../../modules/learner/views/record-flow.ts';
import { forecastType, type CognitionPriorBeliefMeta, type RetentionForecast } from '../../../modules/learner/views/retention.ts';
import {
  projectWeaknessAndErrorSummary, type WeaknessAndErrorSummaryView, type WeaknessErrorSample,
} from '../../../modules/learner/weakness-error-summary.ts';
import {
  computeFireCredit, projectFireFreshnessEdges, type SynthesisStepEvidence, type VerifiedPrereqEdge,
} from '../../../modules/plan/fire-credit.ts';
import { projectExamDayDecay, type ExamDecayNodeInput, type KnowledgeHubKind } from '../../../modules/plan/knowledge-graph-motif.ts';
import {
  projectMetacognitivePatterns, type MetacognitiveObservation, type MetacognitivePatternView,
} from '../../../modules/plan/metacognitive-patterns.ts';
import { planRule, planRuleType } from '../../../modules/plan/views/rules.ts';
import { microDrillDayFor } from '../../../modules/plan/views/micro-drill.ts';
import { hasRemoteExternalSource, verifyExternalSourceFact } from '../core/external-source-host.ts';
import { claimUndoToken, purpose as teachingPurpose, slotType, stableId } from '../core/identity.ts';
import { openObjectiveCitations } from '../core/studio-reads.ts';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { listMemoryHolds } from '../research/research-reads.ts';
import { purposeAllows, trySync } from '../research/research-shared.ts';
import { openUnderstandingCitations, readRadarTodo } from '../research/research-understanding.ts';
import { openHypothesisObject } from './current-learning-object.ts';

export type ConceptBeliefState = 'observed' | 'prior_belief' | 'unknown';
export type ConceptBeliefProfile = {
  readonly conceptId: FactId; readonly title: string; readonly beliefState: ConceptBeliefState;
  readonly priorBelief: CognitionPriorBeliefMeta | null; readonly stabilityDays: number | null;
  readonly retrievability: number | null; readonly crossingAt: string | null; readonly independentCount: number;
  readonly fireBadge: string | null; readonly examProjectedRetrievability: number | null;
  readonly examWillCrossBeforeTarget: boolean;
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

const LEARNER_PREFERENCE_TYPE = 'learner.preference';
const EMPTY_FLOW_SNAP: FlowGraphSnapshot = {
  factsById: new Map(), neighborsById: new Map(), upstreamById: new Map(), downstreamById: new Map(),
  onboardingTaggedIds: new Set(), attemptsByFact: new Map(), assessmentsByKey: new Map(),
  assertionsByRef: new Map(), turnsByRef: new Map(), feedbackByTurnId: new Map(),
  paperIdsByQuestion: new Map(), paperIdsByMaterial: new Map(),
};
const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const parseJsonInput = (v: unknown) => asRecord(typeof v === 'string' ? JSON.parse(v) : v);
const cmpKey = (a: string | bigint, b: string | bigint) => (a < b ? -1 : a > b ? 1 : 0);
const matchesRef = (fact: FactSnapshot | undefined, ref: { rev: number; accessEpoch: string }) =>
  Boolean(fact && fact.ref.rev === ref.rev && fact.accessEpoch === ref.accessEpoch);
const openFactWith = (read: Pick<ReadContext, 'fact'>, id: FactId) => readAvailable(() => read.fact(id, { mode: 'following' }));
const claimAction = (id: FactId, action: string, extra: Record<string, unknown> = {}): MemoryActionSpec => ({
  method: 'POST', path: `/api/memory/claims/${id}`, body: { action, ...extra },
});
const claimUndoAction = (id: FactId, undo_token: string): MemoryActionSpec => ({
  method: 'POST', path: `/api/memory/claims/${id}/undo`, body: { undo_token },
});
const claimBaseActions = (id: FactId, rev: Revision, accessEpoch: Tick) => ({
  correct: claimAction(id, 'correct', { rev, accessEpoch }),
  forget: claimAction(id, 'forget', { rev, accessEpoch }),
});
const claimTurn = (d: Record<string, unknown> | null): string | null => {
  const beliefTurn = (d?.belief as { turn?: unknown } | undefined)?.turn;
  if (typeof beliefTurn === 'string') return beliefTurn;
  const ev0 = Array.isArray(d?.evidence_refs) ? (d.evidence_refs[0] as { id?: unknown } | undefined)?.id : undefined;
  return typeof ev0 === 'string' ? ev0 : null;
};
const claimSupersedesId = (d: Record<string, unknown> | null): string | null => {
  const direct = (d?.supersedes as { id?: unknown } | undefined)?.id;
  if (typeof direct === 'string') return direct;
  const beliefSup = (d?.belief as { supersedes?: { id?: unknown } } | undefined)?.supersedes?.id;
  return typeof beliefSup === 'string' ? beliefSup : null;
};

export function collectSupersededClaimIds(
  live: readonly LiveFactRow[],
  options: { ownTurn?: string; ignoreEntry?: string; correctionBasisIds?: ReadonlySet<string> } = {},
) {
  const supersededByType = new Map<string, Set<string>>();
  for (const row of live) {
    if (options.ignoreEntry && row.id === options.ignoreEntry) continue;
    const d = asRecord(row.data);
    if (!d || (String(d.version) !== '1' && !('belief' in d))) continue;
    if (options.correctionBasisIds?.has(row.id) && d.action === 'correct' && d.origin === 'learner') continue;
    if (options.ownTurn !== undefined && claimTurn(d) === options.ownTurn) continue;
    const target = claimSupersedesId(d);
    if (!target) continue;
    let set = supersededByType.get(row.type);
    if (!set) supersededByType.set(row.type, (set = new Set()));
    set.add(target);
  }
  return supersededByType;
}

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
  const superseded = collectSupersededClaimIds(live, ownTurn !== undefined ? { ownTurn } : {}).get(type);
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

export async function checkMemoryClaimsCurrent(
  tx: ReadTransaction, ids: readonly string[], ownTurn?: string, ignoreEntry?: string, allowRetracted = false, type = claimType,
) {
  if (!ids.length) return true;
  const [statuses, live] = await Promise.all([listFactsStatus(tx, ids, type), listLiveFactRows(tx, { types: [type] })]);
  const valid = allowRetracted ? statuses : statuses.filter(r => r.retractedRev === null);
  if (valid.length !== ids.length) return false;
  const superseded = collectSupersededClaimIds(live, {
    ...(ownTurn !== undefined ? { ownTurn } : {}),
    ...(ignoreEntry !== undefined ? { ignoreEntry } : {}),
  }).get(type);
  return valid.every(r => !superseded?.has(r.id));
}

export function parseStoredClaim(value: unknown) {
  try {
    return claimValue(value);
  } catch (error) {
    if (!(error instanceof ClaimInputError)) throw error;
    return undefined;
  }
}

export async function readMemoryClaimOrigin(
  claim: NonNullable<ReturnType<typeof parseStoredClaim>>,
  open: (id: FactId) => Promise<FactSnapshot | undefined>,
) {
  const basis: FactSnapshot[] = [];
  let origin = claim;
  while (origin.version === 1 && origin.origin === 'learner' && origin.supersedes) {
    const expected = origin.supersedes;
    if (basis.length === 12 || basis.some(fact => fact.ref.id === expected.id)) return;
    const previous = await open(expected.id);
    if (!previous || !matchesRef(previous, expected) || previous.type !== claimType) return;
    const parsed = parseStoredClaim(previous.value);
    if (!parsed) return;
    basis.push(previous);
    origin = parsed;
  }
  return { origin, basis };
}

const hypothesisObjectFor = (tx: ReadTransaction, data: ExtractedUnderstanding, check: ExternalSourceCheck) =>
  openHypothesisObject(tx, data, () => true, async (fact: FactSnapshot) => {
    if (hasRemoteExternalSource()) await check(fact);
  });

async function openUnderstandingEvidence(tx: ReadTransaction, data: ExtractedUnderstanding, check: ExternalSourceCheck) {
  const objectBasis = data.belief ? await hypothesisObjectFor(tx, data, check) : [];
  if (!objectBasis) return null;
  const sources = data.belief
    ? await openObjectiveCitations(tx, data.evidence_refs, teachingPurpose, () => true)
    : await openUnderstandingCitations(tx, data.evidence_refs, 'storage');
  return sources.length === data.evidence_refs.length ? { objectBasis, sources } : null;
}

async function openEvidenceWith(
  tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, ref: ClaimRef, excerpt: string, start = 0,
) {
  const fact = await openFactWith(read, ref.id);
  if (!fact || !matchesClaimEvidence(fact, ref, excerpt, start)) return undefined;
  return (await readFactOrigin(tx, ref.id, ref.rev))?.author === 'learner' ? fact : undefined;
}

async function readGlassBoxOverview(
  tx: ReadTransaction,
  asOf: string,
  readStorage: Pick<ReadContext, 'fact'>,
  readTeaching: Pick<ReadContext, 'fact'>,
  overrides: {
    readonly weaknessSummary?: WeaknessAndErrorSummaryView;
    readonly metacognitivePatterns?: MetacognitivePatternView;
    readonly lastMirrorShownAt?: string;
  },
) {
  const nowMs = Date.parse(asOf) || Date.now();
  const [rows, derivations] = await Promise.all([
    listLiveFactRows(tx, {
      types: [assetType, knowledgeEdgeType, workbookAttemptType, posttestSubmissionType, planRuleType],
      order: 'changed_desc',
    }),
    readCurrentValueDerivations<RetentionForecast>(tx, forecastType, 64).catch(() => []),
  ]);
  const concepts = new Map<FactId, { title: string; entityKind: KnowledgeHubKind }>();
  const qConcepts = new Map<string, FactId[]>();
  const prereqEdges: VerifiedPrereqEdge[] = [];
  const attempts: { fact: FactSnapshot; attempt: ReturnType<typeof workbookAttempt> }[] = [];
  let examDate: string | undefined;
  const todayDay = microDrillDayFor(asOf);

  for (const row of rows) {
    const fact = await openFactWith(readStorage, row.id);
    if (!fact) continue;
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
        const list = qConcepts.get(edge.from.sourceUse.id) ?? [];
        if (!list.includes(edge.to.sourceUse.id)) list.push(edge.to.sourceUse.id);
        qConcepts.set(edge.from.sourceUse.id, list);
      } else if (edgeKind === 'prereq_of' || edgeKind === 'encompasses' || edgeKind === 'subskill_of') {
        const verified = Boolean(edge.verification && (await openFactWith(readStorage, edge.verification.id)));
        prereqEdges.push({
          edgeId: fact.ref.id, fromConceptId: edge.from.sourceUse.id, toConceptId: edge.to.sourceUse.id,
          kind: edgeKind, verified, ...(edge.weight !== undefined ? { weight: edge.weight } : {}),
        });
      }
    } else if (fact.type === planRuleType) {
      const rule = trySync(() => planRule(fact.value));
      if (rule?.kind === 'exam' && rule.date >= todayDay && (!examDate || rule.date < examDate)) examDate = rule.date;
    } else if (fact.type === workbookAttemptType || fact.type === posttestSubmissionType) {
      const parsed = trySync(() => workbookAttempt(fact.value));
      if (parsed) attempts.push({ fact, attempt: parsed });
    }
  }

  const forecasts = new Map<FactId, {
    beliefState: ConceptBeliefState; priorBelief: CognitionPriorBeliefMeta | null;
    retrievability: number | null; stabilityDays: number | null; crossingAt: string | null;
  }>();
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
      forecasts.set(kcId, {
        beliefState: 'observed', priorBelief: null, retrievability: est.probability,
        stabilityDays: typeof est.stabilityDays === 'number' && Number.isFinite(est.stabilityDays) ? est.stabilityDays : null,
        crossingAt: est.crossingAt ?? null,
      });
    } else if (est.kind === 'unknown' && est.priorBelief) {
      forecasts.set(kcId, {
        beliefState: 'prior_belief', priorBelief: est.priorBelief,
        retrievability: est.priorBelief.probability ?? null, stabilityDays: null, crossingAt: null,
      });
    }
  }

  const conceptLabels = Object.fromEntries([...concepts.entries()].map(([id, c]) => [id, c.title]));
  const stats = new Map<FactId, {
    count: number; latestAt: number; latestOutcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
    refs: { id: string; rev: number; href?: string }[];
  }>();
  const fireEvidence: SynthesisStepEvidence[] = [];
  const pastWitnesses: MirrorPastWitness[] = [];
  const presentWitnesses: MirrorPresentWitness[] = [];
  const weaknessSamples: WeaknessErrorSample[] = [];
  const metaObservations: MetacognitiveObservation[] = [];

  for (const { fact, attempt } of attempts) {
    const rawHelp = typeof asRecord(fact.value)?.helpLevel === 'string' ? String(asRecord(fact.value)!.helpLevel) : 'independent';
    const fbByItem = new Map(attempt.feedback.map(f => [f.questionId, f]));
    const submittedMs = Date.parse(attempt.submittedAt) || 0;
    const href = `/papers/${attempt.paperId}`;
    for (const q of attempt.paper.questions) {
      const linked = qConcepts.get(q.sourceQuestionRef?.id ?? q.id) ?? [];
      if (!linked.length) continue;
      const fb = fbByItem.get(q.id);
      const outcome = fb?.result === 'correct' || fb?.result === 'incorrect' || fb?.result === 'partial' ? fb.result : 'unknown';
      const itemHelp = asRecord(fb)?.helpLevel;
      const helpStr = typeof itemHelp === 'string' ? itemHelp : rawHelp;
      const helpLevel = helpStr.includes('solution') ? 'solution_seen' : helpStr.includes('hint') ? 'hinted' : 'independent';
      const excerpt = (q.prompt || attempt.paper.title || '').trim();
      const workRefId = `${fact.ref.id}:${q.id}`;
      for (const cid of linked) {
        const title = concepts.get(cid)?.title ?? cid;
        const st = stats.get(cid) ?? { count: 0, latestAt: -1, latestOutcome: 'unknown', refs: [] };
        if (helpLevel === 'independent' && outcome !== 'unknown') {
          st.count += 1;
          if (submittedMs >= st.latestAt) {
            st.latestAt = submittedMs;
            st.latestOutcome = outcome;
          }
        }
        if (st.refs.length < 4 && !st.refs.some(r => r.id === fact.ref.id && r.rev === fact.ref.rev))
          st.refs.push({ id: fact.ref.id, rev: fact.ref.rev, href });
        stats.set(cid, st);
        fireEvidence.push({ submissionId: fact.ref.id, conceptId: cid, conceptLabel: title, outcome, helpLevel, stepIds: [q.id] });
        weaknessSamples.push({
          evidenceRef: { id: fact.ref.id, rev: fact.ref.rev, itemId: q.id, href }, occurredAt: attempt.submittedAt,
          outcome, conceptId: cid, helpLevel, ...(fb?.errorStage ? { errorStage: fb.errorStage } : {}),
        });
        metaObservations.push({
          id: workRefId, attemptId: fact.ref.id, itemId: q.id, paperId: attempt.paperId,
          conceptId: cid, conceptTitle: title, verdict: outcome, helpLevel, occurredAt: attempt.submittedAt,
          ...(fb?.errorStage ? { errorStage: fb.errorStage } : {}), ...(excerpt ? { promptExcerpt: excerpt } : {}),
        });
        if (outcome === 'incorrect' || outcome === 'partial') {
          pastWitnesses.push({
            workRefId, conceptId: cid, conceptTitle: title, occurredAt: attempt.submittedAt, stuckExcerpt: excerpt || title, href,
          });
        } else if (outcome === 'correct' && helpLevel === 'independent') {
          presentWitnesses.push({
            workRefId, conceptId: cid, occurredAt: attempt.submittedAt, independentStepExcerpt: excerpt || title, unprompted: true, href,
          });
        }
      }
    }
  }

  const fireSummary = computeFireCredit({ edges: prereqEdges, evidence: fireEvidence, conceptLabels });
  const fireEdges = projectFireFreshnessEdges(fireSummary, prereqEdges);
  const fireCreditByPrereq = new Map(fireSummary.credits.map(c => [c.prereqConceptId, c]));
  const fireBadgeByPrereq = new Map(fireEdges.map(e => [e.prereqConceptId, e.badgeLabel]));
  const decayInputs: ExamDecayNodeInput[] = [];
  const drafts = [...new Set<FactId>([...concepts.keys(), ...forecasts.keys()])].map(id => {
    const fc = forecasts.get(id);
    const st = stats.get(id);
    const credit = fireCreditByPrereq.get(id);
    const beliefState: ConceptBeliefState =
      fc?.beliefState === 'observed' || (st?.count ?? 0) > 0 ? 'observed'
        : fc?.beliefState === 'prior_belief' || credit ? 'prior_belief' : 'unknown';
    const priorBelief: CognitionPriorBeliefMeta | null =
      beliefState === 'prior_belief'
        ? (fc?.priorBelief ?? {
            priorReason: 'fire',
            probability: Number(Math.min(0.85, Math.max(0.35, credit!.implicitCredit)).toFixed(4)),
            basisRefs: credit!.sources.map(s => ({ id: s.submissionId, rev: 1 })),
          })
        : null;
    const retrievability = fc?.retrievability ?? priorBelief?.probability ?? null;
    let stabilityDays = fc?.stabilityDays ?? null;
    if (stabilityDays === null && fc?.crossingAt && retrievability !== null && retrievability > 0.7) {
      const deltaDays = (Date.parse(fc.crossingAt) - nowMs) / DAY_MS;
      const denom = -Math.log(0.7 / retrievability);
      if (deltaDays > 0 && denom > 0) stabilityDays = Number((deltaDays / denom).toFixed(1));
    }
    const status: 'steady' | 'fading' | 'fragile' | 'unknown' =
      beliefState !== 'observed' ? 'unknown'
        : st?.latestOutcome === 'incorrect' ? 'fragile'
          : retrievability !== null && retrievability < 0.6 ? 'fading' : 'steady';
    const info = concepts.get(id);
    decayInputs.push({
      id, title: info?.title ?? id, entityKind: info?.entityKind ?? 'concept',
      status, retrievability, stabilityDays, crossingAt: fc?.crossingAt ?? null,
    });
    return {
      conceptId: id, title: info?.title ?? id, beliefState, priorBelief, stabilityDays, retrievability,
      crossingAt: fc?.crossingAt ?? null, independentCount: st?.count ?? 0,
      fireBadge: fireBadgeByPrereq.get(id) ?? null, evidenceRefs: st?.refs ?? [], status,
    };
  });

  const examTargetDate = examDate ? `${examDate}T09:00:00.000Z` : new Date(nowMs + 14 * DAY_MS).toISOString();
  const examDecay = projectExamDayDecay(decayInputs, examTargetDate, asOf);
  const decayById = new Map(examDecay.nodes.map(n => [n.id, n]));
  const conceptProfiles: ConceptBeliefProfile[] = drafts.map(({ status: _s, ...d }) => ({
    ...d,
    examProjectedRetrievability: decayById.get(d.conceptId)?.projectedRetrievability ?? null,
    examWillCrossBeforeTarget: decayById.get(d.conceptId)?.willCrossBeforeTarget ?? false,
  }));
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

export async function readMemoryOverview(
  tx: ReadTransaction,
  asOf: string,
  { readStorage, readTeaching, check, calibration, weaknessSummary, metacognitivePatterns, lastMirrorShownAt }: {
    readonly readStorage: Pick<ReadContext, 'fact'>; readonly readTeaching: Pick<ReadContext, 'fact'>;
    readonly check: ExternalSourceCheck; readonly calibration: CalibrationSummary;
    readonly weaknessSummary?: WeaknessAndErrorSummaryView; readonly metacognitivePatterns?: MetacognitivePatternView;
    readonly lastMirrorShownAt?: string;
  },
) {
  const now = Date.parse(asOf);
  const maybeRevoke = (src: FactSnapshot): MemoryRevokeSourceAction[] =>
    src.type === 'activity.studyTurn' && !src.purpose.includes('all') && studyTurn(src.value).caseId === 'companion'
      ? [{
          sourceId: src.ref.id, method: 'POST', path: `/api/memory/claims/sources/${src.ref.id}/revoke`,
          body: { expectedRev: src.ref.rev, purpose: 'teaching' },
        }]
      : [];

  const [claimRows, preferenceRows, assertionRows] = await Promise.all([
    queryCurrentMemoryClaims(tx, { learner: true }),
    listLiveFactRows(tx, { types: [LEARNER_PREFERENCE_TYPE], order: 'created_desc', limit: 50 }),
    listLiveFactRows(tx, { types: [memoryAssertionType], order: 'changed_desc', limit: 64 }),
  ]);

  const birthCommands = new Map<string, string>();
  await Promise.all(
    claimRows.slice(0, 50).map(async ({ id }) => {
      const birth = await readFactCommandBirth(tx, id, { rev: 1, commandTypes: [manageClaimCommand, saveBeliefCommand] });
      if (birth) birthCommands.set(id, birth.commandId);
    }),
  );

  const categories: Record<MemoryCategory, MemoryOverviewItem[]> = { preference: [], claim: [], state: [], refusal: [] };
  const stickyDirectives: MemoryOverviewItem[] = [];

  for (const { id, tick } of claimRows.slice(0, 50)) {
    const fact = await openFactWith(readStorage, id);
    const parsed = fact ? parseStoredClaim(fact.value) : undefined;
    if (!fact || !parsed || (parsed.version === 1 && parsed.action === 'forget')) continue;
    const provenance = await readMemoryClaimOrigin(parsed, sourceId => openFactWith(readStorage, sourceId));
    if (!provenance) continue;
    const { origin } = provenance;

    const basis: MemoryBasisEntry[] = [];
    const revokeSources: MemoryRevokeSourceAction[] = [];
    let valid = true;
    if (parsed.version === 0) {
      const src = parsed.source ? await openEvidenceWith(tx, readTeaching, parsed.source, parsed.quote, 0) : undefined;
      if (!parsed.source || !src) continue;
      basis.push({ kind: 'turn-quote', ...parsed.source, excerpt: parsed.quote, start: 0 });
      revokeSources.push(...maybeRevoke(src));
    } else {
      if (parsed.scope.kind === 'object') {
        for (const ref of parsed.scope.basis) {
          const obj = await openFactWith(readTeaching, ref.id);
          if (!obj || !matchesRef(obj, ref) || !(await readable(() => verifyExternalSourceFact(tx, obj, 'storage', check, true)))) {
            valid = false;
            break;
          }
          basis.push({ kind: 'scope-object', ...ref, type: obj.type });
        }
      }
      if (!valid) continue;
      const sourceRefs =
        origin.version === 0 ? (origin.source ? [{ ...origin.source, excerpt: origin.quote, start: 0 }] : []) : origin.evidence_refs;
      for (const ref of sourceRefs) {
        const src = await openEvidenceWith(tx, readTeaching, ref, ref.excerpt, ref.start);
        if (!src) {
          valid = false;
          break;
        }
        basis.push({ kind: 'turn-quote', id: ref.id, rev: ref.rev, accessEpoch: ref.accessEpoch, excerpt: ref.excerpt, start: ref.start });
        revokeSources.push(...maybeRevoke(src));
      }
      if (!valid) continue;
      if (parsed.origin === 'learner' && !basis.length) basis.push({ kind: 'learner-declaration', ...claimWitness(fact) });
    }

    const category: MemoryCategory = parsed.version === 0 ? 'claim' : (parsed.category as MemoryCategory);
    const validUntil = parsed.version === 0 ? null : parsed.valid_until;
    const expired = validUntil !== null && Number.isFinite(now) && Date.parse(validUntil) <= now;
    const birthCommand = fact.ref.rev === 1 ? birthCommands.get(fact.ref.id) : undefined;
    const undoToken = birthCommand ? claimUndoToken(birthCommand, fact.ref.id) : undefined;
    const item: MemoryOverviewItem = {
      ...claimWitness(fact), factType: claimType, category,
      text: parsed.version === 0 ? parsed.quote : parsed.text,
      origin: parsed.version === 0 ? 'turn' : (parsed.origin as 'turn' | 'learner'),
      authority: parsed.version === 1 && parsed.authority ? parsed.authority : null,
      sticky: parsed.version === 0 ? true : parsed.sticky,
      scope: parsed.version === 0
        ? { kind: 'unknown' }
        : parsed.scope.kind === 'object' ? { kind: 'object', object: parsed.scope.object } : parsed.scope,
      validUntil, expired,
      mayTeach:
        !expired && purposeAllows(fact.purpose, 'teaching') &&
        (parsed.version === 0 ||
          (parsed.scope.kind === 'general' &&
            (parsed.refusal?.reopen_condition.kind !== 'at' || parsed.refusal.reopen_condition.at > asOf))),
      refusal: parsed.version === 1 && parsed.refusal ? parsed.refusal : null,
      recordedTick: tick, basis,
      actions: {
        ...claimBaseActions(fact.ref.id, fact.ref.rev, fact.accessEpoch),
        ...(undoToken ? { undo: claimUndoAction(fact.ref.id, undoToken) } : {}),
        ...(revokeSources.length ? { revokeSources } : {}),
      },
    };
    categories[category].push(item);
    if (!expired && (item.sticky || item.authority === 'directive')) stickyDirectives.push(item);
  }

  for (const row of preferenceRows) {
    const fact = await openFactWith(readStorage, row.id);
    if (!fact || fact.type !== LEARNER_PREFERENCE_TYPE) continue;
    const projected = trySync(() => understandingProjection(fact));
    if (!projected || typeof projected.text !== 'string') continue;
    const item: MemoryOverviewItem = {
      ...claimWitness(fact), factType: LEARNER_PREFERENCE_TYPE, category: 'preference', text: projected.text,
      origin: 'learner', authority: 'directive', sticky: true, scope: projected.scope, validUntil: null, expired: false,
      refusal: null, recordedTick: row.createdTick,
      mayTeach: purposeAllows(fact.purpose, 'teaching') && !Object.keys(projected.scope ?? {}).length,
      basis: [{ kind: 'learner-declaration', ...claimWitness(fact) }],
      actions: {},
    };
    categories.preference.push(item);
    stickyDirectives.push(item);
  }

  const hypotheses: MemoryHypothesisItem[] = [];
  for (const row of assertionRows) {
    const fact = await openFactWith(readStorage, row.id);
    if (!fact || fact.type !== memoryAssertionType) continue;
    if (isExtractedUnderstanding(fact.value)) {
      const data = trySync(() => extractedUnderstanding(fact.value));
      if (!data || data.belief?.forgotten) continue;
      if (data.belief && !(await checkMemoryClaimsCurrent(tx, [row.id], undefined, undefined, true, memoryAssertionType))) continue;
      const evidence = await openUnderstandingEvidence(tx, data, check);
      if (!evidence) continue;
      const { objectBasis, sources } = evidence;
      const managed = managedUnderstanding(fact.ref.id, data, sources);
      if (managed.evidenceState !== 'current' || managed.understanding.text === null) continue;
      const reviewResult = reviewUnderstanding(fact.ref.id, data, sources);
      const history: string[] = [];
      for (let rev = fact.ref.rev - 1; rev > 0 && rev >= fact.ref.rev - 3 && data.sticky; rev -= 1) {
        try {
          const previous = await readStorage.fact(row.id, { mode: 'pinned', rev: rev as Revision });
          const hist = extractedUnderstanding(previous.value);
          if (hist.text === data.text || hist.belief?.forgotten || history.includes(hist.text)) continue;
          if (await openUnderstandingEvidence(tx, hist, check)) history.push(hist.text);
        } catch (error) {
          if (!isFactUnavailable(error) && !(error instanceof ClaimInputError)) throw error;
        }
      }
      hypotheses.push({
        ...claimWitness(fact), factType: memoryAssertionType, kind: understandingPresentation(data, sources),
        status: data.belief ? hypothesisStatus(data) : data.sticky ? 'learner-corrected' : 'tentative',
        text: managed.understanding.text, recordedTick: row.changedTick,
        ...(history.length ? { history } : {}), scope: data.scope, sticky: data.sticky, ttl: data.ttl,
        conclusionTier: inferConclusionTier({
          kind: data.kind, sticky: data.sticky, evidence_refs: data.evidence_refs,
          ...(data.conclusion_tier ? { conclusion_tier: data.conclusion_tier } : {}),
        }),
        cognitiveState: data.cognitive_state ?? (hypothesisStatus(data) === 'disputed' ? 'disputed' : 'active'),
        provenanceLabel: data.sticky ? '本人声明' : data.evidence_refs.some(r => Boolean(r.span)) ? '对话确认' : 'AI 实证推断',
        sourceIds: data.source_ids ?? [...new Set(data.evidence_refs.map(r => r.id))],
        review: reviewResult.kind === 'value' ? reviewResult.value.outcome.kind : 'unknown',
        basis: [
          ...data.evidence_refs.map((ref, idx) => ({
            kind: 'activity-citation' as const, id: ref.id, rev: ref.rev, accessEpoch: ref.accessEpoch,
            anchor: ref.anchor, direction: ref.direction, excerpt: citationExcerpt(sources[idx]!, ref) ?? ref.excerpt ?? '',
          })),
          ...objectBasis.map(item => ({
            kind: 'scope-object' as const, id: factId(item.id), rev: item.rev as Revision,
            accessEpoch: item.epoch as Tick, type: item.type,
          })),
        ],
        actions: {
          ...claimBaseActions(fact.ref.id, fact.ref.rev, fact.accessEpoch),
          toggleSticky: claimAction(fact.ref.id, 'toggle_sticky', {
            rev: fact.ref.rev, accessEpoch: fact.accessEpoch, sticky: !data.sticky,
          }),
          masteredMute: claimAction(fact.ref.id, 'mastered_mute'),
          ...(!data.sticky && data.undo_token ? { undo: claimUndoAction(fact.ref.id, data.undo_token) } : {}),
        },
      });
    } else {
      const legacy = trySync(() => memoryAssertion(fact.value));
      if (!legacy) continue;
      const basis: MemoryBasisEntry[] = [];
      let allOpen = true;
      for (const ref of legacy.evidence) {
        if (!matchesRef(await openFactWith(readStorage, ref.id), ref)) {
          allOpen = false;
          break;
        }
        basis.push({
          kind: 'activity-citation', id: ref.id, rev: ref.rev, accessEpoch: ref.accessEpoch,
          anchor: ref.itemId, direction: ref.direction, excerpt: '',
        });
      }
      if (!allOpen) continue;
      hypotheses.push({
        ...claimWitness(fact), factType: memoryAssertionType, kind: 'observation', status: 'learner-corrected',
        text: legacy.text, recordedTick: row.changedTick, scope: legacy.scope, sticky: true,
        ttl: legacy.scope.validUntil ?? null, review: 'unknown', basis,
        actions: claimBaseActions(row.id, fact.ref.rev, fact.accessEpoch),
      });
    }
  }

  stickyDirectives.sort((l, r) => cmpKey(BigInt(r.recordedTick), BigInt(l.recordedTick)) || r.id.localeCompare(l.id));

  const nowMs = Date.parse(asOf) || Date.now();
  const heldTargets = await listMemoryHolds(tx);
  const pbRows = (await listLiveFactRows(tx, { types: ['learner.playbook'], order: 'changed_desc' }))
    .filter(r => {
      const w = asRecord(r.data)?.withdrawn;
      return w !== true && w !== 'true';
    })
    .slice(0, 32);

  const playbooks = pbRows.map(r => {
    const d = asRecord(r.data) ?? {};
    const steps = Array.isArray(d.strategy_steps) ? d.strategy_steps.filter((s): s is string => typeof s === 'string') : [];
    const counterexamples = Array.isArray(d.counterexamples) ? d.counterexamples.filter((s): s is string => typeof s === 'string') : [];
    const statusRaw = typeof d.status === 'string' ? d.status : 'candidate';
    const status = (
      statusRaw === 'anti_pattern' || statusRaw === 'retired' || counterexamples.length > 0
        ? 'anti_pattern' : statusRaw === 'verified' ? 'verified' : 'candidate'
    ) as 'verified' | 'anti_pattern' | 'candidate';
    const reflection = asRecord(d.reflection) ?? {};
    return {
      id: r.id, rev: r.currentRev as Revision,
      strategyId: typeof d.strategyId === 'string' && d.strategyId.trim() ? d.strategyId.trim() : r.id.slice(0, 8),
      steps, counterexamples, status, rationale: typeof reflection.rationale === 'string' ? reflection.rationale : '',
      provenanceLabel: status === 'verified' ? 'AI 实证推断' : status === 'anti_pattern' ? '反面教训' : '候选讲法',
      conclusionTier: 'deductive' as const, held: heldTargets.has(r.id),
    };
  });
  const rules = [...categories.preference, ...categories.refusal, ...categories.claim, ...categories.state.filter(s => !s.expired)].map(
    item => ({
      ...item,
      provenanceLabel: item.origin === 'learner' ? '本人声明' : '对话确认',
      remainingTtlMs: item.validUntil ? Math.max(0, Date.parse(item.validUntil) - nowMs) : null,
    }),
  );
  const glassBox = await readGlassBoxOverview(tx, asOf, readStorage, readTeaching, {
    ...(weaknessSummary ? { weaknessSummary } : {}),
    ...(metacognitivePatterns ? { metacognitivePatterns } : {}),
    ...(lastMirrorShownAt ? { lastMirrorShownAt } : {}),
  });
  return { asOf, categories, stickyDirectives, hypotheses, lanes: { rules, growth: hypotheses, playbooks }, calibration, ...glassBox };
}

export async function readActiveMisconceptionConceptIds(
  tx: ReadTransaction, readStorage: Pick<ReadContext, 'fact'>, check: ExternalSourceCheck,
): Promise<ReadonlySet<string>> {
  const active = new Set<string>();
  const rows = (await listLiveFactRows(tx, { types: [memoryAssertionType], order: 'changed_desc' }))
    .filter(r => {
      const d = asRecord(r.data);
      return Boolean(d && String(d.version) === '2' && d.kind === 'misconception' && 'belief' in d);
    })
    .slice(0, 64);
  for (const row of rows) {
    const fact = await openFactWith(readStorage, row.id);
    const data = fact ? trySync(() => extractedUnderstanding(fact.value)) : undefined;
    if (!fact || !data || !data.belief || data.belief.forgotten || data.scope.kind !== 'object') continue;
    if (!(await checkMemoryClaimsCurrent(tx, [row.id], undefined, undefined, true, memoryAssertionType))) continue;
    if (hypothesisStatus(data) === 'disputed') continue;
    const evidence = await openUnderstandingEvidence(tx, data, check);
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
export const openClaimEvidence = (tx: ReadTransaction, ref: ClaimRef, excerpt: string, start = 0) =>
  openEvidenceWith(tx, createCommandReadContext(tx, teachingPurpose), ref, excerpt, start);

export async function managedClaimEvidence(tx: ReadTransaction, claim: ReturnType<typeof parseStoredClaim>) {
  if (!claim) return 'unknown';
  if (claim.version === 0) return 'unavailable';
  if (claim.scope.kind === 'object') {
    for (const ref of claim.scope.basis) if (!matchesRef(await openClaimFact(tx, ref.id), ref)) return 'unavailable';
  }
  for (const ref of claim.evidence_refs) if (!(await openClaimEvidence(tx, ref, ref.excerpt, ref.start))) return 'unavailable';
  return claim.evidence_refs.length ? 'current' : 'unknown';
}

export async function teachingMemoryBasis(
  tx: ReadTransaction, manifest: Manifest, turn: string, maySend: WorkspaceSourceRecipient = () => true,
) {
  if ((await revalidateManifest(tx, manifest)).kind !== 'valid') return;
  const turns = new Set([turn]);
  const facts = await manifestFactInputs(tx, manifest.inputs, (type, key) => {
    if (type === slotType) turns.add(key);
  });
  const auto = await readLocalReceiptBases<readonly { id: string }[]>(tx, [...turns], 'local:learning-memory', 'refs');
  const held = auto.some(Array.isArray) && (await listMemoryHolds(tx));
  if (held && auto.flatMap(refs => refs ?? []).some(({ id }) => held.has(id))) return;
  type TodoBasis = NonNullable<Awaited<ReturnType<typeof readRadarTodo>>>['basis'];
  const receipts = await readLocalReceiptBases<TodoBasis>(tx, [...turns], 'local:read_learner_radar', 'todoBasis');
  for (const basis of receipts) if (!basis?.id || !isDeepStrictEqual(basis, (await readRadarTodo(tx, maySend, basis.id))?.basis)) return;

  const uniquePairs = [...new Map(facts.map(f => [`${f.id}:${f.rev}`, f])).values()];
  const uniqueIds = [...new Set(uniquePairs.map(f => f.id))];
  const [statuses, live] = await Promise.all([
    listFactsStatus(tx, uniqueIds),
    listLiveFactRows(tx, { types: [claimType, memoryAssertionType] }),
  ]);
  const statusById = new Map(statuses.filter(s => s.type === claimType || s.type === memoryAssertionType).map(s => [s.id, s]));
  const liveById = new Map(live.map(row => [row.id, row]));
  const supersededByType = collectSupersededClaimIds(live, { ownTurn: turn, correctionBasisIds: new Set(uniqueIds) });
  const storage = createCommandReadContext(tx, 'storage');

  const ids = new Set<string>();
  const objects: StudyObjectWitness[] = [];
  for (const input of uniquePairs) {
    const status = statusById.get(input.id);
    if (!status) continue;
    if (supersededByType.get(status.type)?.has(input.id)) return;
    ids.add(input.id);
    const liveRow = liveById.get(input.id);
    const data =
      liveRow && liveRow.currentRev === input.rev
        ? liveRow.data
        : (await readAvailable(() => storage.fact(input.id, { mode: 'pinned', rev: input.rev as Revision })))?.value;
    const obj = asRecord(data);
    if (obj && 'belief' in obj && (obj.scope as { kind?: unknown } | undefined)?.kind === 'object') {
      const basis = await openHypothesisObject(tx, extractedUnderstanding(data), maySend);
      if (!basis) return;
      objects.push(...basis);
    }
  }
  return { ids, objects, usesRadarTodo: receipts.length > 0 };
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

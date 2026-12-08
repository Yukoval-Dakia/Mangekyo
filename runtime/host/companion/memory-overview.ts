import { isDeepStrictEqual } from 'node:util';
import { manifestFactInputs, readCurrentValueDerivations } from '../../../kernel/src/derivations/revalidate.ts';
import {
  createCommandReadContext, FactNotFoundError, factId, isFactUnavailable, listFactsStatus, listLiveFactRows,
  parseManifest, readable, readAvailable, readFactCommandBirth, readFactOrigin, revalidateManifest,
  type ConclusionTier, type ExternalSourceCheck, type FactId, type FactSnapshot, type LiveFactRow,
  type Manifest, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '../../../kernel/src/host-api.ts';
import { readLocalReceiptBases } from '../../../kernel/src/work/local-read-basis.ts';
import type { StudyObjectWitness } from '../../../modules/activity/views/current-object.ts';
import { posttestSubmissionType } from '../../../modules/activity/views/retention-posttest.ts';
import { studyTurn } from '../../../modules/activity/values.ts';
import { workbookAttempt, workbookAttemptType } from '../../../modules/activity/views/workbook-values.ts';
import { hypothesisStatus, managedUnderstanding, saveBeliefCommand, type memoryReceipt } from '../../../modules/companion/belief.ts';
import {
  claimType, claimValue, ClaimInputError, manageClaimCommand, matchesClaimEvidence, type ClaimRef,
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
import { planRule, planRuleType } from '../../../modules/plan/rules.ts';
import { microDrillDayFor } from '../../../modules/plan/views/micro-drill.ts';
import { hasRemoteExternalSource, verifyExternalSourceFact } from '../core/external-source-host.ts';
import { claimUndoToken, purpose as teachingPurpose, slotType, stableId } from '../core/identity.ts';
import { openObjectiveCitations } from '../core/studio-reads.ts';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { listMemoryHolds } from '../research/research-reads.ts';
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
type MemoryHypothesisItem = {
  readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick; readonly factType: 'companion.memoryAssertion';
  readonly kind: string; readonly status: string; readonly text: string; readonly recordedTick: Tick;
  readonly history?: readonly string[]; readonly scope: unknown; readonly sticky: boolean; readonly ttl: string | null;
  readonly conclusionTier?: ConclusionTier; readonly cognitiveState?: string; readonly provenanceLabel?: string;
  readonly sourceIds?: readonly string[]; readonly review: 'supported' | 'contradicted' | 'unresolved' | 'unknown';
  readonly basis: readonly MemoryBasisEntry[]; readonly actions: MemoryItemActions;
};
const EMPTY_FLOW_SNAP: FlowGraphSnapshot = {
  factsById: new Map(), neighborsById: new Map(), upstreamById: new Map(), downstreamById: new Map(),
  onboardingTaggedIds: new Set(), attemptsByFact: new Map(), assessmentsByKey: new Map(),
  assertionsByRef: new Map(), turnsByRef: new Map(), feedbackByTurnId: new Map(),
  paperIdsByQuestion: new Map(), paperIdsByMaterial: new Map(),
};

type MemoryCategory = 'preference' | 'claim' | 'state' | 'refusal';
type MemoryActionSpec = { readonly method: 'POST'; readonly path: string; readonly body: Record<string, unknown> };
type MemoryRevokeSourceAction = MemoryActionSpec & { readonly sourceId: FactId };
type MemoryBasisEntry =
  | {
      readonly kind: 'turn-quote'; readonly id: FactId; readonly rev: Revision;
      readonly accessEpoch: Tick; readonly excerpt: string; readonly start: number;
    }
  | { readonly kind: 'scope-object'; readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick; readonly type?: string }
  | {
      readonly kind: 'activity-citation'; readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick;
      readonly anchor: string; readonly direction: 'support' | 'contradict' | 'unresolved'; readonly excerpt: string;
    }
  | { readonly kind: 'learner-declaration'; readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick };
type MemoryItemActions = {
  readonly correct?: MemoryActionSpec; readonly forget?: MemoryActionSpec; readonly undo?: MemoryActionSpec;
  readonly toggleSticky?: MemoryActionSpec; readonly masteredMute?: MemoryActionSpec;
  readonly revokeSources?: readonly MemoryRevokeSourceAction[];
};
type MemoryOverviewItem = {
  readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick; readonly factType: 'companion.claim' | 'learner.preference';
  readonly category: MemoryCategory; readonly text: string; readonly origin: 'turn' | 'learner';
  readonly authority: 'directive' | null; readonly sticky: boolean; readonly scope: unknown;
  readonly validUntil: string | null; readonly expired: boolean; readonly mayTeach: boolean;
  readonly refusal: RefusalBoundary | null; readonly recordedTick: Tick;
  readonly basis: readonly MemoryBasisEntry[]; readonly actions: MemoryItemActions;
};
export type MemoryOverviewResponse = Awaited<ReturnType<typeof readMemoryOverview>>;

const LEARNER_PREFERENCE_TYPE = 'learner.preference';
const tryParse = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};
const claimAction = (id: FactId, action: string, extra: Record<string, unknown> = {}): MemoryActionSpec => ({
  method: 'POST', path: `/api/memory/claims/${id}`, body: { action, ...extra },
});
const claimBaseActions = (id: FactId, rev: Revision, accessEpoch: Tick) => ({
  correct: claimAction(id, 'correct', { rev, accessEpoch }),
  forget: claimAction(id, 'forget', { rev, accessEpoch }),
});
const unavailable = (error: unknown) => error instanceof FactNotFoundError || isFactUnavailable(error);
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
    const d = row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : null;
    if (!d || (String(d.version) !== '1' && !('belief' in d))) continue;
    if (options.correctionBasisIds?.has(row.id) && d.action === 'correct' && d.origin === 'learner') continue;
    if (options.ownTurn !== undefined && claimTurn(d) === options.ownTurn) continue;
    const target = claimSupersedesId(d);
    if (!target) continue;
    const set = supersededByType.get(row.type) ?? supersededByType.set(row.type, new Set()).get(row.type)!;
    set.add(target);
  }
  return supersededByType;
}

export async function readHiddenAssertionUndo(tx: ReadTransaction, id: string, accepts: (commandId: string) => boolean) {
  const {
    rows: [hidden],
  } = await tx.query<{ rev: number; epoch: string; commandId: string; purposes: string[] }>(
    `
    SELECT f.current_rev AS rev, f.access_epoch::text AS epoch, r.command_id AS "commandId", p.purpose AS purposes
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    JOIN fact_revs p ON (p.learner_id,p.fact_id,p.rev)=(f.learner_id,f.id,f.current_rev-1)
    JOIN commands c ON (c.learner_id,c.id)=(f.learner_id,r.command_id)
    WHERE f.learner_id=$1 AND f.id=$2 AND f.type=$3 AND f.purpose=ARRAY[$4]::text[] AND f.retracted_rev IS NULL
      AND c.type=$5 AND c.input#>>'{input,action}'='hide-for-undo' AND c.state='done'
      AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)`,
    [tx.learner, id, memoryAssertionType, hiddenMemoryPurpose, manageMemoryAssertionCommand],
  );
  if (!hidden || !accepts(hidden.commandId)) return;
  return { action: 'restore-hidden', id, rev: hidden.rev, accessEpoch: hidden.epoch, purposes: hidden.purposes };
}

export async function queryCurrentMemoryClaims(
  tx: ReadTransaction,
  options: {
    ownTurn?: string | undefined;
    management?: boolean;
    query?: string;
    before?: string;
    learner?: boolean;
    type?: string;
  },
) {
  const { ownTurn, management, query, before, learner, type = claimType } = options;
  const live = await listLiveFactRows(tx, { types: [type], order: 'created_desc_id_desc' });
  const superseded = collectSupersededClaimIds(live, ownTurn !== undefined ? { ownTurn } : {}).get(type);
  const needle = query?.toLowerCase();
  const filtered = live.filter(row => {
    const d = row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : null;
    if (type !== claimType && (!d || !('belief' in d))) return false;
    if (ownTurn !== undefined && claimTurn(d) === ownTurn) return false;
    if (superseded?.has(row.id)) return false;
    if (
      needle !== undefined &&
      !String(d?.text ?? d?.quote ?? '')
        .toLowerCase()
        .includes(needle)
    )
      return false;
    if (before !== undefined && !(row.id < before)) return false;
    if (!learner) {
      const beliefForgotten = (d?.belief as { forgotten?: unknown } | undefined)?.forgotten;
      if (d?.action === 'forget' || beliefForgotten === true || String(beliefForgotten) === 'true') return false;
      if (!row.purpose.includes('teaching') && !row.purpose.includes('all')) return false;
    }
    return true;
  });
  if (learner) filtered.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return filtered.slice(0, learner || management ? 51 : 24).map(row => ({ id: row.id as ClaimRef['id'], tick: row.createdTick }));
}

export async function checkMemoryClaimsCurrent(
  tx: ReadTransaction,
  ids: readonly string[],
  ownTurn?: string,
  ignoreEntry?: string,
  allowRetracted = false,
  type = claimType,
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
    if (!previous || previous.ref.rev !== expected.rev || previous.accessEpoch !== expected.accessEpoch || previous.type !== claimType)
      return;
    const parsed = parseStoredClaim(previous.value);
    if (!parsed) return;
    basis.push(previous);
    origin = parsed;
  }
  return { origin, basis };
}

const hypothesisObjectFor = (tx: ReadTransaction, data: ExtractedUnderstanding, check: ExternalSourceCheck) =>
  openHypothesisObject(
    tx,
    data,
    () => true,
    async (fact: FactSnapshot) => {
      if (hasRemoteExternalSource()) await check(fact);
    },
  );

type OpenFactFn = (read: Pick<ReadContext, 'fact'>, id: FactId) => Promise<FactSnapshot | undefined>;

async function readGlassBoxOverview(
  tx: ReadTransaction,
  asOf: string,
  readStorage: Pick<ReadContext, 'fact'>,
  readTeaching: Pick<ReadContext, 'fact'>,
  openFact: OpenFactFn,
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
    const fact = await openFact(readStorage, row.id);
    if (!fact) continue;
    if (fact.type === assetType) {
      const raw = fact.value && typeof fact.value === 'object' ? (fact.value as Record<string, unknown>) : null;
      const kind = raw?.kind;
      if (raw && (kind === 'concept' || kind === 'method' || kind === 'archetype') && raw.merged_into == null && raw.mergedInto == null) {
        const title = String(raw.canonicalName ?? raw.title ?? fact.ref.id).trim() || fact.ref.id;
        concepts.set(fact.ref.id, { title, entityKind: kind });
      }
    } else if (fact.type === knowledgeEdgeType) {
      const edge = tryParse(() => parseKnowledgeEdge(fact.value));
      if (!edge) continue;
      const edgeKind = String(edge.kind);
      if (edge.kind === 'targets_concept') {
        const list = qConcepts.get(edge.from.sourceUse.id) ?? [];
        if (!list.includes(edge.to.sourceUse.id)) list.push(edge.to.sourceUse.id);
        qConcepts.set(edge.from.sourceUse.id, list);
      } else if (edgeKind === 'prereq_of' || edgeKind === 'encompasses' || edgeKind === 'subskill_of') {
        const verified = Boolean(edge.verification && (await openFact(readStorage, edge.verification.id)));
        prereqEdges.push({
          edgeId: fact.ref.id, fromConceptId: edge.from.sourceUse.id, toConceptId: edge.to.sourceUse.id,
          kind: edgeKind, verified, ...(edge.weight !== undefined ? { weight: edge.weight } : {}),
        });
      }
    } else if (fact.type === planRuleType) {
      const rule = tryParse(() => planRule(fact.value));
      if (rule?.kind === 'exam' && rule.date >= todayDay && (!examDate || rule.date < examDate)) examDate = rule.date;
    } else if (fact.type === workbookAttemptType || fact.type === posttestSubmissionType) {
      const parsed = tryParse(() => workbookAttempt(fact.value));
      if (parsed) attempts.push({ fact, attempt: parsed });
    }
  }

  type FcInfo = {
    beliefState: ConceptBeliefState; priorBelief: CognitionPriorBeliefMeta | null;
    retrievability: number | null; stabilityDays: number | null; crossingAt: string | null;
  };
  const forecasts = new Map<FactId, FcInfo>();
  for (const row of derivations) {
    if (row.value.kind !== 'value') continue;
    const m = tryParse(() => parseManifest(row.manifest));
    if (!m || (await revalidateManifest(tx, m, teachingPurpose)).kind !== 'valid') continue;
    const factsOk = await Promise.all(m.inputs.filter(i => i.kind === 'fact').map(i => openFact(readTeaching, i.id)));
    if (!factsOk.every(Boolean)) continue;
    const fc = row.value.value;
    const est = fc.estimate;
    const rawKc = (est.kind === 'probabilistic' ? est.bucket?.kcId : undefined) ?? fc.input.target.dimensions?.kcId;
    if (!rawKc) continue;
    const kcId = factId(rawKc);
    if (forecasts.has(kcId) || (!concepts.has(kcId) && !(await openFact(readStorage, kcId)))) continue;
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
  type AttemptStat = {
    count: number; latestAt: number; latestOutcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
    refs: { id: string; rev: number; href?: string }[];
  };
  const stats = new Map<FactId, AttemptStat>();
  const fireEvidence: SynthesisStepEvidence[] = [];
  const pastWitnesses: MirrorPastWitness[] = [];
  const presentWitnesses: MirrorPresentWitness[] = [];
  const weaknessSamples: WeaknessErrorSample[] = [];
  const metaObservations: MetacognitiveObservation[] = [];

  for (const { fact, attempt } of attempts) {
    const rawHelp = typeof (fact.value as Record<string, unknown> | null)?.helpLevel === 'string'
      ? String((fact.value as Record<string, unknown>).helpLevel) : 'independent';
    const fbByItem = new Map(attempt.feedback.map(f => [f.questionId, f]));
    const submittedMs = Date.parse(attempt.submittedAt) || 0;
    const href = `/papers/${attempt.paperId}`;
    for (const q of attempt.paper.questions) {
      const linked = qConcepts.get(q.sourceQuestionRef?.id ?? q.id) ?? [];
      if (!linked.length) continue;
      const fb = fbByItem.get(q.id);
      const outcome = fb?.result === 'correct' || fb?.result === 'incorrect' || fb?.result === 'partial' ? fb.result : 'unknown';
      const itemHelp = (fb as Record<string, unknown> | undefined)?.helpLevel;
      const helpStr = typeof itemHelp === 'string' ? itemHelp : rawHelp;
      const helpLevel = helpStr.includes('solution') ? 'solution_seen' : helpStr.includes('hint') ? 'hinted' : 'independent';
      const excerpt = (q.prompt || attempt.paper.title || '').trim();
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
        if (st.refs.length < 4 && !st.refs.some(r => r.id === fact.ref.id && r.rev === fact.ref.rev)) {
          st.refs.push({ id: fact.ref.id, rev: fact.ref.rev, href });
        }
        stats.set(cid, st);
        fireEvidence.push({ submissionId: fact.ref.id, conceptId: cid, conceptLabel: title, outcome, helpLevel, stepIds: [q.id] });
        weaknessSamples.push({
          evidenceRef: { id: fact.ref.id, rev: fact.ref.rev, itemId: q.id, href }, occurredAt: attempt.submittedAt,
          outcome, conceptId: cid, helpLevel, ...(fb?.errorStage ? { errorStage: fb.errorStage } : {}),
        });
        metaObservations.push({
          id: `${fact.ref.id}:${q.id}`, attemptId: fact.ref.id, itemId: q.id, paperId: attempt.paperId,
          conceptId: cid, conceptTitle: title, verdict: outcome, helpLevel, occurredAt: attempt.submittedAt,
          ...(fb?.errorStage ? { errorStage: fb.errorStage } : {}), ...(excerpt ? { promptExcerpt: excerpt } : {}),
        });
        const workRefId = `${fact.ref.id}:${q.id}`;
        if (outcome === 'incorrect' || outcome === 'partial') {
          pastWitnesses.push({
            workRefId, conceptId: cid, conceptTitle: title, occurredAt: attempt.submittedAt,
            stuckExcerpt: excerpt || title, href,
          });
        } else if (outcome === 'correct' && helpLevel === 'independent') {
          presentWitnesses.push({
            workRefId, conceptId: cid, occurredAt: attempt.submittedAt,
            independentStepExcerpt: excerpt || title, unprompted: true, href,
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
      conceptId: id, title: info?.title ?? id, beliefState, priorBelief, stabilityDays,
      retrievability, crossingAt: fc?.crossingAt ?? null, independentCount: st?.count ?? 0,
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

const openFactWith = async (read: Pick<ReadContext, 'fact'>, id: FactId) => {
  try {
    return await read.fact(id, { mode: 'following' });
  } catch (error) {
    if (unavailable(error)) return undefined;
    throw error;
  }
};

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
  const openEvidence = async (ref: ClaimRef, excerpt: string, start = 0) => {
    const fact = await openFactWith(readTeaching, ref.id);
    if (!fact || !matchesClaimEvidence(fact, ref, excerpt, start)) return undefined;
    return (await readFactOrigin(tx, ref.id, ref.rev))?.author === 'learner' ? fact : undefined;
  };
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
      const src = parsed.source ? await openEvidence(parsed.source, parsed.quote, 0) : undefined;
      if (!parsed.source || !src) continue;
      basis.push({
        kind: 'turn-quote', id: parsed.source.id, rev: parsed.source.rev, accessEpoch: parsed.source.accessEpoch,
        excerpt: parsed.quote, start: 0,
      });
      revokeSources.push(...maybeRevoke(src));
    } else {
      if (parsed.scope.kind === 'object') {
        for (const ref of parsed.scope.basis) {
          const obj = await openFactWith(readTeaching, ref.id);
          if (
            !obj || obj.ref.rev !== ref.rev || obj.accessEpoch !== ref.accessEpoch ||
            !(await readable(() => verifyExternalSourceFact(tx, obj, 'storage', check, true)))
          ) {
            valid = false;
            break;
          }
          basis.push({ kind: 'scope-object', id: ref.id, rev: ref.rev, accessEpoch: ref.accessEpoch, type: obj.type });
        }
      }
      if (!valid) continue;
      const sourceRefs =
        origin.version === 0 ? (origin.source ? [{ ...origin.source, excerpt: origin.quote, start: 0 }] : []) : origin.evidence_refs;
      for (const ref of sourceRefs) {
        const src = await openEvidence(ref, ref.excerpt, ref.start);
        if (!src) {
          valid = false;
          break;
        }
        basis.push({ kind: 'turn-quote', id: ref.id, rev: ref.rev, accessEpoch: ref.accessEpoch, excerpt: ref.excerpt, start: ref.start });
        revokeSources.push(...maybeRevoke(src));
      }
      if (!valid) continue;
      if (parsed.origin === 'learner' && !basis.length) {
        basis.push({ kind: 'learner-declaration', id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
      }
    }

    const category: MemoryCategory = parsed.version === 0 ? 'claim' : (parsed.category as MemoryCategory);
    const validUntil = parsed.version === 0 ? null : parsed.valid_until;
    const expired = validUntil !== null && Number.isFinite(now) && Date.parse(validUntil) <= now;
    const birthCommand = fact.ref.rev === 1 ? birthCommands.get(fact.ref.id) : undefined;
    const undoToken = birthCommand ? claimUndoToken(birthCommand, fact.ref.id) : undefined;
    const item: MemoryOverviewItem = {
      id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, factType: claimType, category,
      text: parsed.version === 0 ? parsed.quote : parsed.text,
      origin: parsed.version === 0 ? 'turn' : (parsed.origin as 'turn' | 'learner'),
      authority: parsed.version === 1 && parsed.authority ? parsed.authority : null,
      sticky: parsed.version === 0 ? true : parsed.sticky,
      scope: parsed.version === 0
        ? { kind: 'unknown' }
        : parsed.scope.kind === 'object' ? { kind: 'object', object: parsed.scope.object } : parsed.scope,
      validUntil, expired,
      mayTeach:
        !expired &&
        (fact.purpose.includes('teaching') || fact.purpose.includes('all')) &&
        (parsed.version === 0 ||
          (parsed.scope.kind === 'general' &&
            (parsed.refusal?.reopen_condition.kind !== 'at' || parsed.refusal.reopen_condition.at > asOf))),
      refusal: parsed.version === 1 && parsed.refusal ? parsed.refusal : null,
      recordedTick: tick, basis,
      actions: {
        ...claimBaseActions(fact.ref.id, fact.ref.rev, fact.accessEpoch),
        ...(undoToken ? { undo: { method: 'POST', path: `/api/memory/claims/${fact.ref.id}/undo`, body: { undo_token: undoToken } } } : {}),
        ...(revokeSources.length ? { revokeSources } : {}),
      },
    };
    categories[category].push(item);
    if (!expired && (item.sticky || item.authority === 'directive')) stickyDirectives.push(item);
  }

  for (const row of preferenceRows) {
    const fact = await openFactWith(readStorage, row.id);
    if (!fact || fact.type !== LEARNER_PREFERENCE_TYPE) continue;
    const projected = tryParse(() => understandingProjection(fact));
    if (!projected || typeof projected.text !== 'string') continue;
    const item: MemoryOverviewItem = {
      id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, factType: LEARNER_PREFERENCE_TYPE,
      category: 'preference', text: projected.text, origin: 'learner', authority: 'directive', sticky: true,
      scope: projected.scope, validUntil: null, expired: false, refusal: null, recordedTick: row.createdTick,
      mayTeach: (fact.purpose.includes('teaching') || fact.purpose.includes('all')) && !Object.keys(projected.scope ?? {}).length,
      basis: [{ kind: 'learner-declaration', id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch }],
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
      const data = tryParse(() => extractedUnderstanding(fact.value));
      if (!data || data.belief?.forgotten) continue;
      if (data.belief && !(await checkMemoryClaimsCurrent(tx, [row.id], undefined, undefined, true, memoryAssertionType))) continue;
      const objectBasis = data.belief ? await hypothesisObjectFor(tx, data, check) : [];
      if (!objectBasis) continue;
      const sources = data.belief
        ? await openObjectiveCitations(tx, data.evidence_refs, teachingPurpose, () => true)
        : await openUnderstandingCitations(tx, data.evidence_refs, 'storage');
      if (sources.length !== data.evidence_refs.length) continue;
      const managed = managedUnderstanding(fact.ref.id, data, sources);
      if (managed.evidenceState !== 'current' || managed.understanding.text === null) continue;
      const reviewResult = reviewUnderstanding(fact.ref.id, data, sources);
      const history: string[] = [];
      for (let rev = fact.ref.rev - 1; rev > 0 && rev >= fact.ref.rev - 3 && data.sticky; rev -= 1) {
        try {
          const previous = await readStorage.fact(row.id, { mode: 'pinned', rev: rev as Revision });
          const hist = extractedUnderstanding(previous.value);
          if (hist.text === data.text || hist.belief?.forgotten || history.includes(hist.text)) continue;
          const ev = hist.belief
            ? await openObjectiveCitations(tx, hist.evidence_refs, teachingPurpose, () => true)
            : await openUnderstandingCitations(tx, hist.evidence_refs, 'storage');
          if (ev.length !== hist.evidence_refs.length || (hist.belief && !(await hypothesisObjectFor(tx, hist, check)))) continue;
          history.push(hist.text);
        } catch (error) {
          if (!unavailable(error) && !(error instanceof ClaimInputError)) throw error;
        }
      }
      hypotheses.push({
        id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, factType: memoryAssertionType,
        kind: understandingPresentation(data, sources),
        status: data.belief ? hypothesisStatus(data) : data.sticky ? 'learner-corrected' : 'tentative',
        text: managed.understanding.text, recordedTick: row.changedTick,
        ...(history.length ? { history } : {}),
        scope: data.scope, sticky: data.sticky, ttl: data.ttl,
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
          ...(!data.sticky && data.undo_token
            ? { undo: { method: 'POST', path: `/api/memory/claims/${fact.ref.id}/undo`, body: { undo_token: data.undo_token } } }
            : {}),
        },
      });
    } else {
      const legacy = tryParse(() => memoryAssertion(fact.value));
      if (!legacy) continue;
      const basis: MemoryBasisEntry[] = [];
      let allOpen = true;
      for (const ref of legacy.evidence) {
        const src = await openFactWith(readStorage, ref.id);
        if (!src || src.ref.rev !== ref.rev || src.accessEpoch !== ref.accessEpoch) {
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
        id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, factType: memoryAssertionType,
        kind: 'observation', status: 'learner-corrected', text: legacy.text, recordedTick: row.changedTick,
        scope: legacy.scope, sticky: true, ttl: legacy.scope.validUntil ?? null, review: 'unknown',
        basis, actions: claimBaseActions(row.id, fact.ref.rev, fact.accessEpoch),
      });
    }
  }

  stickyDirectives.sort((l, r) => {
    const diff = BigInt(r.recordedTick) - BigInt(l.recordedTick);
    return diff !== 0n ? (diff > 0n ? 1 : -1) : r.id.localeCompare(l.id);
  });

  const nowMs = Date.parse(asOf) || Date.now();
  const heldTargets = await listMemoryHolds(tx);
  const pbRows = (await listLiveFactRows(tx, { types: ['learner.playbook'], order: 'changed_desc' }))
    .filter(r => {
      const w = (r.data as Record<string, unknown> | null)?.withdrawn;
      return w !== true && w !== 'true';
    })
    .slice(0, 32);

  const playbooks = pbRows.map(r => {
    const d = (r.data ?? {}) as Record<string, unknown>;
    const steps = Array.isArray(d.strategy_steps) ? d.strategy_steps.filter((s): s is string => typeof s === 'string') : [];
    const counterexamples = Array.isArray(d.counterexamples) ? d.counterexamples.filter((s): s is string => typeof s === 'string') : [];
    const statusRaw = typeof d.status === 'string' ? d.status : 'candidate';
    const status = (
      statusRaw === 'anti_pattern' || statusRaw === 'retired' || counterexamples.length > 0
        ? 'anti_pattern' : statusRaw === 'verified' ? 'verified' : 'candidate'
    ) as 'verified' | 'anti_pattern' | 'candidate';
    const reflection = d.reflection && typeof d.reflection === 'object' ? (d.reflection as Record<string, unknown>) : {};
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
  const glassBox = await readGlassBoxOverview(tx, asOf, readStorage, readTeaching, openFactWith, {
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
      const d = r.data as Record<string, unknown> | null;
      return d && String(d.version) === '2' && d.kind === 'misconception' && 'belief' in d;
    })
    .slice(0, 64);
  for (const row of rows) {
    const fact = await openFactWith(readStorage, row.id);
    const data = fact ? tryParse(() => extractedUnderstanding(fact.value)) : undefined;
    if (!fact || !data || !data.belief || data.belief.forgotten || data.scope.kind !== 'object') continue;
    if (!(await checkMemoryClaimsCurrent(tx, [row.id], undefined, undefined, true, memoryAssertionType))) continue;
    if (hypothesisStatus(data) === 'disputed' || !(await hypothesisObjectFor(tx, data, check))) continue;
    const sources = await openObjectiveCitations(tx, data.evidence_refs, teachingPurpose, () => true);
    if (sources.length !== data.evidence_refs.length) continue;
    const reviewed = reviewUnderstanding(fact.ref.id, data, sources);
    if (reviewed.kind === 'value' && reviewed.value.outcome.kind === 'supported') active.add(data.scope.object);
  }
  return active;
}

export { claimUndoToken };
export const claimWitness = (fact: FactSnapshot): ClaimRef => ({ id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
export const turnMemoryKey = (turn: string, belief: boolean) => stableId(belief ? 'turn-belief-command' : 'turn-memory-command', turn);

export const openClaimFact = (tx: ReadTransaction, id: ClaimRef['id'], callerPurpose = teachingPurpose) =>
  readAvailable(() => createCommandReadContext(tx, callerPurpose).fact(id, { mode: 'following' }));

export async function openClaimEvidence(tx: ReadTransaction, ref: ClaimRef, excerpt: string, start = 0) {
  const fact = await openClaimFact(tx, ref.id);
  if (!fact || !matchesClaimEvidence(fact, ref, excerpt, start)) return;
  return (await readFactOrigin(tx, ref.id, ref.rev))?.author === 'learner' ? fact : undefined;
}

export async function managedClaimEvidence(tx: ReadTransaction, claim: ReturnType<typeof parseStoredClaim>) {
  if (!claim) return 'unknown';
  if (claim.version === 0) return 'unavailable';
  if (claim.scope.kind === 'object') {
    for (const ref of claim.scope.basis) {
      const object = await openClaimFact(tx, ref.id);
      if (object?.ref.rev !== ref.rev || object.accessEpoch !== ref.accessEpoch) return 'unavailable';
    }
  }
  for (const ref of claim.evidence_refs) if (!(await openClaimEvidence(tx, ref, ref.excerpt, ref.start))) return 'unavailable';
  return claim.evidence_refs.length ? 'current' : 'unknown';
}

export async function teachingMemoryBasis(
  tx: ReadTransaction,
  manifest: Manifest,
  turn: string,
  maySend: WorkspaceSourceRecipient = () => true,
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
    const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
    if (obj && 'belief' in obj && (obj.scope as { kind?: unknown } | undefined)?.kind === 'object') {
      const basis = await openHypothesisObject(tx, extractedUnderstanding(data), maySend);
      if (!basis) return;
      objects.push(...basis);
    }
  }
  return { ids, objects, usesRadarTodo: receipts.length > 0 };
}

export async function recoverTurnMemoryReceipts(tx: ReadTransaction, turns: string[]) {
  if (!turns.length) return new Map<string, ReturnType<typeof memoryReceipt>[]>();
  const { rows } = await tx.query<{ turn: string; command: string; id: string; rev: number; action: Parameters<typeof memoryReceipt>[2] }>(
    `SELECT k.turn,c.id AS command,r.fact_id AS id,r.rev,
        CASE WHEN f.type=$3 THEN r.data->>'action' WHEN r.data#>>'{belief,forgotten}'='true' THEN 'forget'
          WHEN r.data#>>'{belief,supersedes,id}' IS NOT NULL THEN 'correct' ELSE 'remember' END AS action
      FROM jsonb_to_recordset($2::jsonb) AS k(turn text,key text,type text)
      JOIN commands c ON c.learner_id=$1 AND c.id=k.key AND c.type=k.type AND c.state='done'
      JOIN fact_revs r ON r.learner_id=c.learner_id AND r.command_id=c.id AND r.rev=1 AND r.author='companion'
      JOIN facts f ON f.learner_id=r.learner_id AND f.id=r.fact_id
      WHERE c.input->>'actor'='companion' AND c.input->>'purpose'=$5 AND (c.type<>$6 OR c.input#>>'{input,turn}'=k.turn)
        AND ((f.type=$3 AND r.data->>'version'='1' AND r.data#>>'{evidence_refs,0,id}'=k.turn)
          OR (f.type=$4 AND c.type=$6 AND r.data->>'version'='2' AND r.data#>>'{belief,turn}'=k.turn))
      ORDER BY k.turn,c.id,r.tick,r.fact_id`,
    [
      tx.learner,
      JSON.stringify(buildTurnMemoryLookupKeys(turns, turnMemoryKey)),
      claimType,
      memoryAssertionType,
      teachingPurpose,
      saveBeliefCommand,
    ],
  );
  return groupRecoveredTurnReceipts(rows, claimUndoToken);
}

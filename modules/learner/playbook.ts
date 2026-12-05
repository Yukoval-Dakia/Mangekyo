import { factId, type DerivationSnapshot, type FactId, type ReadContext, type Revision } from '@mangekyo/kernel';
import { allows, integer, openWitness, record, text, witnessList, type Witness } from './memory-evidence.ts';
import { preSubmitRevisionWitness } from './pre-submit-process.ts';

export const playbookType = 'learner.playbook';
export const interventionLiftType = 'learner.interventionLift';
export const playbookLiftMethod = 'learner/intervention-lift@2';
export const proposePlaybookCommand = 'learner.proposePlaybook';
export const linkPlaybookCommand = 'learner.linkPlaybook';
export const governPlaybookCommand = 'learner.governPlaybook';
export const applyPlaybookLiftCommand = 'learner.applyPlaybookLift';
export const retirePlaybookCommand = 'learner.retirePlaybook';

export type PlaybookPolarity = 'effective' | 'anti_pattern';
export type PlaybookFactStatus = 'candidate' | 'verified' | 'disputed' | 'stale_review' | 'demoted';
export type PlaybookOrigin = 'system_distilled' | 'learner_explicit' | 'merged' | 'weekly_reflection' | 'weekly_audit';

export type PlaybookDedupMeta = {
  readonly origin: PlaybookOrigin;
  readonly learnerAuthored?: true;
  readonly mergeCount: number;
  readonly conflictsWith: readonly FactId[];
};

export type PlaybookGovernance = {
  readonly sticky?: true;
  readonly learnerPin?: boolean;
  readonly ttlUntil?: string;
};

function steps(value: unknown, empty = false): string[] {
  if (!Array.isArray(value) || value.length > 32 || (!empty && !value.length)) throw new Error('策略需要结构化步骤和条件。');
  return value.map(item => text(item));
}

function isoOrUndefined(value: unknown) {
  if (value === undefined) return undefined;
  const at = new Date(text(value, 24));
  if (!Number.isFinite(at.getTime()) || at.toISOString() !== value) throw new Error('时间须为规范 UTC。');
  return value as string;
}

function polarityOf(value: unknown): PlaybookPolarity {
  if (value === 'effective' || value === 'anti_pattern') return value;
  throw new Error('经验极性须为 effective 或 anti_pattern。');
}

function originOf(value: unknown): PlaybookOrigin {
  if (value === 'system_distilled' || value === 'learner_explicit' || value === 'merged' ||
      value === 'weekly_reflection' || value === 'weekly_audit') return value;
  throw new Error('经验来源标记无效。');
}

function statusOf(value: unknown): PlaybookFactStatus {
  if (value === 'candidate' || value === 'verified' || value === 'disputed' || value === 'stale_review' || value === 'demoted') return value;
  throw new Error('经验状态无效。');
}

function factIdList(value: unknown) {
  if (!Array.isArray(value) || value.length > 16) throw new Error('冲突标记列表无效。');
  const ids = value.map(item => factId(text(item, 26)));
  if (new Set(ids).size !== ids.length) throw new Error('冲突标记重复。');
  return ids;
}

function parseDedupMeta(value: unknown): PlaybookDedupMeta {
  const input = record(value);
  const origin = originOf(input.origin);
  return {
    origin,
    ...(origin === 'learner_explicit' || input.learnerAuthored === true ? { learnerAuthored: true } : {}),
    mergeCount: integer(input.mergeCount ?? 0, 0),
    conflictsWith: input.conflictsWith === undefined ? [] : factIdList(input.conflictsWith),
  };
}

function parseGovernance(value: unknown): PlaybookGovernance {
  if (value === undefined) return {};
  const input = record(value);
  const sticky = input.sticky === true ? true : undefined;
  const learnerPin = input.learnerPin === true ? true : undefined;
  const ttlUntil = isoOrUndefined(input.ttlUntil);
  return { ...(sticky ? { sticky } : {}), ...(learnerPin ? { learnerPin } : {}), ...(ttlUntil ? { ttlUntil } : {}) };
}

export type Playbook = {
  readonly version: number;
  readonly strategyId: string;
  readonly category: 'craft';
  readonly polarity: PlaybookPolarity;
  readonly status: PlaybookFactStatus;
  readonly scope: { readonly subject?: string; readonly context?: string; readonly triggerConcepts: readonly string[] };
  readonly preconditions: readonly string[];
  readonly trigger_when: readonly string[];
  readonly action_how: readonly string[];
  readonly strategy_steps: readonly string[];
  readonly counterexamples: readonly string[];
  readonly exit_conditions: readonly string[];
  readonly evidence_refs: readonly Witness[];
  readonly dedup_meta: PlaybookDedupMeta;
  readonly governance: PlaybookGovernance;
  readonly reflection: { readonly rationale: string; readonly metric: string; readonly evidence_refs: readonly Witness[] };
  readonly lift?: {
    readonly verdict: 'verified' | 'anti_verified' | 'demoted' | 'stale_review';
    readonly muHat: number;
    readonly probPositive: number;
    readonly nEff: number;
    readonly distinctDays: number;
    readonly lastEvidenceAt: string;
    readonly computedAt: string;
  };
};

// V1 rows predate polarity/trigger_when/action_how/dedup_meta/governance.
// Missing V2 fields are inferred without weakening: polarity defaults to
// effective, status candidate, origin weekly_reflection for legacy rows.
export function playbook(value: unknown, options?: { readonly allowStatus?: boolean }): Playbook {
  const input = record(value);
  const fields = ['version', 'strategyId', 'category', 'polarity', 'status', 'scope', 'preconditions', 'trigger_when',
    'action_how', 'strategy_steps', 'counterexamples', 'exit_conditions', 'evidence_refs', 'dedup_meta',
    'governance', 'reflection', 'lift', 'valid_until', 'conclusion_tier'];
  if (Object.keys(input).some(field => !fields.includes(field))) throw new Error('反思提案含未知字段。');
  const reflection = record(input.reflection);
  const legacy = input.polarity === undefined;
  // Legacy rows lack lifecycle fields. Commands admit only the candidate
  // default, while existing facts may carry historical Lift stamps.
  const stripStatus = options?.allowStatus !== true;
  if (stripStatus && input.status !== undefined && input.status !== 'candidate')
    throw new Error('反思提案含未知字段。');
  const polarity: PlaybookPolarity = legacy ? 'effective' : polarityOf(input.polarity);
  if (input.category !== undefined && input.category !== 'craft') throw new Error('经验类别必须统一为 craft。');
  const actionHow = input.action_how === undefined
    ? steps(input.strategy_steps)
    : steps(input.action_how);
  const mirroredSteps = input.strategy_steps === undefined ? actionHow : steps(input.strategy_steps);
  const counterexamples = steps(input.counterexamples, true);
  const scopeInput = input.scope === undefined ? {} : record(input.scope);
  const scope = {
    ...(typeof scopeInput.subject === 'string' && scopeInput.subject.trim() ? { subject: text(scopeInput.subject, 80) } : {}),
    ...(typeof scopeInput.context === 'string' && scopeInput.context.trim() ? { context: text(scopeInput.context, 120) } : {}),
    triggerConcepts: Array.isArray(scopeInput.triggerConcepts) ? scopeInput.triggerConcepts.map(item => text(item, 80)).slice(0, 16) : [],
  };
  // reflection.evidence_refs is the canonical location the frozen C4
  // retrieval index reads; a top-level evidence_refs copy is a tolerated
  // non-authoritative mirror for v2 callers.
  const evidenceRefs = witnessList(
    reflection.evidence_refs !== undefined ? reflection.evidence_refs : input.evidence_refs);
  const liftInput = input.lift === undefined ? undefined : record(input.lift);
  const lift = stripStatus || liftInput === undefined ? undefined : {
    verdict: parseLiftVerdict(liftInput.verdict),
    muHat: finiteNumber(liftInput.muHat, -1, 1),
    probPositive: finiteNumber(liftInput.probPositive, 0, 1),
    nEff: finiteNumber(liftInput.nEff, 0, 10_000),
    distinctDays: integer(liftInput.distinctDays, 0),
    lastEvidenceAt: isoOrUndefined(liftInput.lastEvidenceAt)!,
    computedAt: isoOrUndefined(liftInput.computedAt)!,
  };
  return {
    version: integer(input.version, 1),
    strategyId: text(input.strategyId, 160),
    category: 'craft',
    polarity,
    status: stripStatus ? 'candidate' : input.status === undefined ? 'candidate' : statusOf(input.status),
    scope,
    preconditions: steps(input.preconditions),
    trigger_when: input.trigger_when === undefined ? [] : steps(input.trigger_when, true),
    action_how: actionHow,
    strategy_steps: mirroredSteps,
    counterexamples,
    exit_conditions: steps(input.exit_conditions),
    evidence_refs: evidenceRefs,
    dedup_meta: input.dedup_meta === undefined
      ? { origin: legacy ? 'weekly_reflection' : 'system_distilled', mergeCount: 0, conflictsWith: [] }
      : parseDedupMeta(input.dedup_meta),
    governance: parseGovernance(input.governance),
    reflection: {
      rationale: text(reflection.rationale),
      metric: text(reflection.metric),
      evidence_refs: evidenceRefs,
    },
    ...(lift ? { lift } : {}),
  };
}

export function parseLiftVerdict(value: unknown): NonNullable<Playbook['lift']>['verdict'] {
  if (value === 'verified' || value === 'anti_verified' || value === 'demoted' || value === 'stale_review') return value;
  throw new Error('Lift 判定无效。');
}

function finiteNumber(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error('数值越界。');
  return value;
}

// Anti-echo-chamber guard (Hindsight rule): distillation may only read raw
// activity/classroom/capture evidence. Prior playbooks, memory assertions,
// mistake crystals or any consolidated summary can never ground a new playbook.
const rawExperienceSources = new Set([
  'activity.studyTurn', 'activity.workbookAttempt', 'activity.workbookCorrection',
  'activity.retentionPosttestSubmission', 'activity.artifactAction', 'activity.organizerNote',
  'activity.intakeDocument', 'content.textbookPage', 'capture.source',
  'companion.retentionReviewPermission',
]);
const echoChamberSources = new Set([
  playbookType, 'companion.memoryAssertion', 'companion.mistakeCrystal',
  'content.examSpec', 'content.corpusExcerpt', 'content.localRubricOverlay',
]);

export function isRawExperienceSource(type: string) {
  return rawExperienceSources.has(type) && !echoChamberSources.has(type);
}

export async function openReflection(read: ReadContext, candidate: Playbook) {
  let teaching = true;
  const preSubmitRevised: Witness[] = [];
  for (const ref of candidate.evidence_refs) {
    const fact = await openWitness(read, ref, 'background-research');
    if (!isRawExperienceSource(fact.type)) throw new Error('经验提炼只能引用原始课堂与作答证据，禁止用总结再总结。');
    teaching &&= allows(fact.purpose, 'teaching');
    const revision = preSubmitRevisionWitness(fact, 'background-research');
    if (revision) preSubmitRevised.push(revision);
  }
  return { teaching, ...(preSubmitRevised.length ? { process: { preSubmitRevised } } : {}) };
}

// ---- Link-Before-Create low-entropy merge ----

export type LinkCandidate = {
  readonly id: FactId;
  readonly rev: Revision;
  readonly polarity: PlaybookPolarity;
  readonly learnerExplicit: boolean;
  readonly cosine: number;
  readonly protected?: boolean;
};

export type LinkDecision =
  | { readonly kind: 'create' }
  | { readonly kind: 'merge'; readonly targetId: FactId; readonly targetRev: Revision; readonly cosine: number }
  | { readonly kind: 'dispute'; readonly targetId: FactId; readonly targetRev: Revision; readonly cosine: number };

const MERGE_COSINE = 0.86;
const DISPUTE_COSINE = 0.80;

// cos >= 0.86 same polarity: merge in place. cos >= 0.80 cross polarity:
// explicit learner authorship is sovereign — the system-authored side is
// marked disputed, never silently overwritten.
export function decideLinkBeforeCreate(
  incoming: { readonly polarity: PlaybookPolarity; readonly learnerExplicit: boolean },
  candidates: readonly LinkCandidate[],
): LinkDecision {
  let best: LinkCandidate | null = null;
  for (const candidate of candidates) {
    if (best === null || candidate.cosine > best.cosine ||
        (candidate.cosine === best.cosine && candidate.id < best.id)) best = candidate;
  }
  if (best === null) return { kind: 'create' };
  if (best.polarity === incoming.polarity) {
    return !incoming.learnerExplicit && !best.learnerExplicit && !best.protected && best.cosine >= MERGE_COSINE
      ? { kind: 'merge', targetId: best.id, targetRev: best.rev, cosine: best.cosine }
      : { kind: 'create' };
  }
  if (best.cosine < DISPUTE_COSINE) return { kind: 'create' };
  return { kind: 'dispute', targetId: best.id, targetRev: best.rev, cosine: best.cosine };
}

function uniqueText(items: readonly string[], limit: number) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function uniqueWitnesses(items: readonly Witness[]) {
  const seen = new Set<string>();
  return items.filter(item => {
    const key = `${item.id}/${item.rev}/${item.accessEpoch}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Same-polarity in-place merge: count the merge, union evidence and steps,
// keep the existing strategy identity. The merged origin records provenance.
export function protectedPlaybook(entry: Playbook) {
  return entry.dedup_meta.learnerAuthored === true || entry.dedup_meta.origin === 'learner_explicit' ||
    entry.governance.learnerPin === true || entry.governance.sticky === true;
}

export function mergePlaybooks(existing: Playbook, incoming: Playbook): Playbook {
  if (existing.polarity !== incoming.polarity) throw new Error('异极经验不能原地合并。');
  if (protectedPlaybook(existing) || protectedPlaybook(incoming)) throw new Error('合并需保留学习者本人治理的经验。');
  const { lift: _staleLift, ...content } = existing;
  const action_how = uniqueText([...existing.action_how, ...incoming.action_how], 32);
  const trigger = uniqueText([...existing.trigger_when, ...incoming.trigger_when], 32);
  const counterexamples = uniqueText([...existing.counterexamples, ...incoming.counterexamples], 32);
  const evidence = uniqueWitnesses([...existing.evidence_refs, ...incoming.evidence_refs]);
  const reflectionEvidence = uniqueWitnesses([...existing.reflection.evidence_refs, ...incoming.reflection.evidence_refs]);
  return {
    ...content,
    status: 'candidate',
    version: existing.version + 1,
    scope: { ...existing.scope, triggerConcepts: uniqueText([...existing.scope.triggerConcepts, ...incoming.scope.triggerConcepts], 16) },
    action_how,
    strategy_steps: action_how,
    trigger_when: trigger,
    counterexamples,
    evidence_refs: evidence,
    dedup_meta: {
      ...existing.dedup_meta,
      origin: 'merged',
      mergeCount: existing.dedup_meta.mergeCount + 1,
      conflictsWith: existing.dedup_meta.conflictsWith,
    },
    reflection: { ...existing.reflection, evidence_refs: reflectionEvidence },
  };
}

export function playbookLiftSlotKey(playbookId: string, version: number) {
  return JSON.stringify([playbookId, version]);
}

export function readPlaybookLift(read: ReadContext, learner: DerivationSnapshot<unknown>['slot']['learner'],
  id: FactId, proposal: Playbook) {
  return read.slot({ learner, type: interventionLiftType, key: playbookLiftSlotKey(id, proposal.version) }, { mode: 'following' });
}

export type PlaybookGovernanceAction =
  | { readonly action: 'pin' | 'unpin' }
  | { readonly action: 'lock' | 'unlock' }
  | { readonly action: 'set_ttl'; readonly ttlUntil: string }
  | { readonly action: 'clear_ttl' }
  | { readonly action: 'edit'; readonly action_how: readonly string[]; readonly trigger_when?: readonly string[]; readonly counterexamples?: readonly string[] };

// Learner governance edits are explicit sovereignty: the revision bumps the
// strategy version so the lift engine re-verifies the edited craft instead of
// inheriting stale evidence. Pin/lock/ttl do not reset evidence.
export function applyGovernance(current: Playbook, action: PlaybookGovernanceAction): Playbook {
  const governance = { ...current.governance };
  if (action.action === 'pin') governance.learnerPin = true;
  if (action.action === 'unpin') delete governance.learnerPin;
  if (action.action === 'lock') governance.sticky = true;
  if (action.action === 'unlock') delete governance.sticky;
  if (action.action === 'set_ttl') governance.ttlUntil = action.ttlUntil;
  if (action.action === 'clear_ttl') delete governance.ttlUntil;
  if (action.action === 'edit') {
    const action_how = action.action_how.map(item => text(item));
    if (!action_how.length) throw new Error('修订需要至少一条做法。');
    const { lift: _staleLift, ...withoutLift } = current;
    return {
      ...withoutLift,
      version: current.version + 1,
      action_how,
      strategy_steps: action_how,
      trigger_when: action.trigger_when === undefined ? current.trigger_when : action.trigger_when.map(item => text(item)),
      counterexamples: action.counterexamples === undefined ? current.counterexamples : action.counterexamples.map(item => text(item)),
      dedup_meta: { ...current.dedup_meta, origin: 'learner_explicit', learnerAuthored: true },
      governance,
      status: 'candidate',
    };
  }
  return { ...current, governance };
}

// Retrieval expiry mirror: pinned/sticky playbooks never expire silently.
export function playbookValidUntil(entry: Playbook): string | undefined {
  if (entry.governance.sticky === true || entry.governance.learnerPin === true) return undefined;
  return entry.governance.ttlUntil;
}

export type PlaybookLiftVerdict = 'verified' | 'anti_verified' | 'demoted' | 'stale_review';
export type PlaybookLiftSummary = {
  readonly verdict: PlaybookLiftVerdict;
  readonly muHat: number;
  readonly probPositive: number;
  readonly nEff: number;
  readonly distinctDays: number;
  readonly lastEvidenceAt: string;
  readonly computedAt: string;
};

// Facts retain governance and a historical Lift stamp. Live readers project
// the current version's empirical conclusion from its selected derivation.
export function applyLiftTransition(current: Playbook, lift: PlaybookLiftSummary): Playbook {
  return {
    ...current,
    status: current.status === 'disputed' ? 'disputed' : statusFromLift(current.polarity, lift.verdict),
    lift: { ...lift },
  };
}

export function statusFromLift(polarity: PlaybookPolarity, verdict: unknown): PlaybookFactStatus {
  if (verdict === 'demoted' || verdict === 'stale_review') return verdict;
  // The first v2 worker stamped confirmed anti-patterns as verified.
  if (verdict === 'verified' || polarity === 'anti_pattern' && verdict === 'anti_verified') return 'verified';
  return 'candidate';
}

// ---------------------------------------------------------------------------
// V1 compatibility surface: verification projection + teaching read. The
// understanding-status slot survives only as a read-model projection of the
// v2 lift outcome — it no longer gates promotion (the Python engine does)
// and no longer expires every Monday.

export const understandingStatusType = 'learner.understandingStatus';
export const liftType = interventionLiftType;

export type PlaybookStatus = {
  playbookId: string;
  version: number;
  strategyId: string;
  status: 'candidate' | 'verified' | 'demoted';
  reason: string;
  liftId: string | null;
  verificationRefs: Witness[];
  expiresAt?: string;
  process?: { preSubmitRevised: Witness[] };
};

type LegacyLiftValue = {
  playbookId?: unknown;
  version?: unknown;
  strategyId?: unknown;
  verdict?: unknown;
  polarity?: unknown;
  verificationRefs?: unknown;
  summary?: unknown;
};

// Reads both v2 polarity-aware outcomes and legacy seeded v1 outcomes
// (positive/negative paired-mean shape) so historical consumers and tests
// keep their meaning. The Monday expiry rule is gone; nothing here expires.
export function verifiedStatus(playbookId: string, proposal: Playbook,
  lift: DerivationSnapshot<unknown>, _at?: string): PlaybookStatus {
  const base = { playbookId, version: proposal.version, strategyId: proposal.strategyId, liftId: lift.id };
  const candidate = (reason: string): PlaybookStatus => ({ ...base, status: 'candidate', reason, verificationRefs: [] });
  if (lift.slot.type !== interventionLiftType || lift.slot.key !== playbookLiftSlotKey(playbookId, proposal.version))
    return candidate('策略核验槽不匹配。');
  if (lift.outcome.kind === 'unknown') return candidate(lift.outcome.reason);
  const result = record(lift.outcome.value) as LegacyLiftValue;
  if (result.playbookId !== undefined && (result.playbookId !== playbookId || result.version !== proposal.version ||
      result.strategyId !== proposal.strategyId)) return candidate('核验针对另一策略或版本。');
  let positive = false;
  let negative = false;
  let refs: Witness[] = [];
  if (result.summary && typeof result.summary === 'object') {
    if (result.polarity !== proposal.polarity) return candidate('核验极性与策略不符。');
    const summary = record(result.summary);
    const status = statusFromLift(proposal.polarity, summary.verdict);
    positive = status === 'verified';
    negative = status === 'demoted';
  } else {
    positive = result.verdict === 'positive';
    negative = result.verdict === 'negative';
  }
  if (Array.isArray(result.verificationRefs) && result.verificationRefs.length) {
    try {
      refs = witnessList(result.verificationRefs);
    } catch {
      refs = [];
    }
  }
  if (!positive && !negative) return candidate('独立证据尚不足以判断效果。');
  return {
    ...base,
    status: positive ? 'verified' : 'demoted',
    reason: positive ? (proposal.polarity === 'anti_pattern' ? '负向证据证实该雷区。' : '独立证据显示正向提升。') :
      (proposal.polarity === 'anti_pattern' ? '独立证据证伪该雷区。' : '独立证据为负，停止推荐。'),
    verificationRefs: refs,
  };
}

export function playbookGardeningProposal(id: FactId, expectedRev: Revision, status: PlaybookStatus) {
  if (status.status !== 'demoted' || status.liftId === null) return null;
  return {
    light: 'yellow' as const,
    dedupKey: `retire-playbook/${id}/${expectedRev}/${status.liftId}`,
    command: { type: retirePlaybookCommand, input: { id, expectedRev, version: status.version, liftId: status.liftId } },
  };
}

// The host binds this reader to one learner, the teaching purpose, the actual
// recipient and current slot selection, and revalidates the basis before send.
export async function readVerifiedPlaybook(read: ReadContext, ref: Witness, at?: string) {
  const fact = await openWitness(read, ref, 'teaching');
  if (fact.type !== playbookType) throw new Error('引用未指向策略。');
  const proposal = playbook(fact.value, { allowStatus: true });
  const basis = await openReflection(read, proposal);
  if (!basis.teaching) return null;
  if (proposal.polarity === 'anti_pattern') return null;
  if (proposal.status === 'disputed') return null;
  const lift = await readPlaybookLift(read, fact.ref.learner, ref.id, proposal);
  const verified = verifiedStatus(ref.id, proposal, lift, at);
  if (lift.slot.learner !== fact.ref.learner || verified.status !== 'verified') return null;
  let statusId = lift.id;
  if (lift.outcome.kind === 'value' && !record(lift.outcome.value).summary) {
    // Preserve historical v1 selection and receipts.
    const current = await read.slot<PlaybookStatus>({ learner: fact.ref.learner, type: understandingStatusType,
      key: ref.id }, { mode: 'following' });
    if (current.slot.learner !== fact.ref.learner || current.slot.type !== understandingStatusType ||
        current.slot.key !== ref.id || current.outcome.kind !== 'value') return null;
    const checked = current.outcome.value;
    if (checked.status !== 'verified' || checked.playbookId !== ref.id || checked.version !== proposal.version ||
        checked.strategyId !== proposal.strategyId || checked.liftId !== lift.id) return null;
    statusId = current.id;
  }
  const verificationRefs = verified.verificationRefs;
  for (const verification of verificationRefs) {
    await openWitness(read, verification, 'teaching');
  }
  return {
    proposal,
    status: { ...verified, ...(basis.process ? { process: basis.process } : {}) },
    statusId,
    basis: [ref, ...proposal.evidence_refs, ...verificationRefs],
  };
}

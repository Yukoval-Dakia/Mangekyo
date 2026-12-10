import type { DerivationSnapshot, FactId, ReadContext, Revision } from '@mangekyo/kernel';
import { allows, openWitness, record, text, witnessList, type Witness } from './memory-evidence.ts';
import { preSubmitRevisionWitness } from './pre-submit-process.ts';
import { interventionLiftType, isRawExperienceSource, playbook, playbookType, retirePlaybookCommand, understandingStatusType,
  type LinkCandidate, type LinkDecision, type Playbook, type PlaybookFactStatus, type PlaybookGovernanceAction, type PlaybookLiftSummary, type PlaybookPolarity, type PlaybookStatus } from './playbook-values.ts';

export * from './playbook-values.ts';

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

export function decideLinkBeforeCreate(
  incoming: { readonly polarity: PlaybookPolarity; readonly learnerExplicit: boolean },
  candidates: readonly LinkCandidate[],
): LinkDecision {
  let best: LinkCandidate | null = null;
  for (const c of candidates) {
    if (best === null || c.cosine > best.cosine || (c.cosine === best.cosine && c.id < best.id)) best = c;
  }
  if (!best) return { kind: 'create' };
  if (best.polarity === incoming.polarity) {
    return !incoming.learnerExplicit && !best.learnerExplicit && !best.protected && best.cosine >= 0.86
      ? { kind: 'merge', targetId: best.id, targetRev: best.rev, cosine: best.cosine }
      : { kind: 'create' };
  }
  return best.cosine >= 0.80 ? { kind: 'dispute', targetId: best.id, targetRev: best.rev, cosine: best.cosine } : { kind: 'create' };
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

export function protectedPlaybook(entry: Playbook) {
  return entry.dedup_meta.learnerAuthored === true || entry.dedup_meta.origin === 'learner_explicit' ||
    entry.governance.learnerPin === true || entry.governance.sticky === true;
}

export function mergePlaybooks(existing: Playbook, incoming: Playbook): Playbook {
  if (existing.polarity !== incoming.polarity) throw new Error('异极经验不能原地合并。');
  if (protectedPlaybook(existing) || protectedPlaybook(incoming)) throw new Error('合并需保留学习者本人治理的经验。');
  const { lift: _staleLift, ...content } = existing;
  const action_how = uniqueText([...existing.action_how, ...incoming.action_how], 32);
  return {
    ...content,
    status: 'candidate',
    version: existing.version + 1,
    scope: { ...existing.scope, triggerConcepts: uniqueText([...existing.scope.triggerConcepts, ...incoming.scope.triggerConcepts], 16) },
    action_how,
    strategy_steps: action_how,
    trigger_when: uniqueText([...existing.trigger_when, ...incoming.trigger_when], 32),
    counterexamples: uniqueText([...existing.counterexamples, ...incoming.counterexamples], 32),
    evidence_refs: uniqueWitnesses([...existing.evidence_refs, ...incoming.evidence_refs]),
    dedup_meta: { ...existing.dedup_meta, origin: 'merged', mergeCount: existing.dedup_meta.mergeCount + 1 },
    reflection: { ...existing.reflection, evidence_refs: uniqueWitnesses([...existing.reflection.evidence_refs, ...incoming.reflection.evidence_refs]) },
  };
}

export const playbookLiftSlotKey = (playbookId: string, version: number) => JSON.stringify([playbookId, version]);

export function readPlaybookLift(read: ReadContext, learner: DerivationSnapshot<unknown>['slot']['learner'], id: FactId, proposal: Playbook) {
  return read.slot({ learner, type: interventionLiftType, key: playbookLiftSlotKey(id, proposal.version) }, { mode: 'following' });
}

export function applyGovernance(current: Playbook, action: PlaybookGovernanceAction): Playbook {
  const governance = { ...current.governance };
  if (action.action === 'pin') governance.learnerPin = true;
  if (action.action === 'unpin') delete governance.learnerPin;
  if (action.action === 'lock') governance.sticky = true;
  if (action.action === 'unlock') delete governance.sticky;
  if (action.action === 'set_ttl') governance.ttlUntil = action.ttlUntil;
  if (action.action === 'clear_ttl') delete governance.ttlUntil;
  if (action.action !== 'edit') return { ...current, governance };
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

export function statusFromLift(polarity: PlaybookPolarity, verdict: unknown): PlaybookFactStatus {
  if (verdict === 'demoted' || verdict === 'stale_review') return verdict;
  if (verdict === 'verified' || (polarity === 'anti_pattern' && verdict === 'anti_verified')) return 'verified';
  return 'candidate';
}

export function applyLiftTransition(current: Playbook, lift: PlaybookLiftSummary): Playbook {
  return { ...current, status: current.status === 'disputed' ? 'disputed' : statusFromLift(current.polarity, lift.verdict), lift: { ...lift } };
}

export function verifiedStatus(playbookId: string, proposal: Playbook, lift: DerivationSnapshot<unknown>, _at?: string): PlaybookStatus {
  const base = { playbookId, version: proposal.version, strategyId: proposal.strategyId, liftId: lift.id };
  const candidate = (reason: string): PlaybookStatus => ({ ...base, status: 'candidate', reason, verificationRefs: [] });
  if (lift.slot.type !== interventionLiftType || lift.slot.key !== playbookLiftSlotKey(playbookId, proposal.version)) return candidate('策略核验槽不匹配。');
  if (lift.outcome.kind === 'unknown') return candidate(lift.outcome.reason);
  const result = record(lift.outcome.value);
  if (result.playbookId !== undefined && (result.playbookId !== playbookId || result.version !== proposal.version || result.strategyId !== proposal.strategyId)) {
    return candidate('核验针对另一策略或版本。');
  }
  let positive = false;
  let negative = false;
  if (result.summary && typeof result.summary === 'object') {
    if (result.polarity !== proposal.polarity) return candidate('核验极性与策略不符。');
    const st = statusFromLift(proposal.polarity, record(result.summary).verdict);
    positive = st === 'verified';
    negative = st === 'demoted';
  } else {
    positive = result.verdict === 'positive';
    negative = result.verdict === 'negative';
  }
  let refs: Witness[] = [];
  if (Array.isArray(result.verificationRefs) && result.verificationRefs.length) {
    try { refs = witnessList(result.verificationRefs); } catch { refs = []; }
  }
  if (!positive && !negative) return candidate('独立证据尚不足以判断效果。');
  return {
    ...base,
    status: positive ? 'verified' : 'demoted',
    reason: positive
      ? (proposal.polarity === 'anti_pattern' ? '负向证据证实该雷区。' : '独立证据显示正向提升。')
      : (proposal.polarity === 'anti_pattern' ? '独立证据证伪该雷区。' : '独立证据为负，停止推荐。'),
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

export async function readVerifiedPlaybook(read: ReadContext, ref: Witness, at?: string) {
  const fact = await openWitness(read, ref, 'teaching');
  if (fact.type !== playbookType) throw new Error('引用未指向策略。');
  const proposal = playbook(fact.value, { allowStatus: true });
  const basis = await openReflection(read, proposal);
  if (!basis.teaching || proposal.polarity === 'anti_pattern' || proposal.status === 'disputed') return null;
  const lift = await readPlaybookLift(read, fact.ref.learner, ref.id, proposal);
  const verified = verifiedStatus(ref.id, proposal, lift, at);
  if (lift.slot.learner !== fact.ref.learner || verified.status !== 'verified') return null;
  let statusId = lift.id;
  if (lift.outcome.kind === 'value' && !record(lift.outcome.value).summary) {
    const current = await read.slot<PlaybookStatus>({ learner: fact.ref.learner, type: understandingStatusType, key: ref.id }, { mode: 'following' });
    if (current.slot.learner !== fact.ref.learner || current.slot.type !== understandingStatusType ||
        current.slot.key !== ref.id || current.outcome.kind !== 'value') return null;
    const checked = current.outcome.value;
    if (checked.status !== 'verified' || checked.playbookId !== ref.id || checked.version !== proposal.version ||
        checked.strategyId !== proposal.strategyId || checked.liftId !== lift.id) return null;
    statusId = current.id;
  }
  for (const verification of verified.verificationRefs) await openWitness(read, verification, 'teaching');
  return {
    proposal,
    status: { ...verified, ...(basis.process ? { process: basis.process } : {}) },
    statusId,
    basis: [ref, ...proposal.evidence_refs, ...verified.verificationRefs],
  };
}

export function pickPlaybookRecall<T extends { antiPattern: boolean; pinned: boolean; legacy: boolean; trial?: boolean }>(
  entries: readonly T[],
): T[] {
  const prioritized = entries.filter(entry => !entry.trial).sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const trial = entries.find(entry => entry.trial);
  if (trial && prioritized.filter(entry => !entry.antiPattern && entry.pinned).length < 3) {
    const index = prioritized.findIndex(entry => !entry.pinned);
    prioritized.splice(index < 0 ? prioritized.length : index, 0, trial);
  }
  if (prioritized.every(entry => entry.legacy)) return prioritized.slice(0, 5);
  return [...prioritized.filter(entry => entry.antiPattern).slice(0, 2), ...prioritized.filter(entry => !entry.antiPattern).slice(0, 3)];
}

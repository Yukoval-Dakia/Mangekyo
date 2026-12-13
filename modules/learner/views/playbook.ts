import type { DerivationSnapshot, FactId, ReadContext } from '@mangekyo/kernel';
import { parsePlaybook } from '../facts/playbook/values.ts';
import { allows, openWitness, record, witnessList, type Witness } from './memory-evidence.ts';
import { preSubmitRevisionWitness } from './pre-submit-process.ts';
import {
  interventionLiftType, isRawExperienceSource, playbookType, understandingStatusType,
  type LinkCandidate, type LinkDecision, type Playbook, type PlaybookFactStatus, type PlaybookPolarity, type PlaybookStatus,
} from './playbook-values.ts';

export * from './playbook-values.ts';

/** 候选经验不继承既有实证。只有读入已保存的经验时才保留核验状态。 */
export function playbook(value: unknown, options?: { readonly allowStatus?: boolean }): Playbook {
  if (options?.allowStatus === true) return parsePlaybook(value);
  const input = record(value);
  if (input.status !== undefined && input.status !== 'candidate') throw new Error('反思提案含未知字段。');
  return parsePlaybook({ ...input, lift: undefined });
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

export function protectedPlaybook(entry: Playbook) {
  return entry.dedup_meta.learnerAuthored === true || entry.dedup_meta.origin === 'learner_explicit' ||
    entry.governance.learnerPin === true || entry.governance.sticky === true;
}

export const playbookLiftSlotKey = (playbookId: string, version: number) => JSON.stringify([playbookId, version]);

export function readPlaybookLift(
  read: ReadContext, learner: DerivationSnapshot<unknown>['slot']['learner'], id: FactId, proposal: Playbook,
) {
  return read.slot({ learner, type: interventionLiftType, key: playbookLiftSlotKey(id, proposal.version) }, { mode: 'following' });
}

export function statusFromLift(polarity: PlaybookPolarity, verdict: unknown): PlaybookFactStatus {
  if (verdict === 'demoted' || verdict === 'stale_review') return verdict;
  if (polarity === 'effective' && verdict === 'provisional_effective') return verdict;
  if ((polarity === 'effective' && verdict === 'verified') || (polarity === 'anti_pattern' && verdict === 'anti_verified'))
    return 'verified';
  return 'candidate';
}

export function verifiedStatus(playbookId: string, proposal: Playbook, lift: DerivationSnapshot<unknown>, _at?: string): PlaybookStatus {
  const base = { playbookId, version: proposal.version, strategyId: proposal.strategyId, liftId: lift.id };
  const candidate = (reason: string): PlaybookStatus => ({ ...base, status: 'candidate', reason, verificationRefs: [] });
  if (lift.slot.type !== interventionLiftType || lift.slot.key !== playbookLiftSlotKey(playbookId, proposal.version))
    return candidate('策略核验槽不匹配。');
  if (lift.outcome.kind === 'unknown') return candidate(lift.outcome.reason);
  const result = record(lift.outcome.value);
  if (result.playbookId !== undefined && (result.playbookId !== playbookId || result.version !== proposal.version
    || result.strategyId !== proposal.strategyId)) {
    return candidate('核验针对另一策略或版本。');
  }
  let provisional = false;
  let positive = false;
  let negative = false;
  if (result.summary && typeof result.summary === 'object') {
    if (result.polarity !== proposal.polarity) return candidate('核验极性与策略不符。');
    const st = statusFromLift(proposal.polarity, record(result.summary).verdict);
    provisional = st === 'provisional_effective';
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
  if (provisional) return {
    ...base, status: 'provisional_effective', reason: '日常练习表现好于预期，还需要独立前后测来验证。', verificationRefs: refs,
  };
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
    const current = await read.slot<PlaybookStatus>(
      { learner: fact.ref.learner, type: understandingStatusType, key: ref.id }, { mode: 'following' },
    );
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

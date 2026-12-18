import { readAvailable, readCurrentSlotOutcome, type FactSnapshot, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { isNonEmptyString } from '@mangekyo/module-activity/views/validation';
import { interventionLiftType, playbookLiftMethod, playbookLiftSlotKey, statusFromLift } from '@mangekyo/module-learner/views/playbook';
import { witness } from '@mangekyo/module-learner/views/memory-evidence';
import { arr as asList, rec as asRec, str } from '@mangekyo/module-learner/views/mastery';
import { purpose as teachingPurpose } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { matchesRef } from './claim-evidence.ts';

const recallTextList = (value: unknown) => asList(value).filter(isNonEmptyString);

export async function readPlaybookEvidence(tx: ReadTransaction, snapshot: FactSnapshot, teaching = false) {
  const data = asRec(snapshot.value);
  if (typeof data.version !== 'number') return;
  const key = playbookLiftSlotKey(snapshot.ref.id, data.version);
  const load = (purpose: string) => readCurrentSlotOutcome<{
    playbookId: string; version: number; strategyId: string; polarity: unknown; summary?: unknown; verificationRefs?: unknown;
  }>(
    tx, { learner: tx.learner, type: interventionLiftType, key },
    playbookLiftMethod, purpose,
  );
  const slot = (teaching ? await load(teachingPurpose) : undefined) ?? await load('background-research');
  if (slot?.outcome.kind !== 'value') return;
  const v = slot.outcome.value;
  if (v.playbookId !== snapshot.ref.id || v.version !== data.version) return;
  if (v.strategyId !== data.strategyId || v.polarity !== data.polarity) return;
  if (!v.summary || !Array.isArray(v.verificationRefs) || !v.verificationRefs.length) return;
  return { id: slot.id, summary: asRec(v.summary), verificationRefs: v.verificationRefs.map(witness) };
}

export function playbookPolicy(data: Record<string, unknown>, nowMs: number) {
  const { polarity, status } = data;
  if (polarity !== undefined && polarity !== 'effective' && polarity !== 'anti_pattern') return;
  const legacy = polarity === undefined;
  if (data.withdrawn === true || status === 'disputed' || status === 'retired' || (legacy && status === 'demoted')) return;
  const { learnerPin, sticky, ttlUntil } = asRec(data.governance);
  const pinned = learnerPin === true;
  const expires = typeof ttlUntil === 'string' ? Date.parse(ttlUntil) : Infinity;
  if (!pinned && sticky !== true && !(expires > nowMs)) return;
  const counters = recallTextList(data.counterexamples);
  const steps = recallTextList(data.action_how ?? data.strategy_steps);
  const antiPattern = polarity === 'anti_pattern' || (legacy && counters.length > 0);
  return { polarity, legacy, pinned, antiPattern, steps, counters } as const;
}

function matchesTrial(data: Record<string, unknown>, concepts: readonly string[], provisional: boolean) {
  if (!recallTextList(asRec(data.scope).triggerConcepts).some(concept => concepts.includes(concept))) return false;
  if (provisional) return true;
  if (data.status !== 'candidate' && data.status !== undefined) return false;
  return ['system_distilled', 'merged'].includes(String(asRec(data.dedup_meta).origin));
}

export async function readPlaybookRecall(
  snapshot: FactSnapshot, nowMs: number,
  reopen: (ref: ReturnType<typeof witness>) => Promise<FactSnapshot | undefined>,
  tx?: ReadTransaction, trialConcepts: readonly string[] = [], teaching = true,
) {
  const data = asRec(snapshot.value);
  const policy = playbookPolicy(data, nowMs);
  if (!policy) return;
  const { polarity, legacy, pinned, antiPattern, steps, counters } = policy;
  const evidence = !legacy && tx ? await readPlaybookEvidence(tx, snapshot, teaching) : undefined;
  const status = polarity === undefined ? data.status : statusFromLift(polarity, evidence?.summary.verdict);
  const verified = status === 'verified';
  const provisional = status === 'provisional_effective';
  const trial = !antiPattern && (status === 'candidate' || provisional) && matchesTrial(data, trialConcepts, provisional);
  if (!legacy && !pinned && !verified && !trial) return;
  if (!steps.length && !counters.length) return;
  const refs = asList(asRec(data.reflection).evidence_refs ?? data.evidence_refs);
  if (!legacy && !refs.length) return;
  const basis: FactSnapshot[] = [];
  for (const raw of [...refs, ...(evidence?.verificationRefs ?? [])]) {
    const ref = trySync(() => witness(raw));
    if (!ref) return;
    const fact = await readAvailable(() => reopen(ref));
    if (!fact || !matchesRef(fact, ref)) return;
    basis.push(fact);
  }
  const title = str(data.strategyId);
  const triggers = recallTextList(data.trigger_when);
  return { title, triggers, steps, counters, basis, antiPattern, verified, pinned, legacy, status, trial: trial && !pinned };
}

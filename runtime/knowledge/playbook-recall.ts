import { readAvailable, type FactSnapshot, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { readCurrentSlotOutcome } from '../../kernel/src/derivations/revalidate.ts';
import { interventionLiftType, playbookLiftMethod, playbookLiftSlotKey, statusFromLift, type PlaybookPolarity } from '../../modules/learner/playbook.ts';
import { witness } from '../../modules/learner/memory-evidence.ts';

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const textList = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())) : [];

export async function readPlaybookEvidence(tx: ReadTransaction, snapshot: FactSnapshot) {
  const data = record(snapshot.value);
  if (typeof data.version !== 'number') return;
  const slot = await readCurrentSlotOutcome<{
    playbookId: string; version: number; strategyId: string; polarity: unknown;
    summary?: unknown; verificationRefs?: unknown;
  }>(tx, { learner: tx.learner, type: interventionLiftType, key: playbookLiftSlotKey(snapshot.ref.id, data.version) },
    playbookLiftMethod, 'background-research');
  if (slot?.outcome.kind !== 'value') return;
  const value = slot.outcome.value;
  if (value.playbookId === snapshot.ref.id && value.version === data.version && value.strategyId === data.strategyId &&
      value.polarity === data.polarity && value.summary && Array.isArray(value.verificationRefs) && value.verificationRefs.length) {
    return { id: slot.id, summary: record(value.summary), verificationRefs: value.verificationRefs.map(witness) };
  }
  return undefined;
}

export async function readPlaybookRecall(
  snapshot: FactSnapshot,
  nowMs: number,
  reopen: (ref: ReturnType<typeof witness>) => Promise<FactSnapshot | undefined>,
  tx?: ReadTransaction,
  trialConcepts: readonly string[] = [],
) {
  const data = record(snapshot.value);
  const governance = record(data.governance);
  const legacy = data.polarity === undefined;
  const pinned = governance.learnerPin === true;
  const expires = typeof governance.ttlUntil === 'string' ? Date.parse(governance.ttlUntil) : Infinity;
  if (data.withdrawn === true || (legacy && data.status === 'demoted') || data.status === 'disputed' || data.status === 'retired'
    || !pinned && governance.sticky !== true && !(expires > nowMs)) return;
  const counters = textList(data.counterexamples);
  const steps = textList(data.action_how ?? data.strategy_steps);
  const antiPattern = data.polarity === 'anti_pattern' || legacy && counters.length > 0;
  if (!legacy && data.polarity !== 'anti_pattern' && data.polarity !== 'effective') return;
  const evidence = !legacy && tx ? await readPlaybookEvidence(tx, snapshot) : undefined;
  const status = legacy ? data.status : statusFromLift(data.polarity as PlaybookPolarity, evidence?.summary.verdict);
  const verified = status === 'verified';
  const trial = !antiPattern && status === 'candidate' && (data.status === 'candidate' || data.status === undefined) &&
    ['system_distilled', 'merged'].includes(String(record(data.dedup_meta).origin)) &&
    textList(record(data.scope).triggerConcepts).some(concept => trialConcepts.includes(concept));
  if (!legacy && !pinned && !verified && !trial) return;
  if (!steps.length && !counters.length) return;

  const refs = record(data.reflection).evidence_refs ?? data.evidence_refs;
  if (!legacy && (!Array.isArray(refs) || !refs.length)) return;
  const basis: FactSnapshot[] = [];
  for (const raw of [...(Array.isArray(refs) ? refs : []), ...(evidence?.verificationRefs ?? [])]) {
    let ref: ReturnType<typeof witness>;
    try { ref = witness(raw); } catch { return; }
    const fact = await readAvailable(() => reopen(ref));
    if (!fact || fact.ref.rev !== ref.rev || fact.accessEpoch !== ref.accessEpoch) return;
    basis.push(fact);
  }
  const title = typeof data.strategyId === 'string' ? data.strategyId.trim() : '';
  return { title, steps, counters, basis, antiPattern, verified, pinned, legacy, status, trial: trial && !pinned };
}

export function pickPlaybookRecall<T extends { antiPattern: boolean; pinned: boolean; legacy: boolean; trial?: boolean }>(entries: readonly T[]): T[] {
  const prioritized = entries.filter(entry => !entry.trial).sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const trial = entries.find(entry => entry.trial);
  if (trial && prioritized.filter(entry => !entry.antiPattern && entry.pinned).length < 3) {
    const index = prioritized.findIndex(entry => !entry.pinned);
    prioritized.splice(index < 0 ? prioritized.length : index, 0, trial);
  }
  if (prioritized.every(entry => entry.legacy)) return prioritized.slice(0, 5);
  return [
    ...prioritized.filter(entry => entry.antiPattern).slice(0, 2),
    ...prioritized.filter(entry => !entry.antiPattern).slice(0, 3),
  ];
}

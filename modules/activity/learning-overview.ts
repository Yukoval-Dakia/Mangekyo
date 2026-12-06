import {
  createCommandReadContext, factId, listFactIds, listLiveFactRows, readable,
  type FactSnapshot, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel';
import goal from '@mangekyo/module-plan/facts/goal';
import task from '@mangekyo/module-plan/facts/organizer-task';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { optionalRecord, tryOr } from './validation.ts';
import type { LearningOverview, LearningOverviewFact, LearningOverviewTask, LearningOverviewWitness } from './workspace-values.ts';

export const learningOverviewPurpose = 'teaching';
const taskLimit = 50;

export type LearningOverviewAccess = {
  readonly callerPurpose: string;
  readonly maySend: (fact: LearningOverviewFact, snapshot: FactSnapshot) => boolean;
  readonly track?: (snapshot: FactSnapshot) => void;
};
type FactReader = Pick<ReadContext, 'fact'>;

const witness = (fact: LearningOverviewFact): LearningOverviewWitness => ({
  id: fact.id, rev: fact.rev, type: fact.type, accessEpoch: fact.accessEpoch,
});

async function authorized(id: string, access: LearningOverviewAccess, read: FactReader) {
  const fact = await readable(() => read.fact(factId(id), { mode: 'following' }));
  if (!fact) return;
  const output = { id, rev: fact.ref.rev, type: fact.type, value: fact.value, accessEpoch: fact.accessEpoch };
  return access.maySend(output, fact) ? { output, snapshot: fact } : undefined;
}

export async function readGoal(
  tx: ReadTransaction & ActivityEvidenceReadScope, access: LearningOverviewAccess,
  read: FactReader = createCommandReadContext(tx, access.callerPurpose),
) {
  const [id] = await listFactIds(tx, { types: [goal.type], order: 'created_desc', limit: 1 });
  if (!id) return { state: 'empty' as const };
  const fact = await authorized(id, access, read);
  if (!fact) return { state: 'unavailable' as const };
  access.track?.(fact.snapshot);
  return { state: 'set' as const, ...goal.schema.parse(fact.output.value), witness: witness(fact.output) };
}

export async function readTasks(
  tx: ReadTransaction & ActivityEvidenceReadScope, access: LearningOverviewAccess,
  limit: number | null = taskLimit, read: FactReader = createCommandReadContext(tx, access.callerPurpose),
): Promise<LearningOverview['tasks']> {
  const live = await listLiveFactRows(tx, { types: [task.type], purpose: access.callerPurpose });
  const dateOf = (data: unknown) => {
    const raw = optionalRecord(data)?.date;
    return raw == null ? null : String(raw);
  };
  const doneRank = (data: unknown) => {
    const raw = optionalRecord(data)?.done;
    return raw === false || raw === 'false' ? 0 : raw === true || raw === 'true' ? 1 : 2;
  };
  const rows = [...live].sort((a, b) => {
    const da = dateOf(a.data);
    const db = dateOf(b.data);
    if (da !== db) return da === null ? 1 : db === null ? -1 : da < db ? -1 : 1;
    const doneDiff = doneRank(a.data) - doneRank(b.data);
    if (doneDiff !== 0) return doneDiff;
    if (limit !== null && a.createdTick !== b.createdTick) return BigInt(a.createdTick) < BigInt(b.createdTick) ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const items: LearningOverviewTask[] = [];
  const witnesses: LearningOverviewWitness[] = [];
  let partial = false;
  for (const row of limit === null ? rows : rows.slice(0, limit)) {
    const fact = await authorized(row.id, access, read);
    if (!fact) continue;
    const parsed = tryOr(() => task.schema.parse(fact.output.value));
    if (!parsed) {
      partial = true;
      continue;
    }
    items.push({ id: fact.output.id, rev: fact.output.rev, ...parsed });
    witnesses.push(witness(fact.output));
    access.track?.(fact.snapshot);
  }
  if (!items.length) return { state: partial ? 'unavailable' : 'empty', witnesses: [] };
  return { state: partial || (limit !== null && rows.length > limit) ? 'partial' : 'available', items, witnesses };
}

export async function readLearningOverview(
  tx: ReadTransaction & ActivityEvidenceReadScope, access: LearningOverviewAccess,
): Promise<LearningOverview> {
  const read = createCommandReadContext(tx, access.callerPurpose);
  const current = await readGoal(tx, access, read);
  const goalView: LearningOverview['goal'] = current.state === 'set'
    ? { state: current.state, text: current.text, status: current.status, witness: current.witness } : current;
  const tasks = await readTasks(tx, access, taskLimit, read);
  return { goal: goalView, tasks, witnesses: [...(goalView.state === 'set' ? [goalView.witness] : []), ...tasks.witnesses] };
}

import type { FactId, ReadContext } from '@mangekyo/kernel';
import organizerTask from '@mangekyo/module-plan/facts/organizer-task';
import { WorkspaceInputError, workspaceEntry, workspaceEntryType, type WorkspaceEntryBasis } from './workspace-entry-values.ts';

export type LearningOverviewWitness = { readonly id: string; readonly rev: number; readonly type: string; readonly accessEpoch: string };
export type LearningOverviewFact = LearningOverviewWitness & { readonly value: unknown };
export type LearningOverviewTask = ReturnType<typeof organizerTask.schema.parse> & Pick<LearningOverviewWitness, 'id' | 'rev'>;
export type LearningOverview = {
  readonly goal:
    | { readonly state: 'empty' | 'unavailable' }
    | { readonly state: 'set'; readonly text: string | null; readonly status?: 'active' | 'paused' | 'completed' | 'exited'; readonly witness: LearningOverviewWitness };
  readonly tasks:
    | { readonly state: 'empty' | 'unavailable'; readonly witnesses: readonly [] }
    | { readonly state: 'partial' | 'available'; readonly items: readonly LearningOverviewTask[]; readonly witnesses: readonly LearningOverviewWitness[] };
  readonly witnesses: readonly LearningOverviewWitness[];
};

export async function verifyWorkspaceEntryBasis(
  read: Pick<ReadContext, 'fact'>, id: FactId, basis: readonly WorkspaceEntryBasis[],
): Promise<void> {
  const visited = new Set<string>();
  const visiting = new Set<string>([id]);
  async function visit(w: WorkspaceEntryBasis) {
    if (visiting.has(w.id)) throw new WorkspaceInputError('引用会形成循环。');
    const key = `${w.id}:${w.rev}:${w.epoch}`;
    if (visited.has(key)) return;
    if (visited.size + visiting.size > 1024 || visiting.size > 32) throw new WorkspaceInputError('依据清单太长。');
    const fact = await read.fact(w.id, { mode: 'following' });
    if (fact.accessEpoch !== w.epoch || fact.ref.rev !== w.rev)
      throw new WorkspaceInputError('来源版本或用途已经变化，请重新读取。', 'basis_stale');
    if (fact.type === workspaceEntryType) {
      visiting.add(w.id);
      for (const source of workspaceEntry(fact.value).basis) await visit(source);
      visiting.delete(w.id);
    }
    visited.add(key);
  }
  for (const witness of basis) await visit(witness);
}

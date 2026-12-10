import type { CommandContext, FactId } from '@mangekyo/kernel';
import organizerTask from '@mangekyo/module-plan/facts/organizer-task';
import {
  WorkspaceInputError, workspaceAttemptTypes, workspaceEntry, workspaceEntryType, workspaceShareableTypes,
  type WorkspaceEntryBasis, type WorkspaceEntryFields,
} from './workspace-entry-values.ts';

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
  read: Pick<CommandContext['read'], 'fact'>, id: FactId, basis: readonly WorkspaceEntryBasis[],
): Promise<void> {
  const visited = new Set<string>();
  const visiting = new Set<string>([id]);
  async function visit(w: WorkspaceEntryBasis) {
    if (visiting.has(w.id)) throw new WorkspaceInputError('引用会形成循环。');
    const key = `${w.id}:${w.rev}:${w.epoch}`;
    if (visited.has(key)) return;
    if (visited.size + visiting.size > 1024 || visiting.size > 32) throw new WorkspaceInputError('依据清单太长。');
    const fact = await read.fact(w.id, { mode: 'following' });
    if (fact.accessEpoch !== w.epoch || fact.ref.rev !== w.rev) throw new WorkspaceInputError('来源版本或用途已经变化，请重新读取。');
    if (fact.type === workspaceEntryType) {
      visiting.add(w.id);
      for (const source of workspaceEntry(fact.value).basis) await visit(source);
      visiting.delete(w.id);
    }
    visited.add(key);
  }
  for (const witness of basis) await visit(witness);
}

export async function verifyWorkspaceEntry(
  ctx: CommandContext, id: FactId, entry: WorkspaceEntryFields, basis: readonly WorkspaceEntryBasis[],
): Promise<void> {
  await verifyWorkspaceEntryBasis(ctx.read, id, basis);
  const sources = new Set(basis.map(w => w.id));
  let hasAttempt = false;
  for (const link of entry.links) {
    if (!sources.has(link)) {
      throw new WorkspaceInputError('links 中的记录尚未读取。请用 read_workspace 打开要关联的 id，或从本轮新建条目的回执复制 id。');
    }
    const fact = await ctx.read.fact(link, { mode: 'following' });
    if (!workspaceShareableTypes.includes(fact.type)) throw new WorkspaceInputError('这条记录不能作为关联。');
    if (entry.kind === 'relation' && (fact.type !== workspaceEntryType || workspaceEntry(fact.value).kind !== 'concept')) {
      throw new WorkspaceInputError('关系两端必须是两个概念。');
    }
    hasAttempt ||= workspaceAttemptTypes.includes(fact.type);
  }
  if ((entry.kind === 'observation' || entry.kind === 'annotation') && !hasAttempt) {
    throw new WorkspaceInputError('请在 links 中关联实际读取的原始作答。');
  }
}

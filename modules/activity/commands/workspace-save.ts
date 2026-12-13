import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import entryFact from '../facts/workspace-entry.ts';
import { storagePurpose } from '../views/library-values.ts';
import {
  workspaceAttemptTypes, saveWorkspaceEntryCommand, WorkspaceInputError, workspaceShareableTypes,
} from '../views/workspace-entry-values.ts';
import { verifyWorkspaceEntryBasis } from '../views/workspace-values.ts';
import { saveWorkspaceEntryInput } from './workspace/inputs.ts';

export default defineCommand({
  type: saveWorkspaceEntryCommand, destructive: false, schema: { parse: saveWorkspaceEntryInput },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    const data = { ...input.entry, basis: input.basis };
    if (input.expectedRev !== undefined) {
      const current = await ctx.read.fact(input.id, { mode: 'following' });
      if (current.ref.rev !== input.expectedRev) {
        throw new WorkspaceInputError('条目已有新版本。请用 read_workspace 读取当前版本，再用 id 和需要修改的字段保存。');
      }
      if (current.type !== entryFact.type || entryFact.schema.parse(current.value).kind !== input.entry.kind) {
        throw new WorkspaceInputError('修改时请沿用原条目的 kind，或省略 kind 只传有变化的字段。');
      }
    }
    await verifyWorkspaceEntryBasis(ctx.read, input.id, data.basis);
    const sources = new Set(data.basis.map(w => w.id));
    let hasAttempt = false;
    for (const link of data.links) {
      if (!sources.has(link)) {
        throw new WorkspaceInputError('links 中的记录尚未读取。请用 read_workspace 打开要关联的 id，或从本轮新建条目的回执复制 id。');
      }
      const fact = await ctx.read.fact(link, { mode: 'following' });
      if (!workspaceShareableTypes.includes(fact.type)) throw new WorkspaceInputError('这条记录不能作为关联。');
      if (data.kind === 'relation' && (fact.type !== entryFact.type || entryFact.schema.parse(fact.value).kind !== 'concept')) {
        throw new WorkspaceInputError('关系两端必须是两个概念。');
      }
      hasAttempt ||= workspaceAttemptTypes.includes(fact.type);
    }
    if ((data.kind === 'observation' || data.kind === 'annotation') && !hasAttempt) {
      throw new WorkspaceInputError('请在 links 中关联实际读取的原始作答。');
    }
    return input.expectedRev === undefined
      ? [{
        kind: 'create', id: input.id, factType: entryFact.type, data,
        purpose: input.purpose === storagePurpose ? [storagePurpose] : [storagePurpose, 'teaching'],
      }]
      : [{ kind: 'revise', id: input.id, expectedRev: input.expectedRev, data }];
  },
});

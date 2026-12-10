import { defineCommand, factId, type FactWrite, type Revision } from '@mangekyo/kernel';
import { integer, record, text } from '../views/memory-evidence.ts';
import { mergePlaybooks, openReflection, playbook, playbookType, playbookValidUntil, protectedPlaybook } from '../views/playbook.ts';

function validUntilMirror(data: ReturnType<typeof playbook>) {
  const validUntil = playbookValidUntil(data);
  return validUntil === undefined ? data : { ...data, valid_until: validUntil };
}

// Link-Before-Create write path. The similarity scan itself is a read-side
// concern of the runtime/skill (pgvector cosine over C4 retrieval embeddings);
// this command performs the low-entropy mutation the decision implies.
// - merge: same-polarity cos>=0.86, revise in place counting the merge.
// - mark_disputed: cross-polarity cos>=0.80, tag the system-authored entry
//   disputed and optionally create the incoming learner-explicit entry.
export default defineCommand({
  type: 'learner.linkPlaybook',
  destructive: false,
  schema: {
    parse(value) {
      const input = record(value);
      const mode = text(input.mode, 24);
      if (mode !== 'merge' && mode !== 'mark_disputed') throw new Error('低熵合并模式无效。');
      return {
        mode: mode as 'merge' | 'mark_disputed',
        targetId: factId(text(input.targetId, 26)),
        targetRev: integer(input.targetRev, 1) as Revision,
        incoming: playbook(input.incoming),
        preserveTarget: input.preserveTarget === true,
        ...(input.newId === undefined ? {} : { newId: factId(text(input.newId, 26)) }),
      };
    },
  },
  async write(ctx, { mode, targetId, targetRev, incoming, newId, preserveTarget }): Promise<readonly FactWrite[]> {
    const target = await ctx.read.fact(targetId, { mode: 'following' });
    if (target.type !== playbookType || target.ref.rev !== targetRev) throw new Error('目标经验版本已变化。');
    const existing = playbook(target.value, { allowStatus: true });
    await openReflection(ctx.read, incoming);
    const writes: FactWrite[] = [];
    if (mode === 'merge') {
      if (existing.polarity !== incoming.polarity) throw new Error('异极经验不能原地合并。');
      if (incoming.version !== 1) throw new Error('合入的新经验须为初版。');
      const merged = mergePlaybooks(existing, incoming);
      const { teaching } = await openReflection(ctx.read, merged);
      if (!teaching && (target.purpose.includes('teaching') || target.purpose.includes('all')))
        throw new Error('合并依据不允许教学。');
      writes.push({ kind: 'revise', id: targetId, expectedRev: targetRev, data: validUntilMirror(merged) });
      return writes;
    }
    if (existing.polarity === incoming.polarity) throw new Error('同极经验应走原地合并。');
    if (!newId || newId === targetId) throw new Error('异极冲突须携带另一条经验。');
    if (existing.dedup_meta.conflictsWith.includes(newId)) throw new Error('冲突标记重复。');
    const disputed = {
      ...existing,
      status: protectedPlaybook(existing) ? existing.status : 'disputed' as const,
      dedup_meta: {
        ...existing.dedup_meta,
        conflictsWith: [...existing.dedup_meta.conflictsWith, newId],
      },
    };
    if (!preserveTarget && !protectedPlaybook(existing))
      writes.push({ kind: 'revise', id: targetId, expectedRev: targetRev, data: validUntilMirror(disputed) });
    if (incoming.version !== 1) throw new Error('新建经验须为初版。');
    const { teaching } = await openReflection(ctx.read, incoming);
    writes.push({
      kind: 'create', id: newId, factType: playbookType, data: validUntilMirror({ ...incoming, status: protectedPlaybook(incoming) ? incoming.status : 'disputed',
        dedup_meta: { ...incoming.dedup_meta, conflictsWith: [...incoming.dedup_meta.conflictsWith, targetId] } }),
      purpose: ['storage', 'background-research', ...(teaching ? ['teaching'] : [])],
    });
    return writes;
  },
});

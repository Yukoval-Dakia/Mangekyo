import { defineCommand, isFactNotFound, readable, factId, stableId, type FactWrite } from '@mangekyo/kernel';
import { appendMisconception, contributionId, contributions, misconceptionType } from '../views/misconception.ts';
import { rec } from '../views/mastery.ts';
import { witness } from '../views/memory-evidence.ts';

export default defineCommand({
  type: appendMisconception, destructive: false, schema: { parse: witness },
  async write({ read }, ref): Promise<readonly FactWrite[]> {
    const source = await read.fact(ref.id, { mode: 'following' });
    if (source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch) throw new Error('错因来源已经变化。');
    const d = rec(source.value);
    const linked = source.type === 'activity.workbookCorrection' ? rec(d.attempt).id
      : source.type === 'activity.studyTurn' ? rec(d.currentObject).id
      : source.type === 'activity.interactiveCheck' ? d.turnId : rec(d.belief).turn;
    const parent = linked ? await readable(() => read.fact(factId(String(linked)), { mode: 'following' })) : undefined;
    if (linked && (!parent || rec(parent.value).turnOnly)) return [];
    const rows = contributions(source, parent);
    if (!rows.length) return [];
    for (const target of [source.ref.id, parent?.ref.id, ...rows.map(r => r.conceptId)]) {
      if (!target) continue;
      const hold = await read.fact(factId(stableId('memory-hold', target)), { mode: 'following' }).catch(error => {
        if (!isFactNotFound(error)) throw error;
      });
      if (hold && rec(hold.value).held) return [];
    }
    const purpose = ['storage'];
    const grants = (list: readonly string[]) => list.includes('teaching') || list.includes('all');
    if (grants(source.purpose) && (!parent || grants(parent.purpose))) purpose.push('teaching');
    if (source.purpose.includes('background-research') && (!parent || parent.purpose.includes('background-research')))
      purpose.push('background-research');
    return rows.map(data => ({ kind: 'create', id: contributionId(data), factType: misconceptionType, data, purpose }));
  },
});

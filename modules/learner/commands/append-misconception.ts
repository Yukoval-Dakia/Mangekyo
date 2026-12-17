import { parseTextbookBasis } from '@mangekyo/module-content/views/asset-contract';
import { currentIntakeBasis } from '@mangekyo/module-content/views/intake-question-bank';
import { defineCommand, isFactNotFound, readable, factId, stableId, type FactWrite } from '@mangekyo/kernel';
import { appendMisconception, contributionId, contributions, misconceptionType } from '../views/misconception.ts';
import { arr, rec } from '../views/mastery.ts';
import { witness } from '../views/memory-evidence.ts';

export default defineCommand({
  type: appendMisconception, destructive: false, schema: { parse: witness },
  async write({ read }, ref): Promise<readonly FactWrite[]> {
    const source = await read.fact(ref.id, { mode: 'following' });
    if (source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch) throw new Error('错因来源已经变化。');
    // A submitted workbook is immutable. Further grants cannot create a missing or duplicate pointer.
    if (source.type === 'activity.workbookAttempt' && source.ref.rev !== 1) return [];
    const d = rec(source.value);
    const linked = source.type === 'activity.workbookCorrection' ? rec(d.attempt).id
      : source.type === 'activity.studyTurn' ? rec(d.currentObject).id
      : source.type === 'activity.interactiveCheck' ? d.turnId : rec(d.belief).turn;
    const parent = linked ? await readable(() => read.fact(factId(String(linked)), { mode: 'following' })) : undefined;
    if (linked && (!parent || rec(parent.value).turnOnly)) return [];
    const attempt = source.type === 'activity.workbookAttempt' ? source : parent;
    const questions = arr(rec(rec(attempt?.value).paper).questions).map(rec);
    const dialogue = source.type === 'activity.studyTurn';
    const grants = (list: readonly string[]) => list.includes('teaching') || list.includes('all');
    if (dialogue && (!parent || !grants(source.purpose) || !grants(parent.purpose))) return [];
    const rows = [];
    const sources = new Set<string>();
    for (const row of contributions(source, parent)) {
      if (dialogue) {
        const concept = await readable(() => read.fact(row.conceptId, { mode: 'following' }));
        if (!concept || !grants(concept.purpose)) continue;
      }
      const basis = questions.find(q => q.id === row.itemId)?.intakeBasis;
      if (basis) {
        const witnesses = parseTextbookBasis(basis);
        if (!await currentIntakeBasis(read, witnesses)) continue;
        for (const { id } of witnesses) sources.add(id);
      }
      rows.push(row);
    }
    if (!rows.length) return [];
    for (const target of [source.ref.id, parent?.ref.id, ...rows.map(r => r.conceptId), ...sources]) {
      if (!target) continue;
      const hold = await read.fact(factId(stableId('memory-hold', target)), { mode: 'following' }).catch(error => {
        if (!isFactNotFound(error)) throw error;
      });
      if (hold && rec(hold.value).held) return [];
    }
    const purpose = ['storage'];
    if (grants(source.purpose) && (!parent || grants(parent.purpose))) purpose.push('teaching');
    if (source.purpose.includes('background-research') && (!parent || parent.purpose.includes('background-research')))
      purpose.push('background-research');
    return rows.map(data => ({ kind: 'create', id: contributionId(data), factType: misconceptionType, data, purpose }));
  },
});

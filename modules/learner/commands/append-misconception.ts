import { ulidPattern } from '@mangekyo/module-content/views/parse';
import { parseTextbookBasis } from '@mangekyo/module-content/views/asset-contract';
import { currentIntakeBasis } from '@mangekyo/module-content/views/intake-question-bank';
import { defineCommand, isFactNotFound, readable, factId, stableId, type FactWrite } from '@mangekyo/kernel';
import { appendMisconception, contributionId, contributions, misconceptionType } from '../views/misconception.ts';
import { arr, rec } from '../views/mastery.ts';
import { witness } from '../views/memory-evidence.ts';

export default defineCommand({
  type: appendMisconception, destructive: false,
  schema: { parse: input => ({ ...witness(input), turnUses: arr(rec(input).turnUses) }) },
  async write({ read }, ref): Promise<readonly FactWrite[]> {
    const source = await read.fact(ref.id, { mode: 'following' });
    if (source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch) throw new Error('错因来源已经变化。');
    // A submitted workbook is immutable. Further grants cannot create a missing or duplicate pointer.
    if (source.type === 'activity.workbookAttempt' && source.ref.rev !== 1) return [];
    const d = rec(source.value);
    const linked = source.type === 'activity.workbookCorrection' ? rec(d.attempt).id
      : source.type === 'activity.studyTurn' ? rec(d.currentObject).id
      : source.type === 'learner.cognitiveRebuttal' ? d.targetSubmissionId
      : source.type === 'activity.interactiveCheck' ? d.turnId : rec(d.belief).turn;
    if (linked && !ulidPattern.test(String(linked))) return [];
    const parent = linked ? await readable(() => read.fact(factId(String(linked)), { mode: 'following' })) : undefined;
    if (linked && (!parent || rec(parent.value).turnOnly)) return [];
    const attempt = source.type === 'activity.workbookAttempt' ? source : parent;
    const questions = arr(rec(rec(attempt?.value).paper).questions).map(rec);
    const dialogue = source.type === 'activity.studyTurn';
    const uses = [];
    for (const use of ['teaching', 'background-research']) {
      if (dialogue && !ref.turnUses.includes(use)) continue;
      const options = { mode: 'following' as const, requirePurpose: use };
      if (!await readable(() => read.fact(source.ref.id, options))) continue;
      if (parent && !await readable(() => read.fact(parent.ref.id, options))) continue;
      uses.push(use);
    }
    if (dialogue && !uses.length) return [];
    const rows = [];
    const sources = new Set<string>();
    for (const row of contributions(source, parent)) {
      const granted = [];
      for (const use of uses) {
        if (await readable(() => read.fact(row.conceptId, { mode: 'following', requirePurpose: use }))) granted.push(use);
      }
      if (dialogue && !granted.length) continue;
      const basis = questions.find(q => q.id === row.itemId)?.intakeBasis;
      if (basis) {
        const witnesses = parseTextbookBasis(basis);
        if (!await currentIntakeBasis(read, witnesses)) continue;
        for (const { id } of witnesses) sources.add(id);
      }
      rows.push({ data: row, purpose: ['storage', ...granted] });
    }
    if (!rows.length) return [];
    for (const target of [source.ref.id, parent?.ref.id, ...rows.map(r => r.data.conceptId), ...sources]) {
      if (!target) continue;
      const hold = await read.fact(factId(stableId('memory-hold', target)), { mode: 'following' }).catch(error => {
        if (!isFactNotFound(error)) throw error;
      });
      if (hold && rec(hold.value).held) return [];
    }
    return rows.map(({ data, purpose }) => ({ kind: 'create', id: contributionId(data), factType: misconceptionType, data, purpose }));
  },
});

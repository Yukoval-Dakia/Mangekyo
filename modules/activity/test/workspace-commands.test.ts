import { expect, it, vi } from 'vitest';
import { factId, learnerId, type CommandContext, type Revision } from '@mangekyo/kernel';
import save from '../commands/workspace-save.ts';
import teaching from '../commands/workspace-teaching.ts';
import restore from '../commands/organizer-note-restore.ts';
import issue from '../commands/recall-issue.ts';
import submit from '../commands/recall-submit.ts';
import entryFact from '../facts/workspace-entry.ts';
import issuanceFact from '../facts/recall-issuance.ts';
import { matchingRecallReveal, recallTarget } from '../views/recall.ts';
import { WorkspaceInputError } from '../views/workspace-entry-values.ts';

const id = factId('1'.repeat(26));
const source = factId('2'.repeat(26));
const origin = factId('3'.repeat(26));
const learner = learnerId('4'.repeat(26));
const unexpected = async (): Promise<never> => { throw new Error('Unexpected read'); };
const context = (fact: (id: string, options: { mode: string; rev?: number }) => Promise<unknown>): CommandContext => ({
  learner, read: { fact: fact as CommandContext['read']['fact'], slot: unexpected, range: unexpected },
});

it('workspace saves preserve link order, check each basis epoch and reject cycles before writing', async () => {
  const basis = [{ id: source, rev: 1, epoch: 5 }, { id: origin, rev: 1, epoch: '5' }];
  const entry = { kind: 'relation', title: '  前提  ', links: [origin, source] };
  const input = save.schema.parse({ id, basis, entry });
  const concept = { kind: 'concept', title: '定义', body: '原文', basis: [] };
  const ctx = context(async key => ({
    type: entryFact.type, ref: { id: key, rev: 1 }, accessEpoch: '5', value: concept,
  }));
  const [write] = await save.write(ctx, input, undefined);
  expect(write).toMatchObject({
    kind: 'create', purpose: ['storage', 'teaching'],
    data: { title: '前提', links: [origin, source], basis: [{ id: source, epoch: '5' }, { id: origin, epoch: '5' }] },
  });
  const saveWithOrigin = (epoch: string, nested: unknown[]) => save.write(context(async key => ({
    type: entryFact.type, ref: { id: key, rev: 1 }, accessEpoch: key === source ? '5' : epoch,
    value: { ...concept, basis: key === source ? nested : [] },
  })), input, undefined);
  await expect(saveWithOrigin('6', [basis[1]])).rejects.toThrow('来源版本或用途已经变化');
  await expect(saveWithOrigin('5', [{ id, rev: 1, epoch: '5' }])).rejects.toThrow('引用会形成循环');
  expect(() => save.schema.parse({ id, entry: { ...entry, links: [id, source] }, basis: null })).toThrow('链接不能指向条目自身');
  expect(() => entryFact.schema.parse({ ...concept, tags: ['重复', '重复'] })).toThrow(WorkspaceInputError);
});

it('limits companion revocation to the requested purpose and refuses re-granting a study turn', async () => {
  const purpose = 'background-research';
  const ctx = context(async () => ({
    type: 'activity.studyTurn', ref: { id, rev: 3 }, purpose: ['storage', 'teaching', purpose],
    value: { sessionId: id, caseId: 'companion', parentId: null, answer: '提问', model: 'm', baseUrl: 'fixture' },
  }));
  const run = (enabled: boolean) => teaching.write(ctx, teaching.schema.parse({ id, expectedRev: 3, enabled, purpose }), undefined);
  await expect(run(false)).resolves.toEqual([
    { kind: 'set_purpose', id, expectedRev: 3, purpose: ['storage', 'teaching'], scopedPurpose: purpose },
  ]);
  await expect(run(true)).rejects.toThrow('这类记录不能从工作区开放');
  const raw = { id, expectedRev: 3, enabled: false, use: purpose };
  expect(teaching.schema.parse({ ...raw, intakeId: source })).toEqual({ ...raw, intakeId: source });
  expect(() => teaching.schema.parse({ ...raw, purpose, use: 'teaching' })).toThrow('用途不一致');
  expect(() => teaching.schema.parse({ ...raw, intakeId: 1 })).toThrow('交入记录标识无效');
});

it('restores a pinned note only after reading the current note and rechecking the linked material', async () => {
  const input = restore.schema.parse({ id, expectedRev: 3, restoreRev: 1 });
  const note = { title: '原题', markdown: '旧内容', source: { id: source, title: '旧标题' } };
  const fact = vi.fn(async (key: string) => ({
    value: key === source ? { title: '新标题', text: '内容' } : note,
  }));
  await expect(restore.write(context(fact), input, undefined)).resolves.toEqual([{
    kind: 'correct', id, expectedRev: 3, data: { ...note, source: { id: source, title: '新标题' } },
  }]);
  expect(fact.mock.calls).toEqual([
    [id, { mode: 'following' }], [id, { mode: 'pinned', rev: 1 }], [source, { mode: 'following' }],
  ]);
  const denied = context(async key => {
    if (key === source) throw new Error('revoked');
    return { value: note };
  });
  await expect(restore.write(denied, input, undefined)).rejects.toThrow('revoked');
});

it('matches a recall response to the pinned issuance without accepting an unissued item', async () => {
  const item = { itemId: id, prompt: '题目', answer: '参考' };
  const issuance = {
    turn: { id: factId('5'.repeat(26)), rev: 1 }, version: factId('6'.repeat(26)), materials: [],
    items: [item, { ...item, itemId: origin }],
  };
  const parsed = issuanceFact.schema.parse(issuance);
  const turn = vi.fn(async () => ({ type: 'activity.studyTurn' }));
  const issuedInput = issue.schema.parse({ id: source, data: issuance });
  await expect(issue.write(context(turn), issuedInput, undefined)).resolves.toMatchObject([
    { kind: 'create', id: source, factType: issuanceFact.type, data: parsed, purpose: ['storage'] },
  ]);
  expect(turn).toHaveBeenCalledWith(issuance.turn.id, { mode: 'pinned', rev: 1 });
  const issued = { id: source, rev: 2 as Revision };
  const target = recallTarget(issued, item.itemId);
  const reveal = {
    kind: 'opened', content: issued, mount: target, step: { kind: 'solution', order: 1 }, alsoAppliesTo: [],
  } as const;
  expect(matchingRecallReveal(reveal, issued, parsed.items[0]!)).toBe(reveal);
  expect(matchingRecallReveal(reveal, issued, parsed.items[1]!)).toBeUndefined();
  expect(matchingRecallReveal({ ...reveal, alsoAppliesTo: [target.item] }, issued, parsed.items[0]!)).toBeUndefined();
  const fact = vi.fn(async () => ({ type: issuanceFact.type, value: issuance }));
  const run = (itemId: string) => submit.write(context(fact), submit.schema.parse({
    id: origin, data: { issuance: issued, itemId, responseId: 'answer', answer: ' 回答 ', observation: 'unknown' },
  }), undefined);
  await expect(run(id)).resolves.toMatchObject([{ kind: 'create', purpose: ['storage'], data: { answer: ' 回答 ' } }]);
  expect(fact).toHaveBeenCalledWith(source, { mode: 'pinned', rev: 2 });
  await expect(run(source)).rejects.toThrow('回忆题作答与发放题项不匹配');
  expect(() => issuanceFact.schema.parse({ ...issuance, items: [item, item] })).toThrow('回忆题题项重复');
});

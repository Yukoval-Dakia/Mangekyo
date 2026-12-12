import { expect, it } from 'vitest';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioLearner as learner } from '../../core/identity.ts';
import { openTextbook, reviseTextbookCommand } from '../../knowledge/textbook.ts';
import { loadStudioTestModule, studioTestCommands } from './modules.ts';

it.skipIf(!testDatabaseUrl)('撤回整组教材插入和独占依据，保留后续修改并重放撤回回执', () =>
  withLearnerDatabase(learner, async db => {
    const content = await loadStudioTestModule('content');
    const textbook = openTextbook(db, content, { async onFactsChanged() {} });
    const { sendAs } = studioTestCommands(db, [content], 'textbook-undo-group', 'teaching');
    const request = (name: string) => stableId('textbook-undo-group', name);
    const create = (title: string, text: string) => textbook.create({
      learner, requestId: request(title), clientEditSeq: 0, purpose: ['storage', 'teaching'],
      page: { title, blocks: [{ id: 'root', parentId: null, body: { kind: 'text', text } }] },
    });
    const source = await create('来源页', '先通分，再相加。');
    const observed = await textbook.get({ learner, id: source.id, purpose: 'teaching' });
    const basis = [{ id: observed.id, rev: observed.rev, epoch: observed.accessEpoch, type: textbookPageType }];
    const target = await create('目标页', '分数加法');
    const page = { learner, id: target.id };
    const proposal = await sendAs(reviseTextbookCommand, 'proposal', {
      id: target.id, expectedRev: target.rev, clientEditSeq: 1, basis,
      edits: [
        { kind: 'insert_after', blockId: 'A', afterId: 'root', body: { kind: 'text', text: '先通分' } },
        { kind: 'insert_after', blockId: 'B', afterId: 'A', body: { kind: 'text', text: '再相加' } },
      ],
    }, 'companion');
    expect(proposal.state).toBe('proposed');
    const decision = await textbook.proposal(page, proposal.commandId, { blockIds: ['A', 'B'] });
    expect(decision).toMatchObject({ status: 'applied', result: { id: target.id, rev: 2, undo_token: expect.any(String) } });
    const result = decision.result!;
    const updated = { id: 'root', parentId: null, body: { kind: 'text', text: '异分母分数加法' } };
    await textbook.revise({
      ...page, requestId: request('rewrite'), expectedRev: result.rev, clientEditSeq: 2,
      edits: [{ kind: 'rewrite', blockId: updated.id, body: updated.body }],
    });
    expect(await textbook.get(page)).toMatchObject({ rev: 3, blocks: [updated, { id: 'A' }, { id: 'B' }], basis });

    const undone = await textbook.undo(page, result.undo_token);
    expect(undone).toMatchObject({ status: 'reverted', ref: { ...page, rev: 4 } });
    expect(await textbook.undo(page, result.undo_token)).toEqual(undone);
    const restored = await textbook.get(page);
    expect(restored).toMatchObject({ rev: 4, blocks: [updated] });
    expect(restored).not.toHaveProperty('basis');
  }),
);

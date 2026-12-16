import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioLearner, studioModule } from '../../core/identity.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { openClassrooms } from '../classroom.ts';

it('不同课堂同号和同课堂长前缀讲义块可分别追加，重放返回原版', () =>
  withLearnerDatabase(studioLearner, async db => {
    const hooks = createStudioCommandHooks();
    const rooms = openClassrooms(db, await studioModule('activity'), hooks);
    const textbook = openTextbook(db, await studioModule('content'), hooks);
    const ids = ['blk-1', ...['a', 'b'].map(suffix => 'x'.repeat(63) + suffix)];
    const prepare = async (topic: string) => factId((await rooms.prepInBackground({
      topic, requestId: 'prepare-' + topic, minutes: 15,
      blocks: ids.map(id => ({ id, kind: 'explanation', title: topic, markdown: id })),
    })).id);
    const a = await prepare('first');
    const b = await prepare('second');
    const first = await rooms.distillBlock(a, 'blk-1', { requestId: 'create-first' }, textbook);
    const targetPageId = first.pageId;
    const append = (id: string, requestId: string) => rooms.distillBlock(b, id, { requestId, targetPageId }, textbook);
    const receipts = [first];
    for (const id of ids) receipts.push(await append(id, 'append-' + id));
    await expect(append('blk-1', 'append-blk-1')).resolves.toMatchObject({
      pageId: targetPageId, rev: 2, blockId: receipts[1]!.blockId,
    });
    await expect(append('blk-1', 'other-request')).rejects.toMatchObject({ status: 409 });
    const page = await textbook.get({ learner: studioLearner, id: targetPageId, purpose: 'storage' });
    expect(page.rev).toBe(4);
    expect(page.kind === 'textbook' && page.blocks.slice(0, 2).map(block => block.body)).toEqual([
      { kind: 'text', text: '## first\n\nblk-1' }, { kind: 'text', text: '## second\n\nblk-1' },
    ]);
    expect(page.kind === 'textbook' && page.blocks.map(block => block.id)).toEqual(receipts.map(item => item.blockId));
  }));

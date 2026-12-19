import { expect, it } from 'vitest';
import { factId, listLiveFactRows, stableId, type Revision } from '@mangekyo/kernel/host-api';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { openClassrooms } from '../classroom.ts';

const explain = (id: string, markdown: string) => ({ id, kind: 'explanation', title: id, markdown });

it('MAN-672 未讲、未答、单块和降级讲义不建页，作答撤权后收回教材', () =>
  withLearnerDatabase(studioLearner, async db => {
    const hooks = createStudioCommandHooks();
    const rooms = openClassrooms(db, await studioModule('activity'), hooks);
    const textbook = openTextbook(db, await studioModule('content'), hooks);
    const pages = () => studioHost(db).snapshot(tx => listLiveFactRows(tx, { types: ['content.textbookPage'] }));
    const start = { minutes: 15, topic: '分数' };
    const conceptId = factId(stableId('fractions'));
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
      kind: 'create', id: conceptId, factType: 'content.asset', purpose: ['storage', 'teaching'],
      data: { kind: 'concept', title: '分数', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '分数' } }] },
    }], 2);
    const fallback = await rooms.prepInBackground({ ...start, requestId: 'prepare-fallback' }, {
      blocks: [explain('x', '模板'), explain('y', '模板二')], source: 'fallback',
    });
    const room = await rooms.prepInBackground({ ...start, requestId: 'prepare-real', blocks: [
      explain('a', '分母表示平分成几份。'), explain('b', '分子表示取几份。'),
      { id: 'q', kind: 'question', title: '平分', snapshot: { conceptId, kind: 'short-answer', prompt: '一半' },
        gradingKey: { expected: '1/2', explanation: '平分为二，取其一。' } },
    ] });
    const id = factId(room.id);
    const skip = (block: string, responseCode: string, from = id) =>
      expect(rooms.distillBlock(from, block, { requestId: 'skip-block-' + block }, textbook))
        .rejects.toMatchObject({ status: 409, responseCode });
    await skip('x', 'handout_degraded', factId(fallback.id));
    await skip('b', 'block_not_presented');
    await rooms.patchHandout(id, {
      expectedRev: room.rev, requestId: 'skip-explanation',
      operations: [{ op: 'skip', targetBlockId: 'b' }],
    });
    await skip('b', 'block_not_presented');
    await skip('a', 'insufficient_evidence');
    await rooms.presentBlock(id, 'q', { requestId: 'present-question' });
    await skip('q', 'question_unanswered');
    expect(await pages()).toHaveLength(0);
    const { checkId } = await rooms.submitBlock(id, 'q', { requestId: 'answer-question', answer: '1/2' });
    const save = () => rooms.distillBlock(id, 'q', { requestId: 'answered-question' }, textbook);
    const [result, replay] = await Promise.all([save(), save()]);
    expect([result.pageId, result.rev]).toEqual([replay.pageId, 1]);
    const other = await rooms.prepInBackground({
      topic: '二分之一', minutes: 15, requestId: 'another-fraction',
      blocks: [{ ...explain('half', '把圆分为相等两份。'), conceptId }],
    });
    const merged = await rooms.distillBlock(factId(other.id), 'half', { requestId: 'another-half' }, textbook);
    expect([merged.pageId, merged.rev]).toEqual([result.pageId, 2]);
    const open = () => textbook.get({ learner: studioLearner, id: result.pageId });
    expect(await open()).toMatchObject({ basis: expect.arrayContaining([
      expect.objectContaining({ id }), expect.objectContaining({ id: checkId }),
    ]) });
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
      kind: 'set_purpose', id: factId(checkId), expectedRev: 1 as Revision, purpose: ['storage'],
    }], 1);
    await expect(open()).rejects.toMatchObject({ status: 403 });
    const after = await rooms.get(factId(other.id));
    expect(after.handout?.blocks[0]).not.toHaveProperty('distilledToPageId');
    await expect(rooms.distillBlock(id, 'q', { requestId: 'revoked-answer' }, textbook)).rejects.toMatchObject({
      status: 404,
    });
    expect(await pages()).toHaveLength(1);
  }));

it('MAN-672 同主题并入已有章节，长前缀不冲突，重放不升版，拒绝超量、暂缓或仅存储的目标', () =>
  withLearnerDatabase(studioLearner, async db => {
    const hooks = createStudioCommandHooks();
    const rooms = openClassrooms(db, await studioModule('activity'), hooks);
    const textbook = openTextbook(db, await studioModule('content'), hooks);
    const learner = studioLearner;
    const ids = ['blk-1', ...['a', 'b'].map(suffix => 'x'.repeat(63) + suffix)];
    const prepare = async (name: string) => factId((await rooms.prepInBackground({
      topic: '平行线', requestId: 'prepare-' + name, minutes: 15,
      blocks: ids.map(id => explain(id, name + id)),
    })).id);
    const a = await prepare('first');
    const b = await prepare('second');
    await rooms.presentBlock(a, ids[1]!, { requestId: 'present-first' });
    const first = await rooms.distillBlock(a, 'blk-1', { requestId: 'create-first' }, textbook);
    const append = (id: string, requestId: string, targetPageId?: string) =>
      rooms.distillBlock(b, id, { requestId, targetPageId }, textbook);
    for (const id of ids) {
      if (id !== 'blk-1') await rooms.presentBlock(b, id, { requestId: 'present-' + id });
      expect((await append(id, 'append-' + id)).pageId).toBe(first.pageId);
    }
    await expect(append('blk-1', 'append-blk-1')).resolves.toMatchObject({ pageId: first.pageId, rev: 2 });
    await expect(append('blk-1', 'other-request')).rejects.toMatchObject({ status: 409 });
    const page = await textbook.get({ learner, id: first.pageId });
    expect(page.rev).toBe(4);
    if (page.kind !== 'textbook') throw new Error();
    expect(new Set(page.blocks.map(block => block.id)).size).toBe(5);
    expect(page.blocks.filter(b => b.parentId === first.blockId)).toHaveLength(4);
    expect(page.blocks[0]?.body).toEqual({ kind: 'text', text: '## blk-1\n\nfirstblk-1' });
    const blocks = [{ id: 'own', parentId: null, body: { kind: 'text', text: '字'.repeat(12000) } }];
    const create = (requestId: string, purpose: string[]) => textbook.create({
      learner, requestId, clientEditSeq: 1, purpose, page: { title: '我的笔记', blocks },
    });
    const own = await create('create-original', ['storage', 'teaching']);
    const privatePage = await create('create-private', ['storage']);
    const c = await prepare('third');
    const insert = (targetPageId: string) =>
      rooms.distillBlock(c, 'blk-1', { requestId: 'insert-' + targetPageId, targetPageId }, textbook);
    await expect(insert(own.id)).rejects.toMatchObject({ responseCode: 'textbook_size_limit' });
    await expect(insert(privatePage.id)).rejects.toMatchObject({ status: 404 });
    expect(await textbook.get({ learner, id: own.id })).toMatchObject({ rev: 1, blocks });
    await factWriter(db, { learner, purpose: 'storage' })([{
      kind: 'create', id: factId(stableId('hold-room')), factType: 'companion.memoryHold',
      purpose: ['storage'], data: { target: c, held: true },
    }], 1);
    await expect(insert(first.pageId)).rejects.toMatchObject({ status: 404 });
    expect((await textbook.get({ learner, id: first.pageId })).rev).toBe(4);
    await factWriter(db, { learner, purpose: 'storage' })([{
      kind: 'retract', id: a, expectedRev: (await rooms.get(a)).rev,
    }], 2);
    await expect(textbook.get({ learner, id: first.pageId })).rejects.toMatchObject({ status: 403 });
  }));

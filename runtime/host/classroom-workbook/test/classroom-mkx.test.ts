import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openTextbook, readTextbookLinkedConcepts } from '../../knowledge/textbook.ts';
import { openClassrooms } from '../classroom.ts';

const lab = {
  kind: 'mkx', title: '双杆实验', fallback: '两杆速度趋同，总动量不变。',
  source: [
    '<State name="v" initial={6}/>',
    '<Stage viewBox="0 0 120 80">',
    '<Drag state="v" axis="x" bounds={[0,100]} sym="v"><Circle cx={v} cy={25} r={5}/></Drag>',
    '</Stage>',
    '<Sim width={320} height={180} controls bind={["v","u"]}>',
    'function onReset(s,sim){s.v=6;s.u=0;}',
    'function onStep(dt,s,sim){const dv=(s.v-s.u)*dt;s.v-=dv;s.u+=dv;sim.setState({v:s.v,u:s.u});}',
    'function onDraw(ctx,s){ctx.fillRect(20,40,s.v*20,10);ctx.fillRect(20,80,s.u*20,10);}',
    '</Sim>',
  ].join('\n'),
} as const;

it('电磁感应与动量 · 讲义冻结、跨版沉淀、概念掌握度、图钉保护与教材采纳撤回', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const hooks = createStudioCommandHooks();
    const book = openTextbook(db, await studioModule('content'), hooks);
    const rooms = openClassrooms(db, await studioModule('activity'), hooks);
    const prepped = await rooms.prepInBackground({
      requestId: 'rods-prep-001', topic: '电磁感应与动量', minutes: 20, jobId: 'job-rods-001',
      blocks: [
        { id: 'intro', kind: 'explanation', title: '观察', markdown: '先看 <Sym id="v">左杆速度</Sym>。' },
        { id: 'q', kind: 'question', title: '动量守恒', snapshot: { prompt: '末速度多大？', kind: 'short-answer' },
          gradingKey: { expected: '3' } },
        { id: 'legacy', kind: 'artifact', title: 'V2', view: {
          version: 2, id: 'rods_old', revision: 'r1', title: '导轨模型', fallback: '忽略摩擦。',
          sections: [{ id: 's1', title: '磁场', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: '观察导轨。' }] }],
        } },
      ],
    });
    const roomId = factId(prepped.id);
    expect(JSON.stringify(prepped.handout)).not.toContain('gradingKey');
    const insert = (source: string, requestId: string) => rooms.patchHandout(roomId, {
      requestId, expectedRev: prepped.rev, operations: [{ op: 'insert', block: { ...lab, source, id: 'lab' } }],
    });
    await expect(insert('<script/>', 'rods-bad-001')).rejects.toThrow();
    const added = await insert(lab.source, 'rods-patch-001');
    expect(added.handout?.blocks.find(b => b.id === 'lab')).toMatchObject(lab);
    const frozen = await rooms.patchHandout(roomId, {
      requestId: 'rods-present-001', expectedRev: added.rev, operations: [{ op: 'present', targetBlockId: 'lab' }],
    });
    expect(frozen.handout?.blocks.find(b => b.id === 'lab')?.frozenAtRev).toBeGreaterThan(1);
    await expect(rooms.patchHandout(roomId, {
      requestId: 'rods-frozen-001', expectedRev: frozen.rev,
      operations: [{ op: 'replace', targetBlockId: 'lab', block: { ...lab, source: '<Card/>' } }],
    })).rejects.toMatchObject({ status: 409 });
    await expect(rooms.updateBlockState(roomId, 'lab', { requestId: 'rods-state-bad', patch: { v: 5 } })).rejects.toThrow();
    await expect(rooms.updateBlockState(roomId, 'legacy', {
      requestId: 'rods-state-001', patch: { v: 5 },
    })).rejects.toMatchObject({ status: 409 });
    const { pageId } = await rooms.distillBlock(roomId, 'legacy', { requestId: 'rods-v2-001' }, book);
    await rooms.distillBlock(roomId, 'lab', { requestId: 'rods-v4-001', targetPageId: pageId }, book);
    const current = await rooms.get(roomId);
    const archived = await rooms.mutate(roomId, 'archive', { requestId: 'rods-archive-001', expectedRev: current.rev });
    expect(archived.handout?.blocks.find(b => b.id === 'lab')).toMatchObject({ ...lab, distilledToPageId: pageId });
    const scope = { learner: studioLearner, id: pageId };
    const read = async () => {
      const page = await book.get(scope);
      if (page.kind !== 'textbook') throw new Error('未读到活教材');
      return page;
    };
    const page = await read();
    expect(page.blocks.map(block => block.body)).toMatchObject([{ kind: 'interaction', view: { id: 'rods_old' } }, lab]);
    const blockId = 'cls_lab';
    const concept = await book.linkConcept({ ...scope, requestId: 'rods-concept-001', title: '系统动量守恒' });
    await book.linkConcept({ ...scope, requestId: 'rods-concept-002', conceptId: concept.id, blockId });
    const linked = await studioHost(db).snapshot(tx =>
      readTextbookLinkedConcepts(tx, async () => {}, { id: pageId, purpose: 'storage' }, {
        blocks: [{ blockId, concepts: [{ conceptId: concept.id, state: 'fragile' }] }],
      }));
    expect(linked.map(c => c.masteryState)).toEqual(['fragile', 'fragile']);
    await book.revise({
      ...scope, expectedRev: page.rev, clientEditSeq: 1, requestId: 'rods-pin-001',
      edits: [{ kind: 'insert', blockId: 'note', parentId: blockId, beforeId: null, body: { kind: 'text', text: '[pin:注意相对速度]' } }],
    });
    const next = { ...lab, source: lab.source.replace('initial={6}', 'initial={4}'), title: '变初速' };
    const propose = async (id: string) => {
      const patch = await book.distillBlock({
        pageId, classroomId: roomId, requestId: id,
        items: [{ id, kind: 'mkx', targetBlockId: blockId, body: next, summary: next.source }],
      });
      expect(patch.l1Applied).toEqual([]);
      expect(patch.l2Parked[0]?.candidate.summary).toBe(next.fallback);
      expect((await read()).blocks[1]?.body).toEqual(lab);
      return patch.l2ProposalIds[0]!;
    };
    const rejected = await book.proposal(scope, await propose('rods-reject-001'), { blockIds: [] });
    expect(rejected.status).toBe('rejected');
    const proposal = await propose('rods-accept-001');
    expect((await book.proposal(scope, proposal)).items[0]).toMatchObject({ sticky: true });
    const applied = await book.proposal(scope, proposal, { blockIds: [blockId] });
    expect(applied.status).toBe('applied');
    expect((await read()).blocks[1]?.body).toEqual(next);
    await book.undo(scope, applied.result!.undo_token);
    expect((await read()).blocks[1]?.body).toEqual(lab);
    expect((await read()).linkedConcepts).toHaveLength(2);
  }, { postgres: false });
}, 30_000);

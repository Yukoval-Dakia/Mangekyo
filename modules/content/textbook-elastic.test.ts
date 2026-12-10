import { describe, expect, it } from 'vitest';
import { factId, learnerId, type Revision, type Tick } from '@mangekyo/kernel';
import type { TextbookPage } from './views/textbook-page.ts';
import { openPendingTextbookProposal } from './views/knowledge-graph-overview.ts';
import {
  buildMarginAnnotation,
  projectElasticTextbook,
  type ElasticMasteryConceptInput,
} from './views/textbook-elastic.ts';
import {
  applyClassroomDistillPatch,
  distillClassroomBlocks,
  pruneExpiredParkedPatches,
  resolveParkedPatch,
  rollbackClassroomPatchL1,
} from './views/textbook-classroom-patch.ts';

const samplePage:TextbookPage={title:'动量守恒与弹性碰撞',blocks:[{id:'b1',parentId:null,body:{kind:'formula',latex:'m_1 v_1 + m_2 v_2 = m_1 v_1\' + m_2 v_2\''}},{id:'b2',parentId:null,body:{kind:'text',text:'[pin:先判系统外力矢量和为零再列式] [book:必修二|P64] [anchor:两车相撞|漏算摩擦外力|先画系统受力] 动量守恒推导步骤'}},{id:'b3',parentId:null,body:{kind:'text',text:'完全非弹性碰撞动能损失推导'}},{id:'b4',parentId:null,body:{kind:'text',text:'人船模型质心不动推论'}},{id:'b5',parentId:null,body:{kind:'text',text:'【札记】生活观察：滑冰时互推和火箭反冲其实是同一件事'}},],};

describe('MAN-10 Elastic Living Textbook', () => {
  it('folds steady blocks, auto-rethicks <=2 across crossing_at without moving outline, never folds thought_note, 0 tripwires', () => {
    const steady:readonly ElasticMasteryConceptInput[]=[{conceptId:'c1',state:'steady',crossingAt:'2026-12-20T00:00:00.000Z',retrievability:0.92,canonicalOrigin:'canonical_root'},];
    const near1:readonly ElasticMasteryConceptInput[]=[{conceptId:'c2',state:'steady',crossingAt:'2026-12-06T12:00:00.000Z',retrievability:0.65,canonicalOrigin:'derived_on_fly'},];
    const near2:readonly ElasticMasteryConceptInput[]=[{conceptId:'c3',state:'steady',crossingAt:'2026-12-06T18:00:00.000Z',retrievability:0.68},];
    const near3:readonly ElasticMasteryConceptInput[]=[{conceptId:'c4',state:'steady',crossingAt:'2026-12-07T00:00:00.000Z',retrievability:0.72},];
    const masteryByBlock = { b1: steady, b2: near1, b3: near2, b4: near3, b5: steady };

    const before = projectElasticTextbook({ page: samplePage, asOf: '2026-12-01T00:00:00.000Z', masteryByBlock });
    expect(before.blocks.find(b => b.blockId === 'b1')?.depth).toBe('collapsed');
    expect(before.blocks.find(b => b.blockId === 'b1')?.derivationBadgeLabel).toBe('母源');
    expect(before.blocks.find(b => b.blockId === 'b5')?.layer).toBe('thought_note');
    expect(before.blocks.find(b => b.blockId === 'b5')?.depth).toBe('expanded');
    expect(before.blocks.every(b => b.tripwireMaskCount === 0)).toBe(true);
    expect(before.policy).toEqual({ tripwireMasks: 0, popupQuizzes: 0, midParagraphInterruptions: 0 });

    const crossed = projectElasticTextbook({ page: samplePage, asOf: '2026-12-06T00:00:00.000Z', masteryByBlock });
    expect(crossed.rethickenedBlockIds).toEqual(['b2', 'b3']);
    expect(crossed.rethickenedBlockIds.length).toBeLessThanOrEqual(2);
    expect(crossed.blocks.map(b=>[b.blockId,b.outlineIndex])).toEqual([['b1',0],['b2',1],['b3',2],['b4',3],['b5',4],]);

    const b2 = crossed.blocks.find(b => b.blockId === 'b2')!;
    expect(b2.inlineMeta.thoughtPin).toBe('先判系统外力矢量和为零再列式');
    expect(b2.inlineMeta.physicalPageRef?.formatted).toBe('📖 必修二 P64');
    expect(b2.inlineMeta.faultInhibitionAnchor).toEqual({ trigger: '两车相撞', trap: '漏算摩擦外力', check: '先画系统受力' });
    const margin = buildMarginAnnotation({ faultInhibitionAnchor: b2.inlineMeta.faultInhibitionAnchor });
    expect([...margin].length).toBeLessThanOrEqual(25);
  });

  it('expands 100% on 1-Tap expandAllOverride and suppresses diffs under 48h shield', () => {
    const masteryByBlock = { b1: [{ conceptId: 'c1', state: 'steady' as const }] };
    const expanded=projectElasticTextbook({page:samplePage,asOf:'2026-12-01T00:00:00.000Z',masteryByBlock,expandAllOverride:true,campaignPhase:'shield',});
    expect(expanded.collapsedCount).toBe(0);
    expect(expanded.expandedCount).toBe(samplePage.blocks.length);
    expect(expanded.preExamCalmShield).toBe(true);
    expect(expanded.suppressDiffs).toBe(true);
  });
});

describe('MAN-10 Classroom Distillation Patch (L1/L2 Sovereignty)', () => {
  it('applies L1 system block + interaction block with 10s atomic undo and parks sticky blocks <=2/page with 14d archive', () => {
    const candidates=distillClassroomBlocks({classroomId:'cls-1',items:[{id:'c1',kind:'interaction',targetBlockId:'b1',operation:'insert_after',newBlockId:'b1-sim',body:{kind:'interaction',view:{widget:'collision-sim',title:'弹性碰撞交互滑块'}},summary:'插入碰撞互动块'},{id:'c2',kind:'explanation',targetBlockId:'b2',body:{kind:'text',text:'系统改写版本'},summary:'补充外力判据'},{id:'c3',kind:'counterexample',targetBlockId:'b3',body:{kind:'text',text:'反例：地面有摩擦'},summary:'加入反例'},{id:'c4',kind:'explanation',targetBlockId:'b4',body:{kind:'text',text:'第三条粘性建议'},summary:'人船模型边界'},],});
    const now = '2026-12-05T10:00:00.000Z';
    const patched=applyClassroomDistillPatch({pageId:'page-1',page:samplePage,candidates,stickyBlockIds:new Set(['b2','b3','b4']),nowIso:now,});

    expect(patched.l1Applied).toHaveLength(1);
    expect(patched.page.blocks[1]?.id).toBe('b1-sim');
    expect(patched.page.blocks[1]?.body.kind).toBe('interaction');
    expect(patched.page.blocks.find(b => b.id === 'b2')?.body).toEqual(samplePage.blocks[1]!.body);
    expect(patched.l2Parked).toHaveLength(2);
    expect(patched.l2Parked.every(p => p.badgeCount === 0)).toBe(true);
    expect(patched.l2Archived).toHaveLength(1);

    const expiredUndo=rollbackClassroomPatchL1({page:patched.page,undoRecord:patched.l1Undo!,undoToken:patched.l1Undo!.undoToken,nowIso:'2026-12-05T10:00:11.000Z',});
    expect(expiredUndo).toEqual({ ok: false, reason: 'expired' });

    const rolledBack=rollbackClassroomPatchL1({page:patched.page,undoRecord:patched.l1Undo!,undoToken:patched.l1Undo!.undoToken,nowIso:'2026-12-05T10:00:08.000Z',});
    expect(rolledBack.ok).toBe(true);
    if (rolledBack.ok) expect(rolledBack.page.blocks).toEqual(samplePage.blocks);

    const after14Days = pruneExpiredParkedPatches(patched.l2Parked, '2026-12-20T10:00:00.000Z');
    expect(after14Days.active).toHaveLength(0);
    expect(after14Days.archived).toHaveLength(2);

    const accepted = resolveParkedPatch({ page: samplePage, parked: patched.l2Parked, patchId: patched.l2Parked[0]!.patchId, decision: 'accept' });
    expect(accepted.resolved?.status).toBe('accepted');

    const shielded=applyClassroomDistillPatch({pageId:'page-1',page:samplePage,candidates,stickyBlockIds:['b2'],nowIso:now,preExamCalmShield:true,});
    expect(shielded.suppressedByShield).toBe(true);
    expect(shielded.l2Parked).toHaveLength(0);
    expect(shielded.page.blocks).toEqual(samplePage.blocks);
  });

  it('preserves and passes through updateSource in openPendingTextbookProposal instead of swallowing it', async () => {
    const learner = learnerId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
    const pid = factId('01ARZ3NDEKTSV4RRFFQ69G5F11');
    const read = {
      async fact() {
        return {
          ref: { learner, id: pid, rev: 2 as Revision },
          type: 'content.textbookPage',
          accessEpoch: '1' as Tick,
          purpose: ['storage', 'teaching'],
          value: samplePage,
        };
      },
    };
    const opened = await openPendingTextbookProposal(
      read as never,
      {
        id: pid,
        expectedRev: 2,
        clientEditSeq: 3,
        updateSource: 'material',
        edits: [{ kind: 'rewrite', blockId: 'b3', body: { kind: 'text', text: '补充碰撞动能损失公式' } }],
      },
      () => false,
    );
    expect(opened).toEqual({
      pageId: pid,
      title: '动量守恒与弹性碰撞',
      blockCount: 1,
      updateSource: 'material',
    });
  });
});

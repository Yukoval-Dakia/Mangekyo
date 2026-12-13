import { describe, expect, it } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { readElasticSediments } from '../textbook-sediments.ts';
import { openTextbook, readTextbookMinefield } from '../textbook.ts';

describe('MAN-55 openTextbook classroom L1/L2 distill, preExamCalmShield & real minefield crystals', () => {
  it('routes non-sticky blocks to L1 (10s undo), parks sticky blocks to L2 proposals, and stows diffs under preExamCalmShield', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const content = await studioModule('content');
      const hooks = createStudioCommandHooks();
      const textbook = openTextbook(db, content, hooks);

      const created = await textbook.create({
        learner: studioLearner,
        requestId: 'create-tb-distill-01',
        clientEditSeq: 1,
        purpose: ['storage', 'teaching'],
        page: {
          title: '动量守恒活教材',
          blocks: [
            { id: 'b1', parentId: null, body: { kind: 'text', text: '系统动量守恒基础推导' } },
            { id: 'b2', parentId: null, body: { kind: 'text', text: '[pin:先判合外力为零] 我的手写核心口诀' } },
            { id: 'b3', parentId: null, body: { kind: 'text', text: '显式受保护块原文' } },
          ],
        },
      });

      const now = '2026-12-05T10:00:00.000Z';
      const distilled = await textbook.distillBlock({
        learner: studioLearner,
        pageId: created.id,
        classroomId: 'cls-101',
        requestId: 'distill-req-01',
        nowIso: now,
        stickyBlockIds: ['b3'],
        preExamCalmShield: false,
        items: [
          {
            id: 'c1',
            kind: 'interaction',
            targetBlockId: 'b1',
            operation: 'insert_after',
            newBlockId: 'b1-sim',
            body: { kind: 'interaction', view: { widget: 'collision', title: '弹性碰撞互动' } },
            summary: '插入交互图解',
          },
          {
            id: 'c2',
            kind: 'explanation',
            targetBlockId: 'b2',
            operation: 'replace',
            body: { kind: 'text', text: '试图覆盖带图钉块的文本' },
            summary: '改写图钉块',
          },
          {
            id: 'c3',
            kind: 'counterexample',
            targetBlockId: 'b3',
            operation: 'replace',
            body: { kind: 'text', text: '试图覆盖 sticky 块的文本' },
            summary: '加入反例',
          },
        ],
      });

      expect(distilled.suppressedByShield).toBe(false);
      expect(distilled.l1Applied.map(c => c.id)).toEqual(['c1']);
      expect(distilled.undoToken).toMatch(/^undo:classroom-patch:/);
      expect(distilled.l2Parked).toHaveLength(2);
      expect(distilled.l2Parked.every(p => p.badgeCount === 0 && p.reason === 'learner_sticky_block')).toBe(true);
      expect(distilled.l2ProposalIds).toHaveLength(2);

      // Verify L1 block landed while sticky blocks b2 & b3 remain completely untouched
      const afterDistill = await textbook.get({ learner: studioLearner, id: created.id, purpose: 'storage' });
      expect(afterDistill.kind).toBe('textbook');
      if (afterDistill.kind === 'textbook') {
        expect(afterDistill.blocks.map(b => b.id)).toEqual(['b1', 'b1-sim', 'b2', 'b3']);
        expect(afterDistill.blocks.find(b => b.id === 'b2')?.body).toEqual({
          kind: 'text',
          text: '[pin:先判合外力为零] 我的手写核心口诀',
        });
        expect(afterDistill.blocks.find(b => b.id === 'b3')?.body).toEqual({ kind: 'text', text: '显式受保护块原文' });
      }

      // L2 parked patches appear as reviewable textbook proposals when calm shield is off
      const openProps = await textbook.proposals({ learner: studioLearner, id: created.id, preExamCalmShield: false });
      expect(openProps.proposals).toHaveLength(2);

      // preExamCalmShield silently stows pending proposals
      const shieldedProps = await textbook.proposals({ learner: studioLearner, id: created.id, preExamCalmShield: true });
      expect(shieldedProps.proposals).toEqual([]);
      expect(shieldedProps).toMatchObject({ suppressedByShield: true, hiddenCount: 2 });

      // preExamCalmShield also suppresses distillBlock completely
      const shieldedDistill = await textbook.distillBlock({
        learner: studioLearner,
        pageId: created.id,
        classroomId: 'cls-102',
        requestId: 'distill-req-shield',
        nowIso: now,
        preExamCalmShield: true,
        items: [
          { id: 'c4', kind: 'explanation', targetBlockId: 'b1', operation: 'replace', body: { kind: 'text', text: '考前不应改写' }, summary: '考前改动' },
        ],
      });
      expect(shieldedDistill.suppressedByShield).toBe(true);
      expect(shieldedDistill.l1Applied).toEqual([]);
      expect(shieldedDistill.l2Parked).toEqual([]);

      // L1 undo fails after 10s TTL, succeeds within 10s
      await expect(
        textbook.undo({ learner: studioLearner, id: created.id, nowIso: '2026-12-05T10:00:11.000Z' }, distilled.undoToken),
      ).rejects.toMatchObject({ status: 409 });

      // Re-apply a fresh L1 distill to verify rollback within 10s restores blocks atomically
      const second = await textbook.distillBlock({
        learner: studioLearner,
        pageId: created.id,
        classroomId: 'cls-103',
        requestId: 'distill-req-02',
        nowIso: '2026-12-05T10:01:00.000Z',
        preExamCalmShield: false,
        items: [
          {
            id: 'c5',
            kind: 'explanation',
            targetBlockId: 'b1',
            operation: 'replace',
            body: { kind: 'text', text: '课堂 L1 精炼版' },
            summary: 'L1 更新',
          },
        ],
      });
      const reverted = await textbook.undo(
        { learner: studioLearner, id: created.id, nowIso: '2026-12-05T10:01:07.000Z' },
        second.undoToken,
      );
      expect(reverted.status).toBe('reverted');
      const afterUndo = await textbook.get({ learner: studioLearner, id: created.id, purpose: 'storage' });
      expect(afterUndo.kind === 'textbook' && afterUndo.blocks.find(b => b.id === 'b1')?.body).toEqual({
        kind: 'text',
        text: '系统动量守恒基础推导',
      });
    }, { postgres: false });
  }, 20_000);

  it('MAN-74 persists classroom L1 undo across openTextbook restart via kernel undoCommand and rejects tampered tokens', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const content = await studioModule('content');
      const hooks = createStudioCommandHooks();
      const firstInstance = openTextbook(db, content, hooks);

      const created = await firstInstance.create({
        learner: studioLearner,
        requestId: 'man74-tb-create',
        clientEditSeq: 1,
        purpose: ['storage', 'teaching'],
        page: {
          title: '牛顿定律活教材',
          blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '惯性定律原始内容' } }],
        },
      });

      const distilled = await firstInstance.distillBlock({
        learner: studioLearner,
        pageId: created.id,
        classroomId: 'cls-man74',
        requestId: 'man74-distill-01',
        nowIso: '2026-12-08T10:00:00.000Z',
        preExamCalmShield: false,
        items: [
          {
            id: 'c1',
            kind: 'explanation',
            targetBlockId: 'b1',
            operation: 'replace',
            body: { kind: 'text', text: '课堂 L1 精炼内容（重启后应可原子撤回）' },
            summary: 'L1 更新',
          },
        ],
      });
      expect(distilled.undoToken).toMatch(/^undo:classroom-patch:/);

      // Simulate full host restart: brand new openTextbook instance sharing only PostgreSQL db
      const restartedInstance = openTextbook(db, content, hooks);

      // Tampering with expiresAt inside token must be rejected
      const tokenParts = distilled.undoToken!.split(':');
      const tampered = [...tokenParts.slice(0, 3), String(Number(tokenParts[3]) + 60_000), tokenParts[4]].join(':');
      await expect(
        restartedInstance.undo({ learner: studioLearner, id: created.id, nowIso: '2026-12-08T10:00:05.000Z' }, tampered),
      ).rejects.toMatchObject({ status: 400 });

      // Expired 10s window still rejected after restart
      await expect(
        restartedInstance.undo({ learner: studioLearner, id: created.id, nowIso: '2026-12-08T10:00:11.000Z' }, distilled.undoToken),
      ).rejects.toMatchObject({ status: 409 });

      // Within 10s window, restarted host atomically reverts via kernel undoCommand
      const reverted = await restartedInstance.undo(
        { learner: studioLearner, id: created.id, nowIso: '2026-12-08T10:00:06.000Z' },
        distilled.undoToken,
      );
      expect(reverted).toMatchObject({ status: 'reverted', restoredBlockIds: ['b1'] });
      const afterUndo = await restartedInstance.get({ learner: studioLearner, id: created.id, purpose: 'storage' });
      expect(afterUndo.kind === 'textbook' && afterUndo.blocks.find(b => b.id === 'b1')?.body).toEqual({
        kind: 'text',
        text: '惯性定律原始内容',
      });

      // Verify kernel commands table recorded atomic undoCommand transition
      const l1CmdId = tokenParts[2]!;
      const { rows: [cmd] } = await db.query<{ state: string; undo_command_id: string | null }>(
        'SELECT state, undo_command_id FROM commands WHERE learner_id=$1 AND id=$2',
        [studioLearner, l1CmdId],
      );
      expect(cmd?.state).toBe('undone');
      expect(cmd?.undo_command_id).toBeTruthy();
      const { rows: [undoRow] } = await db.query<{ type: string; state: string }>(
        'SELECT type, state FROM commands WHERE learner_id=$1 AND id=$2',
        [studioLearner, cmd!.undo_command_id!],
      );
      expect(undoRow).toEqual({ type: 'kernel.undoCommand', state: 'done' });
    }, { postgres: false });
  }, 20_000);

  it('readTextbookMinefield loads real verified mistakeCrystals and decaying pulse pitfalls from database', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const [activity, content, companion] = await Promise.all([
        studioModule('activity'), studioModule('content'), studioModule('companion'),
      ]);
      const hooks = createStudioCommandHooks();
      const textbook = openTextbook(db, content, hooks);
      const conceptId = factId(stableId('minefield-concept-1'));
      const crystalId = factId(stableId('minefield-crystal-1'));
      const paperId = factId(stableId('minefield-paper'));
      const attempts = ['a1', 'a2', 'a3'].map(k => factId(stableId('minefield-attempt', k)));

      await db.tx({ learner: studioLearner }, async tx => {
        await tx.insert('facts', {
          learner_id: studioLearner, id: conceptId, type: 'content.asset', current_rev: 1,
          access_epoch: 0, purpose: ['storage', 'teaching'], sticky: false, retracted_rev: null, created_tick: '1', changed_tick: '1',
        });
        await tx.insert('fact_revs', {
          learner_id: studioLearner, fact_id: conceptId, rev: 1,
          data: JSON.stringify({ kind: 'concept', title: '动量守恒定律', canonicalName: '动量守恒定律', aliases: [] }),
          purpose: ['storage', 'teaching'], sticky: false, source_derivation_id: null, kind: 'value', author: 'learner', command_id: 'seed', tick: '1', corrects_rev: null,
        });
      });

      const submittedAt = new Date().toISOString();
      const handleActivity = studioHost(db).boundHandler([activity], hooks);
      await handleActivity({
        type: 'activity.saveWorkbookPaper', purpose: 'storage', requestId: 'minefield-paper-save',
        input: {
          id: paperId,
          data: {
            title: '动量守恒练习', savedAt: submittedAt,
            questions: [
              { id: 'q1', kind: 'exact', prompt: '判断系统动量是否守恒', answers: ['是'], explanation: '看外力' },
              { id: 'q2', kind: 'exact', prompt: '判断机械能是否守恒', answers: ['否'], explanation: '看非保守力' },
            ],
          },
        },
      });
      await handleActivity({
        type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'minefield-paper-teach',
        input: { id: paperId, expectedRev: 1, enabled: true },
      });
      for (const [index, aId] of attempts.entries()) {
        await handleActivity({
          type: 'activity.submitWorkbookAttempt', purpose: 'storage', requestId: `minefield-att-${index}`,
          input: { id: aId, data: { paperId, requestId: `minefield-req-${index}`, submittedAt, answers: { q1: '否', q2: '是' } } },
        });
        await handleActivity({
          type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: `minefield-att-teach-${index}`,
          input: { id: aId, expectedRev: 1, enabled: true },
        });
      }
      const firstAttempt = attempts[0]!;
      const recordRealCorrection = (note: string, itemId: string, purpose?: 'teaching') => {
        const id = factId(stableId('minefield-correction', note));
        return handleActivity({
          type: 'activity.recordWorkbookCorrection', purpose: 'storage', requestId: `corr-${id}`,
          input: {
            id, data: { paperId, note, attempt: { id: firstAttempt, rev: 2 }, itemId },
            ...(purpose ? { purpose } : {}),
          },
        }).then(() => id);
      };
      await recordRealCorrection('仅自己可见', 'q1');
      const grantedId = await recordRealCorrection('红笔先画受力图', 'q1');
      await recordRealCorrection('其他题位', 'q2', 'teaching');

      const handleCompanion = studioHost(db).boundHandler([companion], hooks);
      await handleCompanion({
        type: 'companion.publishMistakeCrystal',
        purpose: 'teaching',
        requestId: 'pub-crystal-01',
        input: {
          action: 'publish',
          id: crystalId,
          data: {
            conceptId,
            patternKey: 'momentum-external-force',
            rule: '列动量守恒前必须先核对系统合外力是否为零。',
            sourceRefs: attempts.map(id => ({ id, rev: 2, accessEpoch: '1', itemId: 'q1' })),
            supersedes: null,
          },
        },
      });

      const created = await textbook.create({
        learner: studioLearner,
        requestId: 'create-tb-minefield-01',
        clientEditSeq: 1,
        purpose: ['storage', 'teaching'],
        page: {
          title: '动量守恒考前速览',
          blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '[pin:先看外力再列式] 系统动量守恒' } }],
        },
      });

      const page = await textbook.get({ learner: studioLearner, id: created.id });
      if (page.kind !== 'textbook') throw new Error('教材读取失败');
      const readSediments = () => studioHost(db).snapshot(tx =>
        readElasticSediments(tx, page, { b1: [{ conceptId, state: 'decaying' }] }, new Date().toISOString()),
      );
      expect((await readSediments()).b1?.filter(entry => entry.kind === 'correction')).toEqual([]);
      await handleActivity({
        type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'grant-corr-01',
        input: { id: grantedId, expectedRev: 1, enabled: true },
      });
      const sediments = await readSediments();
      expect(sediments.b1).toHaveLength(4);
      expect(sediments.b1?.filter(entry => entry.kind === 'correction')).toMatchObject([
        { text: '红笔先画受力图', anchor: { id: attempts[0], rev: 2 } },
      ]);
      await handleActivity({
        type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'revoke-corr-01',
        input: { id: grantedId, expectedRev: 2, enabled: false },
      });
      expect((await readSediments()).b1?.filter(entry => entry.kind === 'correction')).toEqual([]);
      await recordRealCorrection('显式用于教学订正', 'q1', 'teaching');
      expect((await readSediments()).b1?.filter(entry => entry.kind === 'correction')).toMatchObject([
        { text: '显式用于教学订正', anchor: { id: attempts[0], rev: 2 } },
      ]);
      expect(sediments.b1?.[0]).toMatchObject({
        kind: 'mistake', conceptId, text: '列动量守恒前必须先核对系统合外力是否为零。',
        anchor: { id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/), rev: 2 },
      });

      const minefield = await studioHost(db).snapshot(tx =>
        readTextbookMinefield(
          tx,
          async () => {},
          {
            id: created.id,
            rev: created.rev,
            accessEpoch: '0',
            purpose: ['storage', 'teaching'],
            blocks: [{ id: 'b1', body: { kind: 'text', text: '[pin:先看外力再列式] 系统动量守恒' } }],
          } as never,
          { blocks: [{ blockId: 'b1', concepts: [{ conceptId, state: 'decaying' }] }] },
        ),
      );

      expect(minefield.mistakeCrystals).toEqual([
        {
          id: crystalId,
          conceptId,
          conceptTitle: '动量守恒定律',
          rule: '列动量守恒前必须先核对系统合外力是否为零。',
          sourceCount: 3,
        },
      ]);
      expect(minefield.pitfalls).toEqual([
        { id: conceptId, title: '动量守恒定律', detail: '列动量守恒前必须先核对系统合外力是否为零。' },
      ]);
      expect(minefield.thoughtPins).toEqual([{ id: 'block-pin-b1', note: '先看外力再列式' }]);
    }, { postgres: false });
  }, 20_000);
});

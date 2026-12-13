import { expect } from 'vitest';
import { factId, listEffectRows, type Revision } from '@mangekyo/kernel/host-api';
import { clearTurnScratch, parseEphemeralScratchDraft, readTurnHints, withTurnHints } from '../../core/dialogue-pacing.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { studioPgTest } from './fixtures/studio-pg.ts';

studioPgTest('MAN-298 另一事务可读已提交的同题节拍和手写摘要，回滚、到期和终态不泄漏草稿', async db => {
  const first = factId(stableId('hints', 'first')), second = factId(stableId('hints', 'second'));
  const scope = { learner: studioLearner };
  const record = (id: typeof first, title: string, rollback = false) => db.tx(scope, tx =>
    tx.withLearnerWrite(async tick => {
      const scratch = parseEphemeralScratchDraft({
        title, strokeCount: 3, paperId: first, route: '/private', draftText: '草稿原文', keystrokes: ['x'],
      });
      const hooks = withTurnHints({ onFactsChanged: async () => {} }, id, { draftRevisionCount: 4 }, ['q1'], scratch);
      await hooks.onFactsChanged(tx, tick, [{
        kind: 'create', factType: 'activity.studyTurn', ref: { ...scope, id, rev: 1 as Revision },
      }]);
      if (rollback) throw new Error('rollback');
    }));
  const read = (now?: number) => db.snapshot(scope, tx => readTurnHints(tx, second, first, now));
  await record(first, '第一轮');
  await expect(record(second, '失败', true)).rejects.toThrow('rollback');
  expect(await read()).toEqual({ scratch: undefined, rounds: 0 });
  await record(second, '第二轮');
  await record(second, '重复提交');
  expect(await read()).toMatchObject({ scratch: { title: '第二轮', strokeCount: 3 }, rounds: 2 });
  const rows = await db.snapshot(scope, tx => listEffectRows(tx, { ownerId: second }));
  expect(JSON.stringify(rows)).not.toMatch(/草稿原文|keystrokes|private|paperId|重复提交/);
  expect(await read(Date.now() + 900_001)).toEqual({ scratch: undefined, rounds: 0 });
  await db.tx(scope, tx => clearTurnScratch(tx, second));
  expect(await read()).toEqual({ scratch: undefined, rounds: 2 });
});

import { expect } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { listWorkbookCorrectionIds, listWorkbookPaperIds } from '@mangekyo/module-activity/views/workbook-operations';
import { stableId, studioLearner } from '../../core/identity.ts';
import { seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';

studioPgTest('练习列表过滤已删除的卷、保管记录和仍被引用的已删除卷，订正限定原卷和作答且保持顺序', async db => {
  const id = (key: string) => factId(stableId('workbook-list', key));
  const paper = id('p');
  const attempt = id('a');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const key of ['p', 'erased']) await seedStudioFact(tx, tick, id(key), 'activity.workbookPaper', {}, ['storage']);
    for (const key of ['sealed', 'unavailable', 'retired']) {
      const data = { kind: 'sealed', paper: { id: id(key + '-p') } };
      await seedStudioFact(tx, tick, id(key), 'activity.practiceCustody', data, ['storage']);
    }
    for (const key of ['one', 'two', 'other', 'another', 'revoked']) {
      const data = { paperId: key === 'other' ? id('other-p') : paper, attempt: { id: key === 'another' ? id('b') : attempt } };
      await seedStudioFact(tx, tick, id(key), 'activity.workbookCorrection', data, ['storage']);
    }
    await seedStudioFact(tx, tick, id('invalid-number'), 'activity.workbookCorrection', { paperId: 1e25 }, ['storage']);
    for (const key of ['erased', 'unavailable-p', 'retired', 'revoked']) {
      await tx.insert('tombstones', { learner_id: tx.learner, id: id(key), kind: 'fact', generation: 1 });
    }
  }));
  await db.snapshot({ learner: studioLearner }, async tx => {
    expect.soft(await listWorkbookPaperIds(tx)).toEqual([paper, id('sealed-p')].sort());
    expect(await listWorkbookCorrectionIds(tx, factId('10000000000000000000000000'))).toEqual([]);
    expect(await listWorkbookCorrectionIds(tx, paper)).toEqual([id('one'), id('two'), id('another')].sort());
    expect(await listWorkbookCorrectionIds(tx, paper, attempt)).toEqual([id('one'), id('two')].sort());
  });
});

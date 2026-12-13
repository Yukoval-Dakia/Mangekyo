import { commandId, eraseOriginal, factId } from '@mangekyo/kernel/host-api';
import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { displayPaperItems, mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openWorkbook, type WorkbookReviewEntry } from '../workbook.ts';

it('MAN-326 /api/review 按卷内顺序回填可读概念，撤权和擦除后重新选择', { timeout: 30_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity] = await loadStudioTestModules('activity');
    const id = (key: string) => factId(stableId('MAN-326', key));
    const [hidden, denied, physics, chemistry] = [id('仅保存'), id('拒绝'), id('物理'), id('化学')] as const;
    const { send } = studioTestCommands(db, [activity], 'MAN-326', 'teaching');
    const title = '双杆电磁感应的动量守恒';
    await send('activity.saveWorkspaceEntry', 'chemistry', {
      id: chemistry, entry: { kind: 'concept', title: '电荷守恒', body: '离子电荷' }, basis: [],
    });
    await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const [key, name] of [[hidden, '私有标题'], [denied, '受限标题'], [physics, title]] as const) {
        await seedStudioFact(tx, tick, key, 'content.asset', {
          kind: 'concept', title: name, blocks: [{ id: 'summary', parentId: null, body: { kind: 'text', text: name } }],
        }, key === hidden ? ['storage'] : ['storage', 'teaching']);
      }
    }));
    const workbook = openWorkbook(db, activity, { preSubmit: { maySend: fact => fact.ref.id !== denied } });
    const paper = await workbook.save({
      requestId: 'man326-paper', title: '物化综合卷',
      questions: [
        { kind: 'exact', prompt: '双杆间距 $L_1=L$，求速度', answers: ['1'], conceptIds: [id('缺失'), hidden, denied, physics, chemistry] },
        { kind: 'exact', prompt: '求电荷数', answers: ['2'], conceptIds: [chemistry] },
      ],
    });
    await displayPaperItems(workbook, factId(paper.id), 1, ['q1', 'q2']);
    await workbook.submit(paper.id, { requestId: 'man326-submit', answers: { q1: '0', q2: '0' } });
    const { origin, close } = await startStudioHttp(db, { workbook });
    const api = studioJsonApi<WorkbookReviewEntry[]>(origin, { strict: true });
    const review = async () => {
      const { status, body } = await api('GET', '/api/review');
      expect(status).toBe(200);
      expect(body).toHaveLength(2);
      expect(JSON.stringify(body)).not.toMatch(/私有标题|受限标题/);
      return body;
    };
    try {
      expect(await review()).toMatchObject([{ questionId: 'q1', concept: title }, { questionId: 'q2', concept: '电荷守恒' }]);
      await mutateFactAccess(db, physics, { purpose: ['storage'], bumpEpoch: true });
      const revoked = await review();
      expect(revoked[0]?.concept).toBe('电荷守恒');
      expect(JSON.stringify(revoked)).not.toContain(title);
      await eraseOriginal(db, { learner: studioLearner }, {
        actor: 'learner', confirmed: true, requestId: commandId(id('擦除')), root: chemistry, expectedRev: 1,
      }, async () => ({ ids: [chemistry], commandTypes: [] }), async () => {});
      const erased = await review();
      expect(erased.every(entry => !entry.concept)).toBe(true);
      expect(JSON.stringify(erased)).not.toContain('电荷守恒');
    } finally {
      await close();
    }
  }, { postgres: Boolean(testDatabaseUrl) });
});

import { expect, it } from 'vitest';
import { factId, readLearnerClock } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { displayPaperItems, mutateFactAccess, seedStudioFact, simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { createBusSurfaceRoutePack } from '../bus-surface.ts';

const id = (key: string) => factId(stableId('man137', key));
const endpoint = (kind: string, key: string, blockId?: string) => ({
  kind, sourceUse: { id: id(key), rev: 1, accessEpoch: '0' }, ...(blockId ? { blockId } : {}),
});
const edge = (kind: string, from: ReturnType<typeof endpoint>, to: ReturnType<typeof endpoint>) =>
  ({ kind, from, to, scope: '运动', sourceUses: [from.sourceUse, to.sourceUse] });
const text = (id: string, text: string, parentId: string | null = null) => ({ id, parentId, body: { kind: 'text', text } });
const target = endpoint('concept', 'target');
const prior = endpoint('concept', 'prior');
const dependency = edge('prereq_of', prior, target);

it('MAN-137 uses a real independent attempt on both surfaces, reads without writes and drops revoked witnesses', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity] = await loadStudioTestModules('activity');
    const { send } = studioTestCommands(db, [activity], 'man137-commands', 'storage');
    const scope = { learner: studioLearner };
    const clock = () => db.snapshot(scope, readLearnerClock);
    await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      const put = (key: string, type: string, value: object) =>
        seedStudioFact(tx, tick, id(key), type, value, ['storage', 'teaching']);
      await put('book', 'content.textbookPage', {
        title: '运动', blocks: [text('intro', '先看方向'), text('again', '速度'), text('first', '由 v 求位移', 'intro')],
      });
      await put('lesson', 'content.textbookPage', {
        title: '运动基础', blocks: [text('definition', '速度是位移对时间的变化率。第二句不展示。')],
      });
      const room = {
        topic: '运动', status: 'active', sessionId: id('session'), lastTurnId: id('turn'), steps: [], plans: [],
        handout: {
          version: 2, rev: 1,
          blocks: [
            { id: 'intro', kind: 'explanation', title: '导入', markdown: '先看方向', conceptId: id('target'), status: 'presented' },
            { id: 'skip', kind: 'explanation', title: '速度', markdown: '速度', status: 'skipped' },
            { id: 'use', kind: 'explanation', title: '计算', markdown: '用速度求位移', status: 'unpresented' },
          ],
        },
      };
      await put('room', 'activity.classroom', room);
      for (const purposePreset of ['save_only', 'turn_only', 'ephemeral_24h']) {
        await put(purposePreset, 'activity.classroom', { ...room, purposePreset });
      }
      await put('target', 'content.asset', { kind: 'concept', title: '位移计算', blocks: [] });
      await put('prior', 'content.asset', { kind: 'concept', title: '速度', aliases: ['v'], blocks: [] });
      await put('question', 'content.asset', simpleQuestionAsset('计算速度'));
      await put('proof', 'content.knowledgeEdgeEvidence', { method: 'independent_check', edge: dependency });
      await put('dependency', 'content.knowledgeEdge', { ...dependency, verification: endpoint('concept', 'proof').sourceUse });
      await put('anchor', 'content.knowledgeEdge', edge('explains', endpoint('chapter', 'book', 'intro'), target));
      await put('explain', 'content.knowledgeEdge', edge('explains', endpoint('chapter', 'lesson', 'definition'), prior));
      await put('targets', 'content.knowledgeEdge', edge('targets_concept', endpoint('question', 'question'), prior));
    }));
    const paperId = id('paper');
    await send('activity.saveWorkbookPaper', 'paper', {
      id: paperId, data: {
        title: '计算速度', savedAt: '2025-01-01T10:00:00.000Z',
        questions: [{
          id: 'q', kind: 'numeric', prompt: '计算速度', answer: 2, tolerance: 0, unit: null, explanation: null,
          sourceQuestionRef: { id: id('question'), rev: 1 },
        }],
      },
    });
    const grant = (key: string) =>
      send('activity.setWorkspaceTeaching', key + '-grant', { id: id(key), expectedRev: 1, enabled: true });
    await grant('paper');
    await displayPaperItems(openWorkbook(db, activity), paperId, 2, ['q']);
    await send('activity.submitWorkbookAttempt', 'attempt', {
      id: id('attempt'), data: { paperId, requestId: 'man137-attempt', submittedAt: '2025-01-01T10:01:00.000Z', answers: { q: '3' } },
    });
    const http = await startStudioHttp(db, { routePacks: [createBusSurfaceRoutePack(db)] });
    try {
      const api = studioJsonApi<{ prereqMicroPatches: unknown[] }>(http.origin, { strict: true });
      const read = async (key: string, block = 'intro') => {
        const res = await api('GET', `/api/bus/reading-aids?sourceId=${id(key)}&rev=1&blockId=${block}`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ hasPreReadingQuiz: false, neverWritesMastery: true });
        return res.body.prereqMicroPatches;
      };
      expect(await read('book')).toEqual([]);
      await grant('attempt');
      const before = await clock();
      const patch = {
        label: '速度', prereqId: id('prior'), definition: '速度是位移对时间的变化率。',
        href: `/textbooks/page#textbook=${id('lesson')}&rev=1&block=definition`,
      };
      expect(await read('book')).toEqual([{ ...patch, blockId: 'first' }]);
      expect(await read('book', 'again')).toEqual([{ ...patch, blockId: 'first' }]);
      expect(await read('room')).toEqual([{ ...patch, blockId: 'use' }]);
      for (const tier of ['save_only', 'turn_only', 'ephemeral_24h']) expect(await read(tier)).toEqual([]);
      expect(await clock()).toBe(before);
      const boundary = '上次忽略了位移方向，先确定正方向。';
      await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
        const sourceRefs = [{ id: id('attempt'), rev: 2, accessEpoch: '1', itemId: 'q' }];
        for (const key of ['support1', 'support2']) {
          await seedStudioFact(tx, tick, id(key), 'activity.workbookAttempt', {
            feedback: [{ questionId: 'q', result: 'incorrect' }],
          });
          sourceRefs.push({ id: id(key), rev: 1, accessEpoch: '0', itemId: 'q' });
        }
        await seedStudioFact(tx, tick, id('crystal'), 'companion.mistakeCrystal', {
          conceptId: id('prior'), rule: boundary, patternKey: '方向', sourceRefs, supersedes: null,
        });
      }));
      expect(await read('room')).toEqual([{ ...patch, boundary, blockId: 'use' }]);
      await mutateFactAccess(db, id('support1'), { purpose: ['storage'] });
      expect(await read('room')).toEqual([{ ...patch, blockId: 'use' }]);
      for (const key of ['lesson', 'proof', 'question', 'attempt']) {
        await mutateFactAccess(db, id(key), { purpose: ['storage'] });
        expect(await read('book')).toEqual([]);
        expect(await read('room')).toEqual([]);
        await mutateFactAccess(db, id(key), { purpose: ['storage', 'teaching'] });
        expect(await read('book')).toHaveLength(1);
      }
    } finally {
      await http.close();
    }
  }, { postgres: false });
}, 30_000);

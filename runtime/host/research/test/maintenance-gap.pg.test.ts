import { expect, vi } from 'vitest';
import { factId, stableId, type Db } from '@mangekyo/kernel/host-api';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { studioHost, studioModule } from '../../core/identity.ts';
import { openKnowledgeMaintenance } from '../research-maintenance.ts';

const id = (key: string) => factId(stableId('MAN-272', key));
const concept = id('concept'), page = id('page'), check = id('check');
const purpose = ['storage', 'teaching'];
const usage = { model: 'fixture-model', durationMs: 1 };

async function setup(db: Db, kind: 'draft' | 'sticky' | 'none') {
  const host = studioHost(db);
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, concept, 'content.asset', {
      kind: 'concept', title: '动量守恒', blocks: [{ id: 's', parentId: null, body: { kind: 'text', text: '合外力为零。' } }],
    }, purpose);
    await seedStudioFact(tx, tick, check, 'activity.interactiveCheck', {
      conceptIds: [concept], outcome: 'incorrect', errorStage: 'modeling',
    }, purpose);
    await seedStudioFact(tx, tick, id('cause'), 'learner.misconception', {
      conceptId: concept, itemId: check, origin: 'activity.interactiveCheck', source: { id: check, rev: 1, accessEpoch: '0' },
    }, purpose);
    if (kind === 'draft') await seedStudioFact(tx, tick, id('material'), 'activity.textMaterial', {
      title: '动量守恒新材料', text: '两杆的相对运动', savedAt: new Date().toISOString(),
    }, purpose);
    if (kind !== 'none') await seedStudioFact(tx, tick, page, 'content.textbookPage', {
      title: '双杆', basis: [{ id: concept, rev: 1, epoch: '0', type: 'content.asset' }],
      blocks: [{ id: 'original', parentId: null, body: { kind: 'text', text: '我的理解' } }],
    }, purpose, { sticky: kind === 'sticky', author: kind === 'draft' ? 'companion' : 'learner' });
  }));
  const carePause = openCarePause(db, await studioModule('companion'));
  const loadProvider = async () => mockProviderSettings({ baseUrl: 'https://api.example.com/v1' });
  return { content: await studioModule('content'), activity: await studioModule('activity'), carePause, loadProvider };
}

for (const missing of ['addition', 'update']) {
  studioPgTest(`MAN-272 自动巡航缺少 ${missing} 时只给自留页追加待审提议`, async db => {
    const deps = await setup(db, 'sticky');
    const maintenance = openKnowledgeMaintenance(db, {
      ...deps,
      agent: async context => {
        expect(context.textbookTarget).toBeUndefined();
        expect(context.concepts[0]?.errorStages).toContain('modeling');
        return { usage, proposal: {
          shouldAct: true, rationale: '双杆的系统边界需要说明', suggestedEdges: [], suggestedSummaryUpdates: [],
          suggestedPrepNote: { title: '复盘', summary: '检查系统边界', focusConceptIds: [concept], actionSteps: ['画图'] },
          suggestedTextbookUpdates: missing === 'update' ? [] : [{
            pageId: page, changeSummary: '先选择研究对象', rationale: '检查系统边界',
          }],
        } };
      },
    });
    expect(await maintenance.run()).toMatchObject({ ran: true, proposedTextbookUpdates: 1, zeroOutputStreak: 0 });
    const proposals = await db.query("SELECT state, input FROM commands WHERE type='content.reviseTextbookPage'");
    expect(proposals.rows).toMatchObject([{ state: 'proposed', input: { input: {
      id: page, expectedRev: 1, edits: [{ kind: 'insert_after', body: { text: expect.stringContaining('检查系统边界') } }],
    } } }]);
    expect((await db.query('SELECT current_rev, sticky FROM facts WHERE id=$1', [page])).rows).toEqual([{ current_rev: 1, sticky: true }]);
  });
}

studioPgTest('MAN-272 无页时复用补题验真，暂停不出题，同日不重复发布', async db => {
  const deps = await setup(db, 'none');
  const authorQuestions = vi.fn<NonNullable<Parameters<typeof openKnowledgeMaintenance>[1]['authorQuestions']>>(async () => ({
    usage, questions: [{
      mode: 'concept_gap', title: '系统动量', prompt: '两杆组成的系统合外力为零，初动量为零，1 秒后总动量是多少？',
      answer: '0', explanation: '合外力为零，系统动量不变。', rubric: ['判断合外力'], hints: ['选系统', '看外力', '用动量守恒'],
      difficulty: 'foundation', conceptIds: [concept], sourceIds: [],
      verification: { status: 'verified', method: 'dual_solve', solverAnswers: ['0', '0'], pythonChecked: false, summary: '一致' },
    }],
  }));
  const maintenance = openKnowledgeMaintenance(db, {
    ...deps, authorQuestions,
    gardenMeta: async () => { throw new Error('无需园艺'); },
    agent: async () => ({ usage, proposal: { shouldAct: false, rationale: '暂无', suggestedEdges: [], suggestedSummaryUpdates: [] } }),
  });
  await deps.carePause.pause('pause-272');
  expect(await maintenance.run()).toMatchObject({ reason: 'care_paused' });
  expect(authorQuestions).not.toHaveBeenCalled();
  await deps.carePause.resume();
  expect(await maintenance.run()).toMatchObject({ ran: true, authoredQuestions: 1, zeroOutputStreak: 0 });
  expect(authorQuestions).toHaveBeenCalledWith(
    expect.objectContaining({
      concept: expect.objectContaining({ id: concept }), mistakes: [expect.objectContaining({ errorStage: 'modeling' })],
    }),
    expect.objectContaining({ mode: 'concept_gap', count: 1, verify: true }),
  );
  await maintenance.run({ force: true });
  expect(authorQuestions).toHaveBeenCalledTimes(1);
  expect((await db.query("SELECT id FROM commands WHERE type='content.saveQuestion' AND state='done'")).rows).toHaveLength(1);
});

studioPgTest('MAN-272 即使命中未编辑的同伴草稿，兜底补强也不能静默修订', async db => {
  const deps = await setup(db, 'draft');
  const maintenance = openKnowledgeMaintenance(db, {
    ...deps,
    agent: async context => {
      expect(context.textbookTarget?.pageId).toBe(page);
      return { usage, proposal: { shouldAct: false, rationale: '暂无', suggestedSummaryUpdates: [], suggestedEdges: [] } };
    },
  });
  expect(await maintenance.run()).toMatchObject({ ran: true, proposedTextbookUpdates: 1, zeroOutputStreak: 0 });
  expect((await db.query("SELECT type, state FROM commands WHERE type LIKE 'content.reviseTextbook%'")).rows).toEqual([
    { type: 'content.reviseTextbookPage', state: 'proposed' },
  ]);
  expect((await db.query('SELECT current_rev FROM facts WHERE id=$1', [page])).rows).toEqual([{ current_rev: 1 }]);
});

import { expect, vi } from 'vitest';
import { queryRetrievalEmbeddings, searchFactsLexical, upsertRetrievalEmbeddings } from '@mangekyo/kernel';
import { syncRetrievalEmbeddings } from '@mangekyo/executor-memory-engine/embedding-backfill';
import { stableId, studioLearner as learner } from '../../core/identity.ts';
import { openLearningTools } from '../learning-tools.ts';
import { openWorkspaceTools } from '../workspace-agent.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { mutateFactAccess, seedStudioFact, simpleQuestionAsset, studioPgTest } from './fixtures/studio-pg.ts';

const model = 'learning-512';
const vector = Array.from({ length: 512 }, (_, index) => Number(index === 0));
const env = {
  MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:9876', MANGEKYO_EMBEDDING_MODEL: model, MANGEKYO_EMBEDDING_DIM: '512',
};
const chemistry = stableId('chemistry'), biology = stableId('biology');
const chemicalNote = { title: '化学笔记', text: '三大守恒包括电荷守恒、物料守恒、质子守恒。' };
const bioNote = { title: '生物笔记', text: '设计对照实验时应保持其他条件相同。' };

studioPgTest('MAN-284 matches Chinese phrases independently and ranks complete notes before partial hits', async db => {
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, chemistry, 'activity.textMaterial', chemicalNote);
    await seedStudioFact(tx, tick, biology, 'activity.textMaterial', bioNote);
    await seedStudioFact(tx, tick, stableId('private'), 'activity.textMaterial', chemicalNote, ['storage']);
  }));
  await db.snapshot({ learner }, async tx => {
    const search = async (query: string, excludedIds: string[] = []) => {
      const { rows } = await searchFactsLexical(tx, {
        types: ['activity.textMaterial'], query, purpose: 'teaching', limit: 8, excludedIds,
      });
      return rows.filter(row => row.fts).map(row => row.id);
    };
    expect(await search('三大守恒 笔记')).toEqual([chemistry]);
    expect(await search(' 化学  守恒\t笔记 ')).toEqual([chemistry, biology]);
    expect(await search('生物 实验 笔记')).toEqual([biology, chemistry]);
    expect(await search('对照实验 笔记')).toEqual([biology]);
    expect(await search('生物 实验 笔记', [biology])).toEqual([chemistry]);
    expect(await search('荷')).toEqual([chemistry]);
    expect(await search('物料守恒')).toEqual([chemistry]);
    expect(await search('守恒电荷')).toEqual([]);
    expect(await search('未收录词 实验')).toEqual([biology]);
  });
});

studioPgTest('MAN-284 backfills only authorized learning text and cascades withdrawal through the intake pair', async db => {
  const intake = stableId('intake-document', chemistry), page = stableId('textbook');
  const question = stableId('question'), entry = stableId('entry'), concept = stableId('concept');
  const prompt = simpleQuestionAsset('守恒判断', '如何列出电荷平衡式？');
  const block = { id: 'hidden', parentId: null, body: { kind: 'text', text: '禁止索引参考答案' } };
  const pageData = {
    title: '酸碱平衡', tags: ['化学'], conceptIds: [concept],
    blocks: [{ ...block, body: { kind: 'text', text: '解离常数' } }], basis: [{ id: chemistry, rev: 1, epoch: '0' }],
  };
  const doc = { materialId: chemistry, title: '原件', original: { name: '课堂.pdf' },
    extraction: { status: 'ok', text: '识别正文' + '很长'.repeat(2000) } };
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, chemistry, 'activity.textMaterial', chemicalNote);
    await seedStudioFact(tx, tick, intake, 'activity.intakeDocument', doc);
    await seedStudioFact(tx, tick, page, 'content.textbookPage', pageData);
    await seedStudioFact(tx, tick, question, 'content.asset', {
      ...prompt, blocks: [block, ...prompt.blocks], conceptIds: [concept], assessment_contract: [{ key: '禁止索引评分解析' }],
    });
    await seedStudioFact(tx, tick, entry, 'activity.workspaceEntry', { kind: 'page', title: '复习', body: '滴定曲线' });
    await seedStudioFact(tx, tick, biology, 'activity.textMaterial', bioNote);
    await seedStudioFact(tx, tick, stableId('intake-document', biology), 'activity.intakeDocument',
      { ...doc, materialId: biology, purposePreset: 'save_only' }, ['storage']);
    await seedStudioFact(tx, tick, stableId('private'), 'activity.textMaterial', bioNote, ['storage']);
    const pending = stableId('pending');
    await seedStudioFact(tx, tick, pending, 'activity.textMaterial', { title: '识别中', text: '占位文本' });
    await seedStudioFact(tx, tick, stableId('intake-document', pending), 'activity.intakeDocument',
      { materialId: pending, extraction: { status: 'pending', text: '' } });
    await seedStudioFact(tx, tick, stableId('spoiler'), 'content.asset', simpleQuestionAsset('练习', '题干\n解析：禁止索引'));
    await seedStudioFact(tx, tick, stableId('archived'), 'content.textbookPage', { ...pageData, archived: true });
    await seedStudioFact(tx, tick, stableId('empty'), 'content.textbookPage', { ...pageData, blocks: [] });
    await seedStudioFact(tx, tick, stableId('blank'), 'activity.textMaterial', { ...bioNote, text: '\n\t' });
  }));
  const inputs: string[] = [];
  const sync = await syncRetrievalEmbeddings(db, learner, { env, fetchImpl: async (_, init) => {
    const batch: string[] = JSON.parse(String(init?.body)).input;
    inputs.push(...batch);
    return Response.json({ model, data: batch.map((_, index) => ({ index, embedding: vector })) });
  } });
  expect(sync).toMatchObject({ indexed: 5, remaining: 0, dim: 512, ok: true });
  expect(inputs.join(' ')).not.toContain('禁止索引');
  expect(inputs.every(text => text.length <= 2000)).toBe(true);
  const hits = () => db.snapshot({ learner }, tx => queryRetrievalEmbeddings(tx, {
    vector, model, now: new Date(Date.now() + 1000), held: [],
  }));
  const result = await hits();
  expect(result.hnswUsed).toBe(true);
  expect(result.rows).toHaveLength(5);
  const byId = new Map(result.rows.map(row => [row.id, row]));
  expect(byId.get(chemistry)).toMatchObject({ basis: [intake], terms: expect.stringContaining('质子守恒') });
  expect(byId.get(intake)).toMatchObject({ basis: [chemistry], terms: expect.stringContaining('课堂.pdf 识别正文') });
  expect(byId.get(page)).toMatchObject({
    concepts: [concept], tags: ['化学'], terms: '酸碱平衡 解离常数', basis: expect.arrayContaining([chemistry, intake]),
  });
  expect(byId.get(question)).toMatchObject({ concepts: [concept], terms: '守恒判断 如何列出电荷平衡式？' });
  expect(byId.get(entry)?.terms).toBe('复习 滴定曲线');
  await mutateFactAccess(db, intake, { purpose: ['storage'], bumpEpoch: true });
  expect((await hits()).rows.map(row => row.id).sort()).toEqual([question, entry].sort());
  expect(await upsertRetrievalEmbeddings(db, learner, [{ factId: chemistry, rev: 1, model, vec: vector }])).toBe(0);
  await mutateFactAccess(db, intake, { purpose: ['teaching'], bumpEpoch: true });
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    for (const id of [intake, question, entry]) await tx.insert('tombstones', { learner_id: learner, id, kind: 'fact', generation: tick });
    await tx.query('DELETE FROM fact_revs WHERE learner_id=$1 AND fact_id=$2', [learner, intake]);
    await tx.query('DELETE FROM facts WHERE learner_id=$1 AND id=$2', [learner, intake]);
    await tx.query('SELECT rebuild_retrieval_fact($1,$2,1)', [learner, chemistry]);
    await tx.query('SELECT rebuild_retrieval_fact($1,$2,1)', [learner, page]);
  }));
  expect((await hits()).rows).toEqual([]);
  expect((await db.query('SELECT fact_id FROM retrieval_index WHERE learner_id=$1', [learner])).rows).toEqual([]);
});

studioPgTest('MAN-284 opens model-supplied references and exposes semantic question hits through search_learning', async db => {
  const turn = stableId('search'), id = stableId('semantic');
  const authorize = async () => {}, track = () => {}, maySend = () => true;
  const workspace = openWorkspaceTools({ db, turn, prior: [], authorize, track, maySend });
  const tools = openLearningTools({
    db, turn, workspace, authorize, track, maySend, manageBeliefs: false, trackRetention: () => {},
    authorizeRemote: async () => true, readContext: async () => undefined, saveBelief: async () => '', onDelivered: () => {},
  });
  let step = 0;
  const call = (name: 'open_learning' | 'search_learning', args: Record<string, unknown>) => tools.execute(name, args, {
    step: ++step, handles: {}, receiveImage: () => {}, priorRead: Promise.resolve(),
  });
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, chemistry, 'activity.textMaterial', chemicalNote);
  }));
  const [content] = await loadStudioTestModules('content');
  const { send } = studioTestCommands(db, [content], 'semantic-question', 'teaching');
  await send('content.saveQuestion', 'save', { id, purpose: 'teaching', asset: simpleQuestionAsset('向心力', '物体如何转弯？') });
  for (const args of [{ refs: JSON.stringify([chemistry]) }, { refs: chemistry }, { id: chemistry }, { ref: chemistry }]) {
    expect(await call('open_learning', args)).toMatchObject({ ok: true, data: { items: [{ id: chemistry }] } });
  }
  for (const refs of [[], '[]', '[bad', [''], [42], {}, 4, 'not-an-id']) {
    const error = await call('open_learning', { refs });
    expect(error).toMatchObject({ ok: false, code: 'invalid_args', next: { tool: 'search_learning' } });
    expect(JSON.stringify(error)).not.toContain('search_workspace');
  }
  await upsertRetrievalEmbeddings(db, learner, [{ factId: id, rev: 1, model, vec: vector }]);
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ data: [{ embedding: vector }] }));
  try {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    expect(await call('search_learning', { query: '圆周运动', kind: 'question' })).toMatchObject({
      ok: true, data: { results: [{ id, matched: ['semantic'], excerpt: '物体如何转弯？' }] },
    });
  } finally {
    request.mockRestore();
    vi.unstubAllEnvs();
  }
});

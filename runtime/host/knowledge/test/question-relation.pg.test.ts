import { expect } from 'vitest';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact, simpleQuestionAsset, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { openMemoryManagement } from '../../companion/memory-management.ts';
import { loadStudioTestModule, loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { buildAuthoredQuestionCommands } from '../authoring.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openRelationReview } from '../organizer-relations.ts';

studioPgTest('MAN-505 / MAN-553 · 新题补充和考查边按固定题面预览并在采纳时重验暂缓', async db => {
  const content = await loadStudioTestModule('content');
  const { sendAs } = studioTestCommands(db, [content], 'man553', 'teaching');
  expect.assertions(17);
  await using http = await startStudioHttp(db, { relationReview: openRelationReview(db, content) });
  type Suggestion = { id: string; kind: string; title: string; actions: { accept: { path: string } } };
  const api = studioJsonApi<{ pendingProposals: Suggestion[] }>(http.origin);
  const pending = async () => (await api('GET', '/api/ai/activity')).body.pendingProposals;
  const id = stableId('man553-concept'), title = '合并数量';
  const seed = (key: string, type: string, value: unknown) => db.tx({ learner: studioLearner }, tx =>
    tx.withLearnerWrite(tick => seedStudioFact(tx, tick, key, type, value, ['storage', 'teaching'])));
  await seed(id, 'content.asset', { kind: 'concept', title, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: title } }] });
  const legacy = stableId('legacy-question');
  await seed(legacy, 'activity.workspaceEntry', {
    kind: 'question', title: '旧题', body: '1+2=?', answer: 'hidden_answer', rubric: 'hidden_rubric', basis: [],
  });
  const sourceUses = [legacy, id].map(id => ({ id, rev: 1, accessEpoch: '0' }));
  const edge = await sendAs('content.createKnowledgeEdge', 'legacy', {
    id: stableId('legacy-edge'), purpose: 'teaching', edge: {
      kind: 'targets_concept', scope: 'legacy', sourceUses,
      from: { kind: 'question', sourceUse: sourceUses[0] }, to: { kind: 'concept', sourceUse: sourceUses[1] },
    },
  }, 'companion');
  const old = await pending();
  expect(old).toMatchObject([{ id: edge.proposals[0], title: expect.stringContaining('1+2=?') }]);
  expect(JSON.stringify(old)).not.toMatch(/hidden_answer|hidden_rubric/);
  await api('POST', '/api/proposals/' + edge.proposals[0] + '/reject', {});
  for (const held of [false, true]) {
    const prompt = held ? '三颗糖再加两颗有几颗？' : '两个球再加四个有几个？';
    const { commands } = await buildAuthoredQuestionCommands({
      requestId: stableId(prompt), mode: 'concept_gap', witnesses: [{ id, type: 'content.asset:concept' }], conceptIds: [id],
      purpose: 'teaching', drafts: [{ prompt, answer: held ? '5' : '6', explanation: 'private_solution' }],
    });
    let metaId: string | undefined;
    for (const cmd of commands) {
      const receipt = await sendAs(cmd.type, stableId(prompt, cmd.key), cmd.input, 'companion');
      if (cmd.type === 'content.proposeQuestionMeta') {
        metaId = receipt.proposals[0];
        if (!held) {
          const bad = await sendAs(cmd.type, 'non-question', { ...cmd.input, id }, 'companion');
          expect((await api('POST', '/api/proposals/' + bad.proposals[0] + '/accept', {})).status).toBe(409);
        }
      }
      if (cmd.type !== 'content.createKnowledgeEdge') continue;
      const proposal = receipt.proposals[0]!;
      const preview = await api('GET', '/api/workspace/relations/proposals/' + proposal);
      expect(preview.body).toMatchObject({ status: 'pending', kind: 'targets_concept', fromTitle: prompt, toTitle: title });
      const items = await pending();
      expect(items).toMatchObject([
        { id: proposal, kind: 'knowledge_edge', title: expect.stringContaining(prompt) },
        { id: metaId, kind: 'question_meta', title: prompt },
      ]);
      expect(JSON.stringify(items)).not.toContain('private_solution');
      if (held) await seed(stableId('hold'), 'companion.memoryHold', { target: id, held });
      const meta = await api('POST', items[1]!.actions.accept.path, {});
      expect(meta.status).toBe(held ? 409 : 200);
      expect(await pending()).toHaveLength(held ? 0 : 1);
      const result = await api('POST', items[0]!.actions.accept.path, {});
      expect(await pending()).toEqual([]);
      expect(result.body).toMatchObject({ status: held ? 'expired' : 'saved' });
    }
  }
});

studioPgTest('MAN-560 · 关系端点或附加依据暂缓后，图谱和两条采纳路径均复核', async db => {
  const [content, activity, companion] = await loadStudioTestModules('content', 'activity', 'companion');
  const { sendAs } = studioTestCommands(db, [content], 'man560', 'teaching');
  const relationReview = openRelationReview(db, content);
  await using http = await startStudioHttp(db, { relationReview, memoryManagement: openMemoryManagement(db, activity, companion) });
  const api = studioJsonApi<{ pendingProposals: { proposalId: string }[] }>(http.origin);
  const graph = async () => (await api('GET', '/api/knowledge/graph')).body.pendingProposals.map(p => p.proposalId);
  for (const index of [0, 1, 2]) {
    const key = String(index);
    const sourceUses = [0, 1, 2].map(n => ({ id: stableId('concept', key, String(n)), rev: 1, accessEpoch: '0' }));
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      for (const { id } of sourceUses) await seedStudioFact(tx, tick, id, 'content.asset', {
        kind: 'concept', title: id, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: id } }],
      }, ['storage', 'teaching']);
    }));
    const { proposals: [proposalId] } = await sendAs('content.createKnowledgeEdge', key, {
      id: stableId('edge', key), purpose: 'teaching', edge: {
        kind: 'related_to', scope: key, sourceUses,
        from: { kind: 'concept', sourceUse: sourceUses[0] }, to: { kind: 'concept', sourceUse: sourceUses[1] },
      },
    }, 'companion');
    const path = '/api/workspace/relations/proposals/' + proposalId;
    expect(await graph()).toContain(proposalId);
    expect((await api('GET', path)).body).toMatchObject({ status: 'pending' });
    await api('POST', '/api/memory/claims/' + sourceUses[index]!.id, { action: 'hold', requestId: stableId('hold', key) });
    const expired = { proposalId, status: 'expired' };
    expect(await graph()).not.toContain(proposalId);
    expect((await api('GET', path)).body).toEqual(expired);
    const result = index === 1 ? await api('POST', '/api/proposals/' + proposalId + '/accept', {})
      : await api('POST', path, { decision: 'accept' });
    expect(result.body).toEqual(expired);
  }
});

studioPgTest('MAN-607 · 首尾考查边跨批可达，暂缓附加依据后不再发卷或重放', async db => {
  const [activity, companion, content] = await loadStudioTestModules('activity', 'companion', 'content');
  await using http = await startStudioHttp(db, {
    workbook: openWorkbook(db, activity), memoryManagement: openMemoryManagement(db, activity, companion),
  });
  const api = studioJsonApi<{ nodes: { id: string; questions: { id: string }[] }[]; paperId: string }>(http.origin);
  const id = (n: number) => String(n).padStart(26, '0');
  const { send } = studioTestCommands(db, [content], 'tail-grants', 'storage');
  await send('content.saveQuestion', 'question', { id: id(600), purpose: 'storage', asset: simpleQuestionAsset(id(600)) });
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = (n: number, type: string, value: unknown) =>
      seedStudioFact(tx, tick, id(n), type, value, ['storage', 'teaching']);
    for (let i = 1; i <= 513; i++) await seed(i, 'content.asset', {
      kind: 'concept', title: id(i), blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: id(i) } }],
    });
    await seed(601, 'content.asset', simpleQuestionAsset(id(601)));
    for (let i = 0; i <= 1024; i++) {
      const refs = i === 0 ? [600, 513, 2] : [601, 1 + (i % 512)];
      const sourceUses = refs.map(n => ({ id: id(n), rev: 1, accessEpoch: '0' }));
      await seed(1000 + i, 'content.knowledgeEdge', {
        scope: String(i), kind: 'targets_concept', sourceUses,
        from: { kind: 'question', sourceUse: sourceUses[0] }, to: { kind: 'concept', sourceUse: sourceUses[1] },
      });
    }
  }));
  const graph = async () => (await api('GET', '/api/knowledge/graph')).body.nodes;
  const nodes = await graph();
  expect(nodes).toHaveLength(513);
  expect(nodes.find(n => n.id === id(1))?.questions).toMatchObject([{ id: id(601) }]);
  expect(nodes.find(n => n.id === id(513))?.questions).toMatchObject([{ id: id(600) }]);
  const quick = () => api('POST', '/api/knowledge/graph/' + id(513) + '/quick-paper', { requestId: stableId('tail'), count: 1 });
  const first = await quick();
  expect(first.status).toBe(201);
  for (const [i, allowed] of [true, false].entries()) {
    await send('content.setQuestionTeaching', 'grant-' + i, { id: id(600), expectedRev: i + 1, allowed });
  }
  expect((await graph()).find(n => n.id === id(513))?.questions).toMatchObject([{ id: id(600) }]);
  expect((await quick()).body.paperId).toBe(first.body.paperId);
  await api('POST', '/api/memory/claims/' + id(2), { action: 'hold', requestId: stableId('hold') });
  expect((await graph()).find(n => n.id === id(513))?.questions).toEqual([]);
  expect((await quick()).status).toBe(409);
  const { memoryNetwork } = await openTransparency(db).memoryOverview();
  expect(memoryNetwork.threads.find(t => t.conceptId === id(2))).toMatchObject({
    held: true, holdTargetId: id(2), title: expect.not.stringContaining(id(2)), neighbors: [], attempts: [], evidenceHrefs: [],
  });
});

import { expect } from 'vitest';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { openMemoryManagement } from '../../companion/memory-management.ts';
import { loadStudioTestModule, loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { buildAuthoredQuestionCommands } from '../authoring.ts';
import { openRelationReview } from '../organizer-relations.ts';

studioPgTest('MAN-553 · 新题考查边按固定题面预览并在采纳时重验暂缓', async db => {
  const content = await loadStudioTestModule('content');
  const { sendAs } = studioTestCommands(db, [content], 'man553', 'teaching');
  expect.assertions(4);
  await using http = await startStudioHttp(db, { relationReview: openRelationReview(db, content) });
  const api = studioJsonApi(http.origin);
  const id = stableId('man553-concept'), title = '合并数量';
  const seed = (key: string, type: string, value: unknown) => db.tx({ learner: studioLearner }, tx =>
    tx.withLearnerWrite(tick => seedStudioFact(tx, tick, key, type, value, ['storage', 'teaching'])));
  await seed(id, 'content.asset', { kind: 'concept', title, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: title } }] });
  for (const held of [false, true]) {
    const prompt = held ? '三颗糖再加两颗有几颗？' : '两个球再加四个有几个？';
    const { commands } = await buildAuthoredQuestionCommands({
      requestId: stableId(prompt), mode: 'concept_gap', witnesses: [{ id, type: 'content.asset:concept' }], conceptIds: [id],
      drafts: [{ prompt, answer: held ? '5' : '6', explanation: title }],
    });
    for (const cmd of commands) {
      const receipt = await sendAs(cmd.type, stableId(prompt, cmd.key), cmd.input, 'companion');
      if (cmd.type !== 'content.createKnowledgeEdge') continue;
      const proposal = receipt.proposals[0]!;
      const preview = await api('GET', '/api/workspace/relations/proposals/' + proposal);
      expect(preview.body).toMatchObject({ status: 'pending', kind: 'targets_concept', fromTitle: prompt, toTitle: title });
      if (held) await seed(stableId('hold'), 'companion.memoryHold', { target: id, held });
      const result = await api('POST', '/api/proposals/' + proposal + '/accept', {});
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

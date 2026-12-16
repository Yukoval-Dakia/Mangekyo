import { expect } from 'vitest';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModule, studioTestCommands } from '../../companion/test/modules.ts';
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

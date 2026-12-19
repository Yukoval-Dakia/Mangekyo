import { expect } from 'vitest';
import { commandId, eraseOriginal, factId, isKernelErrorKind } from '@mangekyo/kernel/host-api';
import { inspectStoredBankQuestion } from '@mangekyo/module-activity/views/iqdb-selection';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  mutateFactAccess, questionAssessmentContract, seedStudioBatch, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { readVerificationContext, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { openIqdb } from '../iqdb.ts';
import { inspectQuestion } from '../iqdb-read.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { openMemoryManagement } from '../../companion/memory-management.ts';
import { loadStudioTestModule, loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, storageRead, studioHost, studioLearner } from '../../core/identity.ts';
import { buildAuthoredQuestionCommands } from '../authoring.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openRelationReview } from '../organizer-relations.ts';

studioPgTest('MAN-675 concurrent numeric variants claim one question per concept and structure', async db => {
  const content = await loadStudioTestModule('content');
  const { sendAs } = studioTestCommands(db, [content], 'man675', 'teaching');
  const concept = stableId('linear');
  const second = stableId('other');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const id of [concept, second]) {
      const blocks = [{ id: 'a', parentId: null, body: { kind: 'text', text: id } }];
      const data = { kind: 'concept', title: id, blocks };
      await seedStudioFact(tx, tick, id, 'content.asset', data, ['storage', 'teaching']);
    }
  }));
  const save = async (prompt: string, id = concept) => {
    const requestId = stableId(prompt, id);
    const { commands } = await buildAuthoredQuestionCommands({
      requestId, mode: 'concept_gap', witnesses: [{ id, type: 'content.asset:concept' }], conceptIds: [id],
      drafts: [{ prompt, answer: '2', explanation: 'isolate x' }],
    });
    const cmd = commands[0]!;
    return sendAs(cmd.type, requestId, cmd.input, 'companion');
  };
  const race = await Promise.allSettled([save('2x + 3 = 7'), save('5x+4=14')]);
  expect(race.filter(r => r.status === 'fulfilled').map(r => r.value.state)).toEqual(['done']);
  const failure = race.find(r => r.status === 'rejected');
  expect(isKernelErrorKind(failure?.reason, 'already_exists')).toBe(true);
  expect((await save('2x - 3 = 1')).state).toBe('done');
  expect((await save('2x + 3 = 7', second)).state).toBe('done');
});

studioPgTest('MAN-672 · 停发与验题拒绝都撤下题库成熟度与练习资格', async db => {
  const content = await loadStudioTestModule('content');
  const { send } = studioTestCommands(db, [content], 'maturity', 'storage');
  const iqdb = openIqdb(db, false, async () => { throw Error(); }, content, createStudioCommandHooks());
  const id = factId(stableId('maturity'));
  const asset = { ...simpleQuestionAsset('Q'), ...questionAssessmentContract('A') };
  await send('content.saveQuestion', 'create', { id, purpose: 'teaching', asset });
  const inspect = () => studioHost(db).snapshot(tx => inspectQuestion(tx, id, undefined, true));
  const row = async () => (await iqdb.questions()).questions.find(q => q.id === id);
  const initial = await inspect();
  expect(initial?.public.maturity).toBe('practice_ready');
  const { tick } = await readVerificationContext(db, studioLearner, id);
  const version = { ...initial!.version, accessEpoch: '0' };
  await seedVerification(db, studioLearner, version, tick, 'content/question-verification',
    { status: 'needs-review', basis: version }, true);
  const rejected = { verificationStatus: 'rejected', maturity: 'raw_intake' };
  expect((await inspect())?.public).toMatchObject(rejected);
  expect(await row()).toMatchObject({ ...rejected, practiceReady: false });
  await send('content.disposeQuestion', 'stop', {
    id, expectedRev: 1, stateRev: 1, disposition: { action: 'stop', scope: 'practice', reason: '校对' },
  });
  const restricted = { status: 'restricted', maturity: 'raw_intake' };
  const stored = await studioHost(db).snapshot(async tx => {
    const read = storageRead(tx);
    return inspectStoredBankQuestion(read, await read.fact(id, { mode: 'following' }));
  });
  expect(stored?.public).toMatchObject(restricted);
  expect((await inspect())?.public).toMatchObject(restricted);
  expect(await row()).toMatchObject({ ...restricted, practiceReady: false });
});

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
    const purpose = ['storage', 'teaching'];
    const concepts = Array.from({ length: 513 }, (_, i) => {
      const title = id(i + 1);
      const blocks = [{ id: 'a', parentId: null, body: { kind: 'text', text: title } }];
      return { id: title, data: { kind: 'concept', title, blocks } };
    });
    await seedStudioBatch(tx, tick, 'content.asset', [
      ...concepts, { id: id(601), data: simpleQuestionAsset(id(601)) },
    ], purpose);
    const edges = Array.from({ length: 1025 }, (_, i) => {
      const refs = i === 0 ? [600, 513, 2] : [601, 1 + (i % 512)];
      const sourceUses = refs.map(n => ({ id: id(n), rev: 1, accessEpoch: '0' }));
      const data = {
        scope: String(i), kind: 'targets_concept', sourceUses,
        from: { kind: 'question', sourceUse: sourceUses[0] }, to: { kind: 'concept', sourceUse: sourceUses[1] },
      };
      return { id: id(1000 + i), data };
    });
    await seedStudioBatch(tx, tick, 'content.knowledgeEdge', edges, purpose);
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

studioPgTest('MAN-607 旧工作区概念暂缓时仅留无证据恢复行，恢复后重新显示', async db => {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  const memory = openMemoryManagement(db, activity, companion);
  const view = openTransparency(db);
  const target = stableId('legacy-hub');
  const title = 'legacy-private-title';
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, target, 'activity.workspaceEntry', {
      kind: 'concept', title, body: title, tags: [], links: [], basis: [],
    }, ['storage', 'teaching'])));
  await memory.manage(target, { action: 'hold', requestId: stableId('pause') });
  const held = await view.memoryOverview();
  expect(held.memoryNetwork.threads.filter(t => t.conceptId === target)).toMatchObject([{
    held: true, holdTargetId: target, attempts: [], misconceptions: [], neighbors: [], evidenceHrefs: [], studyMarks: [],
  }]);
  expect(JSON.stringify(held)).not.toContain(title);
  await memory.manage(target, { action: 'unhold', requestId: stableId('resume') });
  expect((await view.memoryOverview()).conceptProfiles.find(row => row.conceptId === target)?.title).toBe(title);
});

studioPgTest('MAN-607 暂缓或擦除原卷材料后，题位、对照标题和额外见证边一并退出', async db => {
  const id = (key: string) => factId(stableId('paper-material', key));
  const materialId = id('material');
  const title = 'confidential-paper-title';
  const concept = id('concept');
  const paper = id('paper');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = (key: string, type: string, value: unknown) =>
      seedStudioFact(tx, tick, id(key), type, value, ['storage', 'teaching']);
    await seed('material', 'activity.textMaterial', { title, text: title });
    await seed('intake', 'activity.intakeDocument', { title, materialId, purposePreset: 'learning' });
    await seed('paper', 'activity.workbookPaper', {
      title, materialId, savedAt: new Date().toISOString(),
      questions: [{ id: 'item', kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [concept] }],
    });
    for (const kind of ['concept', 'archetype']) await seed(kind, 'content.asset', {
      kind, title: kind, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: kind } }],
    });
    await seed('original', 'content.asset', {
      ...simpleQuestionAsset('original'), basis: [{ id: paper, rev: 1, epoch: '0', type: 'activity.workbookPaper' }],
    });
    await seed('variant', 'content.asset', simpleQuestionAsset('variant'));
    const edge = (kind: string, keys: string[], from: string, to: string, extra = {}) => {
      const sourceUses = keys.map(key => ({ id: id(key), rev: 1, accessEpoch: '0' }));
      return seed(kind, 'content.knowledgeEdge', {
        scope: 'test', kind, sourceUses, ...extra, from: { kind: from, sourceUse: sourceUses[0] },
        to: { kind: to, sourceUse: sourceUses[1] },
      });
    };
    await edge('instance_of', ['original', 'archetype'], 'question', 'archetype');
    await edge('variant_of', ['variant', 'original'], 'question', 'question', {
      variant: { familyId: 'math', preserved: ['sum'], changed: ['input'], spoilsNext: 'former' },
    });
    await edge('related_to', ['concept', 'archetype', 'intake'], 'concept', 'archetype');
  }));
  const view = openTransparency(db);
  const check = async (available: boolean) => {
    const graph = await view.knowledgeGraph();
    const node = graph.nodes.find(n => n.id === concept);
    expect(node?.questions.map(q => q.id)).toEqual(available ? [paper + '#item'] : []);
    expect(graph.edges.some(e => e.id === id('related_to'))).toBe(available);
    const titles = graph.contrastPairs.flatMap(p => [p.leftSourcePaperTitle, p.rightSourcePaperTitle]);
    expect(titles.includes(title)).toBe(available);
    if (!available) expect(JSON.stringify(graph)).not.toContain(title);
  };
  await check(true);
  const hold = stableId('memory-hold', materialId);
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, hold, 'companion.memoryHold', { target: materialId, held: true }, ['storage'])));
  await check(false);
  await mutateFactAccess(db, hold, { retract: true });
  await check(true);
  await eraseOriginal(db, studioHost(db).scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase')), root: materialId, expectedRev: 1,
  }, async () => ({ ids: [materialId], commandTypes: [], hasObject: false }), async () => {});
  await check(false);
});

import { expect } from 'vitest';
import { factId, isKernelErrorKind } from '@mangekyo/kernel/host-api';
import { readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { createKnowledgeGraphAccess } from '../source-read.ts';
import { inspectStoredBankQuestion } from '@mangekyo/module-activity/views/iqdb-selection';
import { studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  eraseStudioFact, mutateFactAccess, questionAssessmentContract, seedMemoryHold, seedStudioFacts,
  simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { readVerificationContext, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { openIqdb } from '../iqdb.ts';
import { inspectQuestion } from '../iqdb-read.ts';
import { openMemoryManagement } from '../../companion/memory-management.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { stableId, storageRead, studioHost, studioLearner } from '../../core/identity.ts';
import { buildAuthoredQuestionCommands } from '../authoring.ts';
import { openTransparency } from '../../research/transparency.ts';
import {
  contentCommands, seedConcepts, seedLegacyQuestionEdge, seedPaperMaterialGraph, seedRelatedEdge,
  seedTailGrantGraph, startGraphHttp, seedMotifSources,
} from './question-relation-fixture.ts';

function draftCommands(
  requestId: string, id: string, prompt: string, answer: string, explanation: string, purpose?: 'teaching',
) {
  const completeness = { answerable: true, requiresDiagram: false };
  return buildAuthoredQuestionCommands({
    requestId, mode: 'concept_gap', witnesses: [{ id, type: 'content.asset:concept' }], conceptIds: [id],
    drafts: [{ prompt, answer, explanation, completeness }], ...(purpose && { purpose }),
  });
}

studioPgTest('MAN-675 concurrent numeric variants claim one question per concept and structure', async db => {
  const { sendAs } = await contentCommands(db, 'man675');
  const concept = stableId('linear');
  const second = stableId('other');
  await seedConcepts(db, [concept, second]);
  const save = async (prompt: string, id = concept) => {
    const requestId = stableId(prompt, id);
    const { commands } = await draftCommands(requestId, id, prompt, '2', 'isolate x');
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
  const { content, send } = await contentCommands(db, 'maturity', 'storage');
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
  await using http = await startGraphHttp(db, 'man553');
  type Suggestion = { id: string; kind: string; title: string; actions: { accept: { path: string } } };
  const api = studioJsonApi<{ pendingProposals: Suggestion[] }>(http.origin);
  const pending = async () => (await api('GET', '/api/ai/activity')).body.pendingProposals;
  const id = stableId('man553-concept'), title = '合并数量';
  const { edge } = await seedLegacyQuestionEdge(db, http.sendAs, id, title);
  const old = await pending();
  expect(old).toMatchObject([{ id: edge.proposals[0], title: expect.stringContaining('1+2=?') }]);
  expect(JSON.stringify(old)).not.toMatch(/hidden_answer|hidden_rubric/);
  await api('POST', '/api/proposals/' + edge.proposals[0] + '/reject', {});
  for (const held of [false, true]) {
    const prompt = held ? '三颗糖再加两颗有几颗？' : '两个球再加四个有几个？';
    const { commands } = await draftCommands(
      stableId(prompt), id, prompt, held ? '5' : '6', 'private_solution', 'teaching',
    );
    const metadata: string[] = [];
    const edges: string[] = [];
    for (const cmd of commands) {
      const receipt = await http.sendAs(cmd.type, stableId(prompt, cmd.key), cmd.input, 'companion');
      if (cmd.type === 'content.proposeQuestionMeta') {
        metadata.push(...receipt.proposals);
        if (!held) {
          const bad = await http.sendAs(cmd.type, 'non-question', { ...cmd.input, id }, 'companion');
          expect((await api('POST', '/api/proposals/' + bad.proposals[0] + '/accept', {})).status).toBe(409);
        }
      }
      if (cmd.type === 'content.createKnowledgeEdge') edges.push(...receipt.proposals);
    }
    expect(metadata).toEqual([expect.any(String)]);
    expect(edges).toEqual([expect.any(String)]);
    const [proposal] = edges;
    const preview = await api('GET', '/api/workspace/relations/proposals/' + proposal);
    expect(preview.body).toMatchObject({
      status: 'pending', kind: 'targets_concept', fromTitle: prompt, toTitle: title,
    });
    const items = await pending();
    expect(items).toMatchObject([
      { id: proposal, kind: 'knowledge_edge', title: expect.stringContaining(prompt),
        targetRef: { rev: 1 }, diff: { op: 'create', toId: id }, undo: null },
      { id: metadata[0], kind: 'question_meta', title: prompt },
    ]);
    expect(JSON.stringify(items)).not.toContain('private_solution');
    if (held) await seedMemoryHold(db, stableId('hold'), id);
    const meta = await api('POST', items[1]!.actions.accept.path, {});
    expect(meta.status).toBe(held ? 409 : 200);
    expect(await pending()).toHaveLength(held ? 0 : 1);
    const result = await api('POST', items[0]!.actions.accept.path, {});
    expect(await pending()).toEqual([]);
    expect(result.body).toMatchObject({ status: held ? 'expired' : 'saved' });
  }
});

studioPgTest('MAN-560 · 关系端点或附加依据暂缓后，图谱和两条采纳路径均复核', async db => {
  await using http = await startGraphHttp(db, 'man560');
  const api = studioJsonApi<{ pendingProposals: { proposalId: string }[] }>(http.origin);
  const graph = async () => (await api('GET', '/api/knowledge/graph')).body.pendingProposals.map(p => p.proposalId);
  for (const index of [0, 1, 2]) {
    const key = String(index);
    const { sourceUses, proposalId } = await seedRelatedEdge(db, http.sendAs, key);
    const path = '/api/workspace/relations/proposals/' + proposalId;
    expect(await graph()).toContain(proposalId);
    expect((await api('GET', path)).body).toMatchObject({ status: 'pending' });
    const target = sourceUses[index]!.id;
    await api('POST', '/api/memory/claims/' + target, { action: 'hold', requestId: stableId('hold', key) });
    const expired = { proposalId, status: 'expired' };
    expect(await graph()).not.toContain(proposalId);
    expect((await api('GET', path)).body).toEqual(expired);
    const result = index === 1 ? await api('POST', '/api/proposals/' + proposalId + '/accept', {})
      : await api('POST', path, { decision: 'accept' });
    expect(result.body).toEqual(expired);
  }
});

studioPgTest('MAN-578 已确认边的端点与附加依据暂缓、恢复后按用途重读', async db => {
  await using http = await startGraphHttp(db, 'man578');
  const api = studioJsonApi<{ nodes: { id: string }[]; edges: { id: string }[] }>(http.origin);
  const { sourceUses, proposalId } = await seedRelatedEdge(db, http.sendAs, 'accepted');
  const path = '/api/workspace/relations/proposals/' + proposalId;
  expect((await api('POST', path, { decision: 'accept' })).status).toBe(200);
  const check = async (hidden?: string) => {
    for (const suffix of ['', '?purpose=storage', '?purpose=teaching']) {
      const { body, status } = await api('GET', '/api/knowledge/graph' + suffix);
      expect(status).toBe(200);
      expect(body.nodes.map(n => n.id).sort()).toEqual(sourceUses.map(s => s.id).filter(s => s !== hidden).sort());
      expect(body.edges).toHaveLength(hidden ? 0 : 1);
      if (hidden) expect(JSON.stringify(body)).not.toContain(hidden);
    }
  };
  await check();
  for (const { id } of sourceUses.slice(1)) {
    for (const action of ['hold', 'unhold']) {
      const requestId = stableId(action, id);
      expect((await api('POST', '/api/memory/claims/' + id, { action, requestId })).status).toBe(200);
      await check(action === 'hold' ? id : undefined);
    }
  }
});

const heldThread = (holdTargetId: string) => ({
  held: true, holdTargetId, neighbors: [], attempts: [], evidenceHrefs: [],
});

const tailId = (n: number) => String(n).padStart(26, '0');

async function tailScenario(
  db: Parameters<typeof startGraphHttp>[0], http: Awaited<ReturnType<typeof startGraphHttp>>,
) {
  await seedTailGrantGraph(db, http.send, tailId);
  const api = studioJsonApi<{ nodes: { id: string; questions: { id: string }[] }[]; paperId: string }>(http.origin);
  const changeGrants = async () => {
    for (const [i, allowed] of [true, false].entries()) {
      await http.send('content.setQuestionTeaching', 'grant-' + i, { id: tailId(600), expectedRev: i + 1, allowed });
    }
  };
  const hold = () => api('POST', '/api/memory/claims/' + tailId(2), { action: 'hold', requestId: stableId('hold') });
  return { api, changeGrants, hold };
}

studioPgTest('MAN-607 · 首尾考查边跨批可达，暂缓附加依据后尾节点不再列题', async db => {
  await using http = await startGraphHttp(db, 'tail-graph', 'storage');
  const { api, changeGrants, hold } = await tailScenario(db, http);
  const graph = async () => (await api('GET', '/api/knowledge/graph')).body.nodes;
  const nodes = await graph();
  expect(nodes).toHaveLength(513);
  expect(nodes.find(n => n.id === tailId(1))?.questions).toMatchObject([{ id: tailId(601) }]);
  const tail = (all: typeof nodes) => all.find(n => n.id === tailId(513))?.questions;
  const linked = [{ id: tailId(600) }];
  expect(tail(nodes)).toMatchObject(linked);
  await changeGrants();
  expect(tail(await graph())).toMatchObject(linked);
  await hold();
  expect(tail(await graph())).toEqual([]);
});

studioPgTest('MAN-607 · 尾节点发卷按原卷重放，暂缓附加依据后拒绝重放和新发卷', async db => {
  await using http = await startGraphHttp(db, 'tail-grants', 'storage');
  const { api, changeGrants, hold } = await tailScenario(db, http);
  const quick = (key = 'tail') => api('POST', '/api/knowledge/graph/' + tailId(513) + '/quick-paper',
    { requestId: stableId(key), count: 1 });
  const first = await quick();
  expect(first).toMatchObject({
    status: 201, body: { kind: 'paper', paperId: expect.stringMatching(/^[0-9A-Z]{26}$/), questionCount: 1 },
  });
  await changeGrants();
  expect(await quick()).toMatchObject({ status: 201, body: { kind: 'paper', paperId: first.body.paperId } });
  await hold();
  expect((await quick()).status).toBe(409);
  expect(await quick('fresh')).toMatchObject({ status: 200, body: { kind: 'empty' } });
  const { memoryNetwork } = await openTransparency(db).memoryOverview();
  expect(memoryNetwork.threads.find(t => t.conceptId === tailId(2))).toMatchObject({
    ...heldThread(tailId(2)), title: expect.not.stringContaining(tailId(2)),
  });
});

studioPgTest('MAN-607 旧工作区概念暂缓时仅留无证据恢复行，恢复后重新显示', async db => {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  const memory = openMemoryManagement(db, activity, companion);
  const view = openTransparency(db);
  const target = stableId('legacy-hub');
  const title = 'legacy-private-title';
  const legacy = { kind: 'concept', title, body: title, tags: [], links: [], basis: [] };
  await seedStudioFacts(db, [[target, 'activity.workspaceEntry', legacy, ['storage', 'teaching']]]);
  await memory.manage(target, { action: 'hold', requestId: stableId('pause') });
  const held = await view.memoryOverview();
  expect(held.memoryNetwork.threads.filter(t => t.conceptId === target)).toMatchObject([{
    ...heldThread(target), misconceptions: [], studyMarks: [],
  }]);
  expect(JSON.stringify(held)).not.toContain(title);
  await memory.manage(target, { action: 'unhold', requestId: stableId('resume') });
  expect((await view.memoryOverview()).conceptProfiles.find(row => row.conceptId === target)?.title).toBe(title);
});

studioPgTest('MAN-607 暂缓或擦除原卷材料后，题位、对照标题和额外见证边一并退出', async db => {
  const { id, materialId, title, concept, paper } = await seedPaperMaterialGraph(db);
  const view = openTransparency(db);
  const check = async (available: boolean) => {
    const graph = await view.knowledgeGraph();
    const node = graph.nodes.find(n => n.id === concept);
    expect(node?.questions.map(q => q.id)).toEqual(available ? [paper + '#item'] : []);
    expect(graph.edges.some(e => e.id === id('related_to'))).toBe(available);
    // 原卷标题仍须经过相同的授权筛选。没有提交时，题目关系不能直接成为旧作对照。
    const raw = await db.snapshot({ learner: studioLearner }, tx =>
      readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, storageRead(tx), 'storage')));
    expect(raw.contrastFacts.has(paper)).toBe(available);
    expect(graph.contrastPairs).toEqual([]);
    if (!available) expect(JSON.stringify(graph)).not.toContain(title);
  };
  await check(true);
  const hold = stableId('memory-hold', materialId);
  await seedMemoryHold(db, hold, materialId);
  await check(false);
  await mutateFactAccess(db, hold, { retract: true });
  await check(true);
  await eraseStudioFact(db, materialId, id('erase'));
  await check(false);
});

studioPgTest('MAN-613 关联原件保留回看，跨域母题须两侧均有本人证据', async db => {
  const add = await seedMotifSources(db);
  const { knowledgeGraph } = openTransparency(db);
  const check = async (left: number, right: number) => {
    for (const purpose of ['storage', 'teaching']) {
      const { nodes, crossDomainMotifs } = await knowledgeGraph(new URLSearchParams({ purpose }));
      expect(nodes.map(n => n.sources.some(s => s.title === 'raw' + n.title))).toEqual([true, true]);
      expect(nodes.map(n => n.learnerNoteCount)).toEqual([left, right]);
      expect(crossDomainMotifs).toHaveLength(left && right ? 1 : 0);
    }
  };
  await check(0, 0);
  await add('B', 'companion');
  const left = await add('A');
  await check(1, 0);
  await add('B');
  await check(1, 1);
  await mutateFactAccess(db, left, { retract: true });
  await check(0, 1);
});

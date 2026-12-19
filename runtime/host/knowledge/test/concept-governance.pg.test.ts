import { expect } from 'vitest';
import { factId, isFactUnavailable, snapshotFactReaders } from '@mangekyo/kernel/host-api';
import { readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { createKnowledgeGraphAccess } from '../source-read.ts';
import { openKnowledgeEntity } from '@mangekyo/module-content/views/knowledge-entity';
import { stableId, studioHost } from '../../core/identity.ts';
import { openIntake } from '../../core/intake.ts';
import { gardeningRoutePack } from '../kb-gardening.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  displayPaperItems, mutateFactAccess, seedStudioFact, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';

studioPgTest('MAN-672 拍卷复用获准别名，暂缓、私有和撤回实体不能被教学链接', async db => {
  const config = openStudioTestConfig('concept-intake-', {}, { intake: true });
  try {
    const [capture, content, companion] = await loadStudioTestModules('capture', 'content', 'companion');
    const host = studioHost(db);
    const intake = openIntake(db, capture, content);
    const sheet = await intake.capture({
      requestId: 'concept-paper', deletionWatermark: (await intake.lifecycle.state()).watermark,
      filename: 'sheet.txt', bytes: Buffer.from('题面'), purposePreset: 'learning',
    });
    if (!('id' in sheet)) throw Error();
    const id = stableId('original');
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id, 'content.asset', {
        kind: 'concept', title: '原概念', aliases: ['Ｖ · Ａ', 'hidden', 'withdrawn'], blocks: [],
      }, ['storage', 'teaching']);
    }));
    const save = (draftId: string, ...conceptTags: string[]) => intake.confirmDrafts(sheet.id, {
      mode: 'bank', requestId: `concept-${draftId}`, confirmedByLearner: true,
      expectedMaterialRev: 1, purpose: 'teaching', linkConcepts: true,
      items: [{ draftId, title: draftId, stem: '题干', conceptTags }],
    });
    const first = await save('first', 'va', 'V A');
    expect(first).toMatchObject({ conceptIds: [id], createdConceptCount: 0, linkedEdgeCount: 1 });
    expect(await save('first', 'va', 'V A')).toEqual(first);
    expect(await save('same-batch', 'xy', 'Ｘ Ｙ')).toMatchObject({ createdConceptCount: 1, linkedEdgeCount: 1 });
    const commands = studioTestCommands(db, [content, companion], 'hold-concept', 'storage');
    const hold = (held: boolean) => commands.send('companion.setMemoryHold', String(held), { target: id, held });
    await hold(true);
    expect(await save('second', 'v a')).toMatchObject({ createdConceptCount: 1 });
    await hold(false);
    await mutateFactAccess(db, id, { purpose: ['storage'] });
    expect(await save('third', 'hidden')).toMatchObject({ createdConceptCount: 1 });
    await mutateFactAccess(db, id, { purpose: ['storage', 'teaching'], retract: true });
    expect(await save('fourth', 'withdrawn')).toMatchObject({ createdConceptCount: 1 });
  } finally { config.close(); }
});

studioPgTest('MAN-672 学习者核对双方修订后合并，保留主概念与副概念原创历史', async db => {
  const [content, learner, activity, companion] =
    await loadStudioTestModules('content', 'learner', 'activity', 'companion');
  const { send } = studioTestCommands(db, [content, activity, companion], 'governance', 'storage');
  const host = studioHost(db);
  const route = gardeningRoutePack(db, { content, learner, carePause: { paused: async () => false } });
  await using http = await startStudioHttp(db, { routePacks: [route] });
  const api = studioJsonApi<{ yellow: { proposalId: string; targetIds: string[]; targetRevisions: number[] }[] }>(
    http.origin,
  );
  const url = '/api/kb/gardening';
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const third = { id: stableId('third'), rev: 1, accessEpoch: '0' };
    await seedStudioFact(tx, tick, third.id, 'content.asset',
      { kind: 'concept', title: '邻居', blocks: [] }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, stableId('other'), 'content.asset', {
      kind: 'concept', title: '同名', tags: ['discipline:physics'], blocks: [],
    }, ['storage', 'teaching']);
    for (const name of ['left', 'right']) {
      await seedStudioFact(tx, tick, stableId(name), 'content.asset', {
        kind: 'concept', title: '同名', aliases: [name],
        blocks: [{ id: 'summary', parentId: null, body: { kind: 'text', text: name } }],
      }, ['storage', 'teaching']);
      const here = { ...third, id: stableId(name) };
      await seedStudioFact(tx, tick, stableId('edge', name), 'content.knowledgeEdge', {
        kind: 'related_to', from: { kind: 'concept', sourceUse: here }, to: { kind: 'concept', sourceUse: third },
        sourceUses: [here, third], scope: name,
      }, ['storage', 'teaching']);
    }
  }));
  const { yellow } = (await api('GET', url)).body;
  expect(yellow).toHaveLength(1);
  const proposal = yellow[0]!;
  const { proposalId, targetIds, targetRevisions } = proposal;
  const merge = (requestId: string, body: object) =>
    api('POST', url + '/actions', { requestId, action: 'accept', proposalId, ...body });
  expect((await merge('implicit', {})).status).toBe(409);
  expect((await merge('stale-merge', { targetIds, targetRevisions: [1, 2] })).status).toBe(409);
  const from = factId(targetIds[0]!);
  const to = factId(targetIds[1]!);
  const paperId = factId(stableId('paper'));
  const submittedAt = new Date().toISOString();
  const question = {
    id: 'q1', kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [from],
    intakeBasis: [{ id: from, rev: 1, epoch: '0', type: 'content.asset' }],
  };
  await send('activity.saveWorkbookPaper', 'paper', {
    id: paperId, data: { title: '练习', savedAt: submittedAt, materialId: null, questions: [question] },
  });
  await displayPaperItems(openWorkbook(db, activity), paperId, 1, ['q1']);
  await send('activity.submitWorkbookAttempt', 'submit', {
    id: stableId('submission'), data: { paperId, requestId: stableId('request'), submittedAt, answers: { q1: '2' } },
  });
  const approve = (key: string) => merge(key, { targetIds, targetRevisions });
  const hold = (held: boolean) => send('companion.setMemoryHold', String(held), { target: from, held });
  await mutateFactAccess(db, to, { purpose: ['storage'] });
  expect((await approve('private-merge')).status).toBe(404);
  await mutateFactAccess(db, to, { purpose: ['storage', 'teaching'] });
  await hold(true);
  expect((await approve('held-merge')).status).toBe(404);
  await hold(false);
  expect((await approve('explicit-accept')).status).toBe(200);
  await host.snapshot(async tx => {
    const read = host.read(tx, 'teaching');
    const merged = await openKnowledgeEntity(read, from);
    expect(merged.snapshot.ref).toMatchObject({ id: to, rev: 1 });
    expect(merged.redirects).toMatchObject([{ id: from, rev: 2 }]);
    const original = (id: string) => id === stableId('left') ? 'left' : 'right';
    const body = (id: string) => ({ blocks: [{ body: { text: original(id) } }] });
    expect(merged.snapshot.value).toMatchObject(body(to));
    expect((await read.fact(from, { mode: 'following' })).value).toMatchObject({ ...body(from), merged_into: to });
    const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, 'teaching'));
    expect(graph.nodes.find(n => n.id === to)?.aliases).toEqual(expect.arrayContaining(['left', 'right']));
    expect(graph.edges.find(e => e.id === stableId('edge', original(from)))?.fromId).toBe(to);
    const reader = snapshotFactReaders(tx)('storage', () => true);
    const { attempts } = await readConceptAttemptEvidence(tx, reader, [], isFactUnavailable, { purpose: 'storage' });
    expect(attempts).toMatchObject([{ conceptId: to, outcome: 'correct' }]);
    expect(attempts[0]!.basisRefs).toContainEqual({ id: from, rev: 2, type: 'content.asset' });
    const restricted = await readConceptAttemptEvidence(tx, reader, [], isFactUnavailable, {
      purpose: 'storage', held: new Set([from]),
    });
    expect(restricted.attempts).toEqual([]);
  });
});

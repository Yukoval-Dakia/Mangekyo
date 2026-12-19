import { expect } from 'vitest';
import { commandId, eraseOriginal, factId, isFactUnavailable, snapshotFactReaders } from '@mangekyo/kernel/host-api';
import {
  readConceptAttemptEvidence, readPaperConceptQuestions,
} from '@mangekyo/module-activity/views/concept-evidence';
import { workbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { KnowledgeMergeConflict } from '@mangekyo/module-content/views/graph-evolution';
import { readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { currentIntakeBasis } from '@mangekyo/module-content/views/intake-question-bank';
import { createKnowledgeGraphAccess, resolveSource, verifyPaperSources } from '../source-read.ts';
import { knowledgeNameId, openKnowledgeEntity } from '@mangekyo/module-content/views/knowledge-entity';
import { intakeIdFor, stableId, studioHost } from '../../core/identity.ts';
import { intakeWriteTargets, openIntake } from '../../core/intake.ts';
import { gardeningRoutePack } from '../kb-gardening.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  displayPaperItems, mutateFactAccess, seedStudioFact, simpleQuestionAsset, studioPgTest,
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
        kind: 'concept', title: '原概念', aliases: ['Ｖ Ａ', 'hidden', 'withdrawn'], blocks: [],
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

    const names = ['暂缓项', '私人项', '撤回项', '擦除项'];
    const indexed = await save('indexed', ...names);
    if (indexed.kind !== 'bank') throw Error();
    const [held, privateId, withdrawn, erased] = indexed.conceptIds;
    await host.snapshot(async tx => {
      for (const [i, name] of names.entries()) {
        const key = await knowledgeNameId('concept', name);
        const binding = await host.read(tx, 'teaching').fact(key, { mode: 'following' });
        expect(binding.value).toMatchObject({ entityId: indexed.conceptIds[i] });
      }
    });
    await commands.send('companion.setMemoryHold', 'hold-indexed', { target: held, held: true });
    await mutateFactAccess(db, privateId!, { purpose: ['storage'] });
    await mutateFactAccess(db, withdrawn!, { retract: true });
    await eraseOriginal(db, host.scope, {
      actor: 'learner', confirmed: true, requestId: commandId(stableId('erase')), root: erased!, expectedRev: 1,
    }, async () => ({ ids: [erased!], commandTypes: ['content.confirmIntakeQuestions'], hasObject: false }),
    async () => {});
    await using http = await startStudioHttp(db, { intake });
    const api = studioJsonApi<{ conceptIds: string[] }>(http.origin);
    for (const [i, tag] of [...names, '未出现项'].entries()) {
      const draftId = 'probe-index-' + i;
      const result = await api('POST', '/api/materials/' + sheet.id + '/confirm-drafts', {
        mode: 'bank', requestId: draftId, confirmedByLearner: true, expectedMaterialRev: 1,
        purpose: 'teaching', linkConcepts: true, items: [{ draftId, title: draftId, stem: '题', conceptTags: [tag] }],
      });
      expect(result).toMatchObject({ status: 201, body: { createdConceptCount: 1, linkedEdgeCount: 1 } });
      expect(indexed.conceptIds).not.toContain(result.body.conceptIds[0]);
      expect(await save('reuse-' + i, tag)).toMatchObject({
        conceptIds: result.body.conceptIds, createdConceptCount: 0,
      });
    }
  } finally { config.close(); }
});

studioPgTest('MAN-672 拍卷概念保留结构化学科，数学与物理不能合并', async db => {
  const config = openStudioTestConfig('concept-subject-', {}, { intake: true });
  try {
    const [capture, content] = await loadStudioTestModules('capture', 'content');
    const intake = openIntake(db, capture, content);
    const host = studioHost(db);
    const { send, sendAs } = studioTestCommands(db, [capture, content], 'scopes', 'storage', {
      crossModuleWrites: intakeWriteTargets,
    });
    const create = async (subject: string, tag: string) => {
      const materialId = factId(stableId(subject));
      await send('activity.captureIntake', subject, {
        materialId, intakeId: intakeIdFor(materialId), title: subject, purposePreset: 'learning',
        requestedExtraction: 'vision_llm', savedAt: new Date().toISOString(),
        original: { mediaType: 'image/png', name: 'paper.png', size: 1, sha256: 'a'.repeat(64) },
        extraction: {
          method: 'vision_llm', status: 'ok', text: tag, characterCount: tag.length,
          pages: 1, warnings: [], error: null, truncated: false,
          drafts: {
            version: 'vision-paper-drafts-v1', confirmationRequired: true, subject, paperTitle: subject,
            questions: [], pendingConfirmationCount: 1,
          },
        },
      });
      const saved = await intake.confirmDrafts(materialId, {
        mode: 'bank', requestId: materialId, confirmedByLearner: true, expectedMaterialRev: 1,
        purpose: 'teaching', linkConcepts: true, items: [{ draftId: 'a', title: tag, stem: tag, conceptTags: [tag] }],
      });
      if (saved.kind !== 'bank') throw Error();
      const id = factId(saved.conceptIds[0]!);
      const legacy = stableId('legacy', subject);
      await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        const current = await host.read(tx, 'teaching').fact(id, { mode: 'following' });
        expect(current.value).toMatchObject({ discipline: subject });
        const { basis } = parseAsset(current.value);
        await seedStudioFact(tx, tick, legacy, 'content.asset',
          { kind: 'concept', title: tag, blocks: [], basis }, ['storage', 'teaching']);
      }));
      return { id, legacy };
    };
    const math = await create('数学', '向量');
    const physics = await create('物理', '速度');
    const change = { id: math.id, into: physics.id, expectedRev: 1, targetRev: 1 };
    await expect(send('content.mergeKnowledgeEntity', 'cross', change)).rejects.toBeInstanceOf(KnowledgeMergeConflict);
    const legacy = { ...change, id: math.legacy, into: physics.legacy };
    const proposal = await sendAs('content.mergeKnowledgeEntity', 'old', legacy, 'companion');
    await using http = await startStudioHttp(db, { intake });
    const api = studioJsonApi(http.origin);
    expect((await api('POST', '/api/proposals/' + proposal.proposals[0] + '/accept', {
      targetIds: [legacy.id, legacy.into], targetRevisions: [1, 1],
    })).status).toBe(409);
  } finally { config.close(); }
});

studioPgTest('MAN-672 学习者核对双方修订后合并，保留主概念与副概念原创历史', async db => {
  const [content, learner, activity, companion] =
    await loadStudioTestModules('content', 'learner', 'activity', 'companion');
  const { send, sendAs } = studioTestCommands(db, [content, activity, companion], 'governance', 'storage');
  const host = studioHost(db);
  const route = gardeningRoutePack(db, { content, learner, carePause: { paused: async () => false } });
  await using http = await startStudioHttp(db, { routePacks: [route] });
  const api = studioJsonApi<{ yellow: { proposalId: string; targetIds: string[]; targetRevisions: number[] }[] }>(
    http.origin,
  );
  const url = '/api/kb/gardening';
  const examples = ['left', 'right'];
  for (const name of examples) {
    await send('content.saveQuestion', 'copy-' + name, {
      id: stableId('copy', stableId(name)), purpose: 'teaching', asset: simpleQuestionAsset('1+1'),
    });
  }
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const third = { id: stableId('third'), rev: 1, accessEpoch: '0' };
    await seedStudioFact(tx, tick, third.id, 'content.asset',
      { kind: 'concept', title: '邻居', blocks: [] }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, stableId('other'), 'content.asset', {
      kind: 'concept', title: '同名', tags: ['discipline:physics'], blocks: [],
    }, ['storage', 'teaching']);
    for (const name of examples) {
      await seedStudioFact(tx, tick, stableId(name), 'content.asset', {
        kind: 'concept', title: '同名', aliases: [name],
        blocks: [{ id: 'summary', parentId: null, body: { kind: 'text', text: name } }],
      }, ['storage', 'teaching']);
      const here = { ...third, id: stableId(name) };
      const source = { ...third, id: stableId('copy', here.id) };
      await seedStudioFact(tx, tick, stableId('targets', here.id), 'content.knowledgeEdge', {
        kind: 'targets_concept', from: { kind: 'question', sourceUse: source },
        to: { kind: 'concept', sourceUse: here },
        sourceUses: [source, here], scope: 'intake-confirmed',
      }, ['storage', 'teaching']);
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
  const change = { id: from, expectedRev: 1, into: to, targetRev: 1 };
  const proposed = await sendAs('content.evolveGraph', 'generic', { action: 'merge', ...change }, 'companion');
  const generic = (body: object) => api('POST', '/api/proposals/' + proposed.proposals[0] + '/accept', body);
  const confirm = { targetIds, targetRevisions };
  expect((await generic({})).status).toBe(409);
  expect((await generic({ ...confirm, targetIds: [to, from] })).status).toBe(409);
  expect((await generic({ ...confirm, targetRevisions: [2, 1] })).status).toBe(409);
  const paperId = factId(stableId('paper'));
  const submittedAt = new Date().toISOString();
  const sourceId = factId(stableId('copy', from));
  const edgeId = stableId('targets', from);
  const witness = { rev: 1, epoch: '0', type: 'content.asset' };
  const copy = workbookPaper({
    title: '练习', savedAt: submittedAt, materialId: null,
    questions: [{
      id: 'q1', kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [from],
      sourceQuestionRef: { id: sourceId, rev: 1 },
      intakeBasis: [
        { ...witness, id: from }, { ...witness, id: sourceId },
        { ...witness, id: edgeId, type: 'content.knowledgeEdge' },
      ],
    }],
  });
  await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: copy });
  await displayPaperItems(openWorkbook(db, activity), paperId, 1, ['q1']);
  await send('activity.submitWorkbookAttempt', 'submit', {
    id: stableId('submission'), data: { paperId, requestId: stableId('request'), submittedAt, answers: { q1: '2' } },
  });
  const approve = (key: string) => merge(key, { targetIds, targetRevisions });
  const hold = (held: boolean) => send('companion.setMemoryHold', String(held), { target: from, held });
  await mutateFactAccess(db, to, { purpose: ['storage'] });
  expect((await approve('private-merge')).status).toBe(404);
  expect((await generic(confirm)).status).toBe(409);
  await mutateFactAccess(db, to, { purpose: ['storage', 'teaching'] });
  await hold(true);
  expect((await approve('held-merge')).status).toBe(404);
  expect((await generic(confirm)).status).toBe(409);
  await hold(false);
  expect(await approve('explicit-accept')).toMatchObject({ status: 200 });
  expect((await generic(confirm)).status).toBe(409);
  const access = { recipient: 'workspace' as const, purpose: 'teaching', maySend: () => true };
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
    expect(graph.redirects.get(from)).toBe(to);
    const papers = await readPaperConceptQuestions(tx, reader, isFactUnavailable, 'storage', graph, new Set());
    expect(papers.byConcept.get(to)).toMatchObject([{ paperId }]);
    expect(papers.byConcept.has(from)).toBe(false);
    const item = copy.questions[0]!;
    if (item.kind === 'bank') throw Error();
    expect(await currentIntakeBasis(read, item.intakeBasis!)).toBe(true);
    const resolved = await resolveSource(tx, {
      v: 1, fact: { id: sourceId, rev: 1, type: 'content.asset' }, anchor: { kind: 'question', itemId: 'question' },
    }, access);
    expect(resolved?.content).toBe(item.prompt);
    expect(await verifyPaperSources(tx, copy, access)).toBe(true);
    const { attempts } = await readConceptAttemptEvidence(tx, reader, [], isFactUnavailable, {
      purpose: 'storage', concepts: new Set([to]),
    });
    expect(attempts).toMatchObject([{ conceptId: to, outcome: 'correct' }]);
    expect(attempts[0]!.basisRefs).toContainEqual({ id: from, rev: 2, type: 'content.asset' });
    const old = await readConceptAttemptEvidence(tx, reader, [], isFactUnavailable, {
      purpose: 'storage', concepts: new Set([from]),
    });
    expect(old.attempts).toEqual([]);
    const restricted = await readConceptAttemptEvidence(tx, reader, [], isFactUnavailable, {
      purpose: 'storage', held: new Set([from]),
    });
    expect(restricted.attempts).toEqual([]);
  });
  const third = stableId('third');
  const direct = await sendAs('content.mergeKnowledgeEntity', 'direct', { ...change, id: third }, 'companion');
  const accept = (body: object) => api('POST', '/api/proposals/' + direct.proposals[0] + '/accept', body);
  expect((await accept({})).status).toBe(409);
  expect((await accept({ targetIds: [third, to], targetRevisions: [1, 1] })).status).toBe(200);
  await send('companion.setMemoryHold', 'hold-target', { target: to, held: true });
  await host.snapshot(async tx => {
    const read = host.read(tx, 'teaching');
    const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, 'teaching'));
    expect(graph.redirects.has(from)).toBe(false);
    expect(await verifyPaperSources(tx, copy, access)).toBeUndefined();
  });
});

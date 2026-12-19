import { expect } from 'vitest';
import {
  commandId, eraseOriginal, factId, isFactUnavailable, listLiveFactRows, snapshotFactReaders,
} from '@mangekyo/kernel/host-api';
import { intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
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
import { conceptScopes } from '../../core/intake-concepts.ts';
import { listMemoryHolds } from '../../core/memory-holds.ts';
import { gardeningRoutePack } from '../kb-gardening.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  displayPaperItems, mutateFactAccess, seedStudioBatch, seedStudioFact, simpleQuestionAsset, studioPgTest,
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

    await using http = await startStudioHttp(db, { intake });
    const api = studioJsonApi<{ conceptIds: string[] }>(http.origin);
    const receipt = studioJsonApi<{ captureReceipt: { matchedConcept: { id: string } } }>(http.origin);
    for (const route of ['bank', 'receipt']) {
      const names = ['暂缓项', '私人项', '撤回项', '擦除项'].map(name => route + name);
      const indexed = await save('indexed-' + route, ...names);
      if (indexed.kind !== 'bank') throw Error();
      const [held, privateId, withdrawn, erased] = indexed.conceptIds;
      await host.snapshot(async tx => {
        for (const [i, name] of names.entries()) {
          const key = await knowledgeNameId('concept', name);
          const binding = await host.read(tx, 'teaching').fact(key, { mode: 'following' });
          expect(binding.value).toMatchObject({ entityId: indexed.conceptIds[i] });
        }
      });
      await commands.send('companion.setMemoryHold', 'hold-' + route, { target: held, held: true });
      await mutateFactAccess(db, privateId!, { purpose: ['storage'] });
      await mutateFactAccess(db, withdrawn!, { retract: true });
      const ids = [erased!];
      if (route === 'receipt') ids.push(await knowledgeNameId('concept', names[3]!));
      await eraseOriginal(db, host.scope, {
        actor: 'learner', confirmed: true, requestId: commandId(stableId('erase', route)),
        root: erased!, expectedRev: 1,
      }, async () => ({ ids, commandTypes: ['content.confirmIntakeQuestions'], hasObject: false }),
      async () => {});
      for (const [i, tag] of [...names, route + '未出现项'].entries()) {
        const draftId = 'probe-' + route + i;
        if (route === 'receipt') {
          const doc = await intake.capture({
            requestId: draftId, deletionWatermark: (await intake.lifecycle.state()).watermark,
            filename: 'topic.txt', bytes: Buffer.from(tag), purposePreset: 'learning',
          });
          if (!('id' in doc)) throw Error();
          const result = await receipt('POST', '/api/materials/' + doc.id + '/receipt-concept', {
            expectedRev: doc.revision, conceptId: null, title: tag,
          });
          expect(result).toMatchObject({ status: 200, body: { captureReceipt: {
            linked: true, matchedConcept: { title: tag, isNewTopic: false, id: expect.any(String) },
          } } });
          expect(indexed.conceptIds).not.toContain(result.body.captureReceipt.matchedConcept.id);
          continue;
        }
        const result = await api('POST', '/api/materials/' + sheet.id + '/confirm-drafts', {
          mode: 'bank', requestId: draftId, confirmedByLearner: true, expectedMaterialRev: 1,
          purpose: 'teaching', linkConcepts: true,
          items: [{ draftId, title: draftId, stem: '题', conceptTags: [tag] }],
        });
        expect(result).toMatchObject({ status: 201, body: { createdConceptCount: 1, linkedEdgeCount: 1 } });
        expect(indexed.conceptIds).not.toContain(result.body.conceptIds[0]);
        expect(await save('reuse-' + i, tag)).toMatchObject({
          conceptIds: result.body.conceptIds, createdConceptCount: 0,
        });
      }
    }
  } finally { config.close(); }
});

for (const first of ['无学科', '数学']) studioPgTest(`MAN-672 向量同名入库与来源授权（首个名称归属${first}）`, async db => {
  const config = openStudioTestConfig('concept-subject-', {}, { intake: true });
  try {
    const [capture, content] = await loadStudioTestModules('capture', 'content');
    const intake = openIntake(db, capture, content);
    const host = studioHost(db);
    const { send, sendAs } = studioTestCommands(db, [capture, content], 'scopes', 'storage', {
      crossModuleWrites: intakeWriteTargets,
    });
    await using http = await startStudioHttp(db, { intake });
    const api = studioJsonApi<{ conceptIds: string[] }>(http.origin);
    const tag = '向量';
    const captureSheet = async (subject: string) => {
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
            questions: [{
              draftId: 'a', index: 1, questionType: 'short_answer', stem: tag, task: tag,
              confirmationStatus: 'pending_confirmation', unclearSegments: [], options: [],
            }], pendingConfirmationCount: 1,
          },
        },
      });
      return materialId;
    };
    const create = async (subject: string) => {
      const materialId = await captureSheet(subject);
      const saved = await api('POST', '/api/materials/' + materialId + '/confirm-drafts', {
        mode: 'bank', requestId: materialId, confirmedByLearner: true, expectedMaterialRev: 1,
        purpose: 'teaching', linkConcepts: true, items: [{ draftId: 'a', title: tag, stem: tag, conceptTags: [tag] }],
      });
      expect(saved).toMatchObject({ status: 201, body: { createdConceptCount: 1, linkedEdgeCount: 1 } });
      const id = factId(saved.body.conceptIds[0]!);
      const legacy = stableId('legacy', subject);
      await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        const current = await host.read(tx, 'teaching').fact(id, { mode: 'following' });
        expect(current.value).toMatchObject({ discipline: subject });
        const { basis } = parseAsset(current.value);
        await seedStudioFact(tx, tick, legacy, 'content.asset',
          { kind: 'concept', title: tag, blocks: [], basis }, ['storage', 'teaching']);
      }));
      return { id, legacy, materialId, intakeId: intakeIdFor(materialId) };
    };
    if (first === '无学科') {
      const doc = await intake.capture({
        requestId: 'plain-topic', deletionWatermark: (await intake.lifecycle.state()).watermark,
        filename: 'topic.txt', bytes: Buffer.from(tag), purposePreset: 'learning',
      });
      if (!('id' in doc)) throw Error();
      const linked = await intake.linkConcept(doc.id, { expectedRev: doc.revision, title: tag, conceptId: null });
      expect((await create('数学')).id).not.toBe(linked.captureReceipt.matchedConcept!.id);
      return;
    }
    const math = await create('数学');
    const physics = await create('物理');
    expect(math.id).not.toBe(physics.id);
    const other = await captureSheet('化学');
    const linked = await intake.linkConcept(other, { expectedRev: 1, title: tag, conceptId: null });
    const chemistry = factId(linked.captureReceipt.matchedConcept!.id!);
    await host.snapshot(async tx => {
      const read = host.read(tx, 'teaching');
      const binding = await read.fact(await knowledgeNameId('concept', tag), { mode: 'following' });
      expect(binding.value).toMatchObject({ entityId: math.id });
      expect((await read.fact(chemistry, { mode: 'following' })).value).toMatchObject({ discipline: '化学' });
    });
    const change = { id: math.id, into: physics.id, expectedRev: 1, targetRev: 1 };
    await expect(send('content.mergeKnowledgeEntity', 'cross', change)).rejects.toBeInstanceOf(KnowledgeMergeConflict);
    const legacy = { ...change, id: math.legacy, into: physics.legacy };
    const proposal = await sendAs('content.mergeKnowledgeEntity', 'old', legacy, 'companion');
    expect((await api('POST', '/api/proposals/' + proposal.proposals[0] + '/accept', {
      targetIds: [legacy.id, legacy.into], targetRevisions: [1, 1],
    })).status).toBe(409);
    const ref = (id: string, type = intakeFactType) => ({ id, type, rev: 1, epoch: '0' });
    const examples = {
      left: { basis: [ref(math.intakeId)] },
      right: { basis: [ref(physics.intakeId)] },
      mixed: { basis: [ref(math.materialId, materialType), ref(physics.intakeId)] },
      tags: { tags: ['discipline:数学', 'discipline:物理'] },
      mismatch: { discipline: '数学', basis: [ref(physics.intakeId)] },
      same: { discipline: '数学' },
    };
    const seed = Object.entries(examples).map(([title, fields]) => ({
      id: stableId(title), data: { kind: 'concept', title, blocks: [], ...fields },
    }));
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioBatch(tx, tick, 'content.asset', seed, ['storage', 'teaching'])));
    const reject = (key: string, id: string, into = stableId('same')) =>
      expect(send('content.mergeKnowledgeEntity', key, { ...change, id, into })).rejects
        .toBeInstanceOf(KnowledgeMergeConflict);
    const scopes = () => host.snapshot(async tx => {
      const rows = await listLiveFactRows(tx, { types: ['content.asset'], purpose: 'storage' });
      return conceptScopes(tx, rows, 'storage', await listMemoryHolds(tx));
    });
    const initial = await scopes();
    expect(initial.get(factId(stableId('left')))).toBe('数学');
    await reject('direct', stableId('left'), stableId('right'));
    for (const key of ['mixed', 'tags', 'mismatch']) {
      expect(initial.get(factId(stableId(key)))).toBeNull();
      await reject(key, stableId(key));
    }
    const checkDenied = async (key: string) => {
      const denied = await scopes();
      for (const id of [math.id, math.legacy, stableId('left')]) {
        expect(denied.get(factId(id))).toBeNull();
        await reject(key + id, id);
      }
    };
    const holdId = stableId('memory-hold', math.intakeId);
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, holdId, 'companion.memoryHold', { target: math.intakeId, held: true }, ['storage'])));
    await checkDenied('held');
    await mutateFactAccess(db, holdId, { retract: true });
    await mutateFactAccess(db, math.intakeId, { purpose: ['storage'] });
    await checkDenied('private');
    await mutateFactAccess(db, math.intakeId, { purpose: ['storage', 'teaching'], retract: true });
    await checkDenied('withdrawn');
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

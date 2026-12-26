import { expect } from 'vitest';
import {
  commandId, eraseOriginal, factId, isFactUnavailable, listLiveFactRows, snapshotFactReaders, type FactId,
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
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { openIqdb } from '../iqdb.ts';
import { listMemoryHolds } from '../../core/memory-holds.ts';
import { gardeningRoutePack } from '../kb-gardening.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  displayPaperItems, mutateFactAccess, seedStudioBatch, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';

const storage = ['storage'];
const teaching = ['storage', 'teaching'];
const withConfig = async (prefix: string, run: () => Promise<void>) => {
  const config = openStudioTestConfig(prefix, {}, { intake: true });
  try { await run(); } finally { config.close(); }
};
const write = (
  host: ReturnType<typeof studioHost>,
  run: (tx: Parameters<typeof seedStudioFact>[0], tick: Parameters<typeof seedStudioFact>[1]) => unknown,
) => host.lockedTx(tx => tx.withLearnerWrite(async tick => { await run(tx, tick); }));
async function captureText(
  intake: ReturnType<typeof openIntake>, requestId: string, filename: string, text: string, purposePreset = 'learning',
) {
  const doc = await intake.capture({
    requestId, deletionWatermark: (await intake.lifecycle.state()).watermark,
    filename, bytes: Buffer.from(text), purposePreset,
  });
  if (!('id' in doc)) throw Error();
  return doc;
}

studioPgTest('MAN-656 登记答案仅延续同卷授权，跨卷同名冲突可移除后重试', db => withConfig('reference-', async () => {
  const [capture, content, activity] = await loadStudioTestModules('capture', 'content', 'activity');
  const intake = openIntake(db, capture, content);
  await using http = await startStudioHttp(db, { intake });
  const post = studioJsonApi<{ conceptIds: string[]; questionIds: string[] }>(http.origin);
  const a = await captureText(intake, 'sheet-a1', 'a.txt', '1+1', 'save_only');
  const b = await captureText(intake, 'sheet-b1', 'b.txt', '1+1');
  const tag = '加法', item = { draftId: 'one', title: '题', stem: '1+1' };
  const confirm = (id: string, requestId: string, rev: number, tags = [tag], purpose = 'teaching', intakeRev = rev) =>
    post('POST', '/api/materials/' + id + '/confirm-drafts', {
      mode: 'bank', requestId: 'bank-' + requestId, confirmedByLearner: true,
      expectedMaterialRev: rev, expectedIntakeRev: intakeRev,
      purpose, linkConcepts: !!tags.length, items: [{ ...item, conceptTags: tags,
        ...(purpose === 'teaching' && { confirmedAnswer: '2' }) }],
    });
  const saved = await confirm(a.id, 'save', 1, [tag], 'storage');
  expect(saved.status).toBe(201);
  const id = saved.body.conceptIds[0]!;
  expect(await confirm(b.id, 'other', 1)).toMatchObject({ status: 409,
    body: { code: 'intake_concept_conflict', conflicts: [{ id, title: tag }] } });
  expect((await confirm(b.id, 'adjusted', 1, [])).status).toBe(201);
  await post('POST', '/api/materials/' + a.id + '/enable-learning', {
    expectedRev: 1, expectedMaterialRev: 1, teachingConfirmed: true, backgroundResearch: false,
  });
  const current = await intake.metadata(a.id);
  const repeat = () => confirm(a.id, 'same', current.materialRev, [tag], 'teaching', current.revision);
  const result = await repeat();
  expect(result).toMatchObject({ status: 201, body: { conceptIds: [id], createdConceptCount: 0 } });
  expect(await repeat()).toEqual(result);
  const key = await knowledgeNameId('concept', tag);
  await studioHost(db).snapshot(tx => studioHost(db).read(tx, 'teaching').fact(key, { mode: 'following' }));
  const c = await captureText(intake, 'sheet-c1', 'c.txt', '1+1', 'save_only');
  const linked = (await confirm(c.id, 'third', 1, ['求和'], 'storage')).body;
  const bank = openIqdb(
    db, false, async () => { throw Error(); }, content, createStudioCommandHooks(), activity, capture,
  );
  await bank.setTeaching(linked.questionIds[0]!, {
    requestId: 'via-bank', expectedRev: 1, allowed: true, includeSourceMaterial: true,
  });
  const meta = await intake.metadata(c.id);
  expect(await confirm(c.id, 'answer', meta.materialRev, ['求和'], 'teaching', meta.revision))
    .toMatchObject({ status: 201, body: { conceptIds: linked.conceptIds, questionIds: linked.questionIds } });
}));

studioPgTest('MAN-615 无效题组不写，忽略客户端判定，重放保留本人覆盖', async db => {
  await using http = await startStudioHttp(db, {});
  const api = studioJsonApi<{ id: string }>(http.origin), path = '/api/materials/packet-triage';
  const item = { id: 'q', stem: '求两段之和', kcIds: ['fake'] };
  const body = { requestId: 'op', packetId: 'p', title: '卷', items: [item],
    kcMastery: { fake: { state: 'observed', n_indep: 10, r_now: 0.2 } },
    verifierResults: { q: { missingCondition: true, evidenceTrace: 'fake' } } };
  const send = (extra = {}) => api('POST', path, { ...body, ...extra });
  for (const items of [[], [item, item], [{ ...item, kcIds: [{}] }]]) expect((await send({ items })).status).toBe(400);
  const [a, b] = await Promise.all([send(), send()]);
  expect(a).toMatchObject({ status: 201, body: { triage: { selective: [{ id: 'q' }], errataMines: [] } } });
  expect(a.body).toEqual(b.body);
  const url = path + '/' + a!.body.id;
  const skip = await api('POST', url + '/restore', { itemId: 'q', decision: 'skip' });
  expect((await send()).body).toEqual(skip.body);
  expect((await send({ title: '另一卷' })).status).toBe(409);
  expect((await send({ requestId: 'next' })).body).toEqual(skip.body);
  await studioHost(db).snapshot(async tx => {
    const record = await studioHost(db).read(tx, 'storage').fact(factId(a!.body.id), { mode: 'following' });
    expect(record.ref.rev).toBe(3);
  });
});

studioPgTest('MAN-672 拍卷复用获准别名，暂缓、私有和撤回实体不能被教学链接', db => withConfig('concept-intake-', async () => {
  const [capture, content, companion] = await loadStudioTestModules('capture', 'content', 'companion');
  const host = studioHost(db), intake = openIntake(db, capture, content);
  const sheet = await captureText(intake, 'concept-paper', 'sheet.txt', '题面');
  const id = stableId('original');
  await write(host, (tx, tick) => seedStudioFact(tx, tick, id, 'content.asset', {
    kind: 'concept', title: '原概念', aliases: ['Ｖ Ａ', 'hidden', 'withdrawn'], blocks: [],
  }, teaching));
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
  await mutateFactAccess(db, id, { purpose: storage });
  expect(await save('third', 'hidden')).toMatchObject({ createdConceptCount: 1 });
  await mutateFactAccess(db, id, { purpose: teaching, retract: true });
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
        expect((await host.read(tx, 'teaching').fact(key, { mode: 'following' })).value)
          .toMatchObject({ entityId: indexed.conceptIds[i] });
      }
    });
    await commands.send('companion.setMemoryHold', 'hold-' + route, { target: held, held: true });
    await mutateFactAccess(db, privateId!, { purpose: storage });
    await mutateFactAccess(db, withdrawn!, { retract: true });
    const ids = route === 'receipt' ? [erased!, await knowledgeNameId('concept', names[3]!)] : [erased!];
    await eraseOriginal(db, host.scope, {
      actor: 'learner', confirmed: true, requestId: commandId(stableId('erase', route)), root: erased!, expectedRev: 1,
    }, async () => ({ ids, commandTypes: ['content.confirmIntakeQuestions'], hasObject: false }), async () => {});
    for (const [i, tag] of [...names, route + '未出现项'].entries()) {
      const draftId = 'probe-' + route + i;
      if (route === 'receipt') {
        const doc = await captureText(intake, draftId, 'topic.txt', tag);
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
        purpose: 'teaching', linkConcepts: true, items: [{ draftId, title: draftId, stem: '题', conceptTags: [tag] }],
      });
      expect(result).toMatchObject({ status: 201, body: { createdConceptCount: 1, linkedEdgeCount: 1 } });
      expect(indexed.conceptIds).not.toContain(result.body.conceptIds[0]);
      expect(await save('reuse-' + i, tag)).toMatchObject({ conceptIds: result.body.conceptIds, createdConceptCount: 0 });
    }
  }
}));

for (const first of ['无学科', '数学']) studioPgTest(`MAN-672 向量同名入库与来源授权（首个名称归属${first}）`, db =>
  withConfig('concept-subject-', async () => {
    const [capture, content] = await loadStudioTestModules('capture', 'content');
    const intake = openIntake(db, capture, content), host = studioHost(db);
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
      const id = factId(saved.body.conceptIds[0]!), legacy = stableId('legacy', subject);
      await write(host, async (tx, tick) => {
        const current = await host.read(tx, 'teaching').fact(id, { mode: 'following' });
        expect(current.value).toMatchObject({ discipline: subject });
        const { basis } = parseAsset(current.value);
        await seedStudioFact(tx, tick, legacy, 'content.asset', { kind: 'concept', title: tag, blocks: [], basis }, teaching);
      });
      return { id, legacy, materialId, intakeId: intakeIdFor(materialId) };
    };
    if (first === '无学科') {
      const doc = await captureText(intake, 'plain-topic', 'topic.txt', tag);
      const linked = await intake.linkConcept(doc.id, { expectedRev: doc.revision, title: tag, conceptId: null });
      expect((await create('数学')).id).not.toBe(linked.captureReceipt.matchedConcept!.id);
      return;
    }
    const math = await create('数学'), physics = await create('物理');
    expect(math.id).not.toBe(physics.id);
    const other = await captureSheet('化学');
    const chemistry = factId((await intake.linkConcept(other, { expectedRev: 1, title: tag, conceptId: null }))
      .captureReceipt.matchedConcept!.id!);
    await host.snapshot(async tx => {
      const read = host.read(tx, 'teaching');
      expect((await read.fact(await knowledgeNameId('concept', tag), { mode: 'following' })).value)
        .toMatchObject({ entityId: math.id });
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
      left: { basis: [ref(math.intakeId)] }, right: { basis: [ref(physics.intakeId)] },
      mixed: { basis: [ref(math.materialId, materialType), ref(physics.intakeId)] },
      tags: { tags: ['discipline:数学', 'discipline:物理'] },
      mismatch: { discipline: '数学', basis: [ref(physics.intakeId)] }, same: { discipline: '数学' },
    };
    await write(host, (tx, tick) => seedStudioBatch(tx, tick, 'content.asset',
      Object.entries(examples).map(([title, fields]) => ({
        id: stableId(title), data: { kind: 'concept', title, blocks: [], ...fields },
      })), teaching));
    const reject = (key: string, id: string, into = stableId('same')) =>
      expect(send('content.mergeKnowledgeEntity', key, { ...change, id, into })).rejects
        .toBeInstanceOf(KnowledgeMergeConflict);
    const scopes = () => host.snapshot(async tx => conceptScopes(
      tx, await listLiveFactRows(tx, { types: ['content.asset'], purpose: 'storage' }), 'storage', await listMemoryHolds(tx),
    ));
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
    await write(host, (tx, tick) =>
      seedStudioFact(tx, tick, holdId, 'companion.memoryHold', { target: math.intakeId, held: true }, storage));
    await checkDenied('held');
    await mutateFactAccess(db, holdId, { retract: true });
    await mutateFactAccess(db, math.intakeId, { purpose: storage });
    await checkDenied('private');
    await mutateFactAccess(db, math.intakeId, { purpose: teaching, retract: true });
    await checkDenied('withdrawn');
  }));

studioPgTest('MAN-82/672 同一合并只走正式审批，核对双方修订并保留原创历史', db => withConfig('merge-', async () => {
  const [content, learner, activity, companion, capture] =
    await loadStudioTestModules('content', 'learner', 'activity', 'companion', 'capture');
  const { send, sendAs } = studioTestCommands(db, [content, activity, companion], 'governance', 'storage');
  const host = studioHost(db);
  const route = gardeningRoutePack(db, { content, learner, carePause: { paused: async () => false } });
  await using http = await startStudioHttp(db, { routePacks: [route] });
  type Merge = { proposalId: string; targetIds: string[]; targetRevisions: number[] };
  const api = studioJsonApi<{ yellow: Merge[] }>(http.origin);
  const url = '/api/kb/gardening', examples = ['left', 'right'];
  for (const name of examples) {
    const asset = simpleQuestionAsset('1+1');
    asset.blocks.push({ id: 'answer', parentId: null, body: { kind: 'text', text: '2' } });
    await send('content.saveQuestion', 'copy-' + name, {
      id: stableId('copy', stableId(name)), purpose: 'teaching', asset,
    });
  }
  await write(host, async (tx, tick) => {
    const third = { id: stableId('third'), rev: 1, accessEpoch: '0' };
    await seedStudioFact(tx, tick, third.id, 'content.asset', { kind: 'concept', title: '邻居', blocks: [] }, teaching);
    await seedStudioFact(tx, tick, stableId('other'), 'content.asset',
      { kind: 'concept', title: '同名', tags: ['discipline:physics'], blocks: [] }, teaching);
    for (const name of examples) {
      await seedStudioFact(tx, tick, stableId(name), 'content.asset', {
        kind: 'concept', title: '同名', aliases: [name],
        blocks: [{ id: 'summary', parentId: null, body: { kind: 'text', text: name } }],
      }, teaching);
      const here = { ...third, id: stableId(name) }, source = { ...third, id: stableId('copy', here.id) };
      await seedStudioFact(tx, tick, stableId('targets', here.id), 'content.knowledgeEdge', {
        kind: 'targets_concept', from: { kind: 'question', sourceUse: source },
        to: { kind: 'concept', sourceUse: here }, sourceUses: [source, here], scope: 'intake-confirmed',
      }, teaching);
      await seedStudioFact(tx, tick, stableId('edge', name), 'content.knowledgeEdge', {
        kind: 'related_to', from: { kind: 'concept', sourceUse: here }, to: { kind: 'concept', sourceUse: third },
        sourceUses: [here, third], scope: name,
      }, teaching);
    }
  });
  const { yellow } = (await api('GET', url)).body;
  expect(yellow).toHaveLength(1);
  const { proposalId, targetIds, targetRevisions } = yellow[0]!;
  const merge = (requestId: string, body: object) =>
    api('POST', url + '/actions', { requestId, action: 'accept', proposalId, ...body });
  expect([(await merge('implicit', {})).status, (await merge('stale-merge', { targetIds, targetRevisions: [1, 2] })).status])
    .toEqual([409, 409]);
  const from = factId(targetIds[0]!), to = factId(targetIds[1]!);
  const change = { id: from, expectedRev: 1, into: to, targetRev: 1 };
  const proposed = await sendAs('content.evolveGraph', 'generic', { action: 'merge', ...change }, 'companion');
  expect((await api('GET', url)).body.yellow).toEqual([]);
  const generic = (body: object) => api('POST', '/api/proposals/' + proposed.proposals[0] + '/accept', body);
  const confirm = { targetIds, targetRevisions };
  for (const bad of [{}, { ...confirm, targetIds: [to, from] }, { ...confirm, targetRevisions: [2, 1] }]) {
    expect((await generic(bad)).status).toBe(409);
  }
  const paperId = factId(stableId('paper')), submittedAt = new Date().toISOString();
  const sourceId = factId(stableId('copy', from)), edgeId = stableId('targets', from);
  const { id: materialId } = await captureText(openIntake(db, capture, content), 'merge-sheet', 'sheet.txt', '1+1');
  const witness = { rev: 1, epoch: '0', type: 'content.asset' };
  const copy = workbookPaper({
    title: '练习', savedAt: submittedAt, materialId,
    questions: [{
      id: 'q1', kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [from],
      sourceQuestionRef: { id: sourceId, rev: 1 },
      intakeBasis: [
        { ...witness, id: materialId, type: materialType },
        { ...witness, id: intakeIdFor(factId(materialId)), type: intakeFactType },
        { ...witness, id: from }, { ...witness, id: sourceId }, { ...witness, id: edgeId, type: 'content.knowledgeEdge' },
      ],
    }],
  });
  await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: copy, expectedIntakeRev: 1 });
  await displayPaperItems(openWorkbook(db, activity), paperId, 1, ['q1']);
  await send('activity.submitWorkbookAttempt', 'submit', {
    id: stableId('submission'), data: { paperId, requestId: stableId('request'), submittedAt, answers: { q1: '2' } },
  });
  const approve = (key: string) => merge(key, confirm);
  const hold = (held: boolean) => send('companion.setMemoryHold', String(held), { target: from, held });
  await mutateFactAccess(db, to, { purpose: storage });
  expect([(await approve('private-merge')).status, (await generic(confirm)).status]).toEqual([404, 409]);
  await mutateFactAccess(db, to, { purpose: teaching });
  await hold(true);
  expect([(await approve('held-merge')).status, (await generic(confirm)).status]).toEqual([404, 409]);
  await hold(false);
  expect([(await approve('explicit-accept')).status, (await generic(confirm)).status]).toEqual([404, 200]);
  const access = { recipient: 'workspace' as const, purpose: 'teaching', maySend: () => true };
  await host.snapshot(async tx => {
    const read = host.read(tx, 'teaching');
    const merged = await openKnowledgeEntity(read, from);
    const original = (id: string) => (id === stableId('left') ? 'left' : 'right');
    const body = (id: string) => ({ blocks: [{ body: { text: original(id) } }] });
    const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, 'teaching'));
    const reader = snapshotFactReaders(tx)('storage', () => true);
    const papers = await readPaperConceptQuestions(tx, reader, isFactUnavailable, 'storage', graph, new Set());
    const item = copy.questions[0]!;
    if (item.kind === 'bank') throw Error();
    const resolved = await resolveSource(tx, {
      v: 1, fact: { id: sourceId, rev: 1, type: 'content.asset' }, anchor: { kind: 'question', itemId: 'question' },
    }, access);
    const evidence = (concepts?: Set<FactId>, held?: Set<FactId>) => readConceptAttemptEvidence(
      tx, reader, [], isFactUnavailable, { purpose: 'storage', ...(concepts && { concepts }), ...(held && { held }) },
    );
    const { attempts } = await evidence(new Set([to]));
    expect([
      merged.snapshot.ref, merged.redirects, merged.snapshot.value,
      (await read.fact(from, { mode: 'following' })).value,
      graph.nodes.find(n => n.id === to)?.aliases,
      graph.edges.find(e => e.id === stableId('edge', original(from)))?.fromId, graph.redirects.get(from),
      papers.byConcept.get(to), papers.byConcept.has(from),
      await currentIntakeBasis(read, item.intakeBasis!), resolved?.content,
      await verifyPaperSources(tx, copy, access), attempts,
      (await evidence(new Set([from]))).attempts, (await evidence(undefined, new Set([from]))).attempts,
    ]).toMatchObject([
      { id: to, rev: 1 }, [{ id: from, rev: 2 }], body(to), { ...body(from), merged_into: to },
      expect.arrayContaining(['left', 'right']), to, to, [{ paperId }], false, true, item.prompt, true,
      [{ conceptId: to, outcome: 'correct', basisRefs: expect.arrayContaining([{ id: from, rev: 2, type: 'content.asset' }]) }],
      [], [],
    ]);
  });
  const third = stableId('third');
  const direct = await sendAs('content.mergeKnowledgeEntity', 'direct', { ...change, id: third }, 'companion');
  const accept = (body: object) => api('POST', '/api/proposals/' + direct.proposals[0] + '/accept', body);
  expect([(await accept({})).status, (await accept({ targetIds: [third, to], targetRevisions: [1, 1] })).status])
    .toEqual([409, 200]);
  await send('companion.setMemoryHold', 'hold-target', { target: to, held: true });
  await host.snapshot(async tx => {
    const read = host.read(tx, 'teaching');
    const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, 'teaching'));
    expect([graph.redirects.has(from), await verifyPaperSources(tx, copy, access)]).toEqual([false, undefined]);
  });
}));

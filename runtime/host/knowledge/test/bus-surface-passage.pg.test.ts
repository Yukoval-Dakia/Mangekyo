import pg from 'pg';
import { factId, readCommandsLog, readFactsWithRevs, type Revision } from '@mangekyo/kernel/host-api';
import type { GardeningInboxPlan } from '@mangekyo/module-companion/views/kb-gardening';
import { expect, vi } from 'vitest';
import { openLibrary } from '../../classroom-workbook/library.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { gardeningRoutePack, readGardeningEffects } from '../kb-gardening.ts';
import { encodePassageRef } from '../bus-surface.ts';

studioPgTest('passage routes preserve overlapping offsets, pinned text and purpose boundaries', async db => {
  const [capture, content, plan, learner] = await loadStudioTestModules('capture', 'content', 'plan', 'learner');
  const library = openLibrary(db, capture, content, plan, learner);
  const { send } = studioTestCommands(db, [content], 'man220-passage', 'storage');
  const id = stableId('man220-passage', 'textbook');
  await send('content.createTextbookPage', 'create', {
    id, clientEditSeq: 0, purpose: ['storage', 'teaching'],
    page: { title: '旧版本教材', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: 'ababa!' } }] },
  });
  const saved = await library.capture({ requestId: 'man220-own', title: '仅保存', text: 'ababa!' }, '0');
  const http = await startStudioHttp(db, {}, { library });
  const api = studioJsonApi<{ ref: string }>(http.origin, { strict: true });
  const issue = (input: Record<string, unknown>) => api('POST', '/api/bus/citations/issue', input);
  const own = (input: Record<string, unknown>) => api('POST', '/api/bus/own-anchors', input);
  const resolve = (ref: string, route = 'resolve') => api('GET', `/api/bus/${route}?${new URLSearchParams({ ref })}`);
  const offsets = { start: 2, end: 5, quote: 'aba' };
  const target = { id, rev: 1, blockId: 'b1', ...offsets };
  try {
    expect(await issue({ id, quote: 'aba', occurrenceIndex: 1 })).toMatchObject({ status: 422 });
    expect(await issue({ ...target, blockId: 'missing' })).toMatchObject({ status: 422 });
    const issued = await issue(target);
    expect(issued).toMatchObject({ status: 201, body: { rev: 1, anchor: { blockId: 'b1', start: 2, end: 5, occurrenceIndex: 0 } } });

    await send('content.reviseTextbookPage', 'rewrite', {
      id, expectedRev: 1, clientEditSeq: 1,
      edits: [{ kind: 'rewrite', blockId: 'b1', body: { kind: 'text', text: 'new version' } }],
    });
    const ref = issued.body.ref;
    expect(await issue(target)).toEqual(issued);
    expect(await resolve(ref)).toMatchObject({ status: 200, body: {
      hidden: false, kind: 'textbook', rev: 2, pinnedRev: 1,
      passage: { ref, blockId: 'b1', ...offsets, prefix: 'ab', suffix: '!', staleRevision: true, latestRev: 2 },
    } });
    await send('content.setTextbookTeaching', 'revoke', { id, expectedRev: 2, enabled: false });
    const queries = vi.spyOn(pg.Client.prototype, 'query');
    try {
      const revoked = await resolve(ref);
      expect(revoked.status).toBe(200);
      expect(revoked.body).toEqual({ hidden: true, reason: 'revoked' });
      const revisions = await Promise.all(queries.mock.calls.flatMap(([sql], index) =>
        typeof sql === 'string' && sql.includes('AS revision_purpose') ? [queries.mock.results[index]!.value] : [],
      )) as pg.QueryResult<{ data: unknown }>[];
      expect(revisions.map(result => result.rows.map(row => row.data))).toEqual([[null]]);
    } finally {
      queries.mockRestore();
    }

    expect(await own({ id: saved.id, ...offsets, granularity: 'page', page: 1 })).toMatchObject({ status: 422 });
    const absentPage = 'own:' + encodePassageRef({ v: 1, id: factId(saved.id), rev: 1 as Revision, g: 'page', p: 1 });
    const missingPage = await resolve(absentPage, 'own-anchors');
    expect(missingPage.status).toBe(200);
    expect(missingPage.body).toEqual({ hidden: true, reason: 'not_found' });
    expect(await own({ id: saved.id, start: 2, end: 5 })).toMatchObject({ status: 422 });
    const privateRef = await own({ id: saved.id, ...offsets });
    expect(privateRef.status).toBe(201);
    expect(await resolve(privateRef.body.ref, 'own-anchors')).toMatchObject({ status: 200, body: {
      hidden: false, pinnedRev: 1, passage: { ...offsets, prefix: 'ab', suffix: '!' },
    } });
    expect(await resolve(privateRef.body.ref)).toMatchObject({ status: 200, body: { hidden: true, reason: 'not_found' } });
  } finally {
    await http.close();
  }
});

studioPgTest('MAN-449 园艺按实际引用与授权复核教材依据和知识边', async db => {
  const [content, learner] = await loadStudioTestModules('content', 'learner');
  const route = gardeningRoutePack(db, { content, learner, carePause: { paused: async () => false } });
  const http = await startStudioHttp(db, { routePacks: [route] });
  const api = studioJsonApi<GardeningInboxPlan>(http.origin, { strict: true });
  const path = '/api/kb/gardening';
  const page = stableId('449-page'), asset = stableId('449-discipline'), edge = stableId('449-edge');
  const restored = stableId('449-restored'), missing = stableId('449-missing'), other = stableId('449-other');
  const concept = stableId('449-concept'), question = stableId('449-question');
  const purpose = ['storage', 'teaching'];
  const use = (id: string) => ({ id, rev: 1, accessEpoch: '0' });
  const link = (id: string) => ({
    kind: 'derived_from', scope: 'course', from: { kind: 'chapter', sourceUse: use(page) },
    to: { kind: 'source', sourceUse: use(id) }, sourceUses: [use(page), use(id)],
  });
  const facts = () => db.snapshot({ learner: studioLearner }, tx => readFactsWithRevs(tx, { includeRetracted: true }));
  const scan = async () => (await api('GET', path)).body;
  const accept = (key: string, input: object) => api('POST', path + '/actions', {
    requestId: stableId(key), action: 'accept', ...input,
  });
  try {
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, asset, 'content.asset', { kind: 'discipline', title: '微积分' }, purpose);
      await seedStudioFact(tx, tick, page, 'content.textbookPage', {
        title: '讲义', basis: [{ id: asset, rev: 1, epoch: '0', type: 'content.asset' }],
        blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '正文' } }],
      }, purpose, { author: 'companion' });
      await seedStudioFact(tx, tick, concept, 'content.asset', { kind: 'concept' }, purpose);
      await seedStudioFact(tx, tick, question, 'content.asset', {
        kind: 'question', blocks: [{ body: { allOf: [page] } }],
      }, purpose);
      await seedStudioFact(tx, tick, edge, 'content.knowledgeEdge', link(asset), purpose);
      await seedStudioFact(tx, tick, stableId('449-link'), 'content.knowledgeEdge', link(concept), purpose);
    }));
    const before = await facts();
    expect(await scan()).toMatchObject({ radar: { danglingReferences: [] }, green: [], yellow: [] });
    const legacy = { proposalId: `yellow:dangling:edge:${edge}:toId:${asset}` };
    expect(await accept('old', legacy)).toMatchObject({ status: 409, body: { code: 'proposal_mismatch' } });
    expect(await facts()).toEqual(before);

    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, other, 'content.knowledgeEdge', link(restored), purpose);
      await seedStudioFact(tx, tick, missing, 'content.knowledgeEdge', link(stableId('absent')), purpose);
    }));
    const { yellow } = await scan();
    const changed = yellow.find(p => p.targetIds[0] === other)!;
    const valid = yellow.find(p => p.targetIds[0] === missing)!;
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, restored, 'content.asset', { kind: 'capture', title: '微积分' }, purpose)));
    const snapshot = await facts();
    expect(await accept('restored', changed)).toMatchObject({ status: 409 });
    expect(await accept('batch', { batch: true, proposals: [valid, changed] })).toMatchObject({ status: 409 });
    expect(await facts()).toEqual(snapshot);
    await mutateFactAccess(db, missing, { bumpEpoch: true });
    expect(await accept('epoch', valid)).toMatchObject({ status: 409 });
    await db.snapshot({ learner: studioLearner }, async tx => {
      expect((await readGardeningEffects(tx)).decisions).toEqual([]);
      expect(await readCommandsLog(tx, { types: ['content.withdrawKnowledgeEdge'] })).toEqual([]);
    });
    const plan = await scan();
    expect(plan).toMatchObject({ green: [], yellow: [{ targetIds: [missing, stableId('absent')] }] });
    expect(await accept('confirm', plan.yellow[0]!)).toMatchObject({ status: 200 });
    expect((await facts()).find(row => row.id === missing)).toMatchObject({ currentRev: 2, retractedRev: 2 });

    await mutateFactAccess(db, concept, { retract: true });
    const acceptRevoked = async (holder: string, target: string) => {
      const proposal = (await scan()).yellow.find(p => p.targetIds[0] === holder);
      expect(proposal).toMatchObject({ targetIds: [holder, target], detail: { danglingReason: 'revoked' } });
      expect(await accept(holder, proposal!)).toMatchObject({ status: 200 });
    };
    await acceptRevoked(page, concept);
    const erased = stableId('449-erased'), alias = stableId('449-alias'), claim = stableId('449-claim');
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await tx.insert('tombstones', { learner_id: studioLearner, kind: 'fact', id: erased, generation: tick });
      await seedStudioFact(tx, tick, alias, 'content.asset', { kind: 'concept', merged_into: erased }, purpose);
      await seedStudioFact(tx, tick, claim, 'companion.claim', {}, purpose);
      for (const id of [erased, alias, claim])
        await seedStudioFact(tx, tick, stableId('edge', id), 'content.knowledgeEdge', link(id), purpose);
    }));
    await mutateFactAccess(db, claim, { retract: true });
    const cleanup = (await scan()).yellow.filter(p => p.targetIds[0] === stableId('edge', p.targetIds[1]!));
    expect(cleanup.map(p => p.detail.danglingReason).sort()).toEqual(['missing', 'missing', 'revoked']);
    expect(await accept('cleanup', { batch: true, proposals: cleanup })).toMatchObject({ status: 200 });
    expect((await facts()).filter(r => cleanup.some(p => p.targetIds[0] === r.id) && r.retractedRev === 2)).toHaveLength(3);
    await mutateFactAccess(db, asset, { purpose: ['teaching'], bumpEpoch: true });
    await acceptRevoked(question, page);
  } finally {
    await http.close();
  }
});

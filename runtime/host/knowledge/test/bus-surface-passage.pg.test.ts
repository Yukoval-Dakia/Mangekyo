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
  await using http = await startStudioHttp(db, {}, { library });
  const api = studioJsonApi<{ ref: string }>(http.origin, { strict: true });
  const issue = (input: Record<string, unknown>) => api('POST', '/api/bus/citations/issue', input);
  const own = (input: Record<string, unknown>) => api('POST', '/api/bus/own-anchors', input);
  const resolve = (ref: string, route = 'resolve') => api('GET', `/api/bus/${route}?${new URLSearchParams({ ref })}`);
  const offsets = { start: 2, end: 5, quote: 'aba' }, target = { id, rev: 1, blockId: 'b1', ...offsets };
  const issued = await issue(target), ref = issued.body.ref;
  expect([await issue({ id, quote: 'aba', occurrenceIndex: 1 }), await issue({ ...target, blockId: 'missing' }), issued])
    .toMatchObject([{ status: 422 }, { status: 422 },
      { status: 201, body: { rev: 1, anchor: { blockId: 'b1', start: 2, end: 5, occurrenceIndex: 0 } } }]);

  await send('content.reviseTextbookPage', 'rewrite', {
    id, expectedRev: 1, clientEditSeq: 1,
    edits: [{ kind: 'rewrite', blockId: 'b1', body: { kind: 'text', text: 'new version' } }],
  });
  expect([await issue(target), await resolve(ref)]).toMatchObject([issued, {
    status: 200, body: {
      hidden: false, kind: 'textbook', rev: 2, pinnedRev: 1,
      passage: { ref, blockId: 'b1', ...offsets, prefix: 'ab', suffix: '!', staleRevision: true, latestRev: 2 },
    },
  }]);
  await send('content.setTextbookTeaching', 'revoke', { id, expectedRev: 2, enabled: false });
  const queries = vi.spyOn(pg.Client.prototype, 'query');
  try {
    const revoked = await resolve(ref);
    const revisions = await Promise.all(queries.mock.calls.flatMap(([sql], index) =>
      typeof sql === 'string' && sql.includes('AS revision_purpose') ? [queries.mock.results[index]!.value] : [],
    )) as pg.QueryResult<{ data: unknown }>[];
    expect([revoked.status, revoked.body, revisions.map(result => result.rows.map(row => row.data))])
      .toEqual([200, { hidden: true, reason: 'revoked' }, [[null]]]);
  } finally { queries.mockRestore(); }

  const absentPage = 'own:' + encodePassageRef({ v: 1, id: factId(saved.id), rev: 1 as Revision, g: 'page', p: 1 });
  const privateRef = await own({ id: saved.id, ...offsets });
  expect([
    await own({ id: saved.id, ...offsets, granularity: 'page', page: 1 }), await resolve(absentPage, 'own-anchors'),
    await own({ id: saved.id, start: 2, end: 5 }), privateRef.status,
    await resolve(privateRef.body.ref, 'own-anchors'), await resolve(privateRef.body.ref),
  ]).toMatchObject([
    { status: 422 }, { status: 200, body: { hidden: true, reason: 'not_found' } }, { status: 422 }, 201,
    { status: 200, body: { hidden: false, pinnedRev: 1, passage: { ...offsets, prefix: 'ab', suffix: '!' } } },
    { status: 200, body: { hidden: true, reason: 'not_found' } },
  ]);
});

studioPgTest('MAN-449 园艺按实际引用与授权复核教材依据和知识边', async db => {
  const [content, learner] = await loadStudioTestModules('content', 'learner');
  const route = gardeningRoutePack(db, { content, learner, carePause: { paused: async () => false } });
  await using http = await startStudioHttp(db, { routePacks: [route] });
  const api = studioJsonApi<GardeningInboxPlan>(http.origin, { strict: true }), path = '/api/kb/gardening';
  const [page, asset, edge, restored, missing, other, concept, question] =
    ['page', 'discipline', 'edge', 'restored', 'missing', 'other', 'concept', 'question'].map(k => stableId('449-' + k)) as [
      string, string, string, string, string, string, string, string,
    ];
  const purpose = ['storage', 'teaching'], use = (id: string) => ({ id, rev: 1, accessEpoch: '0' });
  const link = (id: string) => ({
    kind: 'derived_from', scope: 'course', from: { kind: 'chapter', sourceUse: use(page) },
    to: { kind: 'source', sourceUse: use(id) }, sourceUses: [use(page), use(id)],
  });
  const facts = () => db.snapshot({ learner: studioLearner }, tx => readFactsWithRevs(tx, { includeRetracted: true }));
  const scan = async () => (await api('GET', path)).body;
  const accept = (key: string, input: object) =>
    api('POST', path + '/actions', { requestId: stableId(key), action: 'accept', ...input });
  type SeedTx = Parameters<typeof seedStudioFact>[0];
  type SeedTick = Parameters<typeof seedStudioFact>[1];
  const write = (run: (tx: SeedTx, tick: SeedTick) => Promise<void>) =>
    db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => run(tx, tick)));
  await write(async (tx, tick) => {
    for (const [id, type, data, opts] of [
      [asset, 'content.asset', { kind: 'discipline', title: '微积分' }],
      [page, 'content.textbookPage', {
        title: '讲义', basis: [{ id: asset, rev: 1, epoch: '0', type: 'content.asset' }],
        blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '正文' } }],
      }, { author: 'companion' as const }],
      [concept, 'content.asset', { kind: 'concept' }],
      [question, 'content.asset', { kind: 'question', blocks: [{ body: { allOf: [page] } }] }],
      [edge, 'content.knowledgeEdge', link(asset)], [stableId('449-link'), 'content.knowledgeEdge', link(concept)],
    ] as [string, string, unknown, { author?: 'companion' }?][]) await seedStudioFact(tx, tick, id, type, data, purpose, opts);
  });
  const before = await facts(), legacy = { proposalId: `yellow:dangling:edge:${edge}:toId:${asset}` };
  expect([await scan(), await accept('old', legacy), await facts()]).toMatchObject([
    { radar: { danglingReferences: [] }, green: [], yellow: [] },
    { status: 409, body: { code: 'proposal_mismatch' } }, before,
  ]);
  await write(async (tx, tick) => {
    await seedStudioFact(tx, tick, other, 'content.knowledgeEdge', link(restored), purpose);
    await seedStudioFact(tx, tick, missing, 'content.knowledgeEdge', link(stableId('absent')), purpose);
  });
  const { yellow } = await scan();
  const changed = yellow.find(p => p.targetIds[0] === other)!, valid = yellow.find(p => p.targetIds[0] === missing)!;
  await write(async (tx, tick) => {
    await seedStudioFact(tx, tick, restored, 'content.asset', { kind: 'capture', title: '微积分' }, purpose);
  });
  const snapshot = await facts();
  expect([await accept('restored', changed), await accept('batch', { batch: true, proposals: [valid, changed] }), await facts()])
    .toMatchObject([{ status: 409 }, { status: 409 }, snapshot]);
  await mutateFactAccess(db, missing, { bumpEpoch: true });
  expect(await accept('epoch', valid)).toMatchObject({ status: 409 });
  await db.snapshot({ learner: studioLearner }, async tx => {
    expect([(await readGardeningEffects(tx)).decisions, await readCommandsLog(tx, { types: ['content.withdrawKnowledgeEdge'] })])
      .toEqual([[], []]);
  });
  const plan = await scan();
  expect([plan, await accept('confirm', plan.yellow[0]!), (await facts()).find(row => row.id === missing)]).toMatchObject([
    { green: [], yellow: [{ targetIds: [missing, stableId('absent')] }] }, { status: 200 },
    { currentRev: 2, retractedRev: 2 },
  ]);
  await mutateFactAccess(db, concept, { retract: true });
  const acceptRevoked = async (holder: string, target: string) => {
    const proposal = (await scan()).yellow.find(p => p.targetIds[0] === holder);
    expect([proposal, await accept(holder, proposal!)])
      .toMatchObject([{ targetIds: [holder, target], detail: { danglingReason: 'revoked' } }, { status: 200 }]);
  };
  await acceptRevoked(page, concept);
  const erased = stableId('449-erased'), alias = stableId('449-alias'), claim = stableId('449-claim');
  await write(async (tx, tick) => {
    await tx.insert('tombstones', { learner_id: studioLearner, kind: 'fact', id: erased, generation: tick });
    await seedStudioFact(tx, tick, alias, 'content.asset', { kind: 'concept', merged_into: erased }, purpose);
    await seedStudioFact(tx, tick, claim, 'companion.claim', {}, purpose);
    for (const id of [erased, alias, claim])
      await seedStudioFact(tx, tick, stableId('edge', id), 'content.knowledgeEdge', link(id), purpose);
  });
  await mutateFactAccess(db, claim, { retract: true });
  const cleanup = (await scan()).yellow.filter(p => p.targetIds[0] === stableId('edge', p.targetIds[1]!));
  expect([
    cleanup.map(p => p.detail.danglingReason).sort(), await accept('cleanup', { batch: true, proposals: cleanup }),
    (await facts()).filter(r => cleanup.some(p => p.targetIds[0] === r.id) && r.retractedRev === 2).length,
  ]).toMatchObject([['missing', 'missing', 'revoked'], { status: 200 }, 3]);
  await mutateFactAccess(db, asset, { purpose: ['teaching'], bumpEpoch: true });
  await acceptRevoked(question, page);
});

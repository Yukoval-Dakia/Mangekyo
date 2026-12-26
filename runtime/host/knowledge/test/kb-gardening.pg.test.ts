import { expect } from 'vitest';
import { readFactsWithRevs, stableId } from '@mangekyo/kernel/host-api';
import type { GardeningInboxPlan } from '@mangekyo/module-companion/views/kb-gardening';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  conceptAsset, mutateFactAccess, seedStudioFacts, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { studioHost } from '../../core/identity.ts';
import {
  TEACH_GRANT as grant, maintenance, tbPage, withResearchPython,
} from '../../research/test/fixtures/research-pg.ts';
import { a, b, e, key, link, q, question } from './fixtures/kb-gardening.ts';
import { gardeningRoutePack, openSilentGardening, readGardeningEffects } from '../kb-gardening.ts';

studioPgTest('MAN-450/602/604/605 确认缺失依据保留原页，合并后的改指撤回不再重做', async db => {
  const [content, learner, companion] = await loadStudioTestModules('content', 'learner', 'companion');
  const deps = { content, learner, companion, carePause: { paused: async () => false } };
  await using http = await startStudioHttp(db, { routePacks: [gardeningRoutePack(db, deps)] });
  const api = studioJsonApi<GardeningInboxPlan>(http.origin, { strict: true }), path = '/api/kb/gardening';
  const scan = async () => (await api('GET', path)).body;
  const post = (body: object, key: string, route = '/actions') =>
    api('POST', path + route, { requestId: stableId(key), ...body });
  const host = studioHost(db), page = key('page');
  const read = (id: string) => host.snapshot(tx => readFactsWithRevs(tx, { ids: [id] }));
  const source = { id: stableId('absent'), rev: 1, epoch: '0', type: 'content.asset' };
  await seedStudioFacts(db, [
    [a, 'content.asset', conceptAsset('原概念'), grant], [b, 'content.asset', conceptAsset('主概念'), grant],
    [q, 'content.asset', simpleQuestionAsset(question), grant], [e, 'content.knowledgeEdge', link(), grant],
    [page, 'content.textbookPage', tbPage('讲义', '保留', { basis: [source] }), grant, { author: 'companion' }],
  ]);
  const before = await read(page), { proposalId } = (await scan()).yellow[0]!;
  expect((await post({ action: 'accept', proposalId }, 'legacy')).status).toBe(409);
  const keep = () => post({ action: 'dismiss', proposalId }, 'keep');
  const receipt = await keep();
  expect(receipt.body).toMatchObject({ results: [{ proposalId, outcome: 'kept' }] });
  expect([(await keep()).body, await read(page), (await scan()).yellow]).toEqual([receipt.body, before, []]);
  expect((await scan()).radar.danglingReferences).toMatchObject([{ holderId: page, targetId: source.id }]);
  const { send } = studioTestCommands(db, [content], 'garden', 'storage');
  await send('content.evolveGraph', 'merge', { action: 'merge', id: a, into: b, expectedRev: 1, targetRev: 1 });
  const { green } = await scan();
  expect(green).toMatchObject([{ targetId: e, executed: false }]);
  const { actionId } = green[0]!;
  const apply = { actionId, action: 'apply_green' };
  expect((await post(apply, 'apply')).status).toBe(200);
  const { undo_token, title } = (await scan()).green.find(item => item.executed)!;
  expect(title).toContain(question);
  const undo = (key: string) => post({ actionId, undo_token }, key, '/undo');
  const result = await undo('undo');
  expect([result.status, (await undo('undo')).body, (await undo('again')).status]).toEqual([200, result.body, 409]);
  for (let i = 0; i < 3; i++) await withResearchPython(async python => {
    let signals = 0;
    const run = openSilentGardening(db, { ...deps, python, onMasterySignals: async () => { signals++; } });
    if (!i) {
      const id = key('event');
      await seedStudioFacts(db, [[id, 'content.asset', conceptAsset('临时依据'), grant]]);
      const maintain = await maintenance(db, { silentGardening: async (...args) => {
        await mutateFactAccess(db, id, { bumpEpoch: true });
        return run(...args);
      } });
      const output = await maintain.run({ sources: [{ id, rev: 1, epoch: '0' }] });
      expect([output, signals]).toMatchObject([{ ran: false, reason: 'basis_stale' }, 0]);
    }
    if (i === 2) await mutateFactAccess(db, q, { bumpEpoch: true });
    expect(await run()).toMatchObject({ applied: [], skipped: [], scanned: 0 });
    expect(signals).toBe(1);
  });
  const restored = String(Reflect.get(result.body, 'ref'));
  expect(await read(restored)).toMatchObject([{ data: { to: { sourceUse: { id: a } } } }]);
  expect([(await scan()).green, (await post(apply, 'old')).status]).toEqual([[], 409]);
  expect((await host.snapshot(readGardeningEffects)).green).toMatchObject([{ actionId, undone: true }]);
});

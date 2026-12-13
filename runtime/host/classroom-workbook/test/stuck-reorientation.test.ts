import { afterEach, expect, it, vi } from 'vitest';
import { factId, listLiveFactRows } from '@mangekyo/kernel/host-api';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { gardeningRoutePack, openSilentGardening } from '../../knowledge/kb-gardening.ts';
import { openWorkbook } from '../workbook.ts';

afterEach(() => vi.useRealTimers());

it('MAN-165 同题连错才展示，放行跨作答生效，可从记忆撤销且不超单日上限', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T02:00:00Z'));
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const question = { id: factId(stableId('source')), rev: 1 };
    const from = { ...question, accessEpoch: '0' };
    const to = { id: factId(stableId('family')), rev: 1, accessEpoch: '0' };
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      const seed = (id: string, type: string, data: unknown) => seedStudioFact(tx, tick, id, type, data, ['storage', 'teaching']);
      await seed(from.id, workspaceEntryType, {
        kind: 'question', title: '旧题', body: '1 + 1', answer: '2', tags: [], links: [], basis: [],
      });
      await seed(to.id, 'content.asset', { kind: 'archetype', title: '加法', blocks: [], basis: [], aliases: [], merged_into: null });
      await seed(stableId('edge'), knowledgeEdgeType, {
        kind: 'instance_of', from: { kind: 'question', sourceUse: from }, to: { kind: 'archetype', sourceUse: to },
        sourceUses: [from, to], scope: '数学',
      });
      await seed(stableId('arc'), 'plan.campaignArc', { manualOverride: 'integrate' });
      await seed(stableId('triage'), 'plan.triagePolicy', {
        entries: [{ scopeId: to.id, tier: 'focus', updatedAt: new Date().toISOString() }], maxFocusFronts: 3,
      });
    }));
    const workbook = openWorkbook(db, await studioModule('activity'), { onResearchFactsChanged: async () => {} });
    const { id } = await workbook.save({
      requestId: 'stuck-paper', title: '练习',
      questions: [{ id: 'q1', kind: 'exact', prompt: '1 + 1', answers: ['2'], sourceQuestionRef: question }],
    });
    const timeZone = 'Asia/Tokyo';
    async function fail(requestId: string) {
      const [attempt] = (await workbook.submit(id, { requestId: 'stuck-' + requestId, answers: { q1: '3' } })).attempts;
      return { id: attempt!.id, rev: attempt!.rev };
    }
    const display = async (attemptRef: Awaited<ReturnType<typeof fail>>) => {
      const params = { kind: 'question', paper: { id, rev: 1 }, items: ['q1'], attemptRef };
      const permit = await workbook.recordPresentation(id, { ...params, phase: 'permit' });
      const result = await workbook.recordPresentation(id, { ...params, ...permit, phase: 'displayed', timeZone });
      return 'stuckReorientation' in result ? result.stuckReorientation : undefined;
    };
    expect(await display(await fail('first'))).toBeUndefined();
    const attemptRef = await fail('second');
    const companion = await studioModule('companion');
    const carePause = openCarePause(db, companion);
    await carePause.pause('pause-before-offer');
    expect(await display(attemptRef)).toBeUndefined();
    await carePause.resume();
    const offer = await display(attemptRef);
    expect(offer?.line).toContain('加法');
    expect(await display(attemptRef)).toBeUndefined();
    const body = { itemId: 'q1', paperRev: 1, attemptRef, timeZone, token: offer!.token };
    await expect(workbook.bypass(id, { ...body, token: 'fake' })).rejects.toMatchObject({ status: 409 });
    await carePause.pause('pause-after-offer');
    await expect(workbook.bypass(id, body)).rejects.toMatchObject({ status: 409 });
    await carePause.resume();
    const { undo_token } = await workbook.bypass(id, body);
    vi.setSystemTime(new Date('2026-12-11T02:00:00Z'));
    expect(await display(attemptRef)).toBeUndefined();
    vi.setSystemTime(new Date('2026-12-10T02:05:00Z'));
    const deps = {
      companion, carePause, content: await studioModule('content'), learner: await studioModule('learner'),
    };
    const garden = openSilentGardening(db, { ...deps, masterySnapshot: async () => ({ mastery: new Map(), attempts: [] }) });
    const health = await host.snapshot(tx => garden.health(tx, async () => {}));
    expect(health.recent).toMatchObject([{ title: '先绕开，记一笔 · 12-10 11:00', undoToken: undo_token, canUndo: true }]);
    const server = await startStudioHttp(db, { routePacks: [gardeningRoutePack(db, deps)] });
    try {
      const undo = { actionId: health.recent[0]!.actionId, undo_token, requestId: 'undo-bypass' };
      const result = await studioJsonApi(server.origin)('POST', '/api/kb/gardening/undo', undo);
      expect(result.status).toBe(200);
    } finally { await server.close(); }
    const crystals = await host.snapshot(tx => listLiveFactRows(tx, { types: [mistakeCrystalType], purpose: 'storage', order: 'id' }));
    expect(crystals).toMatchObject([{ data: { kind: 'strategic_bypass', questionId: question.id, withdrawn: 'learner' } }]);
    await expect(workbook.bypass(id, body)).rejects.toMatchObject({ status: 409 });
    expect(await display(await fail('third'))).toBeDefined();
    expect(await display(await fail('fourth'))).toBeUndefined();
  }, { postgres: false });
}, 25_000);

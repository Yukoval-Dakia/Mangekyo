import { describe, expect, it } from 'vitest';
import { commandId, factId } from '../../../../kernel/src/host-api.ts';
import { recordCompletedEffect } from '../../../../kernel/src/work/effects.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createHostCoreHttp } from '../../companion/http.ts';
import { closeServer, freePort, jsonBody, listenLoopback } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openTransparency } from '../transparency.ts';
import { createResearchRoutePack, type ResearchRouteDeps } from '../routes.ts';

describe('MAN-112 /api/research/overnight-digest HTTP surface', () => {
  it('serves the quiet digest read and routes undo through the kernel on the same host instance', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const mods = await loadStudioTestModules('activity', 'companion', 'content');
      const { send } = studioTestCommands(db, mods, 'man112-http', 'storage');
      const port = await freePort();
      const transparency = openTransparency(db);
      // 仅覆盖新增的两条路由：其余 research/retention 依赖在本用例中不被调用。
      const pack = createResearchRoutePack({
        db, transparency, includeExamForecast: false,
        research: {} as ResearchRouteDeps['research'], retention: {} as ResearchRouteDeps['retention'],
        retentionComparison: {} as ResearchRouteDeps['retentionComparison'],
      });
      const server = createHostCoreHttp({ port, routePacks: [pack] });
      await listenLoopback(server, port);
      const origin = `http://127.0.0.1:${port}`;
      try {
        const empty = await fetch(`${origin}/api/research/overnight-digest`);
        expect(empty.status).toBe(200);
        expect(await empty.json()).toMatchObject({ outcomes: [], spentUsd: 0, paused: false });

        const id = factId(stableId('man112', 'http-tb'));
        const receipt = await send('content.createTextbookPage', 'http-tb', {
          id, clientEditSeq: 0, purpose: ['storage', 'teaching'],
          page: { title: 'HTTP 讲义', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '正文' } }] },
        }, 'companion');
        expect(receipt.state).toBe('done');
        await db.tx({ learner: studioLearner }, tx =>
          tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
            ownerKind: 'session', ownerId: receipt.commandId, stepKey: 'create', label: 'background-textbook-created-v1',
            input: {}, result: { at: Date.now() - 1_000 },
          })));

        const fresh = await fetch(`${origin}/api/research/overnight-digest`);
        const digest = await fresh.json() as {
          outcomes: { undoToken: string; id: string; href: string; did: string }[]; spentUsd: number; paused: boolean;
        };
        expect(digest.outcomes).toHaveLength(1);
        expect(digest.outcomes[0]).toMatchObject({ did: '备好了一章活教材', href: `/textbooks/page#textbook=${id}` });

        const undo = await fetch(`${origin}/api/research/overnight-digest/undo`, {
          method: 'POST', ...jsonBody({ requestId: 'man112-http-undo', undo_token: digest.outcomes[0]!.undoToken }),
        });
        expect(undo.status).toBe(200);
        expect(await undo.json()).toMatchObject({ status: 'undone', ref: { id, rev: 2 } });
        const state = await db.query<{ state: string }>(
          'SELECT state FROM commands WHERE learner_id=$1 AND id=$2', [studioLearner, receipt.commandId],
        );
        expect(state.rows[0]!.state).toBe('undone');
        const after = await fetch(`${origin}/api/research/overnight-digest`);
        expect(((await after.json()) as { outcomes: unknown[] }).outcomes).toEqual([]);
        const bad = await fetch(`${origin}/api/research/overnight-digest/undo`, {
          method: 'POST', ...jsonBody({ undo_token: commandId(stableId('foreign')) }),
        });
        expect(bad.status).toBe(404);
      } finally { await closeServer(server); }
    }, { postgres: Boolean(testDatabaseUrl) });
  }, 20_000);
});

import { describe, expect, it } from 'vitest';
import { factId, listEffectRows, recordCompletedEffect } from '@mangekyo/kernel/host-api';
import { silentMaintenanceLabel } from '@mangekyo/module-plan/views/silent-action-receipts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createHostCoreHttp } from '../../companion/http.ts';
import { closeServer, freePort, listenLoopback } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { researchSettingsId, stableId, storageRead, studioLearner } from '../../core/identity.ts';
import { recordSilentCompletion, silentFactRef } from '../../core/silent-action-effects.ts';
import { createResearchRoutePack, type ResearchRouteDeps } from '../routes.ts';
import { openTransparency } from '../transparency.ts';

describe('MAN-168 /api/research/silent-receipts', () => {
  it('显示有据回执，在暂停期间拒绝记录新回执，并在撤回教学授权后隐去历史回执', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const mods = await loadStudioTestModules('activity', 'companion', 'content');
      const companion = mods[1]!;
      const { send, sendAs } = studioTestCommands(db, mods, 'man168-http', 'storage');
      const carePause = openCarePause(db, companion);
      const transparency = openTransparency(db, undefined, studioLearner, { carePaused: carePause.paused });
      const pack = createResearchRoutePack({
        db, transparency, includeExamForecast: false,
        research: {} as ResearchRouteDeps['research'], retention: {} as ResearchRouteDeps['retention'],
        retentionComparison: {} as ResearchRouteDeps['retentionComparison'],
      });
      const port = await freePort();
      const server = createHostCoreHttp({ port, routePacks: [pack] });
      await listenLoopback(server, port);
      async function read() {
        const response = await fetch(`http://127.0.0.1:${port}/api/research/silent-receipts`);
        expect(response.status).toBe(200);
        return response.json() as Promise<Awaited<ReturnType<typeof transparency.silentActionReceipts>>>;
      }

      try {
        expect(await read()).toMatchObject({ receipts: [], paused: false, lastSilentDaysAgo: null });
        const id = factId(stableId('man168', 'mistake-note'));
        const created = await sendAs('activity.saveWorkspaceEntry', 'mistake-note', {
          id, purpose: 'teaching', basis: [],
          entry: { kind: 'page', title: '极限错因笔记', body: '先检查单侧极限。', links: [], tags: [] },
        }, 'learner');
        expect(created.state).toBe('done');
        const fact = await db.snapshot({ learner: studioLearner }, tx => storageRead(tx).fact(id, { mode: 'following' }));
        const basis = [{ ...silentFactRef(fact) }];
        const completedAt = Date.now() - 2 * 86_400_000;
        await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
          ownerKind: 'session', ownerId: 'maintenance:man168', stepKey: silentMaintenanceLabel, label: silentMaintenanceLabel,
          input: { force: false, silentCompletedAtMs: completedAt, silentActions: [
            { kind: 'compressedEmergencyCards', key: 'limit-card', basis },
          ] },
          result: { ranAtMs: completedAt, compressedEmergencyCards: 1, authoredQuestions: 0 },
        })));

        const current = await read();
        expect(current).toMatchObject({ paused: false, totalCount: 1, lastSilentDaysAgo: 2 });
        expect(current.receipts).toHaveLength(1);
        expect(current.receipts[0]).toEqual({
          id: expect.any(String), dedupKey: expect.any(String), occurredAt: new Date(completedAt).toISOString(),
          what: '把几条错因笔记合成了一张应急卡。', basis: '依据你保存的「极限错因笔记」。',
          impact: '下次复习时，可以用一张卡回看这些错因。',
        });

        await carePause.pause('pause-for-test');
        await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
          recordSilentCompletion(tx, tick, 'intake', 'completed-during-pause', id, basis, { status: 'ok', characters: 12 })));
        expect(await read()).toMatchObject({ paused: true, carePaused: true, totalCount: 1, lastSilentDaysAgo: 2 });
        await carePause.resume();
        expect(await read()).toMatchObject({ paused: false, totalCount: 1, lastSilentDaysAgo: 2 });

        await send('companion.configureResearch', 'off', { id: researchSettingsId, revision: 0, enabled: false });
        expect(await read()).toMatchObject({ paused: true, researchDisabled: true, totalCount: 1, lastSilentDaysAgo: 2 });
        const revoked = await send('activity.setWorkspaceTeaching', 'revoke', { id, expectedRev: fact.ref.rev, enabled: false });
        expect(revoked.state).toBe('done');
        expect(await read()).toMatchObject({ receipts: [], paused: true, lastSilentDaysAgo: null, totalCount: 0 });
        const rows = await db.snapshot({ learner: studioLearner }, tx => listEffectRows(tx, { ownerId: 'completed-during-pause' }));
        expect(rows).toEqual([]);
      } finally {
        await closeServer(server);
      }
    }, { postgres: Boolean(testDatabaseUrl) });
  }, 20_000);
});

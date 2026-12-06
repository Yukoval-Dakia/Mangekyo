import { expect, it, vi } from 'vitest';
import { factId, readEffectiveDerivation } from '../../../../kernel/src/host-api.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { workbookAttemptType } from '../../../../modules/activity/views/workbook-values.ts';
import { modelCompetitionType } from '../../../../modules/learner/model-competition.ts';
import { seedDerivationSlot, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { createHttpRouteKit, type CompiledHttpRoute } from '../../core/http-kit.ts';
import type { StudioRouteKit } from '../../core/context.ts';
import { studioHost, studioLearner } from '../../core/identity.ts';
import { faultPatternRoutePack } from '../fault-pattern-routes.ts';

const id = (n: number) => factId(String(n).padStart(26, '0'));

it('leaves effective/current untouched when fault-pattern GET sees newer unattributed evidence', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const conceptId = id(1);
    const slot = { slotType: modelCompetitionType, slotKey: conceptId };
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedDerivationSlot(tx, tick, {
      ...slot, id: id(2), value: { state: 'unknown' },
      manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] },
    })));
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id(3), workbookAttemptType, {
      paperId: id(4), feedback: [{ questionId: 'q1', result: 'incorrect', errorStage: 'reading' }],
    }, ['storage', 'teaching'])));
    const routes: CompiledHttpRoute[] = [];
    const kit = createHttpRouteKit(routes, { readJson: async () => ({}), parseWatermark: () => '0' });
    const register = vi.spyOn(kit, 'get');
    const writes = vi.spyOn(db, 'tx');
    faultPatternRoutePack(db)(kit as StudioRouteKit);
    const [path, get] = register.mock.calls[0]!;
    expect(path).toBe('/api/fault-patterns');
    const current = () => host.snapshot(tx => readEffectiveDerivation(tx, { ...slot, requireCurrent: true }));
    const before = await current();
    expect(await get([], new URL(`http://studio/api/fault-patterns?conceptId=${conceptId}`))).toMatchObject({ patterns: [] });
    expect(await get([], new URL('http://studio/api/fault-patterns'))).toMatchObject({ unattributed: [{ attemptId: id(3), itemId: 'q1' }] });
    expect(await current()).toEqual(before);
    expect(writes).not.toHaveBeenCalled();
    expect(before?.id).toBe(id(2));
  }, { postgres: false });
}, 20_000);

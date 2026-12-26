import { expect, it } from 'vitest';
import { FactReadDeniedError } from '../../../../kernel/src/commands/reads.ts';
import { applyFactWrites } from '../../../../kernel/src/commands/writes.ts';
import { commandId, factId, type Revision } from '../../../../kernel/src/declarations/ids.ts';
import type { Json } from '../../../../kernel/src/declarations/types.ts';
import {
  blockWorkForSlot, deleteSessionEffects, ensureSlotStateRow, patchEffectResult, recordCompletedEffect, requestWork,
  upsertCompletedEffect,
} from '../../../../kernel/src/work/index.ts';
import { manageMemoryAssertionCommand, memoryAssertionType } from '../../../../modules/companion/views/memory-assertion.ts';
import { externalSelectionFactId } from '../../../../modules/capture/views/external-selection.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { openStudioExternalSourceHost } from '../external-source-host.ts';
import { researchSettingsId, stableId, studioLearner } from '../identity.ts';
import { seedLegacySelection } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import {
  proposalRejectionHarness, stickyAssertionHarness, suite, withAppendOnlyTriggers, withImmutableFactTypeTrigger,
  withOnboardingRig, withPostgres,
} from './p0-data-integrity-fixture.ts';

type WriteArgs = Parameters<typeof seedLegacySelection>;
const writeLearner = (
  db: Parameters<Parameters<typeof withPostgres>[0]>[0],
  run: (tx: WriteArgs[0], tick: WriteArgs[1]) => Promise<unknown>,
) => db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => run(tx, tick)));

suite('P0 data integrity regressions (PG18)', () => {
  it('toggles facts.sticky on learner toggle-sticky and blocks companion writes on sticky facts', async () => {
    const [companion] = await loadStudioTestModules('companion');
    await withPostgres(async db => {
      const { send } = studioTestCommands(db, [companion], 'p0-sticky', 'teaching', { hooks: createStudioCommandHooks() });
      const { assertionId, assertionData, writeAsCompanion } = stickyAssertionHarness(db, companion);
      await writeAsCompanion({
        kind: 'create', id: assertionId, factType: memoryAssertionType,
        data: assertionData as Json, purpose: ['storage', 'teaching'],
      });
      async function toggle(rev: number, sticky: boolean) {
        await send(manageMemoryAssertionCommand, String(rev), {
          action: 'toggle-sticky', id: assertionId, rev, accessEpoch: '0', sticky,
        });
        const { rows } = await db.query(
          `SELECT f.current_rev, f.sticky, r.sticky AS revision_sticky, r.data
           FROM facts f JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
           WHERE f.learner_id=$1 AND f.id=$2`,
          [studioLearner, assertionId],
        );
        expect(rows).toMatchObject([{ current_rev: rev + 1, sticky, revision_sticky: sticky, data: { sticky } }]);
      }
      await toggle(1, true);
      const target = { id: assertionId, expectedRev: 2 as Revision };
      const data = { ...assertionData, text: '篡改' } as Json;
      for (const [write, pattern] of [
        [{ ...target, kind: 'retract' as const }, /Companion cannot retract sticky fact/],
        [{ ...target, kind: 'set_purpose' as const, purpose: ['storage'] }, /Companion cannot change purpose of sticky fact/],
        [{ ...target, kind: 'revise' as const, data }, /unedited companion draft/],
        [{ ...target, kind: 'correct' as const, data }, /learner-only/],
      ] as const) await expect(writeAsCompanion(write)).rejects.toThrow(pattern);
      await toggle(2, false);
      await toggle(3, true);
    });
  });

  it('rejects proposals with stale accessEpoch, revoked purpose, or retracted basis in saveProposal', async () => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    await withPostgres(async db => {
      const { send, sendAs } = studioTestCommands(db, [activity, content], 'p0-prop', 'teaching', {
        hooks: createStudioCommandHooks(),
      });
      const { c1, c2, c2Use, proposeEdge, revise } = await proposalRejectionHarness(db, { send, sendAs });
      expect((await proposeEdge('edge-ok', 'edge-ok-fact', 'prereq_of', c2Use)).state).toBe('proposed');
      // Learner revokes teaching purpose from c2 -> access_epoch bumps from 0 to 1
      await send('activity.setWorkspaceTeaching', 'revoke-c2', { id: c2, expectedRev: 1, enabled: false }, 'storage');
      await expect(proposeEdge('edge-stale-epoch', 'edge-stale-fact', 'related_to', c2Use))
        .rejects.toBeInstanceOf(FactReadDeniedError);
      const c2Epoch1 = { id: c2, rev: 2, accessEpoch: '1' };
      await expect(proposeEdge('edge-denied-purpose', 'edge-denied-fact', 'related_to', c2Epoch1))
        .rejects.toMatchObject({ reason: 'purpose' });
      await expect(revise('tb-stale-basis', c2, 1, '改写')).rejects.toMatchObject({ reason: 'changed' });
      await writeLearner(db, (tx, tick) => applyFactWrites(
        tx, tick, [{ kind: 'retract', id: c1, expectedRev: 1 as Revision }],
        { actor: 'learner', purpose: 'storage', commandId: commandId(stableId('p0-prop', 'retract-c1')) },
        type => activity.facts.get(type),
      ));
      await expect(revise('tb-retracted-basis', c1, 2, '改写2')).rejects.toMatchObject({ reason: 'retracted' });
      const { rows } = await db.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM proposals WHERE learner_id=$1', [studioLearner],
      );
      expect(rows[0]?.count).toBe('1');
    });
  });

  it('keeps onboarding undo and rerun strictly append-only with zero DELETE and monotonic fact_revs', async () => {
    const [plan, content, companion, learner, activity] = await loadStudioTestModules(
      'plan', 'content', 'companion', 'learner', 'activity',
    );
    await withPostgres(async db => {
      await withAppendOnlyTriggers(db, () => withOnboardingRig(
        db, { plan, content, companion, learner, activity }, async ({ onboarding, jobs, today, nowMs, setClock }) => {
      const runSetup = async (requestId: string, quickPrefs: Json, mode = 'llm') => {
        const job = await jobs.start('onboarding', {
          requestId, quickPrefs, mode, profileText: '高二物理冲刺', timeZone: 'Asia/Shanghai',
        });
        const finished = await jobs.get(job.id);
        expect(finished?.status).toBe('done');
        return finished!.result as { undoToken: string };
      };
      const exams = [{ date: '2026-12-15', title: '期末' }];
      const first = await runSetup('p0-onboard-1', { exams });
      const automatic = await today();
      for (const [date, count] of [[15, 1], [16, 0]] as const) {
        setClock(new Date(2026, 11, date).getTime());
        expect(await onboarding.status()).toMatchObject({
          currentDate: `2026-12-${date}`, upcomingExamCount: count, counts: { upcomingExamCount: count },
        });
      }
      setClock(nowMs);
      expect([
        automatic.rules.some(r => r.data.kind === 'campaign'), automatic.campaignState,
        automatic.campaignState.description.includes('距考 4–14 天'), (await onboarding.status()).completed,
      ]).toMatchObject([false, { daysToExam: 20, phase: 'steady', source: 'default' }, false, true]);
      await onboarding.undo({ undoToken: first.undoToken });
      const afterUndo1 = (await db.query<{ fact_id: string; revs: number[]; kinds: string[] }>(
        `SELECT fact_id, array_agg(rev ORDER BY rev) AS revs, array_agg(kind ORDER BY rev) AS kinds
         FROM fact_revs WHERE learner_id=$1 GROUP BY fact_id`, [studioLearner],
      )).rows;
      expect([(await onboarding.status()).completed, afterUndo1.length > 0]).toEqual([false, true]);
      for (const row of afterUndo1) expect([row.revs, row.kinds]).toEqual([[1, 2], ['value', 'retraction']]);
      const second = await runSetup('p0-onboard-2', { exams, campaign: 'sprint' }, 'offline_manual');
      const settingsAfterRerun = (await db.query(
        'SELECT current_rev, retracted_rev, access_epoch::text FROM facts WHERE learner_id=$1 AND id=$2',
        [studioLearner, researchSettingsId],
      )).rows[0];
      expect([(await today()).campaignState, (await onboarding.status()).completed, settingsAfterRerun]).toMatchObject([
        { source: 'rule', phase: 'sprint', daysToExam: 20 }, true,
        { current_rev: 3, retracted_rev: null, access_epoch: '2' },
      ]);
      await onboarding.undo({ undoToken: second.undoToken });
      const settingsRevs = (await db.query<{ rev: number; kind: string; corrects_rev: number | null }>(
        'SELECT rev, kind, corrects_rev FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev',
        [studioLearner, researchSettingsId],
      )).rows;
      expect([(await onboarding.status()).completed, settingsRevs]).toEqual([false, [
        { rev: 1, kind: 'value', corrects_rev: null }, { rev: 2, kind: 'retraction', corrects_rev: 1 },
        { rev: 3, kind: 'value', corrects_rev: 2 }, { rev: 4, kind: 'retraction', corrects_rev: 3 },
      ]]);
      const third = await runSetup('p0-onboard-3', {});
      expect((await today()).campaignState).toMatchObject({ source: 'rule', phase: 'sprint', daysToExam: null });
      await onboarding.undo({ undoToken: third.undoToken });
      const prefId = factId(stableId('p0-ob', 'prior-pref'));
      const { send } = studioTestCommands(db, [learner], 'p0-ob', 'storage', { hooks: createStudioCommandHooks() });
      await send('learner.declarePreference', 'pref-v1', { id: prefId, data: { text: '旧偏好', tags: ['v1'], scope: {} } });
      await send('learner.revisePreference', 'pref-v2',
        { id: prefId, expectedRev: 1 as Revision, data: { text: '覆盖偏好', tags: ['v2'], scope: {} } });
      const restoreToken = 'undo-ob-p0-prior-restore';
      await writeLearner(db, (tx, tick) => recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: `onboarding:${restoreToken}`, stepKey: 'onboarding-undo', label: 'onboarding-undo',
        input: { requestId: 'p0-prior', undoToken: restoreToken, expiresAtMs: nowMs + 10_000 },
        result: { manifest: [{ factId: prefId, type: 'learner.preference', priorRev: 1 }], undoneAtMs: null },
      }));
      await onboarding.undo({ undoToken: restoreToken });
      const prefRevs = (await db.query<{ rev: number; kind: string; corrects_rev: number | null; text: string }>(
        `SELECT rev, kind, corrects_rev, data->>'text' AS text
         FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev`, [studioLearner, prefId],
      )).rows;
      expect(prefRevs).toEqual([
        { rev: 1, kind: 'value', corrects_rev: null, text: '旧偏好' },
        { rev: 2, kind: 'value', corrects_rev: 1, text: '覆盖偏好' },
        { rev: 3, kind: 'value', corrects_rev: 2, text: '旧偏好' },
      ]);
        },
      ));
    });
  });

  it('revokes legacy capture.<connectorId>Selection without mutating immutable facts.type', async () => {
    const [capture] = await loadStudioTestModules('capture');
    await withPostgres(async db => {
      await withImmutableFactTypeTrigger(db, async () => {
        const externalHost = openStudioExternalSourceHost(db, capture);
        const connectorId = externalHost.registry.list().find(c => c.descriptor.kind === 'source')!.descriptor.id;
        const legacySelType = `capture.${connectorId}Selection`;
        const legacySelFactId = await externalSelectionFactId(studioLearner, 'p0-ext-legacy', legacySelType);
        await writeLearner(db, (tx, tick) =>
          seedLegacySelection(tx, tick, legacySelFactId, legacySelType, 'p0-ext-legacy', stableId('p0-legacy-sel-seed')));
        await expect(externalHost.clearConnectorLocal!(connectorId, 'rest')).resolves.toBeUndefined();
        const row = (await db.query<{ type: string; current_rev: number; active: boolean }>(
          `SELECT f.type, f.current_rev, (r.data->>'active')::boolean AS active
           FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
           WHERE f.learner_id=$1 AND f.id=$2`, [studioLearner, legacySelFactId],
        )).rows[0];
        expect(row).toEqual({ type: legacySelType, current_rev: 2, active: false });
        const signals = await db.query(
          `SELECT c.change_kind,c.tick<=l.auth_changed_tick AS fenced FROM change_set c
           JOIN learners l ON l.id=c.learner_id AND l.shadow_build=c.build_id
           WHERE l.id=$1 AND source_kind='selection' AND source_key=$2 ORDER BY tick,ordinal`,
          [studioLearner, legacySelFactId],
        );
        expect(signals.rows).toEqual([{ change_kind: 'grant', fenced: true }, { change_kind: 'revoke', fenced: true }]);
      });
    });
  });

  it('exercises host write primitives (effects, slot_state/work, restore write) safely on PG18', async () => {
    const [learner] = await loadStudioTestModules('learner');
    await withPostgres(async db => {
      const targetId = factId(stableId('host-prim', 'pref'));
      const { send } = studioTestCommands(db, [learner], 'host-prim', 'storage', { hooks: createStudioCommandHooks() });
      await send('learner.declarePreference', 'cmd-1', { id: targetId, data: { text: 'v1', tags: [], scope: {} } });
      await writeLearner(db, async (tx, tick) => {
        const titleEffect = {
          ownerKind: 'session', ownerId: 'sess-1', stepKey: 'title', label: 'session-title', input: targetId,
        } as const;
        await upsertCompletedEffect(tx, tick, { ...titleEffect, result: { title: 'A', sourceId: targetId } });
        await upsertCompletedEffect(tx, tick, { ...titleEffect, result: { title: 'B', sourceId: targetId } });
        const patched = await patchEffectResult(
          tx, { ownerId: 'sess-1', stepKey: 'title', label: 'session-title' }, { pinned: true },
        );
        const eff = (await tx.query<{ result: Record<string, unknown> }>(
          "SELECT result FROM effects WHERE learner_id=$1 AND owner_id='sess-1' AND step_key='title'", [studioLearner],
        )).rows[0];
        const deleted = await deleteSessionEffects(tx, { label: 'session-title', sourceIds: [targetId] });
        const firstSlot = await ensureSlotStateRow(tx, tick, 'test.slot', 'k1', { scope: 's1' });
        const secondSlot = await ensureSlotStateRow(tx, tick, 'test.slot', 'k1', { scope: 's2' });
        await requestWork(tx, tick, { slotType: 'test.slot', slotKey: 'k1', deriver: 'test.deriver' });
        const blocked = await blockWorkForSlot(tx, tick, 'test.slot', ['k1'], { status: 'failed', message: 'blocked' });
        const work = (await tx.query<{ state: string }>(
          "SELECT state FROM work WHERE learner_id=$1 AND slot_type='test.slot' AND slot_key='k1'", [studioLearner],
        )).rows[0];
        expect([patched, eff?.result, deleted, firstSlot, secondSlot, blocked, work?.state])
          .toEqual([1, { title: 'B', sourceId: targetId, pinned: true }, 1, true, false, 1, 'blocked']);
        const restore = (key: string, expectedRev: number, text: string) => applyFactWrites(
          tx, tick, [{
            kind: 'restore', id: targetId, expectedRev: expectedRev as Revision,
            data: { text, tags: [], scope: {} }, purpose: ['storage'], sticky: true,
          }],
          { actor: 'learner', purpose: 'storage', commandId: commandId(stableId('host-prim', key)) },
          type => learner.facts.get(type),
        );
        await expect(restore('cmd-stale', 99, 'stale')).rejects.toThrow('Fact revision conflict');
        expect(await restore('cmd-2', 1, 'restored')).toEqual([{
          ref: { learner: studioLearner, id: targetId, rev: 2 }, factType: 'learner.preference', kind: 'restore',
        }]);
      });
    });
  });
});

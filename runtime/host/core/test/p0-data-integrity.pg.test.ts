import { describe, expect, it, vi } from 'vitest';
import * as onboardingSkill from '@mangekyo/teaching/skills/onboarding-skill';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createCommandHandler } from '../../../../kernel/src/commands/handle.ts';
import { FactReadDeniedError } from '../../../../kernel/src/commands/reads.ts';
import { applyFactWrites } from '../../../../kernel/src/commands/writes.ts';
import { commandId, factId, type Revision, type Tick } from '../../../../kernel/src/declarations/ids.ts';
import type { Json } from '../../../../kernel/src/declarations/types.ts';
import { openDurableJobs } from '@mangekyo/kernel/host-api';
import {
  blockWorkForSlot,
  deleteSessionEffects,
  ensureSlotStateRow,
  patchEffectResult,
  recordCompletedEffect,
  requestWork,
  upsertCompletedEffect,
} from '../../../../kernel/src/work/index.ts';
import { manageMemoryAssertionCommand, memoryAssertionType } from '../../../../modules/companion/views/memory-assertion.ts';
import { externalSelectionFactId } from '../../../../modules/capture/views/external-selection.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { openStudioExternalSourceHost } from '../external-source-host.ts';
import { researchSettingsId, stableId, studioLearner } from '../identity.ts';
import { openOnboarding } from '../onboarding.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';

const suite = testDatabaseUrl ? describe : describe.skip;

suite('P0 data integrity regressions (PG18)', () => {
  it('toggles facts.sticky on learner toggle-sticky and blocks companion writes on sticky facts', async () => {
    const [companion] = await loadStudioTestModules('companion');
    await withLearnerDatabase(
      studioLearner,
      async db => {
        const hooks = createStudioCommandHooks();
        const handle = createCommandHandler(db, { modules: [companion], hooks });
        const assertionId = factId(stableId('p0-sticky', 'assertion'));
        const assertionData = {
          version: 2,
          kind: 'observation',
          text: '学习者习惯先画图再列式',
          scope: { kind: 'general' },
          ttl: null,
          sticky: false,
          undo_token: factId(stableId('p0-sticky', 'undo')),
          evidence_refs: [
            {
              id: factId(stableId('p0-sticky', 'attempt')),
              rev: 1,
              accessEpoch: '0',
              anchor: 'item1',
              direction: 'support',
              excerpt: '先画受力图再列式',
            },
          ],
          belief: {
            turn: factId(stableId('p0-sticky', 'turn')),
            supersedes: null,
            forgotten: false,
          },
        };

        const writeAsCompanion = (write: Parameters<typeof applyFactWrites>[2][number]) =>
          db.tx({ learner: studioLearner }, tx =>
            tx.withLearnerWrite(tick =>
              applyFactWrites(
                tx,
                tick,
                [write],
                { actor: 'companion', purpose: 'teaching', commandId: commandId(stableId('p0-sticky', write.kind)) },
                type => companion.facts.get(type),
              ),
            ),
          );
        await writeAsCompanion({
          kind: 'create',
          id: assertionId,
          factType: memoryAssertionType,
          data: assertionData as Json,
          purpose: ['storage', 'teaching'],
        });

        async function toggle(rev: number, sticky: boolean) {
          await handle({
            learner: studioLearner,
            actor: 'learner',
            purpose: 'teaching',
            type: manageMemoryAssertionCommand,
            id: commandId(stableId('p0-sticky', String(rev))),
            input: { action: 'toggle-sticky', id: assertionId, rev, accessEpoch: '0', sticky },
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
        await expect(writeAsCompanion({ ...target, kind: 'retract' })).rejects.toThrow(/Companion cannot retract sticky fact/);
        await expect(writeAsCompanion({ ...target, kind: 'set_purpose', purpose: ['storage'] })).rejects.toThrow(
          /Companion cannot change purpose of sticky fact/,
        );
        await expect(writeAsCompanion({ ...target, kind: 'revise', data })).rejects.toThrow(/unedited companion draft/);
        await expect(writeAsCompanion({ ...target, kind: 'correct', data })).rejects.toThrow(/learner-only/);
        await toggle(2, false);
        await toggle(3, true);
      },
      { postgres: true },
    );
  });

  it('rejects proposals with stale accessEpoch, revoked purpose, or retracted basis in saveProposal', async () => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    await withLearnerDatabase(
      studioLearner,
      async db => {
        const hooks = createStudioCommandHooks();
        const handle = createCommandHandler(db, { modules: [activity, content], hooks });
        const c1 = factId(stableId('p0-prop', 'c1'));
        const c2 = factId(stableId('p0-prop', 'c2'));
        const tb1 = factId(stableId('p0-prop', 'tb1'));

        await handle({
          learner: studioLearner,
          actor: 'learner',
          purpose: 'teaching',
          type: 'activity.saveWorkspaceEntry',
          id: commandId(stableId('p0-prop', 'cmd-c1')),
          input: { id: c1, entry: { kind: 'concept', title: '极限', body: '定义', tags: [], links: [] }, basis: [] },
        });
        await handle({
          learner: studioLearner,
          actor: 'learner',
          purpose: 'teaching',
          type: 'activity.saveWorkspaceEntry',
          id: commandId(stableId('p0-prop', 'cmd-c2')),
          input: { id: c2, entry: { kind: 'concept', title: '导数', body: '定义', tags: [], links: [] }, basis: [] },
        });
        await handle({
          learner: studioLearner,
          actor: 'learner',
          purpose: 'teaching',
          type: 'content.createTextbookPage',
          id: commandId(stableId('p0-prop', 'cmd-tb1')),
          input: {
            id: tb1,
            clientEditSeq: 0,
            purpose: ['storage', 'teaching'],
            page: {
              title: '微积分讲义',
              blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '正文' } }],
              basis: [{ id: c1, rev: 1, epoch: '0', type: 'activity.workspaceEntry' }],
            },
          },
        });

        const c1Use = { id: c1, rev: 1, accessEpoch: '0' };
        const c2Use = { id: c2, rev: 1, accessEpoch: '0' };
        // Valid proposal succeeds before revocation
        const okEdge = await handle({
          learner: studioLearner,
          actor: 'companion',
          purpose: 'teaching',
          type: 'content.createKnowledgeEdge',
          id: commandId(stableId('p0-prop', 'edge-ok')),
          input: {
            id: factId(stableId('p0-prop', 'edge-ok-fact')),
            purpose: 'teaching',
            edge: {
              kind: 'prereq_of',
              scope: 'calculus',
              from: { kind: 'concept', sourceUse: c1Use },
              to: { kind: 'concept', sourceUse: c2Use },
              sourceUses: [c1Use, c2Use],
            },
          },
        });
        expect(okEdge.state).toBe('proposed');

        // Learner revokes teaching purpose from c2 -> access_epoch bumps from 0 to 1
        await handle({
          learner: studioLearner,
          actor: 'learner',
          purpose: 'storage',
          type: 'activity.setWorkspaceTeaching',
          id: commandId(stableId('p0-prop', 'revoke-c2')),
          input: { id: c2, expectedRev: 1, enabled: false },
        });

        // Stale accessEpoch ('0') on edge.sourceUses is rejected
        await expect(
          handle({
            learner: studioLearner,
            actor: 'companion',
            purpose: 'teaching',
            type: 'content.createKnowledgeEdge',
            id: commandId(stableId('p0-prop', 'edge-stale-epoch')),
            input: {
              id: factId(stableId('p0-prop', 'edge-stale-fact')),
              purpose: 'teaching',
              edge: {
                kind: 'related_to',
                scope: 'calculus',
                from: { kind: 'concept', sourceUse: c1Use },
                to: { kind: 'concept', sourceUse: c2Use },
                sourceUses: [c1Use, c2Use],
              },
            },
          }),
        ).rejects.toBeInstanceOf(FactReadDeniedError);

        // Fresh accessEpoch ('1') on revoked teaching purpose is also rejected when request.purpose='teaching'
        const c2Epoch1 = { id: c2, rev: 2, accessEpoch: '1' };
        await expect(
          handle({
            learner: studioLearner,
            actor: 'companion',
            purpose: 'teaching',
            type: 'content.createKnowledgeEdge',
            id: commandId(stableId('p0-prop', 'edge-denied-purpose')),
            input: {
              id: factId(stableId('p0-prop', 'edge-denied-fact')),
              purpose: 'teaching',
              edge: {
                kind: 'related_to',
                scope: 'calculus',
                from: { kind: 'concept', sourceUse: c1Use },
                to: { kind: 'concept', sourceUse: c2Epoch1 },
                sourceUses: [c1Use, c2Epoch1],
              },
            },
          }),
        ).rejects.toMatchObject({ reason: 'purpose' });

        // Stale basis epoch on content.reviseTextbookPage is rejected even under storage purpose
        await expect(
          handle({
            learner: studioLearner,
            actor: 'companion',
            purpose: 'storage',
            type: 'content.reviseTextbookPage',
            id: commandId(stableId('p0-prop', 'tb-stale-basis')),
            input: {
              id: tb1,
              expectedRev: 1,
              clientEditSeq: 1,
              edits: [{ kind: 'rewrite', blockId: 'b1', body: { kind: 'text', text: '改写' } }],
              basis: [{ id: c2, rev: 1, epoch: '0', type: 'activity.workspaceEntry' }],
            },
          }),
        ).rejects.toMatchObject({ reason: 'changed' });

        // Retract c1 and verify storage proposal referencing retracted c1 is rejected
        await db.tx({ learner: studioLearner }, tx =>
          tx.withLearnerWrite(tick =>
            applyFactWrites(
              tx,
              tick,
              [{ kind: 'retract', id: c1, expectedRev: 1 as Revision }],
              { actor: 'learner', purpose: 'storage', commandId: commandId(stableId('p0-prop', 'retract-c1')) },
              type => activity.facts.get(type),
            ),
          ),
        );
        await expect(
          handle({
            learner: studioLearner,
            actor: 'companion',
            purpose: 'storage',
            type: 'content.reviseTextbookPage',
            id: commandId(stableId('p0-prop', 'tb-retracted-basis')),
            input: {
              id: tb1,
              expectedRev: 1,
              clientEditSeq: 2,
              edits: [{ kind: 'rewrite', blockId: 'b1', body: { kind: 'text', text: '改写2' } }],
              basis: [{ id: c1, rev: 1, epoch: '0', type: 'activity.workspaceEntry' }],
            },
          }),
        ).rejects.toMatchObject({ reason: 'retracted' });

        const proposalCount = (
          await db.query<{ count: string }>('SELECT count(*)::text AS count FROM proposals WHERE learner_id=$1', [studioLearner])
        ).rows[0]?.count;
        expect(proposalCount).toBe('1');
      },
      { postgres: true },
    );
  });

  it('keeps onboarding undo and rerun strictly append-only with zero DELETE and monotonic fact_revs', async () => {
    const [plan, content, companion, learner, activity] = await loadStudioTestModules(
      'plan', 'content', 'companion', 'learner', 'activity',
    );
    await withLearnerDatabase(
      studioLearner,
      async db => {
        // Enforce append-only invariants directly inside PG18 via triggers!
        await db.query(`
        CREATE OR REPLACE FUNCTION forbid_append_only_violation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF TG_OP = 'DELETE' THEN
            RAISE EXCEPTION 'append-only violation: DELETE forbidden on %', TG_TABLE_NAME;
          END IF;
          IF TG_TABLE_NAME = 'facts' AND TG_OP = 'UPDATE' THEN
            IF NEW.type IS DISTINCT FROM OLD.type THEN
              RAISE EXCEPTION 'immutability violation: facts.type mutated';
            END IF;
            IF NEW.current_rev < OLD.current_rev THEN
              RAISE EXCEPTION 'append-only violation: facts.current_rev decreased';
            END IF;
            IF OLD.retracted_rev IS NOT NULL AND NEW.retracted_rev IS NULL AND NEW.current_rev <= OLD.current_rev THEN
              RAISE EXCEPTION 'append-only violation: retracted_rev cleared without new revision';
            END IF;
          END IF;
          RETURN NEW;
        END $$
      `);
        await db.query(`CREATE TRIGGER p0_no_delete_fact_revs BEFORE DELETE ON fact_revs
        FOR EACH ROW EXECUTE FUNCTION forbid_append_only_violation()`);
        await db.query(`CREATE TRIGGER p0_no_delete_facts BEFORE DELETE ON facts
        FOR EACH ROW EXECUTE FUNCTION forbid_append_only_violation()`);
        await db.query(`CREATE TRIGGER p0_strict_facts_update BEFORE UPDATE ON facts
        FOR EACH ROW EXECUTE FUNCTION forbid_append_only_violation()`);
        const skill = vi.spyOn(onboardingSkill, 'runOnboardingSkill').mockImplementation(async input => ({
          plan: { ...onboardingSkill.buildManualOnboardingPlan(input), source: 'llm', campaign: 'sprint' },
        }));
        try {
          const nowMs = Date.parse('2026-11-24T08:00:00+08:00');
          const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => '2026-11-25T08:00:00Z');
          const today = () => organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
          const onboarding = openOnboarding(
            db,
            { plan, content, companion, learner },
            {
              now: () => new Date(nowMs),
              loadProvider: async () => mockProviderSettings(),
              authorizeModel: async () => {},
            },
          );
          const handler = onboarding.durableHandler();
          const jobs = openDurableJobs(db, {
            learner: studioLearner,
            handlers: { onboarding: handler },
            dispatcher: {
              dispatch: async job => {
                await jobs.executeJob(job.id);
              },
            },
          });

          const runSetup = async (requestId: string, quickPrefs: Json, mode = 'llm') => {
            const job = await jobs.start('onboarding', {
              requestId, quickPrefs, mode,
              profileText: '高二物理冲刺',
              timeZone: 'Asia/Shanghai',
            });
            const finished = await jobs.get(job.id);
            expect(finished?.status).toBe('done');
            return finished!.result as { undoToken: string };
          };

          const exams = [{ date: '2026-12-15', title: '期末' }];
          const first = await runSetup('p0-onboard-1', { exams });
          const automatic = await today();
          expect(automatic.rules.some(r => r.data.kind === 'campaign')).toBe(false);
          expect(automatic.campaignState).toMatchObject({ daysToExam: 20, phase: 'steady', source: 'default' });
          expect(automatic.campaignState.description).not.toContain('距考 4–14 天');
          expect((await onboarding.status()).completed).toBe(true);
          await onboarding.undo({ undoToken: first.undoToken });
          expect((await onboarding.status()).completed).toBe(false);

          // Every fact touched by onboarding #1 must have rev 1 (value) and rev 2 (retraction)
          const afterUndo1 = (
            await db.query<{ fact_id: string; revs: number[]; kinds: string[] }>(
              `SELECT fact_id, array_agg(rev ORDER BY rev) AS revs, array_agg(kind ORDER BY rev) AS kinds
         FROM fact_revs WHERE learner_id=$1 GROUP BY fact_id`,
              [studioLearner],
            )
          ).rows;
          expect(afterUndo1.length).toBeGreaterThan(0);
          for (const row of afterUndo1) {
            expect(row.revs).toEqual([1, 2]);
            expect(row.kinds).toEqual(['value', 'retraction']);
          }

          // Second onboarding revives retracted deterministic facts via append-only rev 3
          const second = await runSetup('p0-onboard-2', { exams, campaign: 'sprint' }, 'offline_manual');
          expect((await today()).campaignState).toMatchObject({ source: 'rule', phase: 'sprint', daysToExam: 20 });
          expect((await onboarding.status()).completed).toBe(true);
          const settingsAfterRerun = (
            await db.query<{ current_rev: number; retracted_rev: number | null; access_epoch: string }>(
              'SELECT current_rev, retracted_rev, access_epoch::text FROM facts WHERE learner_id=$1 AND id=$2',
              [studioLearner, researchSettingsId],
            )
          ).rows[0];
          expect(settingsAfterRerun).toEqual({ current_rev: 3, retracted_rev: null, access_epoch: '2' });

          // Second undo retracts via append-only rev 4
          await onboarding.undo({ undoToken: second.undoToken });
          expect((await onboarding.status()).completed).toBe(false);
          const settingsRevs = (
            await db.query<{ rev: number; kind: string; corrects_rev: number | null }>(
              'SELECT rev, kind, corrects_rev FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev',
              [studioLearner, researchSettingsId],
            )
          ).rows;
          expect(settingsRevs).toEqual([
            { rev: 1, kind: 'value', corrects_rev: null },
            { rev: 2, kind: 'retraction', corrects_rev: 1 },
            { rev: 3, kind: 'value', corrects_rev: 2 },
            { rev: 4, kind: 'retraction', corrects_rev: 3 },
          ]);

          const third = await runSetup('p0-onboard-3', {});
          expect((await today()).campaignState).toMatchObject({ source: 'rule', phase: 'sprint', daysToExam: null });
          await onboarding.undo({ undoToken: third.undoToken });

          // Verify priorRev > 0 undo path appends rev 3 restoring rev 1 without deleting rev 2
          const prefId = factId(stableId('p0-ob', 'prior-pref'));
          const handleLearner = createCommandHandler(db, { modules: [learner], hooks: createStudioCommandHooks() });
          await handleLearner({
            learner: studioLearner,
            actor: 'learner',
            purpose: 'storage',
            type: 'learner.declarePreference',
            id: commandId(stableId('p0-ob', 'pref-v1')),
            input: { id: prefId, data: { text: '旧偏好', tags: ['v1'], scope: {} } },
          });
          await handleLearner({
            learner: studioLearner,
            actor: 'learner',
            purpose: 'storage',
            type: 'learner.revisePreference',
            id: commandId(stableId('p0-ob', 'pref-v2')),
            input: { id: prefId, expectedRev: 1 as Revision, data: { text: '覆盖偏好', tags: ['v2'], scope: {} } },
          });
          const restoreToken = 'undo-ob-p0-prior-restore';
          await db.tx({ learner: studioLearner }, tx =>
            tx.withLearnerWrite(tick =>
              recordCompletedEffect(tx, tick, {
                ownerKind: 'session',
                ownerId: `onboarding:${restoreToken}`,
                stepKey: 'onboarding-undo',
                label: 'onboarding-undo',
                input: { requestId: 'p0-prior', undoToken: restoreToken, expiresAtMs: nowMs + 10_000 },
                result: { manifest: [{ factId: prefId, type: 'learner.preference', priorRev: 1 }], undoneAtMs: null },
              }),
            ),
          );
          await onboarding.undo({ undoToken: restoreToken });
          const prefRevs = (
            await db.query<{ rev: number; kind: string; corrects_rev: number | null; text: string }>(
              `SELECT rev, kind, corrects_rev, data->>'text' AS text
         FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev`,
              [studioLearner, prefId],
            )
          ).rows;
          expect(prefRevs).toEqual([
            { rev: 1, kind: 'value', corrects_rev: null, text: '旧偏好' },
            { rev: 2, kind: 'value', corrects_rev: 1, text: '覆盖偏好' },
            { rev: 3, kind: 'value', corrects_rev: 2, text: '旧偏好' },
          ]);
        } finally {
          skill.mockRestore();
          await db.query('DROP TRIGGER IF EXISTS p0_no_delete_fact_revs ON fact_revs');
          await db.query('DROP TRIGGER IF EXISTS p0_no_delete_facts ON facts');
          await db.query('DROP TRIGGER IF EXISTS p0_strict_facts_update ON facts');
          await db.query('DROP FUNCTION IF EXISTS forbid_append_only_violation()');
        }
      },
      { postgres: true },
    );
  });

  it('revokes legacy capture.<connectorId>Selection without mutating immutable facts.type', async () => {
    const [capture] = await loadStudioTestModules('capture');
    await withLearnerDatabase(
      studioLearner,
      async db => {
        await db.query(`
        CREATE OR REPLACE FUNCTION forbid_fact_type_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.type IS DISTINCT FROM OLD.type THEN
            RAISE EXCEPTION 'immutability violation: facts.type mutated from % to %', OLD.type, NEW.type;
          END IF;
          RETURN NEW;
        END $$
      `);
        await db.query(`CREATE TRIGGER p0_immutable_fact_type BEFORE UPDATE ON facts
        FOR EACH ROW EXECUTE FUNCTION forbid_fact_type_mutation()`);
        try {
          const externalHost = openStudioExternalSourceHost(db, capture);
          const connector = externalHost.registry.list().find(c => c.descriptor.kind === 'source')!;
          const connectorId = connector.descriptor.id;
          const legacySelType = `capture.${connectorId}Selection`;
          const legacySelFactId = await externalSelectionFactId(studioLearner, 'p0-ext-legacy', legacySelType);

          await db.tx({ learner: studioLearner }, tx =>
            tx.withLearnerWrite(async tick => {
              const legacyData = JSON.stringify({
                id: 'p0-ext-legacy',
                root: { kind: 'page', id: '44444444-4444-4444-4444-444444444444' },
                preset: 'storage',
                recipients: [],
                active: true,
                continuity: [{ id: studioLearner, purpose: 'storage', sinceEpoch: '1' }],
              });
              await tx.insert('facts', {
                learner_id: studioLearner,
                id: legacySelFactId,
                type: legacySelType,
                current_rev: 1,
                access_epoch: 0,
                purpose: ['storage'],
                sticky: true,
                retracted_rev: null,
                created_tick: tick,
                changed_tick: tick,
              });
              await tx.insert('fact_revs', {
                learner_id: studioLearner,
                fact_id: legacySelFactId,
                rev: 1,
                data: legacyData,
                purpose: ['storage'],
                sticky: true,
                source_derivation_id: null,
                kind: 'value',
                author: 'learner',
                command_id: stableId('p0-legacy-sel-seed'),
                tick: tick as Tick,
                corrects_rev: null,
              });
            }),
          );

          await expect(externalHost.clearConnectorLocal!(connectorId, 'rest')).resolves.toBeUndefined();
          const row = (
            await db.query<{ type: string; current_rev: number; active: boolean }>(
              `SELECT f.type, f.current_rev, (r.data->>'active')::boolean AS active
         FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE f.learner_id=$1 AND f.id=$2`,
              [studioLearner, legacySelFactId],
            )
          ).rows[0];
          expect(row).toEqual({ type: legacySelType, current_rev: 2, active: false });
        } finally {
          await db.query('DROP TRIGGER IF EXISTS p0_immutable_fact_type ON facts');
          await db.query('DROP FUNCTION IF EXISTS forbid_fact_type_mutation()');
        }
      },
      { postgres: true },
    );
  });

  it('exercises host write primitives (effects, slot_state/work, restore write) safely on PG18', async () => {
    const [learner] = await loadStudioTestModules('learner');
    await withLearnerDatabase(
      studioLearner,
      async db => {
        const targetId = factId(stableId('host-prim', 'pref'));
        const handle = createCommandHandler(db, { modules: [learner], hooks: createStudioCommandHooks() });
        await handle({
          learner: studioLearner,
          actor: 'learner',
          purpose: 'storage',
          type: 'learner.declarePreference',
          id: commandId(stableId('host-prim', 'cmd-1')),
          input: { id: targetId, data: { text: 'v1', tags: [], scope: {} } },
        });
        await db.tx({ learner: studioLearner }, tx =>
          tx.withLearnerWrite(async tick => {
            const titleEffect = {
              ownerKind: 'session',
              ownerId: 'sess-1',
              stepKey: 'title',
              label: 'session-title',
              input: targetId,
            } as const;
            await upsertCompletedEffect(tx, tick, { ...titleEffect, result: { title: 'A', sourceId: targetId } });
            await upsertCompletedEffect(tx, tick, { ...titleEffect, result: { title: 'B', sourceId: targetId } });
            expect(await patchEffectResult(tx, { ownerId: 'sess-1', stepKey: 'title', label: 'session-title' }, { pinned: true })).toBe(1);
            const eff = (
              await tx.query<{ result: Record<string, unknown> }>(
                "SELECT result FROM effects WHERE learner_id=$1 AND owner_id='sess-1' AND step_key='title'",
                [studioLearner],
              )
            ).rows[0];
            expect(eff?.result).toEqual({ title: 'B', sourceId: targetId, pinned: true });
            expect(await deleteSessionEffects(tx, { label: 'session-title', sourceIds: [targetId] })).toBe(1);

            expect(await ensureSlotStateRow(tx, tick, 'test.slot', 'k1', { scope: 's1' })).toBe(true);
            expect(await ensureSlotStateRow(tx, tick, 'test.slot', 'k1', { scope: 's2' })).toBe(false);
            await requestWork(tx, tick, { slotType: 'test.slot', slotKey: 'k1', deriver: 'test.deriver' });
            expect(await blockWorkForSlot(tx, tick, 'test.slot', ['k1'], { status: 'failed', message: 'blocked' })).toBe(1);
            const w = (
              await tx.query<{ state: string }>("SELECT state FROM work WHERE learner_id=$1 AND slot_type='test.slot' AND slot_key='k1'", [
                studioLearner,
              ])
            ).rows[0];
            expect(w?.state).toBe('blocked');

            const writeTarget = (type: string) => learner.facts.get(type);
            await expect(
              applyFactWrites(
                tx,
                tick,
                [
                  {
                    kind: 'restore',
                    id: targetId,
                    expectedRev: 99 as Revision,
                    data: { text: 'stale', tags: [], scope: {} },
                    purpose: ['storage'],
                    sticky: true,
                  },
                ],
                { actor: 'learner', purpose: 'storage', commandId: commandId(stableId('host-prim', 'cmd-stale')) },
                writeTarget,
              ),
            ).rejects.toThrow('Fact revision conflict');
            const restored = await applyFactWrites(
              tx,
              tick,
              [
                {
                  kind: 'restore',
                  id: targetId,
                  expectedRev: 1 as Revision,
                  data: { text: 'restored', tags: [], scope: {} },
                  purpose: ['storage'],
                  sticky: true,
                },
              ],
              { actor: 'learner', purpose: 'storage', commandId: commandId(stableId('host-prim', 'cmd-2')) },
              writeTarget,
            );
            expect(restored).toEqual([
              {
                ref: { learner: studioLearner, id: targetId, rev: 2 },
                factType: 'learner.preference',
                kind: 'restore',
              },
            ]);
          }),
        );
      },
      { postgres: true },
    );
  });
});

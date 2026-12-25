import { describe, vi } from 'vitest';
import * as onboardingSkill from '@mangekyo/teaching/skills/onboarding-skill';
import { openDurableJobs, type Db } from '@mangekyo/kernel/host-api';
import { commandId, factId } from '../../../../kernel/src/declarations/ids.ts';
import { applyFactWrites } from '../../../../kernel/src/commands/writes.ts';
import type { LoadedModule } from '../../../../kernel/src/loader.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import type { FactId } from '../../../../kernel/src/declarations/ids.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { studioTestCommands } from '../../companion/test/modules.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { stableId, studioLearner } from '../identity.ts';
import { openOnboarding } from '../onboarding.ts';

export const suite = testDatabaseUrl ? describe : describe.skip;

export function withPostgres(run: Parameters<typeof withLearnerDatabase>[1]) {
  return withLearnerDatabase(studioLearner, run, { postgres: true });
}

export async function withAppendOnlyTriggers(db: Db, run: () => Promise<void>) {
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
  for (const trigger of [
    'CREATE TRIGGER p0_no_delete_fact_revs BEFORE DELETE ON fact_revs',
    'CREATE TRIGGER p0_no_delete_facts BEFORE DELETE ON facts',
    'CREATE TRIGGER p0_strict_facts_update BEFORE UPDATE ON facts',
  ]) await db.query(`${trigger} FOR EACH ROW EXECUTE FUNCTION forbid_append_only_violation()`);
  try {
    await run();
  } finally {
    await db.query('DROP TRIGGER IF EXISTS p0_no_delete_fact_revs ON fact_revs');
    await db.query('DROP TRIGGER IF EXISTS p0_no_delete_facts ON facts');
    await db.query('DROP TRIGGER IF EXISTS p0_strict_facts_update ON facts');
    await db.query('DROP FUNCTION IF EXISTS forbid_append_only_violation()');
  }
}

export async function withImmutableFactTypeTrigger(db: Db, run: () => Promise<void>) {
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
    await run();
  } finally {
    await db.query('DROP TRIGGER IF EXISTS p0_immutable_fact_type ON facts');
    await db.query('DROP FUNCTION IF EXISTS forbid_fact_type_mutation()');
  }
}

export function stickyAssertionHarness(db: Db, companion: LoadedModule) {
  const assertionId = factId(stableId('p0-sticky', 'assertion'));
  const assertionData = {
    version: 2,
    kind: 'observation',
    text: '学习者习惯先画图再列式',
    scope: { kind: 'general' },
    ttl: null,
    sticky: false,
    undo_token: factId(stableId('p0-sticky', 'undo')),
    evidence_refs: [{
      id: factId(stableId('p0-sticky', 'attempt')),
      rev: 1, accessEpoch: '0', anchor: 'item1', direction: 'support', excerpt: '先画受力图再列式',
    }],
    belief: { turn: factId(stableId('p0-sticky', 'turn')), supersedes: null, forgotten: false },
  };
  const writeAsCompanion = (write: Parameters<typeof applyFactWrites>[2][number]) =>
    db.tx({ learner: studioLearner }, tx =>
      tx.withLearnerWrite(tick =>
        applyFactWrites(tx, tick, [write], {
          actor: 'companion', purpose: 'teaching', commandId: commandId(stableId('p0-sticky', write.kind)),
        }, type => companion.facts.get(type))));
  return { assertionId, assertionData, writeAsCompanion };
}

export async function proposalRejectionHarness(
  db: Db, commands: Pick<ReturnType<typeof studioTestCommands>, 'send' | 'sendAs'>,
) {
  const { send, sendAs } = commands;
  const c1 = factId(stableId('p0-prop', 'c1'));
  const c2 = factId(stableId('p0-prop', 'c2'));
  const tb1 = factId(stableId('p0-prop', 'tb1'));
  for (const [key, id, title] of [['cmd-c1', c1, '极限'], ['cmd-c2', c2, '导数']] as const) {
    await send('activity.saveWorkspaceEntry', key, {
      id, entry: { kind: 'concept', title, body: '定义', tags: [], links: [] }, basis: [],
    });
  }
  await send('content.createTextbookPage', 'cmd-tb1', {
    id: tb1, clientEditSeq: 0, purpose: ['storage', 'teaching'],
    page: {
      title: '微积分讲义',
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '正文' } }],
      basis: [{ id: c1, rev: 1, epoch: '0', type: 'activity.workspaceEntry' }],
    },
  });
  const c1Use = { id: c1, rev: 1, accessEpoch: '0' };
  const c2Use = { id: c2, rev: 1, accessEpoch: '0' };
  const proposeEdge = (key: string, factKey: string, kind: 'prereq_of' | 'related_to', to: typeof c2Use) =>
    sendAs('content.createKnowledgeEdge', key, {
      id: factId(stableId('p0-prop', factKey)),
      purpose: 'teaching',
      edge: {
        kind, scope: 'calculus',
        from: { kind: 'concept', sourceUse: c1Use },
        to: { kind: 'concept', sourceUse: to },
        sourceUses: [c1Use, to],
      },
    }, 'companion');
  const revise = (key: string, source: FactId, clientEditSeq: number, text: string) =>
    sendAs('content.reviseTextbookPage', key, {
      id: tb1, expectedRev: 1, clientEditSeq,
      edits: [{ kind: 'rewrite', blockId: 'b1', body: { kind: 'text', text } }],
      basis: [{ id: source, rev: 1, epoch: '0', type: 'activity.workspaceEntry' }],
    }, 'companion', 'storage');
  return { c1, c2, tb1, c1Use, c2Use, proposeEdge, revise };
}

export async function withOnboardingRig(
  db: Db,
  modules: {
    plan: LoadedModule; content: LoadedModule; companion: LoadedModule; learner: LoadedModule; activity: LoadedModule;
  },
  run: (rig: {
    onboarding: ReturnType<typeof openOnboarding>;
    jobs: ReturnType<typeof openDurableJobs>;
    today: () => ReturnType<ReturnType<typeof openOrganizer>['today']>;
    nowMs: number;
    setClock: (ms: number) => void;
  }) => Promise<void>,
) {
  const skill = vi.spyOn(onboardingSkill, 'runOnboardingSkill').mockImplementation(async input => ({
    plan: { ...onboardingSkill.buildManualOnboardingPlan(input), source: 'llm', campaign: 'sprint' },
  }));
  try {
    let nowMs = Date.parse('2026-11-24T08:00:00+08:00');
    const organizer = openOrganizer(
      db, modules.activity, modules.plan, undefined, undefined, undefined, () => '2026-11-25T08:00:00Z',
    );
    const today = () => organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
    const onboarding = openOnboarding(
      db,
      { plan: modules.plan, content: modules.content, companion: modules.companion, learner: modules.learner },
      { now: () => new Date(nowMs), loadProvider: async () => mockProviderSettings(), authorizeModel: async () => {} },
    );
    const handler = onboarding.durableHandler();
    const jobs = openDurableJobs(db, {
      learner: studioLearner,
      handlers: { onboarding: handler },
      dispatcher: { dispatch: async job => { await jobs.executeJob(job.id); } },
    });
    await run({ onboarding, jobs, today, nowMs, setClock: ms => { nowMs = ms; } });
  } finally {
    skill.mockRestore();
  }
}

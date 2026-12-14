import {
  acknowledgeStartedWork, evaluateEventHook, finishWork, listEffectRows, patchEffectResult, readAvailable, recordCompletedEffect,
  type CommandHooks, type Db, type DbTransaction, type DurableJobManager, type EventHook, type LearningEvent, type Tick, type WorkRef,
} from '@mangekyo/kernel/host-api';
import { activePacks } from '@mangekyo/teaching/packs';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { classifyMaintenanceEventFromChanges } from '@mangekyo/module-companion/views/maintenance-history';
import type { MaintenanceEventTrigger } from '@mangekyo/module-plan/views/maintenance-policy';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { stableId, studioHost, teachingRead } from '../core/identity.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import { agentSources, checkAgentSources, examTaper, quietReason, schedule_agent_job, type AgentSource } from './schedule-agent-job.ts';

const maintenance = {
  cooldownHours: 1, quietDuringCarePause: true, quietDuringExamTaper: true,
  action: { kind: 'schedule_agent_job', skillId: 'maintenance' },
} as const;
export const hooks = {
  attempt: { ...maintenance, event: 'attempt.submitted' },
  prep: {
    ...maintenance, event: 'attempt.submitted', when: { minCount: 2 }, cooldownHours: 4,
    action: { kind: 'schedule_agent_job', skillId: 'classroom-prep' },
  },
  source: { ...maintenance, event: 'source.ingested' },
  stuck: { ...maintenance, event: 'interactive_check.stuck', when: { minCount: 1 } },
  forgetting: { ...maintenance, event: 'cognition.forgetting_threshold', cooldownHours: 24 },
  reentry: { ...maintenance, event: 'learner.reentry_after_gap', cooldownHours: 24 },
  taper: {
    ...maintenance, event: 'exam.taper_entered', quietDuringExamTaper: false, cooldownHours: 96,
    action: { kind: 'read_projection', projection: 'exam' },
  },
} as const satisfies Record<string, EventHook>;

export const hookSlot = 'companion.agentHook';
type Trigger = { packRecipe?: string; event?: LearningEvent; eventTrigger?: MaintenanceEventTrigger; sources: readonly AgentSource[] };

// Called under the learner lock. The cooldown and the outbox entry commit or roll back with the originating change.
export async function acceptHook(
  tx: DbTransaction, tick: Tick, rule: EventHook, event: LearningEvent, count: number, now: number, subscription?: string,
) {
  const action = evaluateEventHook(rule, {
    event, count, now, carePause: (await readCarePauseStatus(tx, now)).active, examTaper: !!await examTaper(tx, now),
  });
  if (!action || (await currentResearchSettings(tx))?.enabled === false) return;
  const ownerId = stableId('event-hook', event);
  const key = { ownerId, label: 'event-hook-v1', stepKey: stableId(subscription ?? JSON.stringify(action)) };
  const [prior] = await listEffectRows(tx, key);
  const lastAt = (prior?.result as { at: number } | undefined)?.at;
  if (lastAt !== undefined && now - lastAt < rule.cooldownHours * 3_600_000) return;
  const result = { at: now };
  if (prior) await patchEffectResult(tx, key, result);
  else await recordCompletedEffect(tx, tick, { ...key, ownerKind: 'session', input: {}, result });
  return action;
}

async function queueMaintenance(tx: DbTransaction, tick: Tick, trigger: Trigger) {
  await schedule_agent_job.wake(tx, tick, {
    slotType: hookSlot, slotKey: JSON.stringify(trigger), deriver: 'studio/agent-hook-v1',
  });
}

export async function dispatchPackHooks(
  tx: DbTransaction, tick: Tick, trigger: Trigger & { event: LearningEvent }, count: number, now: number, catalog = activePacks,
) {
  let projection;
  for (const pack of catalog.packs) {
    for (const hook of pack.eventHooks) {
      if (hook.event !== trigger.event || count === 0) continue;
      const { action, event, minCount, cooldownHours } = hook;
      const rule: EventHook = {
        event, when: { minCount }, cooldownHours, quietDuringCarePause: true,
        // A silent exam projection cannot dispatch work, even during taper.
        quietDuringExamTaper: action.kind !== 'read_projection',
        action: action.kind === 'schedule_agent_job' ? { kind: action.kind, skillId: 'maintenance' }
          : action.kind === 'proposal' ? { kind: action.kind, level: 2, topic: 'review' } : action,
      };
      const subscription = 'pack/' + pack.id + '/' + hook.id;
      const accepted = await acceptHook(tx, tick, rule, event, count, now, subscription);
      if (!accepted) continue;
      if (accepted.kind === 'read_projection') projection = await examTaper(tx, now);
      else if ('recipe' in action) {
        await queueMaintenance(tx, tick, { ...trigger, packRecipe: pack.digest + '/' + action.recipe });
      }
    }
  }
  return projection;
}

export const onLearningChanges: CommandHooks['onFactsChanged'] = async (tx, tick, changes) => {
  const eventTrigger = classifyMaintenanceEventFromChanges(changes);
  const check = changes.find(c => c.factType === interactiveCheckType && c.kind === 'create');
  if (!eventTrigger && !check) return;
  const changed = check ?? changes.find(c => classifyMaintenanceEventFromChanges([c]) === eventTrigger);
  if (!changed) return;
  const now = Date.now();
  const rule = check ? hooks.stuck : eventTrigger === 'paper_submitted' ? hooks.attempt
    : eventTrigger === 'material_ingested' ? hooks.source : undefined;
  if (!rule) {
    // Explicit goal, classroom and campaign signals retain their own policy and priority.
    if (eventTrigger && !(await readCarePauseStatus(tx)).active && !await examTaper(tx, now) &&
        (await currentResearchSettings(tx))?.enabled !== false)
      await queueMaintenance(tx, tick, { eventTrigger, sources: [] });
    return;
  }
  const fact = await readAvailable(() => teachingRead(tx).fact(changed.ref.id, { mode: 'following' }));
  if (!fact || (rule === hooks.attempt && !fact.purpose.includes('background-research'))) return;
  const count = check && interactiveCheck(fact.value).outcome !== 'incorrect' ? 0 : 1;
  // The job carries revision witnesses, never the material or the learner's response.
  await dispatchPackHooks(tx, tick, {
    event: rule.event, eventTrigger: eventTrigger ?? 'paper_submitted', sources: agentSources([fact]),
  }, count, now);
  const action = await acceptHook(tx, tick, rule, rule.event, count, now);
  if (action?.kind === 'schedule_agent_job' && action.skillId === 'maintenance')
    await queueMaintenance(tx, tick, { event: rule.event, eventTrigger: eventTrigger ?? 'paper_submitted', sources: agentSources([fact]) });
};

export async function observeExamTaper(db: Db, now: number) {
  return studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
    const action = await acceptHook(tx, tick, hooks.taper, 'exam.taper_entered', 1, now);
    const projection = await dispatchPackHooks(tx, tick, { event: 'exam.taper_entered', sources: [] }, 1, now);
    return action?.kind === 'read_projection' && action.projection === 'exam' ? examTaper(tx, now) : projection;
  }));
}

export async function onMasterySignals(tx: DbTransaction, snapshot: {
  mastery: ReadonlyMap<string, { masteryCrossingAt?: string }>;
  forecasts?: readonly { crossingAt?: string }[];
  attempts: readonly { occurredAt: string }[];
}, now: number) {
  const times = [...new Set(snapshot.attempts.map(a => Date.parse(a.occurredAt)))].sort((a, b) => b - a);
  const day = 86_400_000;
  const reentry = times.length > 1 && times[0]! <= now && now - times[0]! < day && times[0]! - times[1]! >= 7 * day;
  const crossings = [
    ...[...snapshot.mastery.values()].map(item => item.masteryCrossingAt),
    ...(snapshot.forecasts ?? []).map(item => item.crossingAt),
  ];
  const crossing = crossings.some(value => {
    const elapsed = now - Date.parse(value ?? '');
    return elapsed >= 0 && elapsed < day;
  });
  if (!reentry && !crossing) return;
  await tx.withLearnerWrite(async tick => {
    for (const rule of [...(reentry ? [hooks.reentry] : []), ...(crossing ? [hooks.forgetting] : [])]) {
      await dispatchPackHooks(tx, tick, { event: rule.event, sources: [], eventTrigger: 'campaign_shifted' }, 1, now);
      const action = await acceptHook(tx, tick, rule, rule.event, 1, now);
      if (action?.kind === 'schedule_agent_job' && action.skillId === 'maintenance')
        await queueMaintenance(tx, tick, { event: rule.event, sources: [], eventTrigger: 'campaign_shifted' });
    }
  });
}

export async function relayHook(db: Db, jobs: DurableJobManager, slotKey: string, ref: WorkRef, id: string) {
  const trigger = JSON.parse(slotKey) as Trigger;
  const live = await studioHost(db).snapshot(tx => checkAgentSources(tx, trigger.sources)).then(() => true, error => {
    if (quietReason(error) !== 'basis_stale') throw error;
    return false;
  });
  if (live) await schedule_agent_job.enqueue(jobs, 'research_maintenance', { ...trigger, requestId: id, force: false });
  await acknowledgeStartedWork(db, id);
  await finishWork(db, ref);
  return true;
}

import { isDeepStrictEqual } from 'node:util';
import {
  acknowledgeStartedWork, evaluateEventHook, finishWork, listEffectRows, listWorkRows, patchEffectResult, readAvailable,
  listFactsStatus, readDurableJobRequest, recordCompletedEffect,
  type CommandHooks, type Db, type DbTransaction, type DurableJobManager, type EventHook, type LearningEvent, type Tick, type WorkRef,
} from '@mangekyo/kernel/host-api';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { intakeDocument, isPendingLearningIntake, materialType } from '@mangekyo/module-capture/views/intake-document';
import { classifyMaintenanceEventFromChanges } from '@mangekyo/module-companion/views/maintenance-history';
import { DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS, type MaintenanceEventTrigger } from '@mangekyo/module-plan/views/maintenance-policy';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { RequestError, stableId, studioHost, teachingRead } from '../core/identity.ts';
import { materialIntakeLink } from '../core/reading.ts';
import { currentResearchSettings, researchReader, settingsId } from '../knowledge/research-settings.ts';
import { maintenanceMode, maintenanceQueue, type MaintenanceJobs } from './maintenance-runtime.ts';
import { isRecord } from './research-shared.ts';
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
type Trigger = { event?: LearningEvent; eventTrigger?: MaintenanceEventTrigger; sources: readonly AgentSource[] };

// Reject the entire instruction at relay and on durable replay. Stripping unknown
// fields could turn a restricted job into unrestricted maintenance.
const maintenanceFields = {
  event: true, eventTrigger: true, sources: true, requestId: true, force: true, retryBootstrap: true,
} satisfies Record<keyof Trigger | 'requestId' | 'force' | 'retryBootstrap', true>;
export const hasKnownMaintenanceFields = (input: Record<string, unknown>) =>
  Object.keys(input).every(key => Object.hasOwn(maintenanceFields, key));

type MaintenanceRequest =
  | { kind: 'event'; requestId: string; trigger: Trigger }
  | { kind: 'idle'; at: number; signal: AbortSignal }
  | { kind: 'explicit'; options: { force: boolean; retryBootstrap?: boolean; requestId?: string } };

// Keep the request identities of jobs created before the cruise took over idle dispatch.
// Only an idle fallback may yield to another job. Never coalesce distinct event witnesses.
export async function scheduleMaintenance(db: Db, jobs: MaintenanceJobs, request: MaintenanceRequest) {
  const kind = 'research_maintenance';
  const enqueue = jobs.enqueueMaintenance ?? maintenanceQueue(jobs);
  const host = studioHost(db);
  if (request.kind === 'explicit') {
    // The worker also checks this witness after a pause or a revoke/regrant cycle.
    const grant = await host.snapshot(currentResearchSettings);
    const sources = grant && [{ id: settingsId, rev: grant.revision, epoch: grant.accessEpoch }];
    const job = await enqueue({ ...request.options, ...(sources && { sources }) });
    const { sources: recorded, ...input } = job.input;
    if (maintenanceMode(input) !== maintenanceMode(request.options))
      throw new RequestError(409, '维护请求不一致。');
    const completed = isRecord(job.result) && job.result.ran === true;
    const current = completed ? await host.snapshot(currentResearchSettings) : grant;
    if ((recorded !== undefined && !isDeepStrictEqual(sources, recorded)) ||
        (completed && (current?.enabled === false || !isDeepStrictEqual(current, grant))))
      throw new RequestError(409, '教研授权已变更。', 'research_disabled');
    return job;
  }
  if (request.kind === 'event') {
    const { trigger, requestId } = request;
    try {
      await host.snapshot(tx => checkAgentSources(tx, trigger.sources));
    } catch (error) {
      if (quietReason(error) === 'basis_stale') return;
      throw error;
    }
    const input = { ...trigger, requestId, force: false };
    const job = await enqueue(input);
    if (!isDeepStrictEqual(job.input, input)) throw new RequestError(409, '维护事件依据不一致。');
    return job;
  }
  const requestId = `auto-maint-${Math.floor(request.at / DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS)}`;
  if (request.signal.aborted || (await jobs.list({ kind, status: 'running', limit: 1 })).length) return;
  const pending = await host.snapshot(async tx =>
    await readDurableJobRequest(tx, kind, requestId) ||
    (await listWorkRows(tx, { slotTypes: [hookSlot], states: ['pending', 'ready', 'waiting'], limit: 1 }))[0]);
  if (pending || request.signal.aborted) return;
  return enqueue({ requestId, force: false });
}

// Called under the learner lock. The cooldown and the outbox entry commit or roll back with the originating change.
export async function acceptHook(tx: DbTransaction, tick: Tick, rule: EventHook, event: LearningEvent, count: number, now: number) {
  const action = evaluateEventHook(rule, {
    event, count, now, carePause: (await readCarePauseStatus(tx, now)).active, examTaper: !!await examTaper(tx, now),
  });
  if (!action || (await currentResearchSettings(tx))?.enabled === false) return;
  const key = { ownerId: stableId('event-hook', event), label: 'event-hook-v1', stepKey: stableId(JSON.stringify(action)) };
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
    // Retain the batch priority without turning distinct goals or classrooms into one anonymous trigger.
    if (!eventTrigger || (await readCarePauseStatus(tx)).active || await examTaper(tx, now) ||
        (await currentResearchSettings(tx))?.enabled === false) return;
    const ids = changes.filter(c => classifyMaintenanceEventFromChanges([c]) === eventTrigger).map(c => c.ref.id);
    const sources = (await listFactsStatus(tx, ids)).filter(row => !row.retractedRev)
      .map(row => ({ id: row.id, rev: row.currentRev, epoch: row.accessEpoch })).sort((a, b) => a.id.localeCompare(b.id));
    if (sources.length) await queueMaintenance(tx, tick, { eventTrigger, sources });
    return;
  }
  const fact = await readAvailable(() => teachingRead(tx).fact(changed.ref.id, { mode: 'following' }));
  if (!fact || (rule === hooks.attempt && !fact.purpose.includes('background-research'))) return;
  const sources = [fact];
  if (fact.type === materialType) {
    const link = await materialIntakeLink(tx, fact.ref.id);
    if (link) {
      if (!link.matches) return;
      const document = await readAvailable(() => researchReader(tx).fact(link.id, { mode: 'following' }));
      // 两阶段切换中间版尚未激活。教研团另按文档授权唤醒，通用维护不抢占冷却窗口。
      if (!document) return;
      const archived = intakeDocument(document.value);
      // In-flight OCR/extraction still has a partial preview at rev 1; wait for the completed revision.
      if (isPendingLearningIntake(archived) || archived.purposePreset !== 'learning') return;
      sources.push(document);
    }
  }
  const count = check && interactiveCheck(fact.value).outcome !== 'incorrect' ? 0 : 1;
  const action = await acceptHook(tx, tick, rule, rule.event, count, now);
  if (action?.kind === 'schedule_agent_job' && action.skillId === 'maintenance')
    await queueMaintenance(tx, tick, { event: rule.event, eventTrigger: eventTrigger ?? 'paper_submitted', sources: agentSources(sources) });
};

export async function observeExamTaper(db: Db, now: number) {
  return studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
    const action = await acceptHook(tx, tick, hooks.taper, 'exam.taper_entered', 1, now);
    return action?.kind === 'read_projection' && action.projection === 'exam' ? examTaper(tx, now) : undefined;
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
      const action = await acceptHook(tx, tick, rule, rule.event, 1, now);
      if (action?.kind === 'schedule_agent_job' && action.skillId === 'maintenance')
        await queueMaintenance(tx, tick, { event: rule.event, sources: [], eventTrigger: 'campaign_shifted' });
    }
  });
}

export async function relayHook(db: Db, jobs: DurableJobManager, slotKey: string, ref: WorkRef, id: string) {
  const trigger = JSON.parse(slotKey) as Trigger;
  if (!hasKnownMaintenanceFields(trigger)) {
    // Close and record the skip atomically before relayPending marks delivery.
    await finishWork(db, ref, (tx, tick) => recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: id, stepKey: 'relay', label: 'event-hook-skip-v1',
      input: {}, result: { ran: false, reason: 'unsupported_instruction' },
    }));
    return true;
  }
  await scheduleMaintenance(db, jobs, { kind: 'event', trigger, requestId: id });
  await acknowledgeStartedWork(db, id);
  await finishWork(db, ref);
  return true;
}

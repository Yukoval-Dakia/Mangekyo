import { invokeBackgroundCompletion } from '../../../executors/teaching/authoring-shared.ts';
import { generateResearchDraft } from '../../../executors/teaching/skills/research-draft-skill.ts';
import { startOrWakeCoordinator, withActivityProgressPulse } from '../../../executors/temporal/src/index.ts';
import { applyFactWrites } from '../../../kernel/src/commands/writes.ts';
import type { FactRevisionBasis } from '../../../kernel/src/declarations/fact-basis.ts';
import {
  commandId, createAuthorizedFactReader, createCommandHandler, createCommandReadContext, createPropagationHooks,
  factId, learnerId, listFactIds, listWorkByFamily, lockLearner, readAvailable, readLearnerClock, withLearnerLock,
  type BusWitness, type CommandHooks, type Db, type DbTransaction, type FactId, type FactSnapshot, type Json,
  type ReadContext, type ReadTransaction, type Tick,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { expireResearchAnalysis, runEffect } from '../../../kernel/src/work/effects.ts';
import {
  acknowledgeStartedWork, cancelWork, failWork, finishWork, readReadyWork, readWork, type WorkRef, type WorkRequest,
} from '../../../kernel/src/work/index.ts';
import { bindWorkPayload } from '../../../kernel/src/work/payload.ts';
import {
  cancelResearchTodos, checkTodoTriggers, completeTodo, deferDispatchedTodo, emitTodo, enqueueWork,
  readLatestTodoUnavailable, readTodo, recordTodoEvent, rememberTodoUnavailable, saveFactWatermark, todoSlot,
  type TodoDeferral, type TodoSpec,
} from '../../../kernel/src/work/todos.ts';
import { readActivitySubmissionBirth, workbookLinkCandidates } from '../../../modules/activity/evidence-read.ts';
import { readLearningOverview } from '../../../modules/activity/learning-overview.ts';
import { storagePurpose } from '../../../modules/activity/library-values.ts';
import { posttestIssuanceType } from '../../../modules/activity/views/retention-posttest.ts';
import {
  sameWorkbookJson, setWorkbookResearchUse, workbookAttempt, workbookAttemptType,
  workbookPaper, workbookPaperType, WorkbookSourceMismatch,
} from '../../../modules/activity/views/workbook-values.ts';
import { memoWorkbookFacts } from '../../../modules/activity/workbook-context-read.ts';
import {
  openWorkbookCorrectionTarget, recordWorkbookCorrection, workbookCorrection, workbookCorrectionType,
} from '../../../modules/activity/workbook-correction.ts';
import { workspaceEntryType } from '../../../modules/activity/workspace-values.ts';
import { activityEvidenceTypes, turnEvidenceType } from '../../../modules/companion/activity-evidence.ts';
import {
  coverage, projectResearchOverview, projectReviewTodo, researchDecision, researchTriageRequest,
  reviewAction, reviewGoal, type TriageSnapshot,
} from '../../../modules/companion/research-triage-policy.ts';
import {
  allowRetentionReview, configureResearch, defaultResearchPace, isWorksheetProfile, publishWorksheet,
  ResearchBasisChanged, researchEnabled, researchPace, researchPurpose, researchRetentionDays,
  researchSettingsType, researchWorksheetType, retentionReviewPermission, retentionReviewPermissionType, worksheetDraft,
} from '../../../modules/companion/research.ts';
import { extractorProfile } from '../../../modules/companion/understanding.ts';
import {
  completedWorksheetEvent, planReview, readEligibleReview, reviewDedupKey, summarizeReviewAttempt, worksheetInventoryItem,
} from '../../../modules/companion/worksheet-policy.ts';
import { knowledgeEdgeType } from '../../../modules/content/views/knowledge-edge.ts';
import { correctionRetestDue, scheduleCorrectionRetest, type RecordedCorrection } from '../../../modules/learner/correction-check.ts';
import { goalType } from '../../../modules/plan/goal-values.ts';
import { organizerTaskType } from '../../../modules/plan/organizer-task-values.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { clientRequest, RequestError, resolveAuthorizedProvider, runAuthorizedModelRoute } from '../core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner, teachingRead } from '../core/identity.ts';
import { textSlice } from '../core/reading.ts';
import { readMissedPosttest, readRetentionRadar } from './learner-radar.ts';
import { scanForegroundActive } from './research-maintenance.ts';
import { findResearchReviewWork, listResearchDeltas, listResearchReviewAttempts, readGrantedCorrectionBirth } from './research-reads.ts';
import { factExists, listLiveFacts, purposeAllows } from './research-shared.ts';
import {
  activeRetentionReview, currentResearchSettings as settings, initialResearchSettings, readWorksheet, readWorksheetById,
  researchReader, retentionReviewAnchor, retentionReviewPermissionId, reviewAccess, reviewMaterialAvailable,
  settingsId, whenAvailable, workbookSource, worksheetPublication,
} from './research-sources.ts';
import {
  discoverUnderstandingTodos, eligibleExtraction, newResearchWatermark, openUnderstandingExtraction,
  readResearchForeground, type UnderstandingTransport,
} from './research-understanding.ts';

export { researchDecision, reviewGoal };

const scope = { learner: studioLearner };
const wakeSlot = 'companion.researchWake';
const wake = { slotType: wakeSlot, slotKey: settingsId, deriver: 'studio/research-wake-v1' };
const idleRecheckMs = 60_000;

async function updateSettings<T>(action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof Error && /Fact revision conflict|Fact already exists|Command ID already used/.test(error.message)) {
      throw new RequestError(409, '教研设置或原作用途已更新，请重新核对。');
    }
    throw error;
  }
}

function researchSettingInput(input: Record<string, unknown>, minimum: number, field: 'enabled' | 'allowed') {
  const { revision } = input;
  const value = input[field];
  if (typeof value !== 'boolean' || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < minimum) {
    throw new RequestError(400, '请提交明确的教研开关和原版本。');
  }
  return { requestId: clientRequest(input.requestId), revision, value };
}

export function openResearch(
  db: Db,
  activity: LoadedModule,
  companion: LoadedModule,
  understandingTransport?: UnderstandingTransport,
  correctionAuthority?: CorrectionRetestAuthority,
  carePause?: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> },
) {
  const host = studioHost(db);
  const held = (tx: ReadTransaction, now = Date.now()) => carePause?.paused(tx, now) ?? Promise.resolve(false);
  const extract = openUnderstandingExtraction(db, companion, understandingTransport);
  const settingsCurrent = async (tx: ReadTransaction, revision: number) => {
    const current = await settings(tx);
    return current?.enabled === true && current.revision === revision;
  };
  const hooks: CommandHooks = createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      for (const change of changes) {
        if (change.factType === researchSettingsType) {
          await cancelResearchTodos(tx);
          await expireResearchAnalysis(tx, Date.now(), (await settings(tx))?.retentionDays ?? initialResearchSettings().retentionDays);
          await enqueueWork(tx, tick, wake);
        } else if (
          (change.factType === workbookAttemptType || change.factType === retentionReviewPermissionType) &&
          (await settings(tx))?.enabled
        ) {
          await enqueueWork(tx, tick, wake);
        }
      }
    },
  });
  const handle = host.commandHandler([activity, companion], hooks);

  const read = () =>
    host.snapshot(async tx => {
      const current = await settings(tx);
      const defaults = initialResearchSettings();
      return {
        enabled: current?.enabled ?? true,
        revision: current?.revision ?? 0,
        pace: current?.pace ?? defaultResearchPace,
        retentionDays: current?.retentionDays ?? defaults.retentionDays,
        jitPrep: current?.jitPrep ?? defaults.jitPrep,
      };
    });

  const permission = (paperId: string, attemptId: string) =>
    host.snapshot(async tx => {
      const fact = await workbookSource(tx, paperId, attemptId);
      return { allowed: fact.purpose.includes(researchPurpose), revision: fact.ref.rev };
    });

  const readRetentionPermission = (tx: ReadTransaction, key: string) =>
    whenAvailable(() => researchReader(tx).fact(retentionReviewPermissionId(key), { mode: 'following' }));

  const retentionReview = (key: string) =>
    host.snapshot(async tx => {
      const current = await settings(tx);
      const fact = await readRetentionPermission(tx, key);
      const active = fact && (await activeRetentionReview(tx, fact));
      return {
        enabled: current?.enabled ?? false,
        revision: fact?.ref.rev ?? 0,
        allowed: Boolean(active),
        ...(await worksheetView(tx, current?.enabled && active ? fact : null, current?.revision)),
      };
    });

  const workbookChanged: CommandHooks['onFactsChanged'] = async (tx, tick, changes) => {
    const correction = changes.find(c => c.factType === workbookCorrectionType && c.kind === 'create');
    if (correction) {
      const current = await settings(tx);
      if (current?.enabled && (await registerCorrectionRetest(tx, tick, correction.ref.id, current.revision, settingsId))) {
        await enqueueWork(tx, tick, wake);
      }
    }
    const created = changes.find(c => c.factType === workbookAttemptType && c.kind === 'create');
    if (!created || !(await settings(tx))?.enabled) return;
    const fact = await whenAvailable(() => researchReader(tx).fact(created.ref.id, { mode: 'pinned', rev: created.ref.rev }));
    if (!fact || !fact.purpose.includes(researchPurpose)) return;
    await recordTodoEvent(tx, tick, { type: 'on_attempt_submitted', subject: workbookAttempt(fact.value).paperId });
    await enqueueWork(tx, tick, wake);
  };

  const activityChanged: CommandHooks['onFactsChanged'] = async (tx, tick, changes) => {
    if (
      extract &&
      changes.some(
        c =>
          c.factType !== turnEvidenceType &&
          (activityEvidenceTypes.includes(c.factType) ||
            (c.kind === 'set_purpose' && [workbookPaperType, workspaceEntryType].includes(c.factType))) &&
          c.kind !== 'retract',
      ) &&
      (await settings(tx))?.enabled
    ) {
      await enqueueWork(tx, tick, wake);
    }
  };

  const turnCompleted = async (tx: DbTransaction, tick: Tick, id: string) => {
    if (
      extract &&
      (await settings(tx))?.enabled &&
      (await whenAvailable(() => researchReader(tx).fact(factId(id), { mode: 'following' })))
    ) {
      await enqueueWork(tx, tick, wake);
    }
  };

  const advance = async ({ coordinatorRef }: { coordinatorRef: string }, signal: AbortSignal) =>
    withActivityProgressPulse(
      () =>
        host.tx(async tx => {
          await lockLearner(tx, tx.learner);
          const current = await settings(tx);
          if (!current?.enabled || current.coordinatorRef !== coordinatorRef) return { status: 'disabled' } as const;
          signal.throwIfAborted();
          const now = Date.now();
          if ((await held(tx, now)) || (await scanForegroundActive(tx)))
            return { status: 'waiting', recheckAtMs: now + idleRecheckMs } as const;
          const recipient = understandingTransport?.maySend;
          const eligible = async (spec: TodoSpec) =>
            (await (extract && spec.workerProfile === extractorProfile
              ? eligibleExtraction(tx, spec, recipient)
              : eligibleBasis(tx, spec, settingsId))) !== null;
          const due = await checkTodoTriggers(
            tx,
            now,
            (spec, route) =>
              route === correctionRetestDeriver
                ? eligibleCorrectionRetest(tx, spec, current.revision, now, correctionAuthority)
                : eligible(spec),
            correctionRetestDeriver,
          );
          if (due.advanced) return { status: 'advanced' } as const;
          const waiting = { status: 'waiting', recheckAtMs: Math.min(due.nextAt ?? Infinity, now + idleRecheckMs) } as const;
          const watermark = await newResearchWatermark(tx);
          if (watermark) {
            if (extract) {
              const todos = await discoverUnderstandingTodos(tx, watermark.reviewed, current.revision, now, recipient);
              if (todos.length) {
                await tx.withLearnerWrite(async tick => {
                  for (const spec of todos) await emitTodo(tx, tick, spec, now, eligible);
                });
                return { status: 'advanced' } as const;
              }
            }
            const local = await prepareResearchTriage(tx, watermark.reviewed, current.revision, now, eligible);
            if (local?.intent && researchDecision(local) === 'review') {
              const todo = await modelReviewSpec(tx, local.intent);
              if (!todo) return waiting;
              await tx.withLearnerWrite(tick => emitTodo(tx, tick, todo as TodoSpec, now, eligible));
              return { status: 'advanced' } as const;
            }
            await saveFactWatermark(tx, watermark.observed);
          }
          return waiting;
        }),
      { signal },
    );

  return {
    read,
    permission,
    retentionReview,
    workbookChanged,
    activityChanged,
    turnCompleted,
    advance,
    async configure(input: Record<string, unknown>) {
      const { requestId, revision, value: enabled } = researchSettingInput(input, 0, 'enabled');
      const choices: Record<string, string | number | boolean> = revision === 0 ? initialResearchSettings() : {};
      try {
        if (input.pace !== undefined) choices.pace = researchPace(input.pace);
        if (input.retentionDays !== undefined) choices.retentionDays = researchRetentionDays(input.retentionDays);
        if (input.jitPrep !== undefined) choices.jitPrep = researchEnabled(input.jitPrep);
      } catch {
        throw new RequestError(400, '后台整理设置无效。');
      }
      await updateSettings(() =>
        handle({
          ...scope,
          actor: 'learner',
          purpose: researchPurpose,
          type: configureResearch,
          id: commandId(stableId('configure-research', requestId)),
          input: { id: settingsId, revision, enabled, ...choices },
        }),
      );
      return read();
    },
    async allowRetentionReview(key: string, input: Record<string, unknown>) {
      const { requestId, revision, value: allowed } = researchSettingInput(input, 0, 'allowed');
      await updateSettings(() =>
        host.tx(async tx => {
          await lockLearner(tx, tx.learner);
          const previous = await readRetentionPermission(tx, key);
          const resultId = allowed ? await readMissedPosttest(tx, key) : previous && retentionReviewPermission(previous.value).resultId;
          if (!resultId) throw new RequestError(409, '当前没有可授权的独立后测偏差。');
          await host.commandHandler(
            [companion],
            hooks,
            tx,
          )({
            ...scope,
            actor: 'learner',
            purpose: researchPurpose,
            type: allowRetentionReview,
            id: commandId(stableId('allow-retention-review', key, requestId)),
            input: { id: retentionReviewPermissionId(key), revision, permission: { key, resultId, allowed } },
          });
        }),
      );
      return retentionReview(key);
    },
    async allow(paperId: string, attemptId: string, input: Record<string, unknown>) {
      const { requestId, revision, value: allowed } = researchSettingInput(input, 1, 'allowed');
      await permission(paperId, attemptId);
      const receipt = await whenAvailable(() =>
        updateSettings(() =>
          handle({
            ...scope,
            actor: 'learner',
            purpose: storagePurpose,
            type: setWorkbookResearchUse,
            id: commandId(stableId('workbook-research-use', attemptId, requestId)),
            input: { paperId, attemptId, revision, allowed },
          }),
        ),
      );
      if (!receipt) throw new RequestError(404, '找不到这次作答。');
      return permission(paperId, attemptId);
    },
    worksheet: (paperId: string, attemptId: string) =>
      host.snapshot(async tx => {
        const current = await settings(tx);
        return worksheetView(tx, await workbookSource(tx, paperId, attemptId), current?.enabled ? current.revision : undefined);
      }),
    async source(paperId: string, attemptId: string, id: string) {
      const result = await host.snapshot(async tx => readWorksheet(tx, await workbookSource(tx, paperId, attemptId)));
      if (result?.worksheet.id !== id) throw new RequestError(404, '这份复习依据当前不可读。');
      return result.source;
    },
    async reconcile() {
      if (!(await host.snapshot(settings))) {
        await handle({
          ...scope,
          actor: 'learner',
          purpose: researchPurpose,
          type: configureResearch,
          id: commandId(stableId('research-default', settingsId)),
          input: { id: settingsId, revision: 0, enabled: true, ...initialResearchSettings() },
        }).catch(async (error: unknown) => {
          if (!(await host.snapshot(settings))) throw error;
        });
      }
      await host.tx(async tx => {
        if (!(await settings(tx))?.enabled) return;
        await lockLearner(tx, tx.learner);
        if (!(await settings(tx))?.enabled) return;
        const pending = await tx.query(
          `SELECT 1 FROM work w JOIN work_outbox o ON o.intent_id = w.execution_ref
           WHERE w.learner_id = $1 AND w.slot_type = $2 AND w.state = 'ready' AND o.state = 'pending'`,
          [tx.learner, wakeSlot],
        );
        if (!pending.rowCount) await tx.withLearnerWrite(tick => enqueueWork(tx, tick, wake));
      });
    },
    async relayWake(client: Parameters<typeof startOrWakeCoordinator>[0], taskQueue: string, ref: WorkRef, id: string) {
      const work = await readWork(db, ref);
      if (!work) return true;
      if (work.slotType !== wakeSlot) return false;
      const current = await host.snapshot(settings);
      if (current) await startOrWakeCoordinator(client, current.coordinatorRef, id, { taskQueue });
      await acknowledgeStartedWork(db, id);
      await finishWork(db, ref);
      return true;
    },
    async execute(ref: WorkRef, terminal = false, signal = new AbortController().signal) {
      const work = await readWork(db, ref);
      if (!work) return true;
      if (work.slotType === 'companion.researchDelivery') {
        await cancelWork(db, ref);
        return true;
      }
      if (work.slotType !== todoSlot) return false;
      const todoId = factId(work.slotKey);
      if (terminal) {
        await failWork(db, ref);
        return true;
      }
      if (await host.snapshot(tx => held(tx))) {
        await cancelWork(db, ref);
        return true;
      }
      if (work.deriver === extractorProfile) {
        if (extract) await extract(ref, todoId, settingsCurrent);
        else await cancelWork(db, ref);
        return true;
      }
      if (work.deriver === correctionRetestDeriver) {
        await executeCorrectionRetest(db, ref, todoId, settingsCurrent, correctionAuthority);
        return true;
      }
      return executeWorksheet(
        db,
        companion,
        ref,
        todoId,
        settingsId,
        wake,
        signal,
        async tx => !(await held(tx)) && !(await scanForegroundActive(tx)),
      );
    },
  };
}

const RETRY_SHEET_LIFETIME_MS = 86_400_000;
const RECENT_WINDOW = 8;
const DETAIL_LIMIT = 4;
const allowsResearch = (fact: { purpose: readonly string[] }) => fact.purpose.includes(researchPurpose);

async function readTriageDeltas(tx: ReadTransaction, reviewed: Tick) {
  const { rows } = await listResearchDeltas(
    tx,
    reviewed,
    researchSettingsType,
    workbookAttemptType,
    researchWorksheetType,
    goalType,
    organizerTaskType,
    researchPurpose,
    DETAIL_LIMIT + 1,
    retentionReviewPermissionType,
  );
  const events: Record<string, Json> = {};
  const read = researchReader(tx);
  let discovery = false;
  let completed = 0;
  for (const row of rows) {
    if (row.rank > DETAIL_LIMIT) continue;
    if (row.type === researchWorksheetType) {
      const opened = await readWorksheetById(tx, factId(row.id));
      if (!opened || !('todoId' in opened.worksheet) || !opened.worksheet.digest) continue;
      const todo = await readTodo(tx, opened.worksheet.todoId);
      if (todo?.state !== 'completed' || todo.resultId !== opened.worksheet.id) continue;
      events[row.id] = completedWorksheetEvent(opened.fact, opened.worksheet, opened.worksheet.digest, todo);
      completed += 1;
      continue;
    }
    const fact = await whenAvailable(() => read.fact(factId(row.id), { mode: 'following' }));
    if (!fact?.purpose.includes(researchPurpose)) continue;
    const add = (kind: string, payload: Json) => {
      events[row.id] = { event_id: row.id, kind, fact_ref: fact.ref.id, fact_rev: fact.ref.rev, payload };
    };
    if (row.type === goalType || row.type === organizerTaskType) add('goal_or_task_changed', { fact_type: row.type });
    else {
      discovery = true;
      if (row.type === researchSettingsType) add('research_enabled', {});
      else if (row.type === retentionReviewPermissionType) {
        if (await activeRetentionReview(tx, fact)) add('authorized_retention_miss', { status: 'missed' });
      } else add('authorized_attempt_changed', { submitted_at: workbookAttempt(fact.value).submittedAt });
    }
  }
  return {
    events,
    discovery: discovery || completed > 0,
    coverage: coverage(completed, rows.filter(r => r.type === researchWorksheetType).length, DETAIL_LIMIT),
  };
}

async function readTriageInventory(tx: ReadTransaction) {
  const rows = await listFactIds(tx, {
    types: [researchWorksheetType],
    purpose: researchPurpose,
    order: 'created_desc',
    limit: DETAIL_LIMIT + 1,
  });
  const items: Record<string, Json> = {};
  for (const id of rows.slice(0, DETAIL_LIMIT)) {
    const opened = await readWorksheetById(tx, id);
    if (!opened) continue;
    if ('todoId' in opened.worksheet) {
      const todo = await readTodo(tx, opened.worksheet.todoId);
      if (todo?.state !== 'completed' || todo.resultId !== id) continue;
    }
    items[id] = worksheetInventoryItem(opened, textSlice(opened.worksheet.title, 0, 80).content);
  }
  return { items, coverage: coverage(Object.keys(items).length, rows.length, DETAIL_LIMIT) };
}

async function readTriageReviewAttempts(tx: ReadTransaction, discovery: boolean, settingsRevision: number, now: number) {
  const { rows } = await listResearchReviewAttempts(
    tx,
    workbookAttemptType,
    researchPurpose,
    RECENT_WINDOW,
    discovery,
    retentionReviewPermissionType,
  );
  const facts: Record<string, Json> = {};
  const read = researchReader(tx);
  let intent: TodoSpec | undefined;
  let olderCandidate: Json | undefined;
  for (const { id: rawId, recent } of rows) {
    if (!recent && intent) break;
    const id = factId(rawId);
    const fact = await whenAvailable(() => read.fact(id, { mode: 'following' }));
    if (!fact) continue;
    const retention = fact.type === retentionReviewPermissionType;
    if (retention && !(await activeRetentionReview(tx, fact))) continue;
    const attempt = retention ? undefined : workbookAttempt(fact.value);
    const anchor = retention ? retentionReviewAnchor : attempt?.feedback.find(item => item.result === 'incorrect')?.questionId;
    if (discovery && !intent && anchor) {
      if (attempt && !(await reviewMaterialAvailable(tx, attempt.paper))) continue;
      const sourceFactRev: { id: FactId; revision: FactSnapshot['ref']['rev']; accessEpoch: Tick; anchor: string } = {
        id,
        revision: fact.ref.rev,
        accessEpoch: fact.accessEpoch,
        anchor,
      };
      const dedupKey = reviewDedupKey(sourceFactRev);
      const pub = await worksheetPublication(tx, id, fact.ref.rev, fact.accessEpoch);
      if (!(await findResearchReviewWork(tx, pub.factId, dedupKey, JSON.stringify(sourceFactRev), String(settingsRevision))).rowCount) {
        intent = {
          dedupKey,
          workerProfile: 'deterministic_compute',
          trigger: { kind: 'immediate' },
          goal: reviewGoal,
          refs: [],
          sourceFactRev,
          settingsRevision,
          autonomyTier: 1,
          budgetCap: 0,
          expiresAtMs: now + RETRY_SHEET_LIFETIME_MS,
        };
      }
    }
    const summary = summarizeReviewAttempt(fact, attempt, anchor, attempt && textSlice(attempt.paper.title, 0, 100).content);
    if (recent) facts[id] = summary;
    else if (intent?.sourceFactRev.id === id) olderCandidate = summary;
  }
  return { facts, intent, olderCandidate };
}

async function prepareResearchTriage(
  tx: ReadTransaction,
  reviewed: Tick,
  settingsRevision: number,
  now: number,
  eligible: (spec: TodoSpec) => Promise<boolean>,
) {
  const background = await readTriageDeltas(tx, reviewed);
  const foreground = await readResearchForeground(tx, reviewed);
  const { events, discovery } = background;
  for (const event of foreground.events) events[event.event_id] = event as unknown as Json;
  if (!Object.keys(events).length) return null;
  const { facts, intent, olderCandidate } = await readTriageReviewAttempts(tx, discovery, settingsRevision, now);
  const { rows } = await listWorkByFamily(tx, {
    families: ['todo'],
    states: ['pending', 'ready', 'waiting'],
    limit: RECENT_WINDOW + 1,
    order: 'registered',
  });
  const todos: Record<string, Json> = {};
  for (const { slot_key } of rows.slice(0, RECENT_WINDOW)) {
    const todo = await readTodo(tx, slot_key);
    if (todo && (await eligible(todo.spec))) todos[todo.id] = projectReviewTodo(todo);
  }
  const overview = projectResearchOverview(
    await readLearningOverview(tx, { callerPurpose: researchPurpose, maySend: (_: unknown, fact) => allowsResearch(fact) }),
    DETAIL_LIMIT,
    textSlice,
  );
  const inventory = await readTriageInventory(tx);
  const retention = await readRetentionRadar(tx, { callerPurpose: researchPurpose, maySend: allowsResearch }, { limitPerKind: 1 });
  const prefix = {
    facts,
    todos,
    inventory: inventory.items,
    forecasts: {},
    memos: {},
    work: {},
    signals: {},
    chain: null,
    budget: { remaining: 0 },
  };
  const snapshot: TriageSnapshot = {
    ...prefix,
    events,
    facts: intent && olderCandidate ? { ...facts, [intent.sourceFactRev.id]: olderCandidate } : facts,
  };
  const action = intent && reviewAction(intent.sourceFactRev.id);
  const request = researchTriageRequest({
    prefix,
    events,
    olderCandidate,
    settingsRevision,
    overview,
    retention,
    recentWindow: RECENT_WINDOW,
    todoCoverage: coverage(Object.keys(todos).length, rows.length, RECENT_WINDOW),
    inventoryCoverage: inventory.coverage,
    foregroundCoverage: foreground.coverage,
    backgroundCoverage: background.coverage,
    action,
  });
  return { snapshot, request, intent, action };
}

const modelReviewSpec = (tx: ReadTransaction, spec: Parameters<typeof planReview>[1]) => planReview(reviewAccess(tx), spec);
const eligibleBasis = (tx: ReadTransaction, spec: TodoSpec, settingsFactId: FactId) =>
  whenAvailable(() => readEligibleReview(reviewAccess(tx), spec, settingsFactId));

async function worksheetView(tx: ReadTransaction, source: FactSnapshot | null, settingsRevision?: number) {
  const worksheet = (source && (await readWorksheet(tx, source)))?.worksheet ?? null;
  if (worksheet || !source?.purpose.includes(researchPurpose) || settingsRevision === undefined) return { worksheet };
  const reason = await readLatestTodoUnavailable(
    tx,
    reviewDedupKey({ id: source.ref.id, revision: source.ref.rev, accessEpoch: source.accessEpoch }),
    settingsRevision,
  );
  return { worksheet, ...(reason === 'model_unavailable' && { failure: reason }) };
}

const sameAttachmentBasis = (left: readonly FactRevisionBasis[], right: readonly FactRevisionBasis[]) =>
  left.length === right.length && left.every((e, i) => e.id === right[i]?.id && e.rev === right[i]?.rev && e.epoch === right[i]?.epoch);

async function executeWorksheet(
  db: Db,
  companion: LoadedModule,
  ref: WorkRef,
  todoId: FactId,
  settingsFactId: FactId,
  wakeReq: WorkRequest,
  signal: AbortSignal,
  foregroundIdle: (tx: ReadTransaction) => Promise<boolean>,
) {
  const workScope = { learner: learnerId(ref.learner) };
  const prepared = await withLearnerLock(db, workScope, async tx => {
    const todo = (await readReadyWork(tx, ref)) ? await readTodo(tx, todoId) : null;
    const eligible =
      todo?.state === 'dispatched' ? await whenAvailable(() => readEligibleReview(reviewAccess(tx), todo.spec, settingsFactId)) : null;
    if (!todo || !eligible) return null;
    const { attemptId, revision, accessEpoch } = eligible.basis.source;
    const publication = await worksheetPublication(tx, attemptId, revision, accessEpoch);
    return (await bindWorkPayload(tx, ref, eligible.sourceIds, publication)) ? ({ todo, publication, ...eligible } as const) : null;
  });
  if (!prepared) {
    await cancelWork(db, ref);
    return true;
  }
  const {
    todo,
    evidence,
    retention,
    publication: { factId: id, commandId: pubCommandId },
  } = prepared;
  const profile = todo.spec.workerProfile;
  const liveStill = async (tx: ReadTransaction) => {
    const current = await readTodo(tx, todoId);
    const live = current && (await eligibleBasis(tx, current.spec, settingsFactId));
    return current && live && current.revision === todo.revision && sameAttachmentBasis(live.attachmentBasis, prepared.attachmentBasis)
      ? current
      : null;
  };
  const check = async (tx: ReadTransaction) => {
    if (!(await foregroundIdle(tx)) || !(await liveStill(tx)) || !(await readReadyWork(tx, ref)))
      throw new ResearchBasisChanged('教研授权失效或需要让路。');
  };
  const unavailable = async () => {
    await failWork(db, ref, (tx, tick) => rememberTodoUnavailable(tx, tick, todoId, 'model_unavailable'));
    return true;
  };
  const isProfile = isWorksheetProfile(profile) || profile === 'deterministic_compute';
  if ((!evidence && !retention) || !isProfile || (retention && profile !== 'heavy_tutor_prep' && profile !== 'deterministic_compute'))
    return unavailable();

  const effectiveProfile = profile === 'question_author' ? profile : 'heavy_tutor_prep';
  const hasModel =
    !retention && profile !== 'deterministic_compute'
      ? await resolveAuthorizedProvider({ background: true, task: 'preparation' })
      : undefined;
  const call = (stage: string, instructions: string, input: string) =>
    runAuthorizedModelRoute(
      'preparation',
      async (resolution, audit) => {
        const authorize = async (tx: ReadTransaction) => {
          signal.throwIfAborted();
          await check(tx);
          await resolution.authorize?.();
          for (const sourceId of prepared.sourceIds) {
            const source = await researchReader(tx).fact(sourceId, { mode: 'following' });
            if (!purposeAllows(source.purpose, 'teaching') || !resolution.maySend(source))
              throw new ResearchBasisChanged('教研来源未获教学授权。');
          }
        };
        const route = audit(undefined);
        const effect = await runEffect(
          db,
          {
            learner: workScope.learner,
            ownerKind: 'derivation',
            ownerId: prepared.basis.source.attemptId,
            stepKey: route.fallbackHop ? [todoId, stage, route.servedRouteId].join(':') : `${todoId}:${stage}`,
            label: 'research-worker-v1',
            input: { stage, instructions, input },
            payloadWork: ref,
          },
          (providerEffectId, checkDispatch) =>
            db
              .tx(workScope, async tx => {
                await checkDispatch(tx);
                await authorize(tx);
                const response = invokeBackgroundCompletion(
                  resolution.provider,
                  [
                    { role: 'system', content: instructions },
                    { role: 'user', content: input },
                  ],
                  {
                    requestId: providerEffectId,
                    requestPrefix: 'research-worksheet',
                    maxTokens: 1600,
                    timeoutMs: 60_000,
                    signal,
                  },
                );
                void response.catch(() => {});
                return { response };
              })
              .then(async ({ response }) => {
                const { content, ...usage } = await response;
                return { content, usage, servedModelAudit: audit(usage.reportedModel) };
              }),
          authorize,
        );
        if (effect.kind !== 'done' || !effect.result) throw new ResearchBasisChanged('教研模型未给出确定回执。');
        if (typeof effect.result === 'string') return { result: effect.result };
        const saved = effect.result as { content?: unknown; usage?: { reportedModel?: string } };
        if (typeof saved.content !== 'string') throw new ResearchBasisChanged('教研模型未给出确定回执。');
        return { result: saved.content, ...(saved.usage?.reportedModel ? { servedModel: saved.usage.reportedModel } : {}) };
      },
      { signal },
    );

  let draft;
  try {
    draft = hasModel
      ? worksheetDraft(
          await withActivityProgressPulse(
            () => generateResearchDraft(effectiveProfile, JSON.stringify({ source: evidence }), call),
            { signal },
          ),
        )
      : {
          title: retention ? '独立后测复习单' : `第 ${evidence?.questionNumber ?? 1} 题复习单`,
          steps: ['遮住参考解答，独立重做一遍。', '对照原作与参考思路，标出最早出现偏差的步骤。', '换一道同类题，再检查这个步骤。'],
        };
  } catch (error) {
    if (error instanceof ResearchBasisChanged) return unavailable();
    throw error;
  }
  const propagation = createPropagationHooks([]);
  const publish = createCommandHandler(db, {
    modules: [companion],
    hooks: {
      async onFactsChanged(tx, tick, changes) {
        await propagation.onFactsChanged(tx, tick, changes);
        const current = await liveStill(tx);
        if (
          !current ||
          !(await foregroundIdle(tx)) ||
          !(await readReadyWork(tx, ref)) ||
          !(await completeTodo(tx, tick, ref, current, id))
        ) {
          throw new ResearchBasisChanged('工作单已失效。');
        }
        await enqueueWork(tx, tick, wakeReq);
      },
    },
  });
  const receipt = await whenAvailable(() =>
    publish({
      ...workScope,
      actor: 'companion',
      purpose: researchPurpose,
      type: publishWorksheet,
      id: pubCommandId,
      input: {
        id,
        todoId,
        basis: prepared.basis,
        draft,
        ...(prepared.attachmentBasis.length ? { attachmentBasis: prepared.attachmentBasis } : {}),
        references: todo.spec.refs.map(({ id: refId, revision, accessEpoch, anchor }) => ({
          id: refId,
          revision,
          accessEpoch,
          anchor: anchor!,
        })),
        method: hasModel ? 'local-agent' : 'deterministic-v1',
        questionNumber: evidence?.questionNumber ?? 1,
      },
    }),
  );
  if (!receipt) await cancelWork(db, ref);
  return true;
}

type NotDispatched = 'coverage_unknown' | 'no_unexposed_variant';
type ScheduledCorrection = { correction: RecordedCorrection; through: string };
export const correctionRetestDeriver = 'studio/correction-retest-v1';
export type CorrectionRetestAuthority = {
  probe(tx: ReadTransaction, input: ScheduledCorrection): Promise<'ready' | NotDispatched>;
  issue(tx: DbTransaction, input: ScheduledCorrection): Promise<{ issuanceId: FactId } | NotDispatched>;
};

async function readCorrection(tx: ReadTransaction, id: FactId) {
  const witness = ({ ref, type, accessEpoch }: FactSnapshot, mode: BusWitness['mode']): BusWitness => ({ ...ref, type, accessEpoch, mode });
  return whenAvailable(async () => {
    const erasureBasis = new Set<FactId>();
    const storage = createCommandReadContext(tx, 'storage');
    const read: ReadContext = {
      ...storage,
      ...memoWorkbookFacts(async <Value>(fId: FactId, options: Parameters<ReadContext['fact']>[1]) => {
        const fact = await storage.fact<Value>(fId, options);
        erasureBasis.add(fId);
        return fact;
      }),
    };
    const source = await read.fact(id, { mode: 'following' });
    if (source.type !== workbookCorrectionType || source.ref.rev !== 1) return null;
    const correction = workbookCorrection(source.value);
    const grant = await createAuthorizedFactReader(tx, researchPurpose, f => f.purpose.includes(researchPurpose)).fact(
      correction.attempt.id,
      { mode: 'following' },
    );
    if (grant.type !== workbookAttemptType || grant.ref.rev !== correction.attempt.rev || grant.accessEpoch !== correction.accessEpoch)
      return null;
    const {
      rows: [birth],
    } = await readGrantedCorrectionBirth(tx, id, recordWorkbookCorrection, grant.ref.id, grant.ref.rev, setWorkbookResearchUse);
    const submitted = birth ? await readActivitySubmissionBirth(tx, grant.ref, workbookAttemptType) : null;
    if (!birth || !submitted?.unchanged || BigInt(submitted.tick) >= BigInt(birth.tick)) return null;
    const { attempt } = await openWorkbookCorrectionTarget(read, correction);
    for (const entry of attempt.basis ?? []) erasureBasis.add(entry.id);
    const release = attempt.paper.assessmentRelease?.releaseRef;
    const item = attempt.paper.questions.find(q => q.id === correction.itemId);
    if (release?.id !== correction.paperId || item?.kind !== 'bank') return null;
    const paper = await read.fact(release.id, { mode: 'pinned', rev: release.rev });
    if (paper.type !== workbookPaperType || !sameWorkbookJson(workbookPaper(paper.value), attempt.paper)) return null;
    const question = await read.fact(factId(item.sourceQuestionRef.id), {
      mode: 'pinned',
      rev: item.sourceQuestionRef.rev,
      requirePurpose: 'teaching',
    });
    const recorded: RecordedCorrection = {
      source: witness(source, 'following'),
      originalQuestion: witness(question, 'pinned'),
      researchAuthorization: witness(grant, 'following'),
      frozenPaper: witness(paper, 'pinned'),
      admittedAt: birth.tick,
      correctedAt: correction.correctedAt,
    };
    const reopen = async (ref: { id: FactId }, p: string) =>
      p === researchPurpose ? grant : p === 'teaching' ? question : ref.id === id ? source : paper;
    return { recorded, reopen, erasureBasis: [...erasureBasis] };
  }).catch(error => {
    if (error instanceof WorkbookSourceMismatch) return null;
    throw error;
  });
}

async function unavailableVariantPoolReason(
  tx: ReadTransaction,
  question: { id: FactId; rev: FactSnapshot['ref']['rev'] },
): Promise<NotDispatched> {
  const edges = await workbookLinkCandidates(
    tx,
    knowledgeEdgeType,
    question,
    await readLearnerClock(tx),
    ['variant_of'],
    'unspoiled-variant',
  );
  const read = teachingRead(tx);
  for (const edge of edges) if (await whenAvailable(() => read.fact(edge.id, { mode: 'following' }))) return 'coverage_unknown';
  return 'no_unexposed_variant';
}

async function findUnexposedNumbersVariant(
  tx: ReadTransaction,
  originalQuestionId: FactId,
): Promise<{ readonly variantId: FactId; readonly edgeId: FactId } | null> {
  const matching = (
    await listLiveFacts(tx, {
      types: ['content.knowledgeEdge'],
      purpose: 'teaching',
      jsonField: ['kind', 'variant_of'],
      order: 'created_desc',
    })
  )
    .flatMap(({ id: edgeId, value }) => {
      const d = value as {
        from?: { sourceUse?: { id?: string } };
        to?: { sourceUse?: { id?: string } };
        variant?: { relation?: string; spoilsNext?: string };
      } | null;
      if (d?.variant?.relation !== 'numbers_only' || (d.variant.spoilsNext ?? 'none') !== 'none') return [];
      const fromId = d.from?.sourceUse?.id;
      const toId = d.to?.sourceUse?.id;
      const candidateId = fromId === originalQuestionId ? toId : toId === originalQuestionId ? fromId : undefined;
      return candidateId && candidateId !== originalQuestionId ? [{ edgeId, candidateId }] : [];
    })
    .slice(0, 12);
  if (!matching.length) return null;
  const exposed = new Set(
    (await listLiveFacts(tx, { types: [posttestIssuanceType] }))
      .map(r => r.value as { questionId?: string; variantQuestion?: { id?: string } } | null)
      .flatMap(d =>
        typeof (d?.questionId ?? d?.variantQuestion?.id) === 'string' ? [String(d?.questionId ?? d?.variantQuestion?.id)] : [],
      ),
  );
  const read = teachingRead(tx);
  for (const { edgeId, candidateId } of matching) {
    if (!exposed.has(candidateId) && (await readAvailable(() => read.fact(factId(candidateId), { mode: 'following' })))) {
      return { variantId: factId(candidateId), edgeId };
    }
  }
  return null;
}

export function createDefaultCorrectionAuthority(): CorrectionRetestAuthority {
  return {
    probe: async (tx, input) =>
      (await findUnexposedNumbersVariant(tx, input.correction.originalQuestion.id)) ? 'ready' : 'no_unexposed_variant',
    async issue(tx, input) {
      const found = await findUnexposedNumbersVariant(tx, input.correction.originalQuestion.id);
      if (!found) return 'no_unexposed_variant';
      const issuanceId = factId(
        stableId('correction-posttest', input.correction.source.id, String(input.correction.source.rev), found.variantId),
      );
      if (!(await factExists(tx, issuanceId))) {
        await tx.withLearnerWrite(tick =>
          applyFactWrites(
            tx,
            tick,
            [
              {
                kind: 'create',
                id: issuanceId,
                factType: posttestIssuanceType,
                purpose: [storagePurpose, 'teaching', 'background-research'],
                data: {
                  kind: 'correction_retest',
                  questionId: found.variantId,
                  edgeId: found.edgeId,
                  originalQuestionId: input.correction.originalQuestion.id,
                  correctionSourceId: input.correction.source.id,
                  through: input.through,
                } as Json,
              },
            ],
            { actor: 'companion', purpose: 'background-research', commandId: commandId(stableId('issue-correction-posttest', issuanceId)) },
            type => ({ type, schema: { parse: (v: Json) => v } }),
          ),
        );
      }
      return { issuanceId };
    },
  };
}

const dueCorrection = async (tx: ReadTransaction, spec: TodoSpec, settingsRevision: number, now: number) => {
  const basis = await readCorrection(tx, spec.sourceFactRev.id);
  return basis && (await correctionRetestDue(basis.reopen, basis.recorded, spec, settingsRevision, now))
    ? { correction: basis.recorded, through: new Date(spec.expiresAtMs).toISOString() }
    : null;
};
const deferredCorrection = (reason: NotDispatched, now: number): TodoDeferral => ({
  status: 'not_dispatched',
  reason,
  retryAtMs: now + 60_000,
});

async function registerCorrectionRetest(tx: DbTransaction, tick: Tick, id: FactId, settingsRevision: number, settingsFactId: FactId) {
  const basis = await readCorrection(tx, id);
  const now = Date.now();
  const plan = basis && (await scheduleCorrectionRetest(basis.reopen, basis.recorded, settingsRevision, now));
  return (
    plan &&
    emitTodo(tx, tick, plan.todo, now, async () => false, {
      deriver: correctionRetestDeriver,
      erasureBasis: basis.erasureBasis,
      settingsFactId,
    })
  );
}

async function eligibleCorrectionRetest(
  tx: ReadTransaction,
  spec: TodoSpec,
  settingsRevision: number,
  now: number,
  authority?: CorrectionRetestAuthority,
) {
  const input = await dueCorrection(tx, spec, settingsRevision, now);
  if (!input) return false;
  const outcome = authority ? await authority.probe(tx, input) : await unavailableVariantPoolReason(tx, input.correction.originalQuestion);
  return outcome === 'ready' ? true : deferredCorrection(outcome, now);
}

function executeCorrectionRetest(
  db: Db,
  ref: WorkRef,
  todoId: FactId,
  settingsCurrent: (tx: ReadTransaction, revision: number) => Promise<boolean>,
  authority?: CorrectionRetestAuthority,
) {
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    if ((await readReadyWork(tx, ref))?.deriver !== correctionRetestDeriver) return;
    const todo = await readTodo(tx, todoId);
    if (todo?.state !== 'dispatched') return;
    const now = Date.now();
    const input =
      (await settingsCurrent(tx, todo.spec.settingsRevision)) && (await dueCorrection(tx, todo.spec, todo.spec.settingsRevision, now));
    if (!input) {
      await cancelWork(host.boundDb(tx), ref);
      return;
    }
    const result = (await authority?.issue(tx, input)) ?? 'coverage_unknown';
    if (typeof result === 'string') {
      await tx.withLearnerWrite(() => deferDispatchedTodo(tx, ref, todo, deferredCorrection(result, now), now));
    } else if (
      (await createCommandReadContext(tx, storagePurpose).fact(result.issuanceId, { mode: 'following' })).type !== posttestIssuanceType ||
      Date.now() >= todo.spec.expiresAtMs ||
      !(await tx.withLearnerWrite(tick => completeTodo(tx, tick, ref, todo, result.issuanceId)))
    ) {
      throw new Error('订正后测发放已失效。');
    }
  });
}

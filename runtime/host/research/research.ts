import { schedule_agent_job, backgroundBlock, quietReason } from './schedule-agent-job.ts';
import { extractJsonObject } from '@mangekyo/executor-agent-platform';
import { generateResearchDraft, runResearchStage } from '@mangekyo/teaching/skills/research-draft-skill';
import { startOrWakeCoordinator, withActivityProgressPulse } from '@mangekyo/temporal';
import type { FactRevisionBasis } from '@mangekyo/kernel';
import {
  commandId, createAuthorizedFactReader, createCommandHandler, createCommandReadContext, createPropagationHooks,
  factId, learnerId, listWorkByFamily, listWorkRows, lockLearner, readFactsWithRevs, readLearnerClock, withLearnerLock,
  expireResearchAnalysis, runEffect, acknowledgeStartedWork, bindWorkPayload, cancelWork, failWork, finishWork, readReadyWork, readWork,
  cancelResearchTodos, checkTodoTriggers, completeTodo, deferDispatchedTodo, emitTodo,
  readLatestTodoUnavailable, readTodo, recordTodoEvent, rememberTodoUnavailable, saveFactWatermark, todoSlot,
  type BusWitness, type CommandHooks, type Db, type DbTransaction, type FactId, type FactSnapshot, type Json, type LoadedModule,
  type ReadContext, type ReadTransaction, type Tick, type TodoDeferral, type TodoSpec, type WorkRef, type WorkRequest,
} from '@mangekyo/kernel/host-api';
import { readActivitySubmissionBirth, workbookLinkCandidates } from '@mangekyo/module-activity/views/evidence-read';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { workbookBankPaperId } from '@mangekyo/module-activity/views/workbook-operations';
import {
  sameWorkbookJson, setWorkbookResearchUse, workbookAttempt, workbookAttemptType,
  workbookPaper, workbookPaperType, WorkbookSourceMismatch,
} from '@mangekyo/module-activity/views/workbook-values';
import { memoWorkbookFacts } from '@mangekyo/module-activity/views/workbook-context-read';
import { openWorkbookCorrectionTarget } from '@mangekyo/module-activity/views/workbook-correction';
import { recordWorkbookCorrection, workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { activityEvidenceTypes, turnEvidenceType } from '@mangekyo/module-companion/views/activity-evidence';
import {
  projectReviewTodo, researchDecision, reviewAction, reviewGoal, type TriageSnapshot,
} from '@mangekyo/module-companion/views/research-triage-policy';
import {
  allowRetentionReview, configureResearch, defaultResearchPace, isWorksheetProfile, publishWorksheet,
  ResearchBasisChanged, researchDailyBudgetUsd, researchEnabled, researchPace, researchPurpose, researchRetentionDays,
  researchSettingsType, researchWorksheetType, retentionReviewPermission, retentionReviewPermissionType, worksheetDraft,
} from '@mangekyo/module-companion/views/research';
import { extractorProfile } from '@mangekyo/module-companion/views/understanding';
import {
  planReview, readEligibleReview, reviewDedupKey,
} from '@mangekyo/module-companion/views/worksheet-policy';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { correctionRetestDue, scheduleCorrectionRetest, type RecordedCorrection } from '@mangekyo/module-learner/views/correction-check';
import goal from '@mangekyo/module-plan/facts/goal';
import task from '@mangekyo/module-plan/facts/organizer-task';
import { carryRubricAssessments } from '../core/workbook-assessment-read.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { clientRequest, RequestError, resolveAuthorizedProvider, runAuthorizedModelRoute } from '../core/endpoint-kit.ts';
import { stableId, storageRead, studioHost, teachingRead } from '../core/identity.ts';
import { readMissedPosttest } from '../knowledge/learner-radar.ts';
import { eligibleExtraction } from '../knowledge/understanding-read.ts';
import { openFacultyBudget, readFacultyStatus } from './faculty-budget.ts';
import { enqueueFacultyWake, facultyEvents, readFacultyAttempt } from './faculty-wake.ts';
import { findResearchReviewWork, listResearchDeltas, listResearchReviewAttempts, readGrantedCorrectionBirth } from './research-reads.ts';
import { inspectQuestion, loadExposedQuestionIds } from '../knowledge/iqdb.ts';
import { openKnowledgeEdge } from '../knowledge/source-read.ts';
import { purposeAllows } from './research-shared.ts';
import {
  activeRetentionReview, readWorksheet, readWorksheetById, retentionReviewAnchor,
  reviewAccess, reviewMaterialAvailable, workbookSource, worksheetPublication,
} from './research-sources.ts';
import {
  currentResearchSettings as settings, initialResearchSettings, researchReader, retentionReviewPermissionId,
  settingsId, whenAvailable,
} from '../knowledge/research-settings.ts';
import {
  discoverUnderstandingTodos, newResearchWatermark, openUnderstandingExtraction,
  readResearchForeground, type UnderstandingTransport,
} from './research-understanding.ts';

export { researchDecision, reviewGoal };

export { facultyWakeSlot, readFacultyAttempt } from './faculty-wake.ts';

const wakeSlot = 'companion.researchWake';
const wake = { slotType: wakeSlot, slotKey: settingsId, deriver: 'studio/research-wake-v1' };
const idleRecheckMs = 60_000;
const RETRY_SHEET_LIFETIME_MS = 86_400_000;
const RECENT_WINDOW = 8;
const DETAIL_LIMIT = 4;
const allowsResearch = (fact: { purpose: readonly string[] }) => fact.purpose.includes(researchPurpose);

async function updateSettings<T>(action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof Error && /Fact revision conflict|Fact already exists|Command ID already used/.test(error.message))
      throw new RequestError(409, '教研设置或原作用途已更新，请重新核对。');
    throw error;
  }
}

function researchSettingInput(input: Record<string, unknown>, minimum: number, field: 'enabled' | 'allowed') {
  const { revision } = input;
  const value = input[field];
  if (typeof value !== 'boolean' || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < minimum)
    throw new RequestError(400, '请提交明确的教研开关和原版本。');
  return { requestId: clientRequest(input.requestId), revision, value };
}

export function openResearch(
  db: Db,
  activity: LoadedModule,
  companion: LoadedModule,
  understandingTransport?: UnderstandingTransport,
  correctionAuthority?: CorrectionRetestAuthority,
  carePause?: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> },
  facultySettings: {
    fallbackBudgetUsd?: number;
    loadProvider?: NonNullable<Parameters<typeof resolveAuthorizedProvider>[0]>['loadProvider'];
  } = {},
) {
  const host = studioHost(db);
  const held = (tx: ReadTransaction, now = Date.now()) => carePause?.paused(tx, now) ?? Promise.resolve(false);
  const extract = openUnderstandingExtraction(db, companion, understandingTransport);
  const settingsCurrent = async (tx: ReadTransaction, revision: number) => {
    const current = await settings(tx);
    return current?.enabled === true && current.revision === revision && !(await backgroundBlock(tx));
  };
  const hooks: CommandHooks = createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      await carryRubricAssessments(tx, tick, changes);
      for (const change of changes) {
        if (change.factType === researchSettingsType) {
          await cancelResearchTodos(tx);
          await expireResearchAnalysis(tx, Date.now(), (await settings(tx))?.retentionDays ?? initialResearchSettings().retentionDays);
          await schedule_agent_job.wake(tx, tick, wake);
          if ((await settings(tx))?.enabled) await enqueueFacultyWake(tx, tick, facultyEvents.settings, settingsId);
        } else if (
          (change.factType === workbookAttemptType || change.factType === retentionReviewPermissionType) &&
          (await settings(tx))?.enabled
        ) {
          await schedule_agent_job.wake(tx, tick, wake);
          if (change.factType === workbookAttemptType && change.kind === 'set_purpose' && !(await held(tx)) &&
              await readFacultyAttempt(tx, change.ref.id)) {
            await enqueueFacultyWake(tx, tick, facultyEvents.attempt, change.ref.id);
            if ((await readFacultyAttempt(tx, change.ref.id, facultyEvents.assessed))?.mistakes)
              await enqueueFacultyWake(tx, tick, facultyEvents.assessed, change.ref.id);
          }
        }
      }
    },
  });
  const handle = host.boundHandler([activity, companion], hooks);
  const runLearnerCmd = (
    type: string, keyParts: readonly string[], input: Json, cmdPurpose = researchPurpose, tx?: DbTransaction,
  ) =>
    (tx ? host.boundHandler([activity, companion], hooks, tx) : handle)({
      actor: 'learner', purpose: cmdPurpose, type, id: commandId(stableId(...keyParts)), input,
    });

  const read = async () => {
    const provider = await resolveAuthorizedProvider({ task: 'background', background: true, loadProvider: facultySettings.loadProvider });
    return host.snapshot(async tx => {
      const current = await settings(tx);
      const defaults = initialResearchSettings();
      return {
        enabled: current?.enabled ?? true,
        revision: current?.revision ?? 0,
        pace: current?.pace ?? defaultResearchPace,
        retentionDays: current?.retentionDays ?? defaults.retentionDays,
        jitPrep: current?.jitPrep ?? defaults.jitPrep,
        ...await readFacultyStatus(tx, current, facultySettings.fallbackBudgetUsd ?? 0, provider, Date.now()),
      };
    });
  };

  const permission = (paperId: string, attemptId: string) =>
    host.snapshot(async tx => {
      const fact = await workbookSource(tx, paperId, attemptId);
      const paper = await whenAvailable(() => storageRead(tx).fact(factId(paperId), { mode: 'following' }));
      return {
        paperId, attemptId, allowed: allowsResearch(fact), revision: fact.ref.rev,
        teaching: purposeAllows(fact.purpose, 'teaching'),
        ...(paper?.type === workbookPaperType && {
          paperRev: paper.ref.rev, paperTeaching: purposeAllows(paper.purpose, 'teaching'),
          canGrantTeaching: sameWorkbookJson(workbookPaper(paper.value), workbookAttempt(fact.value).paper),
          canEditTeaching: !paper.purpose.includes('all') && !fact.purpose.includes('all'),
        }),
      };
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
    const created = changes.find(c => c.factType === workbookAttemptType && c.kind === 'create');
    if (!correction && !created) return;
    const current = await settings(tx);
    if (!current?.enabled) return;
    if (correction && (await registerCorrectionRetest(tx, tick, correction.ref.id, current.revision, settingsId)))
      await schedule_agent_job.wake(tx, tick, wake);
    if (!created) return;
    const fact = await whenAvailable(() => researchReader(tx).fact(created.ref.id, { mode: 'pinned', rev: created.ref.rev }));
    if (!fact || !allowsResearch(fact)) return;
    if (!(await held(tx))) await enqueueFacultyWake(tx, tick, facultyEvents.attempt, created.ref.id);
    await recordTodoEvent(tx, tick, { type: 'on_attempt_submitted', subject: workbookAttempt(fact.value).paperId });
    await schedule_agent_job.wake(tx, tick, wake);
  };

  const activityChanged: CommandHooks['onFactsChanged'] = async (tx, tick, changes) => {
    if (!extract) return;
    for (const { factType, kind, ref } of changes) {
      if (factType === turnEvidenceType || kind === 'retract') continue;
      if (!activityEvidenceTypes.includes(factType) &&
          !(kind === 'set_purpose' && [workbookPaperType, workspaceEntryType].includes(factType))) continue;
      if (factType === intakeFactType) {
        const doc = await whenAvailable(() => researchReader(tx).fact(ref.id, { mode: 'following' }));
        if (!doc || (doc.purpose.includes('teaching') && intakeDocument(doc.value).purposePreset === 'save_only')) continue;
      }
      if ((await settings(tx))?.enabled) await schedule_agent_job.wake(tx, tick, wake);
      return;
    }
  };

  const turnCompleted = async (tx: DbTransaction, tick: Tick, id: string) => {
    if (
      extract &&
      (await settings(tx))?.enabled &&
      (await whenAvailable(() => researchReader(tx).fact(factId(id), { mode: 'following' })))
    )
      await schedule_agent_job.wake(tx, tick, wake);
  };

  const assessmentCompleted = async (tx: DbTransaction, tick: Tick, attemptId: FactId) => {
    if (!(await settings(tx))?.enabled || (await held(tx))) return;
    const assessed = await readFacultyAttempt(tx, attemptId, facultyEvents.assessed);
    if (assessed?.mistakes) await enqueueFacultyWake(tx, tick, facultyEvents.assessed, attemptId);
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
          if ((await held(tx, now)) || (await backgroundBlock(tx)))
            return { status: 'waiting', recheckAtMs: now + idleRecheckMs } as const;
          const recipient = understandingTransport?.maySend;
          const eligible = async (spec: TodoSpec) =>
            (await (extract && spec.workerProfile === extractorProfile
              ? eligibleExtraction(tx, spec, recipient)
              : eligibleBasis(tx, spec, settingsId))) !== null;
          const due = await checkTodoTriggers(
            tx, now,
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
            const intent = await prepareResearchTriage(tx, watermark.reviewed, current.revision, now, eligible);
            if (intent) {
              const todo = await planReview(reviewAccess(tx), intent);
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
    read, permission, retentionReview, workbookChanged, activityChanged, turnCompleted, assessmentCompleted, advance,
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
      if (input.dailyBudgetUsd !== undefined) {
        try {
          choices.dailyBudgetUsd = researchDailyBudgetUsd(input.dailyBudgetUsd);
        } catch (error) {
          throw new RequestError(400, (error as Error).message);
        }
        if (choices.dailyBudgetUsd > 0 && input.confirmPaidResearch !== true)
          throw new RequestError(400, '请确认允许后台整理使用付费模型。');
        if (input.confirmPaidResearch === true) choices.confirmPaidResearch = true;
      }
      await updateSettings(() =>
        runLearnerCmd(configureResearch, ['configure-research', requestId], { id: settingsId, revision, enabled, ...choices }),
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
          await runLearnerCmd(
            allowRetentionReview, ['allow-retention-review', key, requestId],
            { id: retentionReviewPermissionId(key), revision, permission: { key, resultId, allowed } },
            researchPurpose, tx,
          );
        }),
      );
      return retentionReview(key);
    },
    async allow(paperId: string, attemptId: string, input: Record<string, unknown>) {
      const { requestId, revision, value: allowed } = researchSettingInput(input, 1, 'allowed');
      await permission(paperId, attemptId);
      const receipt = await whenAvailable(() =>
        updateSettings(() =>
          runLearnerCmd(
            setWorkbookResearchUse, ['workbook-research-use', attemptId, requestId],
            { paperId, attemptId, revision, allowed }, storagePurpose,
          ),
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
        await runLearnerCmd(
          configureResearch, ['research-default', settingsId],
          { id: settingsId, revision: 0, enabled: true, ...initialResearchSettings() },
        ).catch(async (error: unknown) => {
          if (!(await host.snapshot(settings))) throw error;
        });
      }
      await host.tx(async tx => {
        if (!(await settings(tx))?.enabled) return;
        await lockLearner(tx, tx.learner);
        if (!(await settings(tx))?.enabled) return;
        const pending = await listWorkRows(tx, { slotTypes: [wakeSlot], states: ['ready'], outboxState: 'pending', limit: 1 });
        if (!pending.length) await tx.withLearnerWrite(tick => schedule_agent_job.wake(tx, tick, wake));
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
      if (signal.aborted || await host.snapshot(tx => backgroundBlock(tx))) {
        await cancelWork(db, ref);
        return true;
      }
      if (work.deriver === extractorProfile) {
        if (extract) await extract(ref, todoId, settingsCurrent, signal);
        else await cancelWork(db, ref);
        return true;
      }
      if (work.deriver === correctionRetestDeriver) {
        await executeCorrectionRetest(db, ref, todoId, settingsCurrent, correctionAuthority);
        return true;
      }
      return executeWorksheet(
        db, companion, ref, todoId, settingsId, wake, signal,
        async tx => !(await held(tx)) && !(await backgroundBlock(tx)), facultySettings.fallbackBudgetUsd ?? 0,
      );
    },
  };
}

// 本地分流只消费发现信号、已核实的候选和在途任务，不组装模型请求。
async function hasReviewSignal(tx: ReadTransaction, reviewed: Tick) {
  const { rows } = await listResearchDeltas(
    tx, reviewed, researchSettingsType, workbookAttemptType, researchWorksheetType,
    goal.type, task.type, researchPurpose, DETAIL_LIMIT, retentionReviewPermissionType,
  );
  const read = researchReader(tx);
  let discovery = false;
  let hasEvent = false;
  for (const row of rows) {
    if (row.type === researchWorksheetType) {
      const worksheet = (await readWorksheetById(tx, factId(row.id)))?.worksheet;
      if (!worksheet || !('todoId' in worksheet) || !worksheet.digest) continue;
      const todo = await readTodo(tx, worksheet.todoId);
      if (todo?.state === 'completed' && todo.resultId === worksheet.id) discovery = hasEvent = true;
      continue;
    }
    const fact = await whenAvailable(() => read.fact(factId(row.id), { mode: 'following' }));
    if (!fact || !allowsResearch(fact)) continue;
    if (row.type !== goal.type && row.type !== task.type) discovery = true;
    if (row.type !== retentionReviewPermissionType || await activeRetentionReview(tx, fact)) hasEvent = true;
    if (row.type === workbookAttemptType) workbookAttempt(fact.value);
  }
  // 失效的后测许可本身不能充当事件，仍需可读取的前台摘要。
  return discovery && (hasEvent || (await readResearchForeground(tx, reviewed)).events.length > 0);
}

async function nextReviewIntent(tx: ReadTransaction, settingsRevision: number, now: number): Promise<TodoSpec | undefined> {
  const { rows } = await listResearchReviewAttempts(
    tx, workbookAttemptType, researchPurpose, RECENT_WINDOW, true, retentionReviewPermissionType,
  );
  const read = researchReader(tx);
  let intent: TodoSpec | undefined;
  for (const row of rows) {
    if (intent && !row.recent) break;
    const id = factId(row.id);
    const fact = await whenAvailable(() => read.fact(id, { mode: 'following' }));
    if (!fact) continue;
    const retention = fact.type === retentionReviewPermissionType;
    if (retention && !(await activeRetentionReview(tx, fact))) continue;
    const attempt = retention ? undefined : workbookAttempt(fact.value);
    if (intent) continue;
    const anchor = retention ? retentionReviewAnchor : attempt?.feedback.find(item => item.result === 'incorrect')?.questionId;
    if (!anchor || (attempt && !(await reviewMaterialAvailable(tx, attempt.paper)))) continue;
    const sourceFactRev = { id, revision: fact.ref.rev, accessEpoch: fact.accessEpoch, anchor };
    const dedupKey = reviewDedupKey(sourceFactRev);
    const pub = await worksheetPublication(tx, id, fact.ref.rev, fact.accessEpoch);
    const work = await findResearchReviewWork(tx, pub.factId, dedupKey, JSON.stringify(sourceFactRev), String(settingsRevision));
    if (work.rowCount) continue;
    intent = {
      dedupKey, workerProfile: 'deterministic_compute', trigger: { kind: 'immediate' }, goal: reviewGoal,
      refs: [], sourceFactRev, settingsRevision, autonomyTier: 1, budgetCap: 0, expiresAtMs: now + RETRY_SHEET_LIFETIME_MS,
    };
  }
  return intent;
}

async function prepareResearchTriage(
  tx: ReadTransaction, reviewed: Tick, settingsRevision: number, now: number, eligible: (spec: TodoSpec) => Promise<boolean>,
) {
  if (!(await hasReviewSignal(tx, reviewed))) return;
  const intent = await nextReviewIntent(tx, settingsRevision, now);
  if (!intent) return;
  const { rows } = await listWorkByFamily(tx, {
    families: ['todo'], states: ['pending', 'ready', 'waiting'], limit: RECENT_WINDOW, order: 'registered',
  });
  const todos: Record<string, Json> = {};
  for (const { slot_key } of rows) {
    const todo = await readTodo(tx, slot_key);
    if (todo && (await eligible(todo.spec))) todos[todo.id] = projectReviewTodo(todo);
  }
  const source = intent.sourceFactRev;
  const snapshot: TriageSnapshot = {
    facts: { [source.id]: { id: source.id, rev: source.revision, accessEpoch: source.accessEpoch } },
    todos, events: {}, inventory: {}, forecasts: {}, memos: {}, work: {}, signals: {},
    chain: null, budget: { remaining: 0 },
  };
  return researchDecision({ snapshot, action: reviewAction(source.id) }) === 'review' ? intent : undefined;
}

const eligibleBasis = (tx: ReadTransaction, spec: TodoSpec, settingsFactId: FactId) =>
  whenAvailable(() => readEligibleReview(reviewAccess(tx), spec, settingsFactId));

async function worksheetView(tx: ReadTransaction, source: FactSnapshot | null, settingsRevision?: number) {
  const worksheet = (source && (await readWorksheet(tx, source)))?.worksheet ?? null;
  if (worksheet || !source || !allowsResearch(source) || settingsRevision === undefined) return { worksheet };
  const reason = await readLatestTodoUnavailable(
    tx, reviewDedupKey({ id: source.ref.id, revision: source.ref.rev, accessEpoch: source.accessEpoch }), settingsRevision,
  );
  return { worksheet, ...(reason === 'model_unavailable' && { failure: reason }) };
}

const sameAttachmentBasis = (left: readonly FactRevisionBasis[], right: readonly FactRevisionBasis[]) =>
  left.length === right.length && left.every((e, i) => e.id === right[i]?.id && e.rev === right[i]?.rev && e.epoch === right[i]?.epoch);

function isResearchBasisChanged(error: unknown): boolean {
  for (let i = 0; i < 10 && error instanceof Error; i++, error = error.cause) {
    if (error instanceof ResearchBasisChanged) return true;
  }
  return false;
}

function invokeWorksheetModelCall(
  db: Db, workScope: { learner: ReturnType<typeof learnerId> }, ref: WorkRef, todoId: FactId,
  attemptId: FactId, sourceIds: readonly FactId[], signal: AbortSignal, check: (tx: ReadTransaction) => Promise<void>,
  fallbackUsd: number, reserve: ReturnType<typeof openFacultyBudget>['reserve'],
) {
  return (stage: string, instructions: string, input: string) =>
    runAuthorizedModelRoute(
      'preparation',
      async (resolution, audit) => {
        const authorize = async (tx: ReadTransaction) => {
          signal.throwIfAborted();
          await check(tx);
          await resolution.authorize?.();
          for (const sourceId of sourceIds) {
            const source = await researchReader(tx).fact(sourceId, { mode: 'following' });
            if (!purposeAllows(source.purpose, 'teaching') || !resolution.maySend(source))
              throw new ResearchBasisChanged('教研来源未获教学授权。');
          }
        };
        const route = audit(undefined);
        const effect = await runEffect(
          db,
          {
            learner: workScope.learner, ownerKind: 'derivation', ownerId: attemptId,
            stepKey: route.fallbackHop ? [todoId, stage, route.servedRouteId].join(':') : `${todoId}:${stage}`,
            label: 'research-worker-v1', input: { stage, instructions, input }, payloadWork: ref,
          },
          (providerEffectId, checkDispatch) =>
            db
              .tx(workScope, async tx => {
                await checkDispatch(tx);
                await authorize(tx);
                const budgeted = fallbackUsd > 0 || (await settings(tx))?.dailyBudgetUsd !== undefined;
                const response = runResearchStage(stage, instructions, input, {
                  provider: resolution.provider, requestId: providerEffectId, timeoutMs: 60_000, signal,
                  ...(budgeted && {
                    transport: schedule_agent_job.budget(db, 100, reserve)(
                      resolution.provider.activeProviderId, () => studioHost(db).snapshot(authorize),
                    ),
                  }),
                });
                void response.catch(() => {});
                return { response };
              })
              .then(async ({ response }) => {
                const { output, usage } = await response;
                return { content: JSON.stringify(output), usage, servedModelAudit: audit(usage.reportedModel) };
              }),
          authorize,
        );
        if (effect.kind !== 'done' || !effect.result) throw new ResearchBasisChanged('教研模型未给出确定回执。');
        const saved = effect.result as { content?: unknown; usage?: { reportedModel?: string } };
        const content = typeof effect.result === 'string' ? effect.result : saved.content;
        const result = typeof content === 'string' && extractJsonObject(content);
        if (!result) throw new ResearchBasisChanged('教研模型未给出确定回执。');
        return { result, ...(saved.usage?.reportedModel ? { servedModel: saved.usage.reportedModel } : {}) };
      },
      { signal },
    );
}

async function executeWorksheet(
  db: Db, companion: LoadedModule, ref: WorkRef, todoId: FactId, settingsFactId: FactId,
  wakeReq: WorkRequest, signal: AbortSignal, foregroundIdle: (tx: ReadTransaction) => Promise<boolean>, fallbackUsd: number,
) {
  const workScope = { learner: learnerId(ref.learner) };
  const prepared = await withLearnerLock(db, workScope, async tx => {
    const todo = (await readReadyWork(tx, ref)) ? await readTodo(tx, todoId) : null;
    const eligible = todo?.state === 'dispatched' ? await eligibleBasis(tx, todo.spec, settingsFactId) : null;
    if (!todo || !eligible) return null;
    const { attemptId, revision, accessEpoch } = eligible.basis.source;
    const publication = await worksheetPublication(tx, attemptId, revision, accessEpoch);
    return (await bindWorkPayload(tx, ref, eligible.sourceIds, publication)) ? ({ todo, publication, ...eligible } as const) : null;
  });
  if (!prepared) {
    await cancelWork(db, ref);
    return true;
  }
  const { todo, evidence, retention, publication: { factId: id, commandId: pubCommandId } } = prepared;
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
  let draft;
  try {
    draft = hasModel
      ? await schedule_agent_job.execute(db, {
          skillId: effectiveProfile, basisDigest: JSON.stringify(prepared.basis), signal, check,
        }, active => {
          const call = invokeWorksheetModelCall(
            db, workScope, ref, todoId, prepared.basis.source.attemptId, prepared.sourceIds, active, check,
            fallbackUsd, openFacultyBudget(db, fallbackUsd).reserve,
          );
          return withActivityProgressPulse(async () =>
            worksheetDraft(await generateResearchDraft(effectiveProfile, JSON.stringify({ source: evidence }), call)), { signal: active });
        })
      : {
          title: retention ? '独立后测复习单' : `第 ${evidence?.questionNumber ?? 1} 题复习单`,
          steps: ['遮住参考解答，独立重做一遍。', '对照原作与参考思路，标出最早出现偏差的步骤。', '换一道同类题，再检查这个步骤。'],
        };
  } catch (error) {
    if (signal.aborted || quietReason(error)) {
      await cancelWork(db, ref);
      return true;
    }
    if (isResearchBasisChanged(error)) return unavailable();
    throw error;
  }
  const propagation = createPropagationHooks([]);
  const publish = createCommandHandler(db, {
    modules: [companion],
    hooks: {
      async onFactsChanged(tx, tick, changes) {
        await propagation.onFactsChanged(tx, tick, changes);
        const current = await liveStill(tx);
        if (signal.aborted || !current || !(await foregroundIdle(tx)) ||
            !(await readReadyWork(tx, ref)) || !(await completeTodo(tx, tick, ref, current, id)))
          throw new ResearchBasisChanged('工作单已失效。');
        await schedule_agent_job.wake(tx, tick, wakeReq);
      },
    },
  });
  const receipt = await whenAvailable(() =>
    publish({
      ...workScope, actor: 'companion', purpose: researchPurpose, type: publishWorksheet, id: pubCommandId,
      input: {
        id, todoId, basis: prepared.basis, draft,
        ...(prepared.attachmentBasis.length ? { attachmentBasis: prepared.attachmentBasis } : {}),
        references: todo.spec.refs.map(({ id: refId, revision, accessEpoch, anchor }) => ({
          id: refId, revision, accessEpoch, anchor: anchor!,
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
    const grant = await createAuthorizedFactReader(tx, researchPurpose, allowsResearch).fact(correction.attempt.id, { mode: 'following' });
    if (grant.type !== workbookAttemptType || grant.ref.rev !== correction.attempt.rev || grant.accessEpoch !== correction.accessEpoch)
      return null;
    const { rows: [birth] } = await readGrantedCorrectionBirth(
      tx, id, recordWorkbookCorrection, grant.ref.id, grant.ref.rev, setWorkbookResearchUse,
    );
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
      mode: 'pinned', rev: item.sourceQuestionRef.rev, requirePurpose: 'teaching',
    });
    const recorded: RecordedCorrection = {
      source: witness(source, 'following'), originalQuestion: witness(question, 'pinned'),
      researchAuthorization: witness(grant, 'following'), frozenPaper: witness(paper, 'pinned'),
      admittedAt: birth.tick, correctedAt: correction.correctedAt,
    };
    const reopen = async (ref: { id: FactId }, p: string) =>
      p === researchPurpose ? grant : p === 'teaching' ? question : ref.id === id ? source : paper;
    return { recorded, reopen, erasureBasis: [...erasureBasis] };
  }).catch(error => {
    if (error instanceof WorkbookSourceMismatch) return null;
    throw error;
  });
}

type PracticeQuestion = Pick<BusWitness, 'id' | 'rev'>;

async function findCorrectionPractice(tx: ReadTransaction, { correction }: ScheduledCorrection) {
  const { originalQuestion: original, source } = correction;
  if (source.learner !== tx.learner || original.learner !== tx.learner || source.type !== workbookCorrectionType)
    return 'coverage_unknown' as const;
  const question = await whenAvailable(() => teachingRead(tx).fact(original.id, { mode: 'following' }));
  if (!question || question.type !== original.type || question.ref.rev !== original.rev || question.accessEpoch !== original.accessEpoch)
    return 'coverage_unknown' as const;
  const edges = await workbookLinkCandidates(tx, knowledgeEdgeType, { id: original.id, rev: original.rev },
    await readLearnerClock(tx), ['variant_of'], 'unspoiled-variant');
  if (!edges.length) return 'no_unexposed_variant' as const;
  const requestId = stableId('correction-practice', source.id, String(source.rev));
  const paperId = workbookBankPaperId(requestId);
  const exposed = new Set(await loadExposedQuestionIds(tx));
  // A private workbook also rules out a fresh offer. Its contents never leave this transaction.
  let previous: string | undefined;
  for (const paper of await readFactsWithRevs(tx, { types: [workbookPaperType], purpose: storagePurpose })) {
    for (const item of workbookPaper(paper.data).questions) {
      if (paper.id === paperId) previous = item.sourceQuestionRef?.id;
      else if (item.sourceQuestionRef) exposed.add(item.sourceQuestionRef.id);
    }
  }
  let unknown = false;
  for (const edge of edges) {
    const link = await openKnowledgeEdge(tx, edge.id, { recipient: 'workspace', purpose: 'teaching', maySend: () => true });
    if (!link?.value.verification) { unknown = true; continue; }
    const { from, to, variant } = link.value;
    if (variant?.relation !== 'numbers_only' || variant.spoilsNext !== 'none') continue;
    const [anchor, other] = from.fact.id === original.id ? [from.fact, to.fact] : [to.fact, from.fact];
    if (anchor.id !== original.id || anchor.rev !== original.rev || other.id === original.id || other.type !== original.type) continue;
    if (previous ? previous !== other.id : exposed.has(other.id)) continue;
    const current = await whenAvailable(() => teachingRead(tx).fact(factId(other.id), { mode: 'following' }));
    if (!current || current.ref.rev !== other.rev ||
        (await inspectQuestion(tx, current.ref.id, current.ref.rev))?.public.status !== 'release_ready') {
      unknown = true;
      continue;
    }
    return { requestId, question: { id: current.ref.id, rev: current.ref.rev } };
  }
  return unknown ? 'coverage_unknown' as const : 'no_unexposed_variant' as const;
}

export function createDefaultCorrectionAuthority(
  issue: (tx: DbTransaction, requestId: string, question: PracticeQuestion) => Promise<{ id: FactId }>,
): CorrectionRetestAuthority {
  return {
    async probe(tx, input) {
      const offer = await findCorrectionPractice(tx, input);
      return typeof offer === 'string' ? offer : 'ready';
    },
    async issue(tx, input) {
      const offer = await findCorrectionPractice(tx, input);
      if (typeof offer === 'string') return offer;
      const paper = await issue(tx, offer.requestId, offer.question);
      return { issuanceId: paper.id };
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
  status: 'not_dispatched', reason, retryAtMs: now + 60_000,
});

async function registerCorrectionRetest(tx: DbTransaction, tick: Tick, id: FactId, settingsRevision: number, settingsFactId: FactId) {
  const basis = await readCorrection(tx, id);
  const now = Date.now();
  const plan = basis && (await scheduleCorrectionRetest(basis.reopen, basis.recorded, settingsRevision, now));
  return (
    plan &&
    emitTodo(tx, tick, plan.todo, now, async () => false, {
      deriver: correctionRetestDeriver, erasureBasis: basis.erasureBasis, settingsFactId,
    })
  );
}

async function eligibleCorrectionRetest(
  tx: ReadTransaction, spec: TodoSpec, settingsRevision: number, now: number, authority?: CorrectionRetestAuthority,
) {
  const input = await dueCorrection(tx, spec, settingsRevision, now);
  if (!input) return false;
  const outcome = authority ? await authority.probe(tx, input) : 'coverage_unknown';
  return outcome === 'ready' ? true : deferredCorrection(outcome, now);
}

function executeCorrectionRetest(
  db: Db, ref: WorkRef, todoId: FactId,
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
      (await createCommandReadContext(tx, storagePurpose).fact(result.issuanceId, { mode: 'following' })).type !== workbookPaperType ||
      Date.now() >= todo.spec.expiresAtMs ||
      !(await tx.withLearnerWrite(tick => completeTodo(tx, tick, ref, todo, result.issuanceId)))
    ) {
      throw new Error('订正后测发放已失效。');
    }
  });
}

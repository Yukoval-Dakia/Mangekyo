import { offeringTools } from '../research/offering-tools.ts';
import { createToolError } from '@mangekyo/contracts/tool-error';
import { readShadowRecollection } from '../knowledge/shadow-observations.ts';
import { queryLearnerModel } from '@mangekyo/executor-memory-engine/dialectic';
import {
  executeExternalSourceRead, externalSourceReadDefinition, externalSourceReadToolName, externalSourceReadWriteKeys,
} from '@mangekyo/teaching/external-source-read-tool';
import {
  adaptWorkspaceResult, learningHostDefinitions, learningToolFallback, toolFailure, workspaceToolAliases,
  type LearningTools, type PersistedCalcArtifact,
} from '@mangekyo/teaching/learning-tools';
import { learningPythonReadLabel, questionExposureReceiptVersion } from '@mangekyo/teaching/question-read-receipts';
import { canonicalJsonString, parseManifest, revalidateManifest } from '@mangekyo/kernel';
import {
  commandId, factId, isFactUnavailable, listLiveFactRows, readAvailable, readFactCollection, readLearnerClock, recordLocalRead,
  snapshotFactReaders, type Db, type FactSnapshot, type Json, type JsonObject, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { factSubmittedAt } from '@mangekyo/module-activity/views/today-values';
import { studyRecordType, studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { isUlid, tryOr } from '@mangekyo/module-activity/views/validation';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { workspaceInput } from '@mangekyo/module-activity/views/workspace-entry-values';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { memoryRetrieveQuery } from '@mangekyo/module-companion/views/belief';
import { ClaimInputError } from '@mangekyo/module-companion/views/claim';
import { truncateCodepoints } from '@mangekyo/module-companion/views/recall-budget';
import {
  recallSections, type ContextBundle, type MemoryIntent, type RecallSection, type RegionPage,
} from '@mangekyo/module-companion/views/recall-packet';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import rule from '@mangekyo/module-plan/facts/rule';
import { examClock } from '@mangekyo/module-plan/views/campaign-and-micro';
import { orderedExams } from '@mangekyo/module-plan/views/exam-taper';
import { emptyRollingLoadDay, projectRollingLoadSignal } from '@mangekyo/module-plan/views/rolling-load';
import { planRuleType, type PlanRule } from '@mangekyo/module-plan/views/rules';
import {
  buildHomeworkTriage, parseHomeworkTriageInput, parseStormDeclaration, StormDeclarationError,
} from '@mangekyo/module-plan/views/school-copilot';
import { extractTodaySignalsFromC5 } from '@mangekyo/module-plan/views/today-c5-signals';
import { isoDayAt } from '@mangekyo/module-plan/views/today-extras';
import { DAY_MS, dayDistance } from '@mangekyo/module-plan/views/validation';
import {
  enrichMountArgsWithCalcBindings, persistTurnCalcArtifacts, resolveSavePageWithCalcArtifacts,
} from '../classroom-workbook/presentation-store.ts';
import { todaySettings } from '../core/activity-requests.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import { confirmExternalSourceRead, createExternalSourceReader, type ExternalSourceHost } from '../core/external-source-host.ts';
import { purpose, stableId, storageRead, studioHost, studioLearner, studioModule, toWitness } from '../core/identity.ts';
import { readOwnStudyTurn, readTeachingTurn } from '../core/reading.ts';
import { executeStudyMethodTool } from '../core/study-method.ts';
import { createLearnerContextAssembler } from '../knowledge/learner-context.ts';
import { teachingRecipient } from '../knowledge/context-focus.ts';
import { questionReceiptsCurrent, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { verifyRetentionBases, type RetentionBasis } from '../knowledge/learner-radar.ts';
import { openStudioRetrieval } from '../knowledge/studio-retrieval.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { readLearningSdk } from './learning-sdk.ts';
import { executeManageActivityExtended } from './activity-management.ts';
import { collectReferencedIds, isRefusedInTx, isTurnOnlyFact } from './action-guards.ts';
import { executeProposeTakeaway, parseQuoteArg, verifyLearnerVerbatimQuote } from './takeaway-tools.ts';
import { executePrepareTargetedAction } from './targeted-actions.ts';
import type { openWorkspaceTools } from './workspace-agent.ts';

const intents = ['tutoring', 'planning', 'execution', 'history'] as const satisfies readonly MemoryIntent[];
const pausedRecall = () => createToolError('not_found',
  '本轮已暂停个人学习记忆。请直接说明暂时无法查阅，不再尝试从其他工具或材料拼出旧记录。');
const contextRetry = (intent: MemoryIntent | 'radar', query?: string) => ({
  tool: 'read_context', args: { intent, ...(query ? { query } : {}) },
});
const allowedReadKeys = new Set([
  'intent', 'horizon_hours', 'expand', 'query', 'methodRef', 'methodUse', 'section', 'cursor',
]);
const sectionNames = Object.keys(recallSections) as RecallSection[];

function preferenceResult(context: ContextBundle) {
  const partial = context.omitted.some(entry => entry.region === 'preferences' && entry.reason === 'budget');
  if (partial) return 'partial';
  return context.data.preferences?.length ? 'available' : 'unavailable';
}

const trimmedText = (value: unknown) => typeof value === 'string' ? value.trim() : '';

async function evaluateCompanionRampGuard(tx: ReadTransaction, now: string, today: string, timeZone: string, minutes: number) {
  const rules: PlanRule[] = [];
  const dayByKey = new Map<string, ReturnType<typeof emptyRollingLoadDay>>();
  function recordMinutes(day: string, activeMinutes: number) {
    const row = dayByKey.get(day) ?? emptyRollingLoadDay(day);
    row.active = true;
    row.activeMinutes += activeMinutes;
    dayByKey.set(day, row);
  }
  const types = [planRuleType, workbookAttemptType, studyRecordType];
  for await (const fact of readFactCollection(tx, storageRead(tx), types)) {
    if (isCuriosityIsolated(fact)) continue;
    if (fact.type === planRuleType) {
      rules.push(rule.schema.parse(fact.value));
      continue;
    }
    const submittedAt = factSubmittedAt(fact.value);
    const day = submittedAt && isoDayAt(submittedAt, timeZone);
    if (!day || day >= today) continue;
    const attempt = fact.type === workbookAttemptType ? tryOr(() => workbookAttempt(fact.value)) : undefined;
    recordMinutes(day, (attempt?.effectiveDurationMs ?? 0) / 60_000);
  }
  const latestActivity = [...dayByKey.keys()].sort().at(-1);
  const declaredMinutes = new Map<string, number>();
  for (const r of rules) {
    if ((r.kind === 'schoolwork' || r.kind === 'session') && r.date < today) {
      declaredMinutes.set(r.date, (declaredMinutes.get(r.date) ?? 0) + r.minutes);
    }
  }
  for (const [day, minutes] of declaredMinutes) {
    if (!dayByKey.get(day)?.activeMinutes) recordMinutes(day, minutes);
  }
  const latest = latestActivity ?? [...declaredMinutes.keys()].sort().at(-1);
  const inactiveDays = latest ? (Date.parse(today) - Date.parse(latest)) / DAY_MS : 0;
  const { daysSinceExam } = examClock(orderedExams(rules), today);
  return projectRollingLoadSignal({
    now, timeZone, days: [...dayByKey.values()], inactiveDays, proposedMinutesToday: minutes,
    postExamReentry: daysSinceExam !== null && daysSinceExam <= 3,
  }).rampUp;
}

function canonicalWriteRef(value: unknown): string | undefined {
  const trimmed = trimmedText(value);
  if (!trimmed || trimmed === 'current_page' || trimmed === 'current_attempt') return undefined;
  if (!trimmed.startsWith('{')) return trimmed.replace(/@\d+$/, '') || undefined;
  return tryOr(() => {
    const parsed = JSON.parse(trimmed) as { fact?: { id?: unknown }; id?: unknown };
    return trimmedText(parsed?.fact?.id ?? parsed?.id) || undefined;
  });
}

const writeKeys: LearningTools['writeKeys'] = (name, args = {}) => {
  if (name === externalSourceReadToolName) return externalSourceReadWriteKeys();
  if (name === 'save_page') return [canonicalWriteRef(args.ref ?? args.id)].filter((x): x is string => Boolean(x));
  if (name === 'save_edge') {
    if (args.action === 'withdraw') {
      const target = canonicalWriteRef(args.edgeId ?? args.id);
      return target ? [target] : [];
    }
    const from = canonicalWriteRef(args.from);
    const to = canonicalWriteRef(args.to);
    return from && to ? [...new Set([from, to])] : [];
  }
  if (name === 'save_belief') {
    const target = canonicalWriteRef(args.supersedes);
    if (target) return [`belief:${target}`];
    const intent = trimmedText(args.intent_key);
    return intent ? [`belief:intent:${intent}`] : [];
  }
  if (name === 'manage_activity' && args.action === 'reconcile_schoolwork') return ['plan:rule:schoolwork'];
  if (name === 'manage_activity' && args.action === 'report_overload') return ['plan:rule:storm'];
  if (name === 'manage_activity' && typeof args.action === 'string') return [`activity:${args.action}`];
  if (name === 'prepare_targeted_action') return ['activity:targeted-action'];
  if (name === 'propose_takeaway') return ['companion:takeaway'];
  const templateId = name === 'save_method_template' && trimmedText(args.templateId);
  return templateId ? [`method:${templateId}`] : [];
};

export function openLearningTools(options: {
  db: Db; turn: string; manageBeliefs: boolean; methodTemplates?: boolean;
  classroom?: boolean; allowMount?: boolean; allowUnverifiedPractice?: boolean;
  workspace: ReturnType<typeof openWorkspaceTools>; maySend: WorkspaceSourceRecipient;
  authorize(tx: ReadTransaction): Promise<void>; authorizeRemote(): Promise<boolean>;
  track(witness: WorkspaceWitness): void; trackRetention(basis: RetentionBasis): void;
  admitPersonalRecall?(): boolean;
  readContext(
    intent: MemoryIntent, step: number, expand?: RegionPage, query?: string, methodRef?: string,
    section?: RecallSection, cursor?: string,
  ): Promise<
    ContextBundle | { cursorError: { code: 'invalid_args' | 'basis_stale'; message: string } } | undefined
  >;
  onDelivered?: NonNullable<LearningTools['onDelivered']>;
  saveBelief?(args: Record<string, unknown>, step: number): Promise<string>;
  externalSources?: Pick<ExternalSourceHost, 'readTool'>;
}): LearningTools {
  const { db, turn, workspace, maySend, authorize } = options;
  const classroom = options.classroom === true;
  const manageBeliefs = !classroom && options.manageBeliefs;
  const methodTemplates = !classroom && options.methodTemplates;
  const allowedIntents: readonly MemoryIntent[] = manageBeliefs ? [...intents, 'management'] : intents;
  const artifact = classroom && options.allowMount === false ? undefined : workspace.presentationTool;
  const pages = new Map<string, { page: RegionPage; intent: MemoryIntent; query?: string; section?: RecallSection }>();
  const calcArtifacts = new Map<string, PersistedCalcArtifact>();
  const externalReadHost = !classroom && options.externalSources?.readTool && {
    read: (input: Parameters<NonNullable<ExternalSourceHost['readTool']>>[0], { step }: { step: number }) =>
      options.externalSources!.readTool!(input, step, { purpose, recipientId: maySend.recipientId ?? '', maySend }, authorize),
  };

  const validateReadBasis = (facts: readonly WorkspaceWitness[], retention: readonly RetentionBasis[]) =>
    confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
      await authorize(tx);
      // A hold can invalidate a recorded Python read without changing a witnessed revision or epoch.
      const held = await listMemoryHolds(tx);
      if (facts.some(fact => held.has(fact.id))) return false;
      const inputs = facts.map(workspaceInput);
      const manifest = parseManifest({ version: 1, learner: tx.learner, purpose, gatherTick: await readLearnerClock(tx), inputs });
      if ((await revalidateManifest(tx, manifest)).kind !== 'valid' || !(await questionReceiptsCurrent(tx, turn, 'dispatch'))) return false;
      const base = snapshotFactReaders(tx)(purpose, maySend);
      await base.preloadFollowing(inputs.filter(input => input.mode === 'following').map(input => input.id));
      const read = createExternalSourceReader(tx, { purpose, base, recipient: maySend, check });
      for (const [i, input] of inputs.entries()) await read.reopen({ ...input, type: facts[i]!.type });
      return verifyRetentionBases(tx, retention, maySend);
    });

  async function commitPlanRule(
    prefix: string, step: number, retry: { tool: string; args: JsonObject },
    work: Record<string, unknown>,
    requestQuote: ReturnType<typeof parseQuoteArg>,
    build: (tx: ReadTransaction) => Promise<{ data: Json; payload: Record<string, unknown> }>,
  ) {
    const host = studioHost(db, { actor: 'companion' });
    const cmdId = commandId(stableId(prefix, turn, String(step)));
    const id = factId(stableId('plan-rule', cmdId));
    return host.lockedCommand([await studioModule('plan')], createStudioCommandHooks(), async (tx, handle) => {
      await authorize(tx);
      if ((await readCarePause(storageRead(tx), factId(stableId('care-pause', studioLearner)))).active) {
        return toolFailure('access_revoked', '关怀暂停期间暂不写入校园安排。', retry);
      }
      const turnFact = await readAvailable(() => readOwnStudyTurn(tx, turn));
      if (isTurnOnlyFact(turnFact)) {
        return toolFailure('access_revoked', '仅本轮对话不支持持久化校园安排。', retry);
      }
      const turnSessionId = turnFact ? tryOr(() => studyTurn(turnFact.value).sessionId) : undefined;
      const guardIds = new Set<string>([
        id,
        ...(isUlid(turn) ? [turn] : []),
        ...(turnSessionId ? [turnSessionId] : []),
        ...(requestQuote ? [requestQuote.sourceId] : []),
        ...collectReferencedIds(work),
      ]);
      const held = await listMemoryHolds(tx);
      if ([...guardIds].some(gid => held.has(gid))) {
        return toolFailure('access_revoked', '当前会话或关联来源已暂缓，未写入校园安排。', retry);
      }
      if (await isRefusedInTx(tx, guardIds)) {
        return toolFailure('access_revoked', '存在有效拒绝约束，未写入校园安排。', retry);
      }
      if (requestQuote) {
        const checked = await verifyLearnerVerbatimQuote(tx, requestQuote, held, maySend, turn);
        if (!checked.ok) {
          return toolFailure(checked.code, checked.message, retry, 'requestQuote');
        }
      }
      const { data, payload } = await build(tx);
      const parsed = rule.schema.parse(data);
      const date = parsed.kind === 'progress' ? parsed.change?.pauseDate : 'date' in parsed ? parsed.date : undefined;
      const until = parsed.kind === 'storm' ? parsed.until : date;
      if (date && until && dayDistance(date, until) > 2)
        return toolFailure('invalid_args', '临时保护最多三天。', retry, 'until');
      const days = date && until ? Array.from({ length: dayDistance(date, until) + 1 }, (_, i) =>
        new Date(Date.parse(date) + i * DAY_MS).toISOString().slice(0, 10)) : [];
      if (days.length && (await listLiveFactRows(tx, {
        types: [planRuleType], purpose: 'storage', limit: 1,
        jsonClauses: [{ field: 'kind', op: 'in', values: ['lock', 'exam'] }, { field: 'date', op: 'in', values: days }],
      }, true)).length) {
        if (!handle.propose) return toolFailure('access_revoked', '未能创建待确认安排。', retry);
        const proposed = await handle.propose({
          learner: studioLearner, actor: 'companion', id: cmdId, type: 'plan.saveRule', purpose: 'storage',
          input: { id, expectedRev: null, data },
        });
        return { ok: true as const, data: {
          status: 'proposed', autonomy: 'red', level: 3, ruleId: id, proposal_id: proposed.proposals[0] ?? cmdId,
          confirmationRequired: true, ...(typeof payload.title === 'string' && { title: payload.title }),
        } };
      }
      const receipt = await host.runCommand(handle, {
        id: cmdId, type: 'plan.recordSchoolRule', purpose: 'storage',
        input: { id, expectedRev: null, data, learnerAuthorized: work.learnerAuthorized === true },
      });
      const written = receipt.wrote[0];
      if (receipt.state !== 'done' || written?.id !== id) throw new Error('校园安排未写入。');
      return {
        ok: true as const,
        data: {
          status: 'saved', autonomy: 'green' as const, level: 1 as const,
          ruleId: written.id, rev: written.rev, undo_token: cmdId, ...payload,
        },
      };
    });
  }

  async function executeSchoolCopilot(
    action: 'reconcile_schoolwork' | 'report_overload' | 'reschedule', work: Record<string, unknown>, step: number,
  ) {
    const retry = { tool: 'manage_activity', args: { action } };
    if (work.learnerAuthorized !== undefined && typeof work.learnerAuthorized !== 'boolean') {
      return toolFailure('invalid_args', 'learnerAuthorized 须为布尔值。', retry, 'learnerAuthorized');
    }
    if (work.learnerAuthorized !== true) {
      return toolFailure('access_revoked', '未获学习者明确授权，未写入校园安排。', retry, 'learnerAuthorized');
    }
    const requestQuote = work.requestQuote === undefined ? undefined : parseQuoteArg(work.requestQuote, 240);
    if (work.requestQuote !== undefined && !requestQuote) {
      return toolFailure('invalid_args', 'requestQuote 格式无效。', retry, 'requestQuote');
    }
    const now = new Date().toISOString();
    const defaultZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Tokyo';
    const timeZone = trimmedText(work.timeZone) || defaultZone;
    let fallbackDay: string;
    try {
      fallbackDay = todaySettings(new URLSearchParams({ timeZone }), now).dayOf(now);
    } catch {
      return toolFailure('invalid_args', '时区格式无效，请传合法的 IANA 时区。', retry, 'timeZone');
    }
    if (action === 'reschedule') {
      const localFields = ['appliesToLearner', 'learnerAuthorized', 'date', 'topic', 'previousTopic', 'timeZone', 'requestQuote'];
      if (Object.keys(work).some(name => !localFields.includes(name)))
        return toolFailure('invalid_args', '重排只接受休息日期和跳章，修改目标或锁定安排要单独确认。', retry);
      if (work.appliesToLearner !== true)
        return toolFailure('invalid_args', '需要本人明确的临时调整。', retry, 'appliesToLearner');
      const from = trimmedText(work.previousTopic);
      const topic = trimmedText(work.topic);
      if (Boolean(from) !== Boolean(topic) || (work.date === undefined && !topic))
        return toolFailure('invalid_args', '日期或跳章前后两个章节不完整。', retry, 'topic');
      const data = tryOr(() => rule.schema.parse(topic ? {
        kind: 'progress', stage: 'current', topic,
        change: { from, day: fallbackDay, pauseDate: work.date },
      } : { kind: 'rest', date: work.date }));
      if (!data || (typeof work.date === 'string' && work.date < fallbackDay))
        return toolFailure('invalid_args', '请核对调整日期和章节。', retry, 'date');
      const title = [work.date && `${work.date} 休息`, from && `从「${from}」调至「${topic}」`].filter(Boolean).join('，');
      return commitPlanRule('companion-reschedule', step, retry, work, requestQuote, async () => ({
        data, payload: { title },
      }));
    }
    if (action === 'reconcile_schoolwork') {
      let parsed: ReturnType<typeof parseHomeworkTriageInput>;
      try {
        parsed = parseHomeworkTriageInput(work, fallbackDay);
        rule.schema.parse(buildHomeworkTriage(parsed).writeOffRule);
      } catch (error) {
        return toolFailure('invalid_args', error instanceof Error ? error.message : '校内作业参数无效。', retry, 'topic');
      }
      return commitPlanRule('companion-schoolwork', step, retry, work, requestQuote, async tx => {
        const assembled = await createLearnerContextAssembler(tx).assemble({
          surface: 'today', privacyProfile: 'standard', purposeMask: ['teaching'],
          recipientCheck: async fact => maySend(fact), now, timeZone,
        });
        const proposedMinutes = buildHomeworkTriage(parsed).writeOffRule.minutes;
        const rampUpGuard = await evaluateCompanionRampGuard(tx, now, fallbackDay, timeZone, proposedMinutes);
        const firstStep = rampUpGuard?.steps[0];
        const { topic, writeOffRule, writeOffSummary, unstuckTrigger } = buildHomeworkTriage({
          ...parsed, ...(firstStep ? { minutes: Math.min(proposedMinutes, firstStep.minutesCap) } : {}),
          mistakeCrystals: extractTodaySignalsFromC5(assembled).mistakeCrystals,
        });
        const { date, minutes } = writeOffRule;
        return {
          data: writeOffRule,
          payload: { topic, date, minutes, writeOffSummary, unstuckTrigger, ...(rampUpGuard ? { rampUpGuard } : {}) },
        };
      });
    }
    let storm: ReturnType<typeof parseStormDeclaration>;
    try {
      storm = parseStormDeclaration(work);
      rule.schema.parse(storm.rule);
    } catch (error) {
      const field = error instanceof StormDeclarationError ? error.field : 'sentence';
      return toolFailure('invalid_args', error instanceof Error ? error.message : '过载或缺课说明无效。', retry, field);
    }
    const { rule: data, ...payload } = storm;
    return commitPlanRule('companion-storm', step, retry, work, requestQuote, async () => ({ data, payload }));
  }

  const recordActionReceipt = (
    key: string,
    result: { ok: boolean; data?: unknown },
    kind: 'activity' | 'takeaway' | 'targeted',
  ) => {
    if (!result.ok || !result.data || typeof result.data !== 'object') return;
    const d = result.data as Record<string, unknown>;
    if (kind === 'targeted') {
      if (typeof d.candidateId === 'string' && typeof d.undo_token === 'string' && typeof d.kind === 'string') {
        workspace.recordWrite(key, {
          id: d.candidateId,
          rev: typeof d.rev === 'number' ? d.rev : 1,
          title: typeof d.title === 'string' ? d.title : '靶向行动候选',
          targeted: {
            status: 'candidate',
            kind: d.kind as 'micro_paper' | 'isomorphic_variant' | 'targeted_classroom',
            undo_token: d.undo_token,
          },
        });
      }
      return;
    }
    if (kind === 'takeaway') {
      const tkKind = d.kind as 'own_words_takeaway' | 'vocab_mark' | 'mnemonic';
      const id = (typeof d.takeawayId === 'string' ? d.takeawayId : undefined) ??
        (typeof d.markId === 'string' ? d.markId : undefined) ??
        (typeof d.proposal_id === 'string' ? d.proposal_id : undefined);
      if (!id) return;
      const title = typeof d.text === 'string' ? d.text : tkKind === 'vocab_mark' ? '标词' : '口诀助记';
      if (d.status === 'saved' && typeof d.undo_token === 'string') {
        workspace.recordWrite(key, {
          id, rev: typeof d.rev === 'number' ? d.rev : 1, title,
          takeaway: { status: 'saved', undo_token: d.undo_token, kind: tkKind, autonomy: 'green', level: 1 },
        });
      } else if (d.status === 'proposed' && typeof d.proposal_id === 'string') {
        workspace.recordWrite(key, {
          id, rev: 1, title,
          takeaway: { status: 'proposed', proposalId: d.proposal_id, kind: tkKind, autonomy: 'yellow', level: 2 },
        });
      }
      return;
    }
    const action = typeof d.action === 'string' ? d.action : 'activity';
    const id = (typeof d.taskId === 'string' ? d.taskId : undefined) ??
      (typeof d.noteId === 'string' ? d.noteId : undefined) ??
      (typeof d.ruleId === 'string' ? d.ruleId : undefined) ??
      (typeof d.goalId === 'string' ? d.goalId : undefined) ??
      (typeof d.proposal_id === 'string' ? d.proposal_id : undefined);
    if (!id) return;
    const title = (typeof d.title === 'string' ? d.title : undefined) ??
      (typeof d.topic === 'string' ? d.topic : undefined) ??
      (typeof d.goalText === 'string' ? d.goalText : undefined) ??
      action;
    if (d.status === 'saved' && typeof d.undo_token === 'string') {
      workspace.recordWrite(key, {
        id, rev: typeof d.rev === 'number' ? d.rev : 1, title,
        activity: { status: 'saved', undo_token: d.undo_token, action, autonomy: 'green', level: 1 },
      });
    } else if (d.status === 'proposed' && typeof d.proposal_id === 'string') {
      const level = d.level === 3 ? 3 : 2;
      const autonomy = d.autonomy === 'red' ? 'red' : 'yellow';
      workspace.recordWrite(key, {
        id, rev: typeof d.expectedRev === 'number' ? d.expectedRev : 1, title,
        activity: { status: 'proposed', proposalId: d.proposal_id, action, autonomy, level },
      });
    }
  };

  const extendedActions = new Set([
    'create_todo', 'complete_todo', 'create_note', 'draft_exam', 'draft_goal', 'draft_lock',
  ]);
  const executeActivity: LearningTools['execute'] = async (name, args, { step }) => {
    const { action, ...work } = args;
    if (!classroom && name === 'manage_activity' &&
        (action === 'reconcile_schoolwork' || action === 'report_overload' || action === 'reschedule')) {
      const res = await executeSchoolCopilot(action, work, step);
      const tagged = res.ok ? { ...res, data: {
          ...(action === 'report_overload' && { title: `${work.date} 至 ${work.until ?? work.date} 临时减量` }),
          ...(action === 'reconcile_schoolwork' && { title: work.topic }), ...res.data, action,
      } } : res;
      recordActionReceipt(`activity:${action}:${step}`, tagged, 'activity');
      return res;
    }
    if (!classroom && name === 'manage_activity' && typeof action === 'string' && extendedActions.has(action)) {
      const res = await executeManageActivityExtended(
        db,
        action as 'create_todo' | 'complete_todo' | 'create_note' | 'draft_exam' | 'draft_goal' | 'draft_lock',
        work,
        { turn, step, maySend, authorize, known: workspace.knows, track: options.track },
      );
      const title = action === 'draft_exam' ? `${work.date} · ${trimmedText(work.title) || '考试'}`
        : action === 'draft_lock' ? `${work.date} · 锁定指定任务` : undefined;
      recordActionReceipt(`activity:${action}:${step}`, res.ok && title
        ? { ok: true, data: { ...res.data, title } } : res, 'activity');
      return res;
    }
    // Old in-flight calls can still reach the same mounting path. New
    // declarations only advertise mounting on the dedicated tool.
    if (!artifact || (name === 'manage_activity' && action !== 'mount_artifact'))
      return toolFailure(
        'invalid_args',
        '请使用已提供的学习活动动作（校内作业、过载保护、待办、轻笔记或考期/目标/锁定起草）。',
        learningToolFallback(name),
      );
    const mount = enrichMountArgsWithCalcBindings(name === 'manage_activity' ? work : args, calcArtifacts);
    return adaptWorkspaceResult(await workspace.execute('mount_artifact', mount, step), name);
  };

  const queryModel: LearningTools['execute'] = async (name, args, { priorRead }) => {
    const question = trimmedText(args.question);
    if (!question || question.length > 400)
      return toolFailure('invalid_args', '请提供 1–400 字的认知查询问题。', learningToolFallback(name), 'question');
    const depth = args.depth === 'deep' || args.depth === 'dialectic' ? 'deep' : 'quick';
    await priorRead;
    if (options.admitPersonalRecall?.() === false) return pausedRecall();
    const result = await studioHost(db).snapshot(async tx => {
      await authorize(tx);
      const retrieval = await openStudioRetrieval(tx, [], teachingRecipient(maySend), new Date(), undefined, undefined, turn);
      return queryLearnerModel(tx, { question: truncateCodepoints(question, 320), depth, anchors: [] },
        { ...retrieval, requireRelevance: true });
    });
    result.witnesses.forEach(w => options.track({ id: w.id, rev: w.rev, epoch: w.epoch, type: w.type, mode: w.mode ?? 'following' }));
    return { ok: true, data: result };
  };

  const readContext: LearningTools['execute'] = async (name, args, { step, priorRead }) => {
    await priorRead;
    const unknownKeys = Object.keys(args).filter(key => !allowedReadKeys.has(key));
    if (unknownKeys.length) {
      return toolFailure(
        'invalid_args',
        `不支持的参数：${unknownKeys.join('、')}。可传 intent、雷达时长 horizon_hours、辅导或记忆检索 query、分页 expand。`,
        contextRetry('tutoring'),
      );
    }
    const method = args.methodRef;
    const use = args.methodUse;
    let section = sectionNames.find(value => value === args.section);
    if (args.section !== undefined && (!section || args.intent !== recallSections[section][0] ||
        method !== undefined || args.horizon_hours !== undefined || (section === 'preferences' && args.query !== undefined))) {
      const suggested = section ? recallSections[section][0] : 'tutoring';
      return toolFailure('invalid_args', '检查视点和区域。单独读偏好时不传检索词。', contextRetry(suggested), 'section');
    }
    if (use !== undefined && (!method || (use !== 'quote' && use !== 'paraphrase' && use !== 'apply')))
      return toolFailure('invalid_args', 'methodUse 仅用于点读教法。', contextRetry('tutoring'), 'methodUse');
    if (method !== undefined && (args.intent !== 'tutoring' || args.expand !== undefined || args.query !== undefined ||
        args.horizon_hours !== undefined || typeof method !== 'string' || !/^m[1-9][0-9]{0,2}$/u.test(method))) {
      return toolFailure('invalid_args', '仅传 tutoring 和一个目录中的 methodRef。', contextRetry('tutoring'), 'methodRef');
    }
    let cursor: string | undefined;
    if (args.cursor !== undefined) {
      if (typeof args.cursor !== 'string' || !args.cursor.trim() || args.cursor.length > 512) {
        return toolFailure('invalid_args', '请传入有效的续读 cursor。', contextRetry('history'), 'cursor');
      }
      if (args.expand !== undefined || method !== undefined || args.horizon_hours !== undefined) {
        return toolFailure(
          'invalid_args', 'cursor 不可与 expand、methodRef 或 horizon_hours 同时使用。', contextRetry('history'), 'cursor',
        );
      }
      cursor = args.cursor.trim();
    }
    if (args.intent === 'shadow') {
      if (args.expand !== undefined || args.horizon_hours !== undefined || cursor !== undefined ||
          (args.query !== undefined && (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 140)))
        return toolFailure('invalid_args', '只传 shadow 和可选的一小段原句。', { tool: name, args: { intent: 'shadow' } });
      const query = typeof args.query === 'string' ? args.query : undefined;
      if (options.admitPersonalRecall?.() === false) return pausedRecall();
      const recalled = await confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
        await authorize(tx);
        return readShadowRecollection(tx, check, async fact => maySend(fact), query);
      });
      if (!recalled) return toolFailure('not_found', '没有可核对的跟读自评。', learningToolFallback(name));
      for (const w of recalled.basis) options.track({ ...w, mode: w.mode ?? 'following' });
      return { ok: true, data: recalled.observation };
    }
    if (args.intent === 'radar') {
      if (args.expand !== undefined || args.query !== undefined || cursor !== undefined)
        return toolFailure(
          'invalid_args', '雷达只支持可选的时间范围。', contextRetry('radar'),
          cursor !== undefined ? 'cursor' : args.query !== undefined ? 'query' : 'expand',
        );
      const horizon = args.horizon_hours === undefined ? {} : { horizon_hours: args.horizon_hours };
      return adaptWorkspaceResult(await workspace.execute('read_learner_radar', horizon, step), name);
    }
    const intent = args.intent === 'conversation' ? 'tutoring' : allowedIntents.find(v => v === args.intent);
    if (!intent)
      return toolFailure('not_found', '此上下文意图尚无授权的生产读取。', contextRetry('tutoring'));
    let query: string | undefined;
    try {
      if (intent === 'management' || intent === 'tutoring' || intent === 'history') query = memoryRetrieveQuery({ query: args.query });
      else if (args.query !== undefined) return toolFailure('invalid_args', '这个视点不支持检索词。', contextRetry(intent), 'query');
    } catch (error) {
      if (!(error instanceof ClaimInputError)) throw error;
      return toolFailure('invalid_args', error.message, contextRetry(intent), 'query');
    }
    let expand: RegionPage | undefined;
    if (args.expand !== undefined) {
      const saved = pages.get(canonicalJsonString(args.expand));
      if (!saved) return toolFailure('not_found', '请传本轮已返回的展开位置。', contextRetry(intent, query), 'expand');
      if (saved.intent !== intent || (query !== undefined && saved.query !== query) ||
          (section !== undefined && saved.section !== section))
        return toolFailure('invalid_args', '请沿用此前的视点和检索词。', contextRetry(intent, query), 'expand');
      expand = saved.page;
      query = saved.query;
      section = saved.section;
    }
    if (options.admitPersonalRecall?.() === false) return pausedRecall();
    const rawContext = await options.readContext(intent, step, expand, query, method, section, cursor);
    if (rawContext && 'cursorError' in rawContext) {
      return toolFailure(
        rawContext.cursorError.code,
        rawContext.cursorError.message,
        contextRetry(intent, query),
        'cursor',
      );
    }
    const context = rawContext;
    if (!context || context.omitted.some(item => item.reason === 'basis_stale'))
      return toolFailure('basis_stale', '上下文见证已变化。', contextRetry(intent, query));
    if (method && !context.data.verified_playbooks?.length)
      return toolFailure('not_found', '本轮没有可打开的对应教法。', contextRetry('tutoring'), 'methodRef');
    if (intent === 'history' && query && !expand && !context.data.chronicle?.length &&
      context.omitted.some(item => item.region === 'chronicle' && item.reason === 'unknown')) {
      return toolFailure('not_found', '检索词没有命中。若要找当前对象上的旧会话，请只传 history，不带检索词。',
        contextRetry('history'), 'query');
    }
    context.omitted.forEach(item => {
      if (item.reason === 'budget') pages.set(canonicalJsonString(item.expand), {
        page: item.expand, intent, ...(query && { query }), ...(section && { section }),
      });
    });
    if (!use) {
      const preferences = intent === 'tutoring' && !method && (!section || section === 'preferences') &&
        (!expand || expand.region === 'preferences') && !query;
      return {
        ok: true, data: context, ...(section && { section }),
        ...(preferences && { preferenceScope: preferenceResult(context) }),
      };
    }
    // The model chose a presentation, not a new purpose or an assertion of
    // adoption. Keep the gateway packet and its digest exactly as delivered.
    const presentation = use === 'quote' ? '如合用，连续照录，出处紧贴右引号，标点在出处之后。' :
      use === 'paraphrase' ? '用自己的话解释并注明出处。不要在正文任何位置复写原句，包括开场。' :
        '直接从当前问题的具体一步开始示范。省去原句和原文介绍。';
    return { ok: true, data: context, methodUse: use, presentation: presentation + '可用教法名称配引用标记，勿显示内部代号。' };
  };

  return {
    ...(classroom && { scope: 'classroom' as const }),
    ...(options.onDelivered && { onDelivered: options.onDelivered }),
    ...(!classroom && {
      discoverable: offeringTools(db, {
        run: turn, background: false, known: workspace.knows, maySend, authorize,
        track: fact => options.track(toWitness(fact, 'following')),
      }),
      async persistCalcArtifacts(artifacts, step) {
        const saved = await persistTurnCalcArtifacts(db, turn, step, artifacts);
        for (const item of saved) calcArtifacts.set(item.handle, item);
        return saved;
      },
    }),
    definitions: learningHostDefinitions(
      manageBeliefs, allowedIntents, artifact,
      externalReadHost ? externalSourceReadDefinition : undefined,
      methodTemplates,
      sectionNames.filter(name => allowedIntents.includes(recallSections[name][0])),
      classroom,
    ),
    async execute(name, args, context) {
      const { step, receiveImage, priorRead } = context;
      const classroomAllowed = [
        'search_learning', 'open_learning', 'read_context', ...(artifact ? ['mount_artifact'] : []),
      ];
      if (classroom && !classroomAllowed.includes(name)) {
        return toolFailure('not_found', '本轮没有此按需工具。', learningToolFallback(name));
      }
      const adapt = (result: string) => adaptWorkspaceResult(result, name);
      if (name === 'search_learning' || name === 'open_learning')
        return adapt(await workspace.executeRead(workspaceToolAliases[name]!, args, step, priorRead, receiveImage));
      if (name === 'save_method_template' && methodTemplates) {
        return executeStudyMethodTool(studioHost(db), { turn, step, args, authorize, readTurn: tx => readTeachingTurn(tx, turn) });
      }
      if (name === externalSourceReadToolName && externalReadHost) {
        await priorRead;
        const result = await executeExternalSourceRead(args, externalReadHost, { step });
        if (result.ok) {
          const read = result.data as { sourceId: string; rev: number; accessEpoch: string };
          options.track({ id: read.sourceId, rev: read.rev, type: captureSourceType, epoch: read.accessEpoch, mode: 'pinned' });
        }
        return result;
      }
      if (name === 'save_page' || name === 'save_edge') {
        const prepared = name === 'save_page' ? resolveSavePageWithCalcArtifacts(args, calcArtifacts) : args;
        return adapt(await workspace.execute(workspace.narrowSaves ? name : workspaceToolAliases[name]!, prepared, step));
      }
      if (name === 'save_belief' && options.saveBelief) {
        if (manageBeliefs && (args.action === 'update' || args.action === 'forget') && args.supersedes === undefined) {
          return toolFailure('invalid_args', '请先查找要更正或忘记的原条目。', contextRetry('management'), 'supersedes');
        }
        return adapt(await options.saveBelief(args, step));
      }
      if (name === 'save_question')
        return workspace.saveQuestion?.(args, step) ?? toolFailure('not_found', '当前回合没有题库写入绑定。', learningToolFallback(name));
      if (name === 'manage_activity' || name === 'mount_artifact') return executeActivity(name, args, context);
      if (name === 'prepare_targeted_action') {
        if (classroom) {
          return toolFailure('access_revoked', '课堂对话不支持准备靶向行动候选。', learningToolFallback('read_context'));
        }
        const res = await executePrepareTargetedAction(db, args, {
          turn, step, maySend, authorize, known: workspace.knows, track: options.track,
          ...(options.allowUnverifiedPractice ? { allowUnverifiedPractice: true } : {}),
        });
        recordActionReceipt(`targeted:${step}`, res, 'targeted');
        return res;
      }
      if (name === 'propose_takeaway') {
        if (classroom) {
          return toolFailure('access_revoked', '课堂对话不支持此口诀或标词写入。', learningToolFallback('read_context'));
        }
        const res = await executeProposeTakeaway(db, args, {
          turn, step, maySend, authorize, known: workspace.knows, track: options.track,
        });
        recordActionReceipt(`takeaway:${step}`, res, 'takeaway');
        return res;
      }
      if (name === 'query_learner_model') return queryModel(name, args, context);
      if (name === 'read_context') return readContext(name, args, context);
      return toolFailure('not_found', '本轮没有此按需工具。', learningToolFallback(name));
    },
    writeKeys,
    async preparePython(reads, step) {
      if (!reads.length) return { ok: true, values: [] };
      const request = reads.some(r => r.method === 'questions') ? { reads, questionExposure: questionExposureReceiptVersion } : reads;
      const raw = await recordLocalRead(
        db,
        {
          learner: studioLearner, ownerKind: 'session', ownerId: turn, stepKey: String(step),
          label: learningPythonReadLabel, input: JSON.parse(canonicalJsonString(request)) as Json,
        },
        async tx => {
          const tick = await readLearnerClock(tx);
          const witnesses = new Map<string, WorkspaceWitness>();
          const retention = new Map<string, RetentionBasis>();
          const negatives = new Set<string>();
          const access = {
            turn, maySend, known: workspace.knows,
            trackNegative: (id: string) => negatives.add(id),
            trackRetention: (basis: RetentionBasis) => retention.set(basis.slot.derivationId, basis),
            track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => {
              const w = toWitness(fact, mode);
              witnesses.set(canonicalJsonString(w), w);
            },
          };
          const now = new Date().toISOString();
          const values = [];
          for (const req of reads) {
            const result = await readLearningSdk(tx, req, access, now, tick);
            if ('ok' in result) return JSON.stringify({ error: result, witnesses: [] });
            values.push(result.value);
          }
          return JSON.stringify({
            values, questionExposure: questionExposureReceiptVersion, questionNegatives: [...negatives],
            witnesses: [...witnesses.values()], ...(retention.size ? { retentionBasis: [...retention.values()] } : {}),
          });
        },
        authorize,
      );
      const packet = JSON.parse(raw);
      if (packet.error) return packet.error;
      try {
        const retention: RetentionBasis[] = packet.retentionBasis ?? [];
        if (await validateReadBasis(packet.witnesses, retention)) {
          retention.forEach(options.trackRetention);
          (packet.witnesses as WorkspaceWitness[]).forEach(options.track);
          return { ok: true, values: packet.values };
        }
      } catch (error) {
        if (!isFactUnavailable(error)) throw error;
      }
      return toolFailure('access_revoked', '该计算的原始读取已不再获准。', learningToolFallback('run_sandbox'));
    },
    authorizeHandles: async () =>
      (await options.authorizeRemote())
        ? { ok: true }
        : toolFailure('access_revoked', '结果句柄的依据已不再获准。', learningToolFallback('open_tool_result')),
    writes: workspace.writes,
    snapshot() {
      if (!calcArtifacts.size && !pages.size) return undefined;
      return { calcArtifacts: [...calcArtifacts.entries()], pages: [...pages.entries()] };
    },
    restore(saved: unknown) {
      if (!saved || typeof saved !== 'object') return;
      const state = saved as { calcArtifacts?: unknown; pages?: unknown };
      if (Array.isArray(state.calcArtifacts)) {
        for (const entry of state.calcArtifacts) {
          if (Array.isArray(entry) && typeof entry[0] === 'string') calcArtifacts.set(entry[0], entry[1] as PersistedCalcArtifact);
        }
      }
      if (Array.isArray(state.pages)) {
        for (const entry of state.pages) {
          if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
          const saved = entry[1];
          if (saved?.page && allowedIntents.includes(saved.intent) && entry[0] === canonicalJsonString(saved.page))
            pages.set(entry[0], saved);
        }
      }
    },
  };
}

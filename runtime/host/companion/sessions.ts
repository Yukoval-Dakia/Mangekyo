import { interactionUserMessage, sessionInteractionView } from './interaction-history.ts';
import { sessionTitlePrompt } from '@mangekyo/teaching/teaching-skills';
import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { withTurnHints, parseEphemeralScratchDraft } from '../core/dialogue-pacing.ts';
import { createHash } from 'node:crypto';
import { abandonAgent, globalTurnSteeringRegistry, runStructuredSkill, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import { turnTask } from '@mangekyo/executor-llm-transport/routes';
import { describeBasisFact } from '@mangekyo/module-learner/views/record-flow';
import { evaluateCrisisSupport } from '@mangekyo/teaching/crisis-support';
import { projectTeachingFeedback, unavailableReply } from '@mangekyo/teaching/session-feedback';
import {
  projectStaleWorkspaceWrite, revokedReplyWriteReceipts, workspaceWriteNeedsCurrentFact,
  type WorkspaceWriteReceipt, type WorkspaceWriteView,
} from '@mangekyo/teaching/workspace-tools';
import {
  createAgentCheckpointStore, ensureAgentCheckpoints, ensureLearnerRow, factId, listFactsStatus,
  isRecord, readAvailable, readProposalById, readRecordedCommand, readSupersedingFacts,
  admitBackgroundTask, requestWork,
  type CommandId, type DbTransaction, type LoadedModule, type Tick,
  type Db, type ExternalSourceCheck, type FactId, type FactSnapshot, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  isStudyCaseId, matchesStudyTurnReplay, requestedStudyBackgroundUnderstanding, studyCurrentObjectRequest,
  studyTurnForRouting, type StudyTurnReplay,
} from '@mangekyo/module-activity/views/study-values';
import {
  studyAttachmentRequest, studyMcpGrants, studyTurn, textbookAskTarget, type StudyCaseId,
} from '@mangekyo/module-activity/views/turn-values';
import { isUlid, optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import { intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import { openClassrooms } from '../classroom-workbook/classroom.ts';
import { mountPermissionFields, turnArtifacts } from '../classroom-workbook/presentation-store.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { externalSourceRecipient } from '../core/endpoint-kit.ts';
import { externalSourceReadScope } from '../core/external-source-host.ts';
import {
  mcpRevision, requiresAccountConfirmation, resolveMcpGrants, routeMatchesInput, sameRoute,
  workspaceRouteRevision,
} from '../core/harness.ts';
import {
  confirmedTeachingMethod, fieldError, firstTurn, learningToolsMethod, methodName, modelRecipientId, nextTurn, purpose,
  requestCommand, RequestError, requestText, slotType, studioHost, studioLearner, studioModule, textbookUndoId,
} from '../core/identity.ts';
import {
  attachmentCurrent, attachmentSources, readMaterialText, readOwnStudyTurn, readTeachingTurn, textSlice,
} from '../core/reading.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';
import {
  AUTO_END_MESSAGE, AUTO_END_RATIONALE, AUTO_END_SUFFIX, blockUnconfirmedTeachingWork, cancelPendingTurnWork,
  LEGACY_CANCEL_MESSAGE, LEGACY_CANCEL_RATIONALE, LEGACY_CANCEL_SUFFIX, readSubmittedTurnReplay,
  type PendingTurnEndReason,
} from '../core/session-effects.ts';
import { checkProviderAccount, loadSettings, providerAccount, type ProviderSettings } from '../core/settings.ts';
import { publishTurnStreamActivity } from '../core/stream-kit.ts';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { listRecentStudyConversations } from '@mangekyo/module-activity/views/study-conversations';
import { listPriorTeachingWrites } from '@mangekyo/module-companion/views/teaching-writes';
import { listPinnedTeachingMetadata } from '@mangekyo/module-companion/views/teaching-metadata';
import {
  directiveDraftLifetimeMs, readInterruptedReply, readSessionHistory,
  type DisplayTurn, type SessionTurnView, type WitnessMetadata,
} from '../knowledge/session-history.ts';
import { currentObjectAlias, readCurrentLearningObject, verifyTurnUses } from '../knowledge/current-learning-object.ts';
import { studioJitCounter, type StudioJitCounter } from '../knowledge/learner-context.ts';
import { recoverTurnMemoryReceipts } from '../research/memory-overview.ts';
import { questionWriteStatus } from './workspace-access.ts';

export const SESSION_TITLE_STEP_KEY = 'session-title:v1';
export const SESSION_TITLE_LABEL = 'companion:session-title';

function sanitizeConversationTitle(raw: string): string {
  const firstLine =
    stripMkxToFallback(raw)
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/^\s*(?:标题|对话标题|title)\s*[:：]\s*/i, '')
      .split(/\r?\n/)
      .map(l => l.trim())
      .find(Boolean) ?? '';
  const cleaned = firstLine
    .replace(/^[「『"“'‘《【\[\(（\-\s•·\d.、]+/, '')
    .replace(/[」』"”'’》】\]\)）\s。！？.!?,，；;：:]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length < 2 ? '' : cleaned.slice(0, 28);
}

export function fallbackConversationTitle(answer: string): string {
  const rawAnswer = stripMkxToFallback(answer);
  const stripped = rawAnswer
    .replace(/^(\s*(?:【[^】\n]{1,60}】|\[[^\]]{1,40}\])\s*)+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const base = stripped || rawAnswer.replace(/\s+/g, ' ').trim();
  return base.length > 36 ? `${base.slice(0, 36)}…` : base;
}

export const conversationTitleSkill: StructuredSkillSpec<{ readonly question: string; readonly reply?: string | undefined }, string> = {
  id: 'companion/session-title',
  mode: 'background_light',
  temperature: 0.2,
  autoRepairRounds: 0,
  buildPrompt({ question, reply }) {
    const user = [
      `学习者首条提问：\n${stripMkxToFallback(question).slice(0, 800)}`,
      ...(reply?.trim() ? [`同伴回复摘录：\n${stripMkxToFallback(reply).slice(0, 500)}`] : []),
    ].join('\n\n');
    return [
      { role: 'system', content: sessionTitlePrompt },
      { role: 'user', content: user },
    ];
  },
  parse(extracted, rawText) {
    const cleaned = sanitizeConversationTitle(typeof extracted.title === 'string' ? extracted.title : rawText);
    if (!cleaned) throw new Error('Generated conversation title is empty');
    return cleaned;
  },
};

export function scheduleSessionTitle(
  db: Db,
  input: { readonly sessionId: string; readonly question: string; readonly reply?: string | undefined },
): void {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return;
  if (!input.question.trim()) return;
  void (async () => {
    const scope = { learner: studioLearner };
    const digest = createHash('sha256').update(`${input.sessionId}:${input.question.slice(0, 400)}`)
      .digest('hex').slice(0, 32);
    const finish = await admitBackgroundTask(db, scope, {
      kind: 'session-title', ownerId: input.sessionId, label: SESSION_TITLE_LABEL,
      stepKey: SESSION_TITLE_STEP_KEY, digest,
    });
    if (!finish) return;
    let title: string | undefined;
    try {
      const settings = await loadSettings('background');
      if (!settings?.baseUrl) return;
      const allowed = await db.snapshot(scope, async tx => {
        const fact = await readTeachingTurn(tx, input.sessionId);
        const turn = studyTurn(fact.value);
        return !turn.turnOnly && turn.answer === input.question && !(await listMemoryHolds(tx)).has(input.sessionId);
      });
      if (!allowed) return;
      const result = await runStructuredSkill(
        conversationTitleSkill,
        { question: input.question, ...(input.reply ? { reply: input.reply } : {}) },
        {
          provider: {
            baseUrl: settings.baseUrl, protocol: settings.protocol,
            model: settings.model, reasoningEffort: settings.reasoningEffort,
            ...(settings.apiKey ? { apiKey: settings.apiKey } : {}),
            ...(settings.capabilities ? { capabilities: settings.capabilities } : {}),
          },
          timeoutMs: 25_000,
        },
      );
      title = sanitizeConversationTitle(result.output);
    } finally {
      await finish(title);
    }
  })().catch(() => undefined);
}

export { unconfirmedReplyMessage, unavailableReplyMessage } from '@mangekyo/teaching/session-feedback';
export { readOwnStudyTurn, RequestError };

const confirmAccount = () =>
  new RequestError(409, '请重新选择材料或开始新对话，并确认当前模型账户。', 'provider_account_confirmation_required');
const basisKey = (w: { id: string; rev: number; epoch: string }) => `${w.id}:${w.rev}:${w.epoch}`;
type StudyTurn = ReturnType<typeof studyTurn>;
const storedRoute = (turn: StudyTurn) => ({
  activeProviderId: turn.providerId ?? 'default',
  protocol: (turn.protocol === 'anthropic' ? 'anthropic' : 'openai') as 'anthropic' | 'openai',
  baseUrl: turn.baseUrl,
  model: turn.model,
  reasoningEffort: turn.reasoningEffort ?? 'high',
});
const readOriginTurn = async (tx: ReadTransaction, session: string) =>
  studyTurnForRouting(studyTurn((await readOwnStudyTurn(tx, session)).value));

export type CaseId = StudyCaseId;
export const isAgentCase = (selected: string) => selected === 'companion';
export function caseId(value: unknown): CaseId {
  if (!isStudyCaseId(value)) throw fieldError('caseId', '对话类型无效。', value);
  return value;
}

async function readRecentConversations(tx: ReadTransaction) {
  const { rows } = await listRecentStudyConversations(tx, slotType);
  const result = [];
  const missingTitles: Array<{ sessionId: string; question: string; reply?: string | undefined }> = [];
  for (const row of rows) {
    const fact = await readAvailable(() => readOwnStudyTurn(tx, row.id));
    if (!fact) continue;
    const { answer, turnOnly, caseId, attachment } = studyTurn(fact.value);
    const crisis = row.isCrisis || evaluateCrisisSupport(answer ?? '') !== undefined;
    if (crisis || turnOnly) {
      result.push({ id: row.id, title: crisis ? '安全支持对话' : '仅本轮使用的对话', caseId });
      continue;
    }
    if (!answer) continue;
    const generated = row.generatedTitle && stripMkxToFallback(row.generatedTitle).trim();
    if (!attachment?.inquiry && !generated && missingTitles.length < 3)
      missingTitles.push({ sessionId: row.id, question: answer, ...(row.firstReply && { reply: row.firstReply }) });
    result.push({ id: row.id, title: generated || fallbackConversationTitle(answer), caseId });
  }
  return { result, missingTitles };
}

async function projectWrites(
  tx: ReadTransaction, writes: readonly WorkspaceWriteReceipt[], check: ExternalSourceCheck,
): Promise<readonly WorkspaceWriteView[]> {
  const ids = writes.filter(workspaceWriteNeedsCurrentFact).map(w => w.id);
  if (!ids.length && !writes.some(w => w.activity?.status === 'proposed' && w.activity.level === 3)) return writes;
  const facts = new Map((await listFactsStatus(tx, ids)).map(row => [row.id, row]));
  const memoryTypes = new Set<string>();
  const pending = writes.map(write => {
    const fact = facts.get(factId(write.id));
    const savedPage = write.page?.status === 'saved' ? write.page : undefined;
    const current = fact?.retractedRev === null && fact.currentRev === write.rev;
    const memoryType = current && write.memory && !savedPage && write.relation?.status !== 'saved' ? fact.type : undefined;
    if (memoryType) memoryTypes.add(memoryType);
    return { write, fact, savedPage, current, memoryType };
  });
  const memoryIds = pending.flatMap(entry => entry.memoryType ? [entry.write.id] : []);
  const replaced = collectSupersededClaimIds(
    memoryTypes.size ? await readSupersedingFacts(tx, { types: [...memoryTypes], targets: memoryIds }) : [],
  );
  return Promise.all(
    pending.map(async ({ write, fact, savedPage, current, memoryType }) => {
      if (write.activity?.status === 'proposed' && write.activity.level === 3) {
        const proposal = await readProposalById(tx, write.activity.proposalId as CommandId);
        if (proposal?.state === 'pending') return write;
        return { id: write.id, rev: write.rev, title: '排期回执', activity: { status: 'changed' as const } };
      }
      if (write.question?.status === 'saved') {
        const status = await questionWriteStatus(tx, factId(write.id), write.rev, write.question.undo_token, check);
        return status === 'saved' ? write : { id: write.id, rev: write.rev, title: '题目回执', question: { status } };
      }
      if (current && (!memoryType || !replaced.get(memoryType)?.has(write.id))) return write;
      const undone = Boolean(savedPage && (await readRecordedCommand(tx, textbookUndoId(savedPage.undo_token)))?.state === 'done');
      return projectStaleWorkspaceWrite(write, Boolean(fact?.retractedRev), undone);
    }),
  );
}

async function recoverRevokedReceipts(tx: ReadTransaction, turnIds: string[]) {
  if (!turnIds.length) return new Map<string, WorkspaceWriteReceipt[]>();
  const { rows } = await listPriorTeachingWrites<WorkspaceWriteReceipt>(tx, slotType, turnIds);
  return new Map(rows.map(({ id, writes }) => [id, revokedReplyWriteReceipts(writes)]));
}

async function readableTurnMounts(tx: ReadTransaction, session: string, timeline: readonly SessionTurnView[], check: ExternalSourceCheck) {
  const last = timeline.at(-1);
  const visible = timeline.filter(row =>
    (row.feedback && row.feedback.action !== 'reply_unavailable') || (row === last && row.status === 'pending'));
  return new Map(await Promise.all(visible.map(async row => [row.id, await turnArtifacts(tx, session, row.id, check)] as const)));
}

const isIntake = (type: string) => type === intakeFactType || type === 'capture.intakeDocument';

async function enrichWorkspaceBasis(tx: ReadTransaction, timeline: readonly SessionTurnView[], check: ExternalSourceCheck) {
  const wanted = new Map(timeline.flatMap(t => (t.feedback?.workspaceBasis ?? [])
    .filter(w => !w.title || isIntake(w.type)).map(w => [basisKey(w), w])));
  if (!wanted.size) return;
  const refs = [...wanted.values()];
  const { rows } = await listPinnedTeachingMetadata(tx, refs.map(w => w.id), refs.map(w => w.rev));
  const meta = new Map<string, WitnessMetadata>();
  for (const row of rows) {
    const key = basisKey(row);
    if (!wanted.has(key)) continue;
    if (row.type === 'capture.source') {
      try {
        await check({
          type: row.type,
          value: row.data,
          purpose: row.purpose,
          ref: { learner: tx.learner, id: row.id as FactId, rev: row.rev as FactSnapshot['ref']['rev'] },
          accessEpoch: row.epoch as FactSnapshot['accessEpoch'],
        } as FactSnapshot);
      } catch {
        continue;
      }
    }
    const materialId = isIntake(row.type) && isRecord(row.data) && row.data.materialId;
    meta.set(key, {
      ...describeBasisFact(row.type, row.data),
      ...(isUlid(materialId) && { materialId }),
    });
  }
  for (const t of timeline) {
    if (t.feedback?.workspaceBasis?.length)
      t.feedback = {
        ...t.feedback,
        workspaceBasis: t.feedback.workspaceBasis.map(w => ({ ...meta.get(basisKey(w)), ...w })),
      };
  }
}

// A turn without feedback may still appear in history as a recovered memory receipt.
// Only the absence of a readable reply matters here, not whether a receipt exists.
const unavailableFeedback = (row: SessionTurnView) => !row.feedback || row.feedback.action === 'reply_unavailable';

async function normalizeFeedbackEndReason(
  value: DisplayTurn,
  turnId: string,
  checkpointStatus: (id: string) => Promise<string | undefined>,
): Promise<DisplayTurn> {
  const { endReason, ...clean } = value;
  if (endReason || clean.rationale !== LEGACY_CANCEL_RATIONALE) return clean;
  if ((await checkpointStatus(turnId)) !== 'abandoned') return clean;
  const message = clean.message === LEGACY_CANCEL_MESSAGE
    ? AUTO_END_MESSAGE
    : clean.message.endsWith(LEGACY_CANCEL_SUFFIX)
      ? `${clean.message.slice(0, -LEGACY_CANCEL_SUFFIX.length)}${AUTO_END_SUFFIX}`
      : clean.message;
  return { ...clean, rationale: AUTO_END_RATIONALE, message };
}

async function readSessionView(
  tx: ReadTransaction,
  session: string,
  check: ExternalSourceCheck,
  knownMounts: ReadonlySet<string>,
  checkpointStatus: (id: string) => Promise<string | undefined>,
) {
  const timeline = await readSessionHistory(tx, session, check);
  const last = timeline.at(-1);
  if (!last) throw new RequestError(404, '这次学习会话不存在。');
  const partial = last.failureKind && await readInterruptedReply(tx, last.id, check);
  await enrichWorkspaceBasis(tx, timeline, check);
  const mounts = await readableTurnMounts(tx, session, timeline, check);
  const currentObject = last.submission.classroom || last.feedback?.action === 'reply_unavailable'
    ? undefined : last.submission.currentObject;
  const recoveryIds = timeline.filter(unavailableFeedback).map(row => row.id);
  const recovered = await recoverRevokedReceipts(tx, recoveryIds);
  const memory = await recoverTurnMemoryReceipts(
    tx,
    recoveryIds.filter(id => !recovered.get(id)?.some(w => w.memory)),
  );
  const { receipts: interactionReceipts, chatMessageAccess } = await sessionInteractionView(
    tx, session, timeline, check,
  );
  const isHistoricalInterrupted = (row: SessionTurnView) =>
    row !== last && !row.feedback && !row.submission.classroom &&
    row.submission.caseId === 'companion' && Boolean(row.failureKind);
  const rawTurns = await Promise.all(
    timeline
      .filter(row => row.feedback || memory.has(row.id) || isHistoricalInterrupted(row))
      .map(async row => {
        const rawWrites = row.feedback?.writes ?? [
          ...(recovered.get(row.id) ?? []),
          ...(memory.get(row.id) ?? []),
        ];
        const writes = rawWrites.length ? await projectWrites(tx, rawWrites, check) : undefined;
        const answer = await interactionUserMessage(tx, row, chatMessageAccess);
        if (isHistoricalInterrupted(row)) {
          const interrupted = await readInterruptedReply(tx, row.id, check);
          const draft = interrupted?.value.message?.trim() ? interrupted.value.message : undefined;
          if (!answer && !draft && !writes?.length) return null;
          return {
            action: 'reply_unavailable' as const,
            model: row.submission.model,
            rationale: '',
            message: '',
            reads: [],
            evidenceIds: [],
            interrupted: true as const,
            ...(row.failureKind && { failureKind: row.failureKind }),
            ...(draft && { interruptedReply: draft }),
            ...(writes && { writes }),
            turnId: row.id,
            artifacts: [],
            ...(row.backgroundUnderstanding && { backgroundUnderstanding: row.backgroundUnderstanding }),
            ...(answer && { answer }),
          };
        }
        const value = row.feedback
          ? await normalizeFeedbackEndReason(row.feedback, row.id, checkpointStatus)
          : (unavailableReply(row.submission.model) as DisplayTurn);
        return {
          ...projectTeachingFeedback(value),
          ...(value.standingDirectiveDraft && row.derivationId && value.repliedAtMs && {
            standingDirectiveDraft: {
              ...value.standingDirectiveDraft,
              draftId: row.derivationId,
              expiresAtMs: value.repliedAtMs + directiveDraftLifetimeMs,
            },
          }),
          ...(writes && { writes }),
          turnId: row.id,
          artifacts: mounts.get(row.id)?.snapshots ?? [],
          ...(row.backgroundUnderstanding && { backgroundUnderstanding: row.backgroundUnderstanding }),
          ...(answer && { answer }),
        };
      }),
  );
  const turns = rawTurns.filter((item): item is NonNullable<typeof item> => item !== null);
  const isTurnOnly = Boolean(timeline[0]?.submission.turnOnly || last.submission.turnOnly);
  const pendingAnswer = last.status !== 'ready' && await interactionUserMessage(tx, last, chatMessageAccess);
  return {
    id: last.submission.sessionId, caseId: last.submission.caseId, currentTurnId: last.id, status: last.status,
    ...(interactionReceipts.length ? { interactionReceipts } : {}),
    ...(isTurnOnly ? { privacyProfile: 'turn_only' as const } : {}),
    ...(last.backgroundUnderstanding ? { backgroundUnderstanding: last.backgroundUnderstanding } : {}),
    ...(timeline[0]?.submission.attachment ? { attachment: timeline[0].submission.attachment } : {}),
    ...(currentObject ? {
      currentObject: { alias: currentObjectAlias(currentObject.kind), id: currentObject.id, rev: currentObject.rev },
    } : {}),
    ...(pendingAnswer && { pendingAnswer }),
    ...(last.failureKind ? { error: last.error, failureKind: last.failureKind } : {}),
    ...(partial !== undefined && { interruptedReply: partial?.value.message ?? null }),
    ...(last.status === 'pending' ? { artifacts: mounts.get(last.id)?.snapshots ?? [] } : {}),
    ...mountPermissionFields([...mounts.values()].flatMap(turn => turn.unconfirmed), knownMounts),
    turns,
  };
}

export const loadHistory = (db: Db, session: string) => studioHost(db).snapshot(tx => readSessionHistory(tx, session));
export async function recentConversations(db: Db) {
  const { result, missingTitles } = await studioHost(db).snapshot(tx => readRecentConversations(tx));
  missingTitles.forEach(item => scheduleSessionTitle(db, item));
  return result;
}
export const sessionMountPermissions = (db: Db, session: string) =>
  externalSourceReadScope(db, studioLearner).read(async (tx, check) => {
    const timeline = await readSessionHistory(tx, session, check);
    const turns = [...(await readableTurnMounts(tx, session, timeline, check)).values()];
    return {
      unavailableTurnIds: timeline.filter(unavailableFeedback).map(row => row.id),
      authorizedMountIds: turns.flatMap(t => t.snapshots.map(a => a.mountId)),
      unconfirmed: turns.flatMap(t => t.unconfirmed),
    };
  });
export const getSession = (
  db: Db,
  session: string,
  knownMounts: ReadonlySet<string> = new Set(),
) => {
  const scope = externalSourceReadScope(db, studioLearner);
  const checkpoints = createAgentCheckpointStore(db, studioLearner, session);
  return scope.read((tx, check) =>
    readSessionView(tx, session, check, knownMounts, id => checkpoints.status(id)),
  );
};

type TurnRequest = StudyTurnReplay & { id: FactId; command: CommandId; requestedRoute: unknown };
const effectiveRequest = (request: TurnRequest, turnOnly?: boolean): TurnRequest =>
  turnOnly ? { ...request, grants: [], currentObject: undefined, allowBackgroundUnderstanding: false } : request;
const requestedAccount = (route: unknown) =>
  route && typeof route === 'object' && 'accountRevision' in route ? route.accountRevision : undefined;

function buildTurnRequest(
  req: string, session: string, parent: string | null, answer: string | null,
  [requestedMcp, requestedRoute, requestedObject, requestedBackground, , , ask]: unknown[],
  attachment?: TurnRequest['attachment'],
): TurnRequest {
  const textbookAsk = ask === undefined ? undefined : tryOr(() => textbookAskTarget(ask));
  if (ask !== undefined && !textbookAsk) throw fieldError('textbookAsk', '教材追问位置无效。', ask);
  const grants = tryOr(() => studyMcpGrants(requestedMcp));
  if (!grants) throw fieldError('mcpGrants', '本轮 MCP 工具选择无效。', requestedMcp);
  const currentObject = studyCurrentObjectRequest(requestedObject);
  if (currentObject === null) throw fieldError('currentObject', '当前学习对象须包含类型、ID 和版本。', requestedObject);
  if (requestedBackground !== undefined && typeof requestedBackground !== 'boolean')
    throw fieldError('allowBackgroundUnderstanding', '本轮后台理解授权无效。', requestedBackground);
  return {
    id: parent ? nextTurn(session, parent) : factId(session), command: requestCommand(req),
    session, parent, answer, ...(attachment ? { attachment } : {}),
    ...(textbookAsk && !attachment && !evaluateCrisisSupport(answer ?? '') && { textbookAsk }),
    requestedRoute, grants, currentObject, allowBackgroundUnderstanding: requestedStudyBackgroundUnderstanding(requestedBackground),
  };
}

async function bindAttachment(tx: ReadTransaction, requested: NonNullable<TurnRequest['attachment']>, bindId?: FactId) {
  const invalidSelection = () => new RequestError(400, '选段须出自所选材料，请重新打开原文。');
  let attachment;
  if ('text' in requested) attachment = requested;
  else {
    const source = await readMaterialText(tx, requested.id);
    if (!source) throw invalidSelection();
    attachment = { ...requested, title: source.title, text: textSlice(source.text, 0, 16_000).content };
  }
  const basis = await attachmentSources(tx, attachment, bindId && { id: bindId, phase: 'bind' });
  if (!basis) throw invalidSelection();
  if (attachment.exploration && !basis.turnOnly) throw new RequestError(400, '共探需要仅本轮材料。');
  if (basis.turnOnly && attachment.mode !== 'ask') throw new RequestError(400, '仅本轮材料只可用于本轮提问，暂不支持备课模式。');
  return { attachment, attachmentBasis: basis.digest, ...(basis.turnOnly && { turnOnly: true }) };
}

function bindTurnMcp(grants: TurnRequest['grants'], agent: boolean, settings: ProviderSettings) {
  if (!grants.length) return;
  if (!agent) throw new RequestError(400, '此活动未开放 MCP 工具。');
  if (!tryOr(() => resolveMcpGrants(grants, settings))) throw new RequestError(409, 'MCP 设置已变化，请重新选择本轮工具。');
  return { mcpGrants: grants, mcpRevision: mcpRevision(grants, settings) };
}

async function queueSubmittedTurn(tx: DbTransaction, tick: Tick, id: FactId, resume = false) {
  const submission = studyTurn((await readOwnStudyTurn(tx, id)).value);
  if (submission.classroom?.mode === 'prepared') return;
  const origin = submission.parentId ? await readOriginTurn(tx, submission.sessionId) : submission;
  const guarded = requiresAccountConfirmation(submission) || requiresAccountConfirmation(origin);
  if (guarded && (!submission.accountConfirmation || !submission.accountRevision || !origin.accountConfirmation))
    throw confirmAccount();
  if (submission.accountRevision) {
    const settings = await checkProviderAccount(
      tx,
      { providerId: submission.providerId ?? 'default', accountRevision: submission.accountRevision },
      turnTask(submission.caseId, origin.attachment?.mode === 'prepare'),
    );
    if (!settings || !sameRoute(submission, settings)) throw confirmAccount();
    if (submission.workspaceRevision && (await workspaceRouteRevision(settings)) !== submission.workspaceRevision) throw confirmAccount();
  }
  if (origin.attachment && !(await attachmentCurrent(tx, origin)))
    throw new RequestError(409, '选段的原件或版本已经变化，请重新打开原文。');
  if (!resume) {
    await tx.insert('slot_state', { learner_id: tx.learner, slot_type: slotType, slot_key: id, scope_keys: '{}', changed_tick: tick });
  }
  const deriver = submission.learningToolsVersion ? learningToolsMethod : guarded ? confirmedTeachingMethod : methodName;
  await requestWork(tx, tick, { slotType, slotKey: id, deriver }, guarded ? 'routed_pending' : 'pending');
}

function verifyTurnRoute(requested: unknown, settings: ProviderSettings, origin: StudyTurn | undefined, needsConfirmation: boolean) {
  if (!routeMatchesInput(requested, settings))
    throw needsConfirmation ? confirmAccount() : new RequestError(409, '模型配置已更改，请重新确认。');
  if (origin && !sameRoute(origin, settings))
    throw needsConfirmation ? confirmAccount() : new RequestError(422, '这次对话已绑定原模型配置，请切回该配置或新建对话。');
}

export async function openStudio(
  db: Db,
  activity: LoadedModule,
  { jitCounters = [], enableJit = false }: {
    jitCounters?: readonly StudioJitCounter[];
    enableJit?: boolean | (() => Promise<boolean>);
  } = {},
) {
  const host = studioHost(db);
  const hooks = createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      for (const change of changes) {
        if (change.factType === 'activity.studyTurn' && change.kind === 'create') await queueSubmittedTurn(tx, tick, change.ref.id);
      }
    },
  });
  const sources = await Promise.all(['capture', 'content'].map(studioModule));
  await ensureAgentCheckpoints(db);
  await ensureLearnerRow(db, studioLearner);
  await blockUnconfirmedTeachingWork(host.lockedTx, slotType, confirmAccount().message);
  const isJitEnabled = typeof enableJit === 'function' ? enableJit : async () => enableJit;
  const steerReqs = new Map<string, { turnId: string; text: string }>();
  const loadSession = (session: string) => getSession(db, session);
  async function lastTurn(session: string, answering?: string) {
    const last = (await loadHistory(db, session)).at(-1);
    if (!last) throw new RequestError(404, '学习会话不存在。');
    if (answering && last.submission.classroom) throw new RequestError(409, '请在课堂步骤内完成学习活动。');
    if (answering && last.id !== answering) throw new RequestError(409, '此题已有回答，请刷新后查看下一步。');
    return last;
  }
  async function tryAbandonInteraction(
    session: string,
    turnId: string,
    reason: PendingTurnEndReason,
  ): Promise<'not_abandoned' | 'ended' | 'already_done'> {
    let last: SessionTurnView | undefined;
    try {
      last = (await loadHistory(db, session)).at(-1);
    } catch (error) {
      if (error instanceof RequestError) return 'not_abandoned';
      throw error;
    }
    if (!last || last.id !== turnId || last.status !== 'pending' || last.submission.turnOnly) {
      return 'not_abandoned';
    }
    const store = createAgentCheckpointStore(db, studioLearner, session);
    const status = await store.status(turnId);
    const endReason: PendingTurnEndReason | undefined =
      status === 'suspended' && await abandonAgent(store, turnId)
        ? reason
        : status === 'abandoned' || (status === 'suspended' && await store.status(turnId) === 'abandoned')
          ? 'interaction_ended'
          : undefined;
    if (!endReason) return 'not_abandoned';
    const finished = await cancelPendingTurnWork({
      db, learner: studioLearner, slotType, purpose, turnId,
      model: last.submission.model, turnOnly: last.submission.turnOnly, reason: endReason,
    });
    return finished ? 'ended' : 'already_done';
  }
  async function abandonInteraction(
    session: string,
    turnId: string,
    reason: PendingTurnEndReason = 'interaction_ended',
  ) {
    return (await tryAbandonInteraction(session, turnId, reason)) === 'ended';
  }
  const sessionReply = async (session: string, turnOnly?: boolean) => ({
    ...(await loadSession(session)),
    ...(turnOnly ? { privacyProfile: 'turn_only' as const } : {}),
  });

  async function bindTurnAccount(
    { requestedRoute, parent, attachment }: TurnRequest, origin: StudyTurn | undefined,
    settings: ProviderSettings, workspaceRevision?: string,
  ) {
    const account = providerAccount(settings);
    const supplied = requestedAccount(requestedRoute);
    const jitCounter =
      account && !parent && workspaceRevision && !attachment && (await isJitEnabled())
        ? studioJitCounter(jitCounters, settings)
        : undefined;
    const confirmed = account && supplied === account.accountRevision;
    const learningTools = workspaceRevision && confirmed && (!origin || origin.learningToolsVersion === 1);
    const bindAccount = attachment || jitCounter || learningTools;
    const protectedTurn = bindAccount || (origin && requiresAccountConfirmation(origin));
    const needsConfirmation = Boolean(protectedTurn || supplied !== undefined);
    if ((needsConfirmation && !confirmed) || (protectedTurn && origin && !origin.accountConfirmation)) throw confirmAccount();
    const accountRevision = bindAccount ? account?.accountRevision : origin?.accountRevision;
    verifyTurnRoute(requestedRoute, settings, origin, needsConfirmation);
    return {
      ...(learningTools && { learningToolsVersion: 1 }),
      ...(jitCounter && { jitContextVersion: 1, jitCounterId: jitCounter.id }),
      ...(accountRevision && { accountRevision, accountConfirmation: 1 }),
    };
  }

  async function submit(request: TurnRequest, selected: CaseId, rest: readonly unknown[]) {
    const { id, session, parent, answer, attachment: requested } = request;
    if (request.allowBackgroundUnderstanding && selected !== 'companion')
      throw new RequestError(400, '本轮后台理解授权仅用于普通同伴对话。');
    const origin = parent ? await host.snapshot(tx => readOriginTurn(tx, session)) : undefined;
    const bindId = !parent && selected === 'companion' ? id : undefined;
    const material = requested && await host.snapshot(tx => bindAttachment(tx, requested, bindId));
    if (material) request.attachment = material.attachment;
    const turnOnly = material?.turnOnly;
    const attachment = origin?.attachment ?? material?.attachment;
    const inquiry = attachment?.inquiry;
    const isolated = inquiry?.scope === 'selection-only';
    if (inquiry && (request.allowBackgroundUnderstanding ||
        (isolated && (request.grants.length || request.currentObject)))) {
      throw new RequestError(400, '请重新确认追问范围。');
    }
    const { grants, currentObject, allowBackgroundUnderstanding } = effectiveRequest(request, turnOnly);
    const settings = await loadSettings(turnTask(selected, attachment?.mode === 'prepare'));
    const agent = !turnOnly && !isolated && isAgentCase(selected);
    const mcp = bindTurnMcp(grants, agent, settings);
    const workspaceRevision =
      agent && selected === 'companion' && !(origin?.attachment && !origin.workspaceRevision)
        ? await workspaceRouteRevision(settings)
        : undefined;
    const account = await bindTurnAccount(request, origin, settings, workspaceRevision);
    let boundObject;
    if (currentObject) {
      if (selected !== 'companion' || attachment)
        throw new RequestError(400, '当前学习对象只用于未附选段的自由对话。');
      if (!workspaceRevision) throw new RequestError(403, '此模型未获准访问学习工作区。', 'workspace_grant_required');
      const opened = await host.snapshot(tx =>
        readCurrentLearningObject(tx, currentObject, externalSourceRecipient(modelRecipientId(settings, workspaceRevision))),
      );
      if (!opened) throw new RequestError(403, '无法为本轮打开该版本及所需依据。', 'current_record_unavailable');
      boundObject = { ...currentObject, basisDigest: opened.basisDigest };
    }

    const textbookAsk = selected === 'companion' && !turnOnly && !origin?.turnOnly && request.textbookAsk;
    const data = {
      caseId: selected, sessionId: session, parentId: parent, answer,
      ...(textbookAsk && { textbookAsk: { ...textbookAsk, occurredAt: new Date().toISOString() } }),
      ...material,
      ...(allowBackgroundUnderstanding && { allowBackgroundUnderstanding: true }),
      ...(boundObject && { currentObject: boundObject }),
      ...account,
      ...(agent && { agentVersion: workspaceRevision ? 2 : 1, allowSearch: settings.allowSearch }),
      ...(workspaceRevision && { workspaceRevision, memoryVersion: 1 }),
      model: settings.model, reasoningEffort: settings.reasoningEffort, providerId: settings.activeProviderId,
      protocol: settings.protocol, baseUrl: settings.baseUrl,
      ...mcp,
    };
    const scratch = selected === 'companion' && isRecord(rest[4]) && typeof rest[4].route === 'string' && rest[4].route.trim()
      ? parseEphemeralScratchDraft(rest[4]) : undefined;
    const focus = [currentObject?.id ?? session, scratch?.paperId, scratch?.questionId, scratch?.blockId];
    const turnHooks = selected === 'companion' ? withTurnHints(hooks, id, rest[5], focus, scratch) : hooks;
    const handleSubmit = host.boundHandler([activity, ...sources], turnHooks, undefined, {
      verifyTurnUses,
      crossModuleWrites: { 'activity.submitTurn': { set_purpose: [materialType, intakeFactType] } },
    });
    await handleSubmit({
      purpose: turnOnly ? 'storage' : purpose, id: request.command, type: 'activity.submitTurn', input: { id, data } as Json,
    });
    return sessionReply(session, turnOnly);
  }

  async function replay(request: TurnRequest) {
    const row = await readSubmittedTurnReplay(db, studioLearner, request.command);
    if (!row) return null;
    const existing = studyTurn(row.data);
    if (existing.accountConfirmation && requestedAccount(request.requestedRoute) !== existing.accountRevision) throw confirmAccount();
    const replayRequest = effectiveRequest(request, existing.turnOnly);
    if (!matchesStudyTurnReplay(existing, replayRequest) || !routeMatchesInput(request.requestedRoute, storedRoute(existing)))
      throw new RequestError(409, '同一个提交标识已经用于不同内容。');
    return sessionReply(request.session, existing.turnOnly);
  }

  async function submitOrReplay(request: TurnRequest, selected: string, rest: readonly unknown[]) {
    try {
      return await submit(request, caseId(selected), rest);
    } catch (error) {
      const prior = await replay(request);
      if (prior) return prior;
      if (request.parent && (await loadHistory(db, request.session)).at(-1)?.id !== request.parent)
        throw new RequestError(409, '另一份回答已提交，请刷新会话。');
      throw error;
    }
  }

  return {
    classrooms: openClassrooms(db, activity, hooks, abandonInteraction),
    async recordTitle(id: string, query: URLSearchParams) {
      const record = studyCurrentObjectRequest({ id, kind: query.get('kind'), rev: Number(query.get('rev')) });
      if (!record || (record.kind !== 'attempt' && record.kind !== 'page')) return null;
      const settings = await loadSettings('companion');
      const revision = await workspaceRouteRevision(settings);
      if (!revision) return null;
      const recipient = modelRecipientId(settings, revision);
      const maySend = externalSourceRecipient(recipient);
      const result = await host.snapshot(async tx => {
        const held = await listMemoryHolds(tx);
        if (held.has(id)) return null;
        const current = await readAvailable(() => host.read(tx, purpose).fact(factId(id), { mode: 'following' }));
        if (current?.ref.rev !== record.rev) return null;
        const opened = await readCurrentLearningObject(tx, record, maySend, undefined, purpose, 'preview', held);
        const title = opened?.view.title.trim();
        return title && !isUlid(title) ? { id, kind: record.kind, rev: record.rev, title } : null;
      });
      if (!result) return null;
      const latest = await loadSettings('companion');
      return await workspaceRouteRevision(latest) === revision && modelRecipientId(latest, revision) === recipient ? result : null;
    },
    abandonInteraction,
    requeueTurn: (tx: DbTransaction, tick: Tick, id: FactId) => queueSubmittedTurn(tx, tick, id, true),
    start: async (selected: CaseId, reqId: string, question?: unknown, shared?: unknown, ...rest: unknown[]) => {
      const answer = isAgentCase(selected) ? requestText(question, 'question', '请输入 1 至 4000 字的问题。', 4000) : null;
      let attachment;
      if (shared !== undefined) {
        if (selected !== 'companion') throw new RequestError(400, '请在自由对话中使用个人材料。');
        attachment = tryOr(() => studyAttachmentRequest(shared));
        if (!attachment) throw new RequestError(400, '请选择材料或其片段。');
      }
      const req = buildTurnRequest(reqId, firstTurn(reqId), null, answer, rest, attachment);
      return (await replay(req)) ?? submitOrReplay(req, selected, rest);
    },
    answer: async (session: string, parent: unknown, input: unknown, reqId: string, ...rest: unknown[]) => {
      const text = requestText(input, 'answer', '请输入 1 至 4000 字的回答。', 4000);
      if (!isUlid(parent)) throw fieldError('parentId', '提交时须指明当前问题。', parent);
      const req = buildTurnRequest(reqId, session, parent, text, rest);
      const prior = await replay(req);
      if (prior) return prior;
      let last = await lastTurn(session, parent);
      const abandonOutcome = await tryAbandonInteraction(session, parent, 'interaction_ended');
      const abandoned = abandonOutcome !== 'not_abandoned';
      if (abandonOutcome === 'not_abandoned' && last.status === 'pending') {
        last = await lastTurn(session, parent);
      }
      if (abandoned || last.status !== 'pending') {
        return submitOrReplay(req, last.submission.caseId, rest);
      }
      if (last.submission.caseId !== 'companion') throw new RequestError(409, '请先等同伴完成这一轮。');
      if (last.submission.turnOnly) throw new RequestError(409, '仅本轮对话不能追加追问。');
      const existing = steerReqs.get(reqId);
      if (existing && (existing.turnId !== last.id || existing.text !== text))
        throw new RequestError(409, '同一个提交标识已经用于不同内容。');
      if (!existing) {
        steerReqs.set(reqId, { turnId: last.id, text });
        await globalTurnSteeringRegistry.enqueueSteer(last.id, reqId, text, { allowPreRegister: true });
        await publishTurnStreamActivity(db, session, last.id, { kind: 'steer', delta: text }, studioLearner);
      }
      return loadSession(session);
    },
    cancel: async (session: string) => {
      const last = await lastTurn(session);
      const outcome = await tryAbandonInteraction(session, last.id, 'user_cancel');
      let cancelled = outcome === 'ended';
      if (outcome === 'not_abandoned' && last.status === 'pending') {
        const store = createAgentCheckpointStore(db, studioLearner, session);
        const status = await store.status(last.id);
        const alreadyAbandoned = status === 'abandoned' || (
          status === 'suspended' && !(await abandonAgent(store, last.id)) &&
          await store.status(last.id) === 'abandoned'
        );
        cancelled = await cancelPendingTurnWork({
          db, learner: studioLearner, slotType, purpose, turnId: last.id,
          model: last.submission.model, turnOnly: last.submission.turnOnly,
          reason: alreadyAbandoned ? 'interaction_ended' : 'user_cancel',
        });
      }
      return { cancelled, session: await loadSession(session) };
    },
  };
}

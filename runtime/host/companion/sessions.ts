import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { rememberRevisionBurst } from '../core/dialogue-pacing.ts';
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
  createAgentCheckpointStore, ensureAgentCheckpoints, ensureLearnerRow, factId, listFactsStatus, listLiveFactRows,
  readAvailable, readRecordedCommand,
  recordCompletedEffect, requestWork,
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
import { attachmentCurrent, attachmentSources, readMaterialText, readOwnStudyTurn, textSlice } from '../core/reading.ts';
import { blockUnconfirmedTeachingWork, cancelPendingTurnWork, readSubmittedTurnReplay } from '../core/session-effects.ts';
import { checkProviderAccount, loadSettings, providerAccount, type ProviderSettings } from '../core/settings.ts';
import { publishTurnStreamActivity } from '../core/stream-kit.ts';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { listRecentStudyConversations } from '@mangekyo/module-activity/views/study-conversations';
import { listPriorTeachingWrites } from '@mangekyo/module-companion/views/teaching-writes';
import { listPinnedTeachingMetadata } from '@mangekyo/module-companion/views/teaching-metadata';
import {
  directiveDraftLifetimeMs, readSessionHistory,
  type DisplayTurn, type SessionTurnView,
} from '../knowledge/session-history.ts';
import { currentObjectAlias, readCurrentLearningObject } from '../knowledge/current-learning-object.ts';
import { studioJitCounter, type StudioJitCounter } from './first-turn-jit.ts';
import { recoverTurnMemoryReceipts } from '../research/memory-overview.ts';
import type { RecallHttp } from './recall.ts';
import { questionWriteStatus } from './workspace-access.ts';

export const SESSION_TITLE_STEP_KEY = 'session-title:v1';
export const SESSION_TITLE_LABEL = 'companion:session-title';
const titleInFlight = new Set<string>();
const titleFailedAt = new Map<string, number>();
const TITLE_SYSTEM_PROMPT = `你是学习助手的对话命名器。
请根据学习者的提问与同伴回复，生成一个简短、自然、具体的中文对话标题。
要求：
1. 6 到 16 个汉字为宜（最多 24 字），准确点出核心知识点、题目主题或困惑点；
2. 彻底忽略「引用学习项」「换个视角看」「活动：我来教同伴」等系统前缀；
3. 不要加引号、书名号、序号或末尾句号；
4. 仅输出 JSON 对象：{"title":"你的标题"}。`;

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
      { role: 'system', content: TITLE_SYSTEM_PROMPT },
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
  if (!input.question.trim() || titleInFlight.has(input.sessionId) || titleInFlight.size >= 3) return;
  const lastFail = titleFailedAt.get(input.sessionId);
  if (lastFail !== undefined && Date.now() - lastFail < 5 * 60 * 1000) return;
  titleInFlight.add(input.sessionId);
  void (async () => {
    const settings = await loadSettings('background').catch(() => null);
    if (!settings?.baseUrl) return null;
    const result = await runStructuredSkill(
      conversationTitleSkill,
      { question: input.question, ...(input.reply ? { reply: input.reply } : {}) },
      {
        provider: {
          baseUrl: settings.baseUrl, protocol: settings.protocol, model: settings.model, reasoningEffort: settings.reasoningEffort,
          ...(settings.apiKey ? { apiKey: settings.apiKey } : {}),
          ...(settings.capabilities ? { capabilities: settings.capabilities } : {}),
        },
        timeoutMs: 25_000,
      },
    );
    const title = sanitizeConversationTitle(result.output);
    if (!title) return null;
    const digest = createHash('sha256').update(`${input.sessionId}:${input.question.slice(0, 400)}`).digest('hex').slice(0, 32);
    await db.tx({ learner: studioLearner }, tx =>
      tx.withLearnerWrite(tick =>
        recordCompletedEffect(tx, tick, {
          ownerKind: 'session', ownerId: input.sessionId, stepKey: SESSION_TITLE_STEP_KEY,
          label: SESSION_TITLE_LABEL, input: { digest }, result: { title },
        }),
      ),
    );
    return title;
  })()
    .catch(() => null)
    .then(saved => {
      if (saved) titleFailedAt.delete(input.sessionId);
      else titleFailedAt.set(input.sessionId, Date.now());
    })
    .finally(() => { titleInFlight.delete(input.sessionId); });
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
export const isAgentCase = (selected: string) => selected === 'companion' || selected === 'riding';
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
    const { answer, turnOnly, caseId } = studyTurn(fact.value);
    const crisis = row.isCrisis || evaluateCrisisSupport(answer ?? '') !== undefined;
    if (crisis || turnOnly) {
      result.push({ id: row.id, title: crisis ? '安全支持对话' : '仅本轮使用的对话', caseId });
      continue;
    }
    if (!answer) continue;
    const generated = row.generatedTitle && stripMkxToFallback(row.generatedTitle).trim();
    if (!generated && missingTitles.length < 3)
      missingTitles.push({ sessionId: row.id, question: answer, ...(row.firstReply && { reply: row.firstReply }) });
    result.push({ id: row.id, title: generated || fallbackConversationTitle(answer), caseId });
  }
  return { result, missingTitles };
}

async function projectWrites(
  tx: ReadTransaction, writes: readonly WorkspaceWriteReceipt[], check: ExternalSourceCheck,
): Promise<readonly WorkspaceWriteView[]> {
  const ids = writes.filter(workspaceWriteNeedsCurrentFact).map(w => w.id);
  if (!ids.length) return writes;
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
  const replaced = collectSupersededClaimIds(memoryTypes.size ? await listLiveFactRows(tx, { types: [...memoryTypes] }) : []);
  return Promise.all(
    pending.map(async ({ write, fact, savedPage, current, memoryType }) => {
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
  const visible = timeline.filter(row => row.feedback || (row === last && row.status === 'pending'));
  return new Map(await Promise.all(visible.map(async row => [row.id, await turnArtifacts(tx, session, row.id, check)] as const)));
}

async function enrichWorkspaceBasis(tx: ReadTransaction, timeline: readonly SessionTurnView[], check: ExternalSourceCheck) {
  const wanted = new Map(timeline.flatMap(t => (t.feedback?.workspaceBasis ?? []).filter(w => !w.title).map(w => [basisKey(w), w])));
  if (!wanted.size) return;
  const refs = [...wanted.values()];
  const { rows } = await listPinnedTeachingMetadata(tx, refs.map(w => w.id), refs.map(w => w.rev));
  const meta = new Map<string, { title?: string; kind?: string }>();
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
    meta.set(key, describeBasisFact(row.type, row.data));
  }
  for (const t of timeline) {
    if (t.feedback?.workspaceBasis?.length)
      t.feedback = {
        ...t.feedback,
        workspaceBasis: t.feedback.workspaceBasis.map(w => (w.title ? w : { ...w, ...meta.get(basisKey(w)) })),
      };
  }
}

async function readSessionView(
  tx: ReadTransaction,
  session: string,
  check: ExternalSourceCheck,
  knownMounts: ReadonlySet<string>,
  scope: ReturnType<typeof externalSourceReadScope>,
  recall?: RecallHttp['project'],
) {
  const timeline = await readSessionHistory(tx, session, check);
  const last = timeline.at(-1);
  if (!last) throw new RequestError(404, '这次学习会话不存在。');
  await enrichWorkspaceBasis(tx, timeline, check);
  const mounts = await readableTurnMounts(tx, session, timeline, check);
  const currentObject = last.submission.classroom ? undefined : last.submission.currentObject;
  const recoveryIds = timeline.filter(row => !row.feedback || row.feedback.action === 'reply_unavailable').map(row => row.id);
  const recovered = await recoverRevokedReceipts(tx, recoveryIds);
  const memory = await recoverTurnMemoryReceipts(
    tx,
    recoveryIds.filter(id => !recovered.get(id)?.some(w => w.memory)),
  );
  const turns = await Promise.all(
    timeline
      .filter(row => row.feedback || memory.has(row.id))
      .map(async row => {
        const value = row.feedback ?? (unavailableReply(row.submission.model) as DisplayTurn);
        const rawWrites = row.feedback?.writes ?? [...(recovered.get(row.id) ?? []), ...(memory.get(row.id) ?? [])];
        const [writes, projectedRecall] = await Promise.all([
          rawWrites.length ? projectWrites(tx, rawWrites, check) : undefined,
          row.derivationId && value.studyKit ? recall?.(session, row.id, row.derivationId, value.studyKit, scope) : undefined,
        ]);
        return {
          ...projectTeachingFeedback(value, projectedRecall),
          ...(value.standingDirectiveDraft && row.derivationId && value.repliedAtMs && {
            standingDirectiveDraft: {
              ...value.standingDirectiveDraft, draftId: row.derivationId, expiresAtMs: value.repliedAtMs + directiveDraftLifetimeMs,
            },
          }),
          ...(writes && { writes }),
          turnId: row.id,
          artifacts: mounts.get(row.id)?.snapshots ?? [],
          ...(row.backgroundUnderstanding && { backgroundUnderstanding: row.backgroundUnderstanding }),
          ...(row.submission.answer && { answer: row.submission.answer }),
        };
      }),
  );
  const isTurnOnly = Boolean(timeline[0]?.submission.turnOnly || last.submission.turnOnly);
  return {
    id: last.submission.sessionId, caseId: last.submission.caseId, currentTurnId: last.id, status: last.status,
    ...(isTurnOnly ? { privacyProfile: 'turn_only' as const } : {}),
    ...(last.backgroundUnderstanding ? { backgroundUnderstanding: last.backgroundUnderstanding } : {}),
    ...(timeline[0]?.submission.attachment ? { attachment: timeline[0].submission.attachment } : {}),
    ...(currentObject ? { currentObject: { alias: currentObjectAlias(currentObject.kind), id: currentObject.id, rev: currentObject.rev } } : {}),
    ...(last.status !== 'ready' && last.submission.answer ? { pendingAnswer: last.submission.answer } : {}),
    ...(last.error ? { error: last.error } : {}),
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
    const turns = [...(await readableTurnMounts(tx, session, await readSessionHistory(tx, session, check), check)).values()];
    return { authorizedMountIds: turns.flatMap(t => t.snapshots.map(a => a.mountId)), unconfirmed: turns.flatMap(t => t.unconfirmed) };
  });
export const getSession = (
  db: Db,
  session: string,
  projectRecall?: RecallHttp['project'],
  knownMounts: ReadonlySet<string> = new Set(),
) => {
  const scope = externalSourceReadScope(db, studioLearner);
  return scope.read((tx, check) => readSessionView(tx, session, check, knownMounts, scope, projectRecall));
};

type TurnRequest = StudyTurnReplay & { id: FactId; command: CommandId; requestedRoute: unknown };
const effectiveRequest = (request: TurnRequest, turnOnly?: boolean): TurnRequest =>
  turnOnly ? { ...request, grants: [], currentObject: undefined, allowBackgroundUnderstanding: false } : request;
const requestedAccount = (route: unknown) =>
  route && typeof route === 'object' && 'accountRevision' in route ? route.accountRevision : undefined;

export type EphemeralScratchDraft = {
  readonly cropMode: 'lasso' | 'ink'; readonly route: string; readonly title: string; readonly strokeCount: number;
  readonly questionId?: string; readonly paperId?: string; readonly blockId?: string; readonly expiresAt: number;
};
const SCRATCH_DRAFT_TTL_MS = 15 * 60 * 1000;
const ephemeralScratchDrafts = new Map<string, EphemeralScratchDraft>();
const boundedStr = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

export function parseEphemeralScratchDraft(input: unknown): EphemeralScratchDraft | undefined {
  const o = optionalRecord(input);
  if (!o) return undefined;
  const route = boundedStr(o.route, 200), title = boundedStr(o.title, 160);
  const strokeCount = typeof o.strokeCount === 'number' && Number.isSafeInteger(o.strokeCount) && o.strokeCount > 0 ? Math.min(o.strokeCount, 10_000) : 0;
  if (!route || !title || !strokeCount) return undefined;
  const questionId = boundedStr(o.questionId, 80), blockId = boundedStr(o.blockId, 80);
  const paperId = isUlid(o.paperId) ? o.paperId : undefined;
  return {
    cropMode: o.cropMode === 'lasso' ? 'lasso' : 'ink', route, title, strokeCount, expiresAt: Date.now() + SCRATCH_DRAFT_TTL_MS,
    ...(questionId ? { questionId } : {}), ...(paperId ? { paperId } : {}), ...(blockId ? { blockId } : {}),
  };
}
function rememberEphemeralScratchDraft(turnId: string, raw: unknown) {
  const parsed = parseEphemeralScratchDraft(raw);
  if (!parsed) return;
  const now = Date.now();
  for (const [k, v] of ephemeralScratchDrafts) if (v.expiresAt <= now) ephemeralScratchDrafts.delete(k);
  if (ephemeralScratchDrafts.size >= 32) {
    const oldest = ephemeralScratchDrafts.keys().next().value;
    if (oldest) ephemeralScratchDrafts.delete(oldest);
  }
  ephemeralScratchDrafts.set(turnId, parsed);
}
export function peekEphemeralScratchDraft(turnId: string): EphemeralScratchDraft | undefined {
  const item = ephemeralScratchDrafts.get(turnId);
  if (!item) return undefined;
  if (item.expiresAt <= Date.now()) { ephemeralScratchDrafts.delete(turnId); return undefined; }
  return item;
}
export function clearEphemeralScratchDraft(turnId: string): void { ephemeralScratchDrafts.delete(turnId); }

function rememberPacing(req: TurnRequest, rest: readonly unknown[]) {
  rememberEphemeralScratchDraft(req.id, rest[4]);
  const scratch = peekEphemeralScratchDraft(req.id);
  const focus = [req.currentObject?.id ?? req.session, scratch?.paperId, scratch?.questionId, scratch?.blockId];
  rememberRevisionBurst(req.id, rest[5], JSON.stringify(focus));
}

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
    attachment = { id: requested.id, title: source.title, text: textSlice(source.text, 0, 16_000).content, mode: requested.mode };
  }
  const basis = await attachmentSources(tx, attachment, bindId && { id: bindId, phase: 'bind' });
  if (!basis) throw invalidSelection();
  if (basis.turnOnly && attachment.mode !== 'ask') throw new RequestError(400, '仅本轮材料只可用于本轮提问，暂不支持备课模式。');
  return { attachment, attachmentBasis: basis.digest, ...(basis.turnOnly && { turnOnly: true }) };
}

function bindTurnMcp(grants: TurnRequest['grants'], agent: boolean, settings: ProviderSettings) {
  if (!grants.length) return;
  if (!agent) throw new RequestError(400, '此活动未开放 MCP 工具。');
  if (!tryOr(() => resolveMcpGrants(grants, settings))) throw new RequestError(409, 'MCP 设置已变化，请重新选择本轮工具。');
  return { mcpGrants: grants, mcpRevision: mcpRevision(grants, settings) };
}

async function queueSubmittedTurn(tx: DbTransaction, tick: Tick, id: FactId) {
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
  await tx.insert('slot_state', { learner_id: tx.learner, slot_type: slotType, slot_key: id, scope_keys: '{}', changed_tick: tick });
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
  { projectRecall, jitCounters = [], enableJit = false }: {
    projectRecall?: RecallHttp['project'];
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
  const handleSubmit = host.boundHandler([activity, ...sources], hooks, undefined, {
    crossModuleWrites: { 'activity.submitTurn': { set_purpose: [materialType, intakeFactType] } },
  });
  await ensureAgentCheckpoints(db);
  await ensureLearnerRow(db, studioLearner);
  await blockUnconfirmedTeachingWork(host.lockedTx, slotType, confirmAccount().message);
  const isJitEnabled = typeof enableJit === 'function' ? enableJit : async () => enableJit;
  const steerReqs = new Map<string, { turnId: string; text: string }>();
  const loadSession = (session: string) => getSession(db, session, projectRecall);
  async function lastTurn(session: string, answering?: string) {
    const last = (await loadHistory(db, session)).at(-1);
    if (!last) throw new RequestError(404, '学习会话不存在。');
    if (answering && last.submission.classroom) throw new RequestError(409, '请在课堂步骤内完成学习活动。');
    if (answering && last.id !== answering) throw new RequestError(409, '此题已有回答，请刷新后查看下一步。');
    return last;
  }
  async function abandonInteraction(session: string, turnId: string) {
    const store = createAgentCheckpointStore(db, studioLearner, session);
    if (await store.status(turnId) !== 'suspended' || !await abandonAgent(store, turnId)) return false;
    const last = await lastTurn(session);
    if (last.id === turnId && last.status === 'pending') {
      await cancelPendingTurnWork({
        db, learner: studioLearner, slotType, purpose, turnId,
        model: last.submission.model, turnOnly: last.submission.turnOnly,
      });
    }
    return true;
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

  async function submit(request: TurnRequest, selected: CaseId) {
    const { id, session, parent, answer, attachment: requested } = request;
    if (request.allowBackgroundUnderstanding && selected !== 'companion')
      throw new RequestError(400, '本轮后台理解授权仅用于普通同伴对话。');
    const origin = parent ? await host.snapshot(tx => readOriginTurn(tx, session)) : undefined;
    const bindId = !parent && selected === 'companion' ? id : undefined;
    const material = requested && await host.snapshot(tx => bindAttachment(tx, requested, bindId));
    if (material) request.attachment = material.attachment;
    const turnOnly = material?.turnOnly;
    const attachment = origin?.attachment ?? request.attachment;
    const { grants, currentObject, allowBackgroundUnderstanding } = effectiveRequest(request, turnOnly);
    const settings = await loadSettings(turnTask(selected, attachment?.mode === 'prepare'));
    const agent = !turnOnly && isAgentCase(selected);
    const mcp = bindTurnMcp(grants, agent, settings);
    const workspaceRevision =
      !turnOnly && selected === 'companion' && !(origin?.attachment && !origin.workspaceRevision)
        ? await workspaceRouteRevision(settings)
        : undefined;
    const account = await bindTurnAccount(request, origin, settings, workspaceRevision);
    let boundObject;
    if (currentObject) {
      if (selected !== 'companion' || attachment)
        throw new RequestError(400, '当前学习对象只用于未附选段的自由对话。');
      if (!workspaceRevision) throw new RequestError(403, '此模型未获准访问学习工作区。');
      const opened = await host.snapshot(tx =>
        readCurrentLearningObject(tx, currentObject, externalSourceRecipient(modelRecipientId(settings, workspaceRevision))),
      );
      if (!opened) throw new RequestError(403, '无法为本轮打开该版本及所需依据。请核对教学用途和版本。');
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

  async function submitOrReplay(request: TurnRequest, selected: string) {
    try {
      return await submit(request, caseId(selected));
    } catch (error) {
      const prior = await replay(request);
      if (prior) return prior;
      if (request.parent && (await loadHistory(db, request.session)).at(-1)?.id !== request.parent)
        throw new RequestError(409, '另一份回答已提交，请刷新会话。');
      throw error;
    }
  }

  return {
    classrooms: openClassrooms(db, activity, hooks),
    abandonInteraction,
    start: async (selected: CaseId, reqId: string, question?: unknown, shared?: unknown, ...rest: unknown[]) => {
      const answer = isAgentCase(selected) ? requestText(question, 'question', '请输入 1 至 4000 字的问题。', 4000) : null;
      let attachment;
      if (shared !== undefined) {
        if (selected !== 'companion') throw new RequestError(400, '请在自由对话中使用个人材料。');
        attachment = tryOr(() => studyAttachmentRequest(shared));
        if (!attachment) throw new RequestError(400, '请选择材料或其片段。');
      }
      const req = buildTurnRequest(reqId, firstTurn(reqId), null, answer, rest, attachment);
      if (selected === 'companion') rememberPacing(req, rest);
      return (await replay(req)) ?? submitOrReplay(req, selected);
    },
    answer: async (session: string, parent: unknown, input: unknown, reqId: string, ...rest: unknown[]) => {
      const text = requestText(input, 'answer', '请输入 1 至 4000 字的回答。', 4000);
      if (!isUlid(parent)) throw fieldError('parentId', '提交时须指明当前问题。', parent);
      const req = buildTurnRequest(reqId, session, parent, text, rest);
      const prior = await replay(req);
      if (prior) return prior;
      const last = await lastTurn(session, parent);
      const abandoned = await abandonInteraction(session, parent);
      if (abandoned || last.status !== 'pending') {
        if (last.submission.caseId === 'companion') rememberPacing(req, rest);
        return submitOrReplay(req, last.submission.caseId);
      }
      if (last.submission.caseId !== 'companion') throw new RequestError(409, '请先等同伴完成这一轮。');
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
      const cancelled = await abandonInteraction(session, last.id) ||
        last.status === 'pending' && (await cancelPendingTurnWork({
        db, learner: studioLearner, slotType, purpose, turnId: last.id,
        model: last.submission.model, turnOnly: last.submission.turnOnly,
      }));
      return { cancelled, session: await loadSession(session) };
    },
  };
}

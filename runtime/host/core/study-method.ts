import { isRecord } from '@mangekyo/kernel';
import {
  canonicalJsonString,
  createToolError,
  factId,
  listEffectReceipts,
  readEffectReceipt,
  readFactOrigin,
  stableId,
  type Db,
  type DbTransaction,
  type FactSnapshot,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { LearnerHost } from './learner-host.ts';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import {
  builtInStudyMethodTemplateById,
  builtInStudyMethodTemplates,
  instantiateStudyMethodPlan,
  parseStudyMethodTemplate,
  studyMethodTemplateFields,
  type StudyMethodTemplate,
} from '@mangekyo/module-content/views/study-method-template';
import type { ExternalSourceGuardPort, RoutePack } from './context.ts';
import { decisionReplay, sameTemplateToken, templateToken, undoTemplateId } from './decisions.ts';
import { getOrInit } from '@mangekyo/module-content/views/content-guard';
import { bindStudioSessionEffectWriter } from './session-effects.ts';
import { endpointDigest, openStudioEndpointHost, RequestError, requestError } from './endpoint-kit.ts';
import { ulidExact } from './identity.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { readTeachingTurn } from './reading.ts';

export const studyMethodTemplateOwnerId = stableId('studio-study-method-templates');
const APPEND_LABEL = 'study-method-template-save';
const UNDO_LABEL = 'study-method-template-undo';
const CONFIRM_LABEL = 'study-method-template-confirm';
const SAVE_FIELDS = new Set([...studyMethodTemplateFields, 'requestId', 'template', 'confirmationId', 'confirmation']);
const CONFIRM_FIELDS = new Set([
  'confirmedByLearner', 'action', 'templateId', 'version', 'replacesVersion',
  'template', 'requestId', 'turnId', 'confirmedExcerpt', 'confirmOnly', 'contentDigest',
]);
const INLINE_CONFIRM_FIELDS = new Set([
  'confirmedByLearner', 'action', 'templateId', 'version', 'replacesVersion',
  'contentDigest', 'turnId', 'turnRev', 'turnAccessEpoch', 'confirmedExcerpt',
]);
const UNDO_FIELDS = new Set(['undoToken', 'requestId']);

export type StudyMethodAction = 'create' | 'revise';
export type StudyMethodSaveConfirmation = Readonly<{
  confirmedByLearner: true;
  action: StudyMethodAction;
  templateId: string;
  version: number;
  replacesVersion: number | null;
  contentDigest: string;
  turnId: string;
  turnRev: number;
  turnAccessEpoch: string;
  confirmedExcerpt: string;
}>;
export type StudyMethodConfirmationReceipt = StudyMethodSaveConfirmation & Readonly<{
  confirmationId: string;
  actor: 'learner';
}>;

const badTemplate = (msg: string) => requestError(400, msg, 'invalid_template');
const confirmationRequired = (msg: string, code = 'learner_confirmation_required') => requestError(403, msg, code);
const conflict = (msg: string) => requestError(409, msg, 'template_chain_conflict');
const notFound = (msg: string) => requestError(404, msg, 'template_not_found');
const classifyError = (error: unknown): { status: number; message: string; code?: string } | undefined =>
  error instanceof RequestError
    ? { status: error.status, message: error.message, code: error.responseCode ?? 'invalid_request' }
    : undefined;

const record = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) throw badTemplate('学法模板数据必须是对象。');
  return value;
};
const text = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.includes('\u0000')) throw badTemplate(`${label}无效。`);
  return value;
};
const optionalRequestId = (value: unknown) => (value === undefined || value === '' ? undefined : text(value, '本次操作信息'));
const assertAllowedKeys = (row: Record<string, unknown>, allowed: ReadonlySet<string>, label: string) => {
  for (const field of Object.keys(row)) if (!allowed.has(field)) throw badTemplate(`${label}包含未知字段：${field}。`);
};
const templateContent = (template: StudyMethodTemplate) =>
  canonicalJsonString({ ...template, undoToken: undefined }, { omitUndefined: true });
const templateDigest = (template: StudyMethodTemplate) => endpointDigest(templateContent(template));
const actionForTemplate = (template: StudyMethodTemplate): StudyMethodAction =>
  template.replacesVersion === undefined ? 'create' : 'revise';
const builtInOf = (id: string): StudyMethodTemplate | undefined =>
  builtInStudyMethodTemplateById[id as keyof typeof builtInStudyMethodTemplateById];
type RevisionEntry = { readonly template: StudyMethodTemplate; readonly undoToken: string; readonly stepKey: string };
type HistoryState = { activeStack: RevisionEntry[]; eventCount: number; seenUndoTokens: Set<string> };
type TurnFactView = Pick<FactSnapshot, 'value'> & Partial<Pick<FactSnapshot, 'ref' | 'accessEpoch'>>;

function parseAction(value: unknown): StudyMethodAction {
  if (value !== 'create' && value !== 'revise') throw badTemplate('学法确认动作须为 create 或 revise。');
  return value;
}

function assertMatchesTarget(
  confirmation: { action: unknown; templateId: unknown; version: unknown; replacesVersion?: unknown },
  template: StudyMethodTemplate,
  errorFactory: (msg: string) => RequestError,
) {
  const expectedAction = actionForTemplate(template);
  const expectedReplaces = template.replacesVersion ?? null;
  const suppliedReplaces = confirmation.replacesVersion ?? null;
  if (
    confirmation.action !== expectedAction ||
    confirmation.templateId !== template.templateId ||
    confirmation.version !== template.version ||
    suppliedReplaces !== expectedReplaces
  ) {
    throw errorFactory('学法确认与当前动作、对象或版本不匹配。');
  }
}

async function verifyTurnQuote(
  tx: ReadTransaction,
  turnId: string,
  confirmedExcerpt: unknown,
  provided?: TurnFactView,
  templateId?: string,
) {
  if (!ulidExact.test(turnId)) throw badTemplate('对话轮次标识无效。');
  const held = await listMemoryHolds(tx);
  if (held.has(turnId) || (templateId !== undefined && held.has(templateId))) {
    throw confirmationRequired('当前对话轮次或模板处于记忆暂缓状态，无法保存学法模板。', 'learner_confirmation_mismatch');
  }
  const snap = provided ?? await readTeachingTurn(tx, turnId).catch(() => undefined);
  if (!snap || !snap.ref || snap.ref.id !== turnId || snap.accessEpoch === undefined) {
    throw confirmationRequired('找不到可核验的本轮学习者原话。', 'learner_confirmation_mismatch');
  }
  const current = studyTurn(snap.value);
  if (current.caseId !== 'companion' || current.classroom || current.turnOnly) {
    throw confirmationRequired('本轮上下文不支持学法模板保存确认。', 'learner_confirmation_mismatch');
  }
  if (current.currentObject && held.has(current.currentObject.id)) {
    throw confirmationRequired('当前学习对象处于记忆暂缓状态，无法保存学法模板。', 'learner_confirmation_mismatch');
  }
  const origin = await readFactOrigin(tx, factId(turnId), snap.ref.rev);
  if (origin?.author !== 'learner') {
    throw confirmationRequired('仅学习者本人发起的原话可作为学法保存来源。', 'learner_confirmation_mismatch');
  }
  if (typeof confirmedExcerpt !== 'string' || !confirmedExcerpt.trim() || confirmedExcerpt.includes('\u0000')) {
    throw badTemplate('请提供本轮学习者原话的逐字引用。');
  }
  const excerpt = confirmedExcerpt.trim();
  if (typeof current.answer !== 'string' || !current.answer.includes(excerpt)) {
    throw badTemplate('确认引文必须逐字出自本轮学习者的真实原话。');
  }
  return { turnId, excerpt, turnRev: snap.ref.rev, turnAccessEpoch: snap.accessEpoch };
}

function assertVersionChain(
  history: HistoryState | undefined,
  template: StudyMethodTemplate,
  normalized: StudyMethodTemplate,
) {
  const activeEntry = history?.activeStack.at(-1);
  const activeVersion = activeEntry?.template.version ?? builtInOf(template.templateId)?.version;
  if (activeEntry && activeEntry.template.version === template.version) {
    if (templateContent(activeEntry.template) === templateContent(normalized)) return activeEntry;
    throw conflict(`学法模板 ${template.templateId} 的版本 v${template.version} 已存在且内容不同。`);
  }
  if (template.replacesVersion === undefined) {
    if (activeVersion !== undefined) throw conflict(`学法模板 ${template.templateId} 已存在，修订必须声明 replacesVersion。`);
    if (template.version !== 1) throw conflict('新建学法模板必须从版本 v1 开始。');
  } else {
    if (activeVersion === undefined || template.replacesVersion !== activeVersion)
      throw conflict(`replacesVersion v${template.replacesVersion} 与当前活跃版本不一致。`);
    if (template.version !== activeVersion + 1) throw conflict('学法模板版本必须沿当前活跃版本单调递增 1。');
  }
  return undefined;
}

export async function confirmStudyMethodSave(
  tx: DbTransaction,
  raw: unknown,
): Promise<StudyMethodConfirmationReceipt> {
  const row = record(raw);
  assertAllowedKeys(row, CONFIRM_FIELDS, '学法保存确认请求');
  if (row.confirmedByLearner !== true) {
    throw confirmationRequired('保存或修订学法需要学习者本人显式确认。');
  }
  const action = parseAction(row.action);
  const requestId = text(row.requestId, '确认请求标识').trim();
  let template: StudyMethodTemplate;
  try {
    template = parseStudyMethodTemplate(row.template);
  } catch (error) {
    throw badTemplate(error instanceof Error ? error.message : '学法模板格式无效。');
  }
  assertMatchesTarget(
    { action, templateId: row.templateId, version: row.version, replacesVersion: row.replacesVersion },
    template,
    badTemplate,
  );
  const contentDigest = templateDigest(template);
  if (row.confirmOnly === true || row.contentDigest !== undefined) {
    if (typeof row.contentDigest !== 'string' || row.contentDigest !== contentDigest) {
      throw confirmationRequired('学法确认内容摘要缺失或与待确认模板不一致。', 'learner_confirmation_mismatch');
    }
  }
  if (typeof row.turnId !== 'string' || !row.turnId.trim() || row.confirmedExcerpt === undefined) {
    throw confirmationRequired('保存或修订学法必须绑定可核验的本人对话轮次与原话。', 'learner_confirmation_mismatch');
  }
  const turnBinding = await verifyTurnQuote(
    tx, row.turnId.trim(), row.confirmedExcerpt, undefined, template.templateId,
  );
  const confirmationId = stableId('study-method-confirm', requestId);
  const confirmInput = {
    actor: 'learner' as const,
    confirmedByLearner: true as const,
    action,
    templateId: template.templateId,
    version: template.version,
    replacesVersion: template.replacesVersion ?? null,
    contentDigest,
    turnId: turnBinding.turnId,
    confirmedExcerpt: turnBinding.excerpt,
    turnRev: turnBinding.turnRev,
    turnAccessEpoch: turnBinding.turnAccessEpoch,
  };
  const stepKey = `confirm:${confirmationId}`;
  const replayed = await decisionReplay(
    tx, studyMethodTemplateOwnerId, stepKey, CONFIRM_LABEL, confirmInput, '确认内容和上次提交的不同，请刷新后重试。',
  );
  if (replayed !== undefined) return record(replayed) as StudyMethodConfirmationReceipt;
  const normalized = Object.freeze({ ...template, undoToken: templateToken(template) });
  assertVersionChain((await replayHistories(tx)).get(template.templateId), template, normalized);
  const receipt: StudyMethodConfirmationReceipt = Object.freeze({ confirmationId, ...confirmInput });
  await bindStudioSessionEffectWriter(tx, studyMethodTemplateOwnerId)(stepKey, CONFIRM_LABEL, confirmInput, receipt);
  return receipt;
}

async function readVerifiedConfirmation(
  tx: ReadTransaction,
  confirmationId: string,
  expected: {
    readonly template: StudyMethodTemplate;
    readonly turnId?: string;
    readonly turnRev?: number;
    readonly turnAccessEpoch?: string;
    readonly confirmedExcerpt?: string;
    readonly providedTurn?: TurnFactView;
  },
): Promise<StudyMethodConfirmationReceipt> {
  const saved = await readEffectReceipt(tx, {
    ownerKind: 'session', ownerId: studyMethodTemplateOwnerId,
    stepKey: `confirm:${confirmationId}`, label: CONFIRM_LABEL,
  });
  if (!saved || saved.state !== 'done' || !isRecord(saved.result)) {
    throw confirmationRequired('请先由学习者本人对当前动作、对象和版本显式确认。');
  }
  const receipt = saved.result;
  if (receipt.actor !== 'learner' || receipt.confirmedByLearner !== true || receipt.confirmationId !== confirmationId) {
    throw confirmationRequired('学法保存确认凭据无效。', 'learner_confirmation_mismatch');
  }
  assertMatchesTarget(
    {
      action: receipt.action, templateId: receipt.templateId,
      version: receipt.version, replacesVersion: receipt.replacesVersion,
    },
    expected.template,
    msg => confirmationRequired(msg, 'learner_confirmation_mismatch'),
  );
  if (receipt.contentDigest !== templateDigest(expected.template)) {
    throw confirmationRequired('学法模板内容与已确认版本不一致。', 'learner_confirmation_mismatch');
  }
  if (
    typeof receipt.turnId !== 'string' || !receipt.turnId.trim() ||
    typeof receipt.confirmedExcerpt !== 'string' || !receipt.confirmedExcerpt.trim() ||
    typeof receipt.turnRev !== 'number' || typeof receipt.turnAccessEpoch !== 'string'
  ) {
    throw confirmationRequired('学法确认缺少有效的本人轮次绑定。', 'learner_confirmation_mismatch');
  }
  if (expected.turnId !== undefined) {
    if (
      receipt.turnId !== expected.turnId ||
      receipt.confirmedExcerpt !== expected.confirmedExcerpt ||
      (expected.turnRev !== undefined && receipt.turnRev !== expected.turnRev) ||
      (expected.turnAccessEpoch !== undefined && receipt.turnAccessEpoch !== expected.turnAccessEpoch)
    ) {
      throw confirmationRequired('学法确认与当前对话轮次、版本或原话不匹配。', 'learner_confirmation_mismatch');
    }
  }
  const liveTurn = await verifyTurnQuote(
    tx, receipt.turnId, receipt.confirmedExcerpt, expected.providedTurn, expected.template.templateId,
  );
  if (liveTurn.turnRev !== receipt.turnRev || liveTurn.turnAccessEpoch !== receipt.turnAccessEpoch) {
    throw confirmationRequired('学法确认绑定的对话轮次已变更或失权。', 'learner_confirmation_mismatch');
  }
  return receipt as StudyMethodConfirmationReceipt;
}

async function replayHistories(tx: ReadTransaction, ownerId = studyMethodTemplateOwnerId) {
  const rows = (await listEffectReceipts(tx, { ownerKind: 'session', ownerId, labels: [APPEND_LABEL, UNDO_LABEL] }))
    .filter(r => r.state === 'done')
    .reverse();
  const histories = new Map<string, HistoryState>();
  const ensure = (id: string) => getOrInit(histories, id, () => ({
    activeStack: [], eventCount: 0, seenUndoTokens: new Set<string>(),
  }));
  for (const row of rows) {
    const payload = record(row.result);
    if (row.label === APPEND_LABEL) {
      const template = parseStudyMethodTemplate(payload.template);
      const state = ensure(template.templateId);
      state.activeStack.push({ template, undoToken: templateToken(template), stepKey: row.step_key });
      state.eventCount += 1;
      continue;
    }
    const token = typeof payload.undoToken === 'string' ? payload.undoToken : '';
    const templateId = undoTemplateId(token);
    if (!templateId) continue;
    const state = ensure(templateId);
    state.seenUndoTokens.add(token);
    state.eventCount += 1;
    const top = state.activeStack.at(-1);
    const { targetStepKey } = payload;
    if (top && (typeof targetStepKey === 'string' ? top.stepKey === targetStepKey : sameTemplateToken(top.undoToken, token)))
      state.activeStack.pop();
  }
  return histories;
}

export async function instantiateStudyMethodForClassroom(
  tx: ReadTransaction,
  ownerId: string,
  templateId: string,
  version: number,
  instanceId: string,
  instantiatedAtIso: string,
) {
  const stack = (await replayHistories(tx, ownerId)).get(templateId)?.activeStack ?? [];
  const builtIn = builtInOf(templateId);
  const template = stack.findLast(e => e.template.version === version)?.template ?? (builtIn?.version === version ? builtIn : undefined);
  return template ? instantiateStudyMethodPlan(template, { instanceId, instantiatedAtIso }) : undefined;
}

async function verifyInlineConfirmation(tx: ReadTransaction, raw: unknown, template: StudyMethodTemplate) {
  if (!isRecord(raw)) throw confirmationRequired('保存或修订学法需要学习者本人对当前动作、对象和版本的显式确认。');
  assertAllowedKeys(raw, INLINE_CONFIRM_FIELDS, '学法显式确认');
  if (raw.confirmedByLearner !== true) throw confirmationRequired('保存或修订学法需要学习者本人显式确认。');
  const action = parseAction(raw.action);
  assertMatchesTarget(
    { action, templateId: raw.templateId, version: raw.version, replacesVersion: raw.replacesVersion },
    template,
    msg => confirmationRequired(msg, 'learner_confirmation_mismatch'),
  );
  if (typeof raw.contentDigest !== 'string' || raw.contentDigest !== templateDigest(template)) {
    throw confirmationRequired('学法确认内容摘要缺失或与待保存模板不一致。', 'learner_confirmation_mismatch');
  }
  if (
    typeof raw.turnId !== 'string' || !raw.turnId.trim() ||
    typeof raw.confirmedExcerpt !== 'string' || !raw.confirmedExcerpt.trim() ||
    typeof raw.turnRev !== 'number' || !Number.isInteger(raw.turnRev) || raw.turnRev < 1 ||
    typeof raw.turnAccessEpoch !== 'string' || !raw.turnAccessEpoch.trim()
  ) {
    throw confirmationRequired('内联确认必须绑定本人有效对话轮次、版本、访问代次与原话。', 'learner_confirmation_mismatch');
  }
  const verified = await verifyTurnQuote(
    tx, raw.turnId.trim(), raw.confirmedExcerpt, undefined, template.templateId,
  );
  if (verified.turnRev !== raw.turnRev || verified.turnAccessEpoch !== raw.turnAccessEpoch) {
    throw confirmationRequired('内联确认绑定的对话轮次已变更或失权。', 'learner_confirmation_mismatch');
  }
}

async function saveTemplate(tx: DbTransaction, raw: unknown) {
  const row = record(raw);
  if (row.confirmOnly === true) return confirmStudyMethodSave(tx, row);
  assertAllowedKeys(row, SAVE_FIELDS, '学法模板保存请求');
  const { requestId: outerId, confirmationId: rawConfirmId, confirmation, ...rest } = row;
  const rawTemplate = Object.hasOwn(row, 'steps') ? rest : row.template;
  const isObj = isRecord(rawTemplate);
  const { requestId: innerId, ...clean } = isObj ? rawTemplate : { requestId: undefined };
  let template: StudyMethodTemplate;
  try {
    template = parseStudyMethodTemplate(isObj ? clean : rawTemplate);
  } catch (error) {
    throw badTemplate(error instanceof Error ? error.message : '学法模板格式无效。');
  }
  if (outerId !== undefined && innerId !== undefined && outerId !== innerId) throw badTemplate('这次提交的信息不一致，请刷新后重试。');
  const requestId = optionalRequestId(outerId ?? innerId);
  const confirmationId = rawConfirmId === undefined ? undefined : text(rawConfirmId, '确认凭据').trim();
  if (confirmationId !== undefined && confirmation !== undefined) {
    throw badTemplate('请只提供一种学法保存确认方式。');
  }
  if (confirmationId !== undefined) {
    await readVerifiedConfirmation(tx, confirmationId, { template });
  } else {
    await verifyInlineConfirmation(tx, confirmation, template);
  }
  const token = templateToken(template);
  const normalized = Object.freeze({ ...template, undoToken: token });
  const input = { template: normalized };
  const saveRequestId = requestId ?? (confirmationId ? stableId('study-method-save', confirmationId) : undefined);
  const replayed = await decisionReplay(
    tx, studyMethodTemplateOwnerId, saveRequestId && `req:${saveRequestId}`, APPEND_LABEL, input,
    '学法模板和上次提交的不同，请刷新后再保存。',
  );
  if (replayed !== undefined) {
    const res = record(replayed);
    return { template: parseStudyMethodTemplate(res.template), undoToken: text(res.undoToken, '撤销令牌') };
  }
  const history = (await replayHistories(tx)).get(template.templateId);
  const duplicate = assertVersionChain(history, template, normalized);
  if (duplicate) return { template: duplicate.template, undoToken: duplicate.undoToken };
  const stepKey =
    saveRequestId !== undefined
      ? `req:${saveRequestId}`
      : `save:${template.templateId}:v${template.version}:seq${(history?.eventCount ?? 0) + 1}`;
  const receipt = Object.freeze({ template: normalized, undoToken: token });
  await bindStudioSessionEffectWriter(tx, studyMethodTemplateOwnerId)(stepKey, APPEND_LABEL, input, receipt);
  return receipt;
}

async function undoTemplate(tx: DbTransaction, raw: unknown) {
  const row = record(raw);
  assertAllowedKeys(row, UNDO_FIELDS, '撤销请求');
  const undoToken = text(row.undoToken, '撤销令牌');
  const requestId = optionalRequestId(row.requestId);
  const templateId = undoTemplateId(undoToken, true);
  if (!templateId) throw notFound('找不到对应的学法模板版本。');
  const replayed = await decisionReplay(
    tx, studyMethodTemplateOwnerId, requestId && `req:${requestId}`, UNDO_LABEL, { undoToken }, '要撤销的内容和上次不同，请刷新后重试。',
  );
  const restored = (template: StudyMethodTemplate | null) => Object.freeze({
    status: 'undone' as const, templateId, restoredVersion: template?.version ?? null, template,
  });
  if (replayed !== undefined) {
    const { template } = record(replayed);
    return restored(template == null ? null : parseStudyMethodTemplate(template));
  }
  const history = (await replayHistories(tx)).get(templateId);
  const top = history?.activeStack.at(-1);
  if (!history || !top) {
    if (history?.seenUndoTokens.has(undoToken)) throw conflict('这次改动已经撤销，请刷新查看。');
    if (builtInOf(templateId)) throw conflict('内置学法模板不可撤销。');
    throw notFound('找不到对应的学法模板版本。');
  }
  if (!sameTemplateToken(top.undoToken, undoToken)) {
    if (history.activeStack.some(e => sameTemplateToken(e.undoToken, undoToken)) || history.seenUndoTokens.has(undoToken))
      throw conflict('此版本已不再是当前活跃版本，无法撤销。');
    throw notFound('撤销令牌与已保存版本链不一致。');
  }
  const receipt = restored(history.activeStack.at(-2)?.template ?? builtInOf(templateId) ?? null);
  const input = requestId === undefined ? { undoToken, targetStepKey: top.stepKey } : { undoToken };
  const stepKey = requestId === undefined ? `undo:${top.stepKey}` : `req:${requestId}`;
  await bindStudioSessionEffectWriter(tx, studyMethodTemplateOwnerId)(stepKey, UNDO_LABEL, input, { ...receipt, ...input });
  return receipt;
}

export function executeStudyMethodTool(
  host: Pick<LearnerHost, 'lockedTx'>,
  {
    turn,
    args,
    authorize,
    readTurn,
  }: {
    turn: string;
    step: number;
    args: Record<string, unknown>;
    authorize(tx: ReadTransaction): Promise<void>;
    readTurn(tx: ReadTransaction): Promise<TurnFactView>;
  },
) {
  const next = { tool: 'find_tools', args: { query: 'save_method_template' } };
  return host
    .lockedTx(async tx => {
      await authorize(tx);
      const held = await listMemoryHolds(tx);
      if (held.has(turn)) {
        throw confirmationRequired('当前对话轮次处于记忆暂缓状态，无法保存学法模板。', 'learner_confirmation_mismatch');
      }
      const turnSnap = await readTurn(tx);
      const current = studyTurn(turnSnap.value);
      if (current.caseId !== 'companion' || current.classroom || current.turnOnly) {
        return createToolError('not_found', '本轮没有学法模板写入绑定。', next);
      }
      const { confirmedExcerpt, confirmationId: rawConfirmId, ...draft } = args;
      let template: StudyMethodTemplate;
      try {
        template = parseStudyMethodTemplate({ ...draft, author: 'co_created' });
      } catch (error) {
        throw badTemplate(error instanceof Error ? error.message : '学法模板格式无效。');
      }
      if (held.has(template.templateId)) {
        throw confirmationRequired('该学法模板处于记忆暂缓状态，无法保存。', 'learner_confirmation_mismatch');
      }
      const verifiedTurn = await verifyTurnQuote(tx, turn, confirmedExcerpt, turnSnap, template.templateId);
      if (typeof rawConfirmId !== 'string' || !rawConfirmId.trim() || rawConfirmId.includes('\u0000')) {
        throw confirmationRequired('保存或修订学法需要学习者本人对当前动作、对象和版本的显式确认。');
      }
      const confirmationId = rawConfirmId.trim();
      await readVerifiedConfirmation(tx, confirmationId, {
        template,
        turnId: turn,
        confirmedExcerpt: verifiedTurn.excerpt,
        turnRev: verifiedTurn.turnRev,
        turnAccessEpoch: verifiedTurn.turnAccessEpoch,
        providedTurn: turnSnap,
      });
      return {
        ok: true as const,
        data: await saveTemplate(tx, {
          template,
          confirmationId,
          requestId: stableId('study-method-save', confirmationId),
        }),
      };
    })
    .catch(error => {
      const mapped = classifyError(error);
      if (!mapped) throw error;
      const code = mapped.status === 403 ? 'access_revoked'
        : mapped.status === 404 ? 'not_found'
        : mapped.status === 409 ? 'version_conflict'
        : 'invalid_args';
      return createToolError(code, mapped.message, next);
    });
}

export function studyMethodRoutePack(db: Db, sourceGuard?: ExternalSourceGuardPort): RoutePack {
  const host = openStudioEndpointHost(
    db,
    error =>
      sourceGuard?.isUnconfirmedError(error) ? { status: 503, message: '暂时无法核对外部来源，请稍后重试。' } : classifyError(error),
    sourceGuard,
  );
  const templateWrite =
    (run: (tx: DbTransaction, body: unknown) => Promise<unknown>) =>
    async (
      { deletionWatermark, ...body }: Record<string, unknown>,
      _params: readonly string[],
      req: { headers: Record<string, unknown> },
    ) => {
      if (deletionWatermark !== undefined && typeof deletionWatermark !== 'string') throw requestError(400, '没能核对删除记录，请刷新后重试。');
      const header = req.headers['x-deletion-watermark'];
      return host.writeAtWatermark(typeof header === 'string' ? header : deletionWatermark, tx => run(tx, body));
    };
  return kit => {
    kit.get('/api/study-method-templates', () =>
      host.readGuarded(async tx => {
        const merged = new Map<string, StudyMethodTemplate>(builtInStudyMethodTemplates.map(t => [t.templateId, t]));
        for (const [id, history] of await replayHistories(tx)) {
          const top = history.activeStack.at(-1);
          if (top) merged.set(id, top.template);
        }
        return { templates: Object.freeze([...merged.values()].sort((a, b) => a.templateId.localeCompare(b.templateId))) };
      }),
    );
    kit.post('/api/study-method-templates', templateWrite(saveTemplate));
    kit.post('/api/study-method-templates/undo', templateWrite(undoTemplate));
  };
}

import { isRecord } from '@mangekyo/kernel';
import {
  canonicalJsonString,
  createToolError,
  listEffectReceipts,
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
  StudyMethodInvariantError,
  type StudyMethodTemplate,
} from '@mangekyo/module-content/views/study-method-template';
import type { ExternalSourceGuardPort, RoutePack } from './context.ts';
import { decisionReplay, sameTemplateToken, templateToken, undoTemplateId } from './decisions.ts';
import { getOrInit } from '@mangekyo/module-content/views/content-guard';
import { bindStudioSessionEffectWriter } from './session-effects.ts';
import { openStudioEndpointHost, RequestError, requestError } from './endpoint-kit.ts';

export const studyMethodTemplateOwnerId = stableId('studio-study-method-templates');
const APPEND_LABEL = 'study-method-template-save';
const UNDO_LABEL = 'study-method-template-undo';
const SAVE_FIELDS = new Set([...studyMethodTemplateFields, 'requestId', 'template']);
const UNDO_FIELDS = new Set(['undoToken', 'requestId']);

const badTemplate = (msg: string) => requestError(400, msg, 'invalid_template');
const conflict = (msg: string) => requestError(409, msg, 'template_chain_conflict');
const notFound = (msg: string) => requestError(404, msg, 'template_not_found');
const classifyError = (error: unknown): { status: number; message: string; code?: string } | undefined =>
  error instanceof StudyMethodInvariantError
    ? { status: 400, message: error.message, code: 'study_method_invariant' }
    : error instanceof RequestError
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
const builtInOf = (id: string): StudyMethodTemplate | undefined =>
  builtInStudyMethodTemplateById[id as keyof typeof builtInStudyMethodTemplateById];
type RevisionEntry = { readonly template: StudyMethodTemplate; readonly undoToken: string; readonly stepKey: string };
type HistoryState = { activeStack: RevisionEntry[]; eventCount: number; seenUndoTokens: Set<string> };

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

async function saveTemplate(tx: DbTransaction, raw: unknown) {
  const row = record(raw);
  assertAllowedKeys(row, SAVE_FIELDS, '学法模板保存请求');
  const { requestId: outerId, ...rest } = row;
  const rawTemplate = Object.hasOwn(row, 'steps') ? rest : row.template;
  const isObj = isRecord(rawTemplate);
  const { requestId: innerId, ...clean } = isObj ? rawTemplate : { requestId: undefined };
  let template: StudyMethodTemplate;
  try {
    template = parseStudyMethodTemplate(isObj ? clean : rawTemplate);
  } catch (error) {
    throw error instanceof StudyMethodInvariantError ? error : badTemplate(error instanceof Error ? error.message : '学法模板格式无效。');
  }
  if (outerId !== undefined && innerId !== undefined && outerId !== innerId) throw badTemplate('这次提交的信息不一致，请刷新后重试。');
  const requestId = optionalRequestId(outerId ?? innerId);
  const token = templateToken(template);
  const normalized = Object.freeze({ ...template, undoToken: token });
  const input = { template: normalized };
  const replayed = await decisionReplay(
    tx, studyMethodTemplateOwnerId, requestId && `req:${requestId}`, APPEND_LABEL, input, '学法模板和上次提交的不同，请刷新后再保存。',
  );
  if (replayed !== undefined) {
    const res = record(replayed);
    return { template: parseStudyMethodTemplate(res.template), undoToken: text(res.undoToken, '撤销令牌') };
  }
  const history = (await replayHistories(tx)).get(template.templateId);
  const activeEntry = history?.activeStack.at(-1);
  const activeVersion = activeEntry?.template.version ?? builtInOf(template.templateId)?.version;
  if (activeEntry && activeEntry.template.version === template.version) {
    if (templateContent(activeEntry.template) === templateContent(normalized))
      return { template: activeEntry.template, undoToken: activeEntry.undoToken };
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
  const stepKey =
    requestId !== undefined ? `req:${requestId}` : `save:${template.templateId}:v${template.version}:seq${(history?.eventCount ?? 0) + 1}`;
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
    step,
    args,
    authorize,
    readTurn,
  }: {
    turn: string;
    step: number;
    args: Record<string, unknown>;
    authorize(tx: ReadTransaction): Promise<void>;
    readTurn(tx: ReadTransaction): Promise<Pick<FactSnapshot, 'value'>>;
  },
) {
  const next = { tool: 'find_tools', args: { query: 'save_method_template' } };
  return host
    .lockedTx(async tx => {
      await authorize(tx);
      const current = studyTurn((await readTurn(tx)).value);
      if (current.caseId !== 'companion' || current.classroom) return createToolError('not_found', '本轮没有学法模板写入绑定。', next);
      const { confirmedExcerpt, ...draft } = args;
      if (
        typeof confirmedExcerpt !== 'string' ||
        !current.answer?.split(/\r?\n/).some(line => line.trim() === confirmedExcerpt.trim()) ||
        !/^(?:请|可以|确认|同意|帮我|就)?(?:保存|更新|修订|改版)/u.test(confirmedExcerpt.trim())
      )
        throw badTemplate('请先取得学习者本轮的明确保存请求，并逐字引用。');
      if (typeof draft.name !== 'string' || !draft.name.trim() || !confirmedExcerpt.includes(draft.name.trim()))
        throw badTemplate('保存请求应包含学习者确认的学法名称。');
      return {
        ok: true as const,
        data: await saveTemplate(tx, {
          template: { ...draft, author: 'co_created' },
          requestId: stableId(turn, 'save_method_template', String(step)),
        }),
      };
    })
    .catch(error => {
      const mapped = classifyError(error);
      if (!mapped) throw error;
      return createToolError(mapped.status === 409 ? 'version_conflict' : 'invalid_args', mapped.message, next);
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

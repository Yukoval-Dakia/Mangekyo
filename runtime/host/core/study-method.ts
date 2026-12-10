import { createHash } from 'node:crypto';
import {
  canonicalizeJson,
  canonicalJsonString,
  createToolError,
  listEffectReceipts,
  readEffectReceipt,
  recordCompletedEffect,
  stableId,
  type Db,
  type DbTransaction,
  type FactSnapshot,
  type Json,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { LearnerHost } from './learner-host.ts';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import {
  builtInStudyMethodTemplateById,
  builtInStudyMethodTemplates,
  instantiateStudyMethodPlan,
  parseStudyMethodTemplate,
  StudyMethodInvariantError,
  type StudyMethodTemplate,
} from '@mangekyo/module-content/views/study-method-template';
import type { ExternalSourceGuardPort, RoutePack } from './context.ts';
import { openStudioEndpointHost, requestError } from './endpoint-kit.ts';

export const studyMethodTemplateOwnerId = stableId('studio-study-method-templates');
const APPEND_LABEL = 'study-method-template-save';
const UNDO_LABEL = 'study-method-template-undo';
const UNDO_TOKEN_RE = /^undo:method-template:([^:]+):v(\d+)(?::(create|from-v(\d+)))?$/;
const SAVE_FIELDS = new Set([
  'templateId',
  'version',
  'name',
  'goal',
  'disciplineTags',
  'steps',
  'observationRequirements',
  'author',
  'replacesVersion',
  'undoToken',
  'requestId',
  'template',
]);
const UNDO_FIELDS = new Set(['undoToken', 'requestId']);

class MethodError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}
const badTemplate = (msg: string) => new MethodError(400, msg, 'invalid_template');
const conflict = (msg: string, code = 'template_chain_conflict') => new MethodError(409, msg, code);
const notFound = (msg: string) => new MethodError(404, msg, 'template_not_found');
const classifyError = (error: unknown): { status: number; message: string; code?: string } | undefined =>
  error instanceof StudyMethodInvariantError
    ? { status: 400, message: error.message, code: 'study_method_invariant' }
    : error instanceof MethodError
      ? { status: error.status, message: error.message, code: error.code }
      : undefined;

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw badTemplate('学法模板数据必须是对象。');
  return value as Record<string, unknown>;
};
const text = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.includes('\u0000')) throw badTemplate(`${label}无效。`);
  return value;
};
const optionalRequestId = (value: unknown) => (value === undefined || value === '' ? undefined : text(value, '请求标识'));
const assertAllowedKeys = (row: Record<string, unknown>, allowed: ReadonlySet<string>, label: string) => {
  for (const field of Object.keys(row)) if (!allowed.has(field)) throw badTemplate(`${label}包含未知字段：${field}。`);
};
const canonicalJson = (value: unknown): string => canonicalJsonString(value, { omitUndefined: true });
const digestOf = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');
const builtInOf = (id: string): StudyMethodTemplate | undefined =>
  builtInStudyMethodTemplateById[id as keyof typeof builtInStudyMethodTemplateById];
const tokenBase = (id: string, version: number) => `undo:method-template:${id}:v${version}`;

type RevisionEntry = { readonly template: StudyMethodTemplate; readonly undoToken: string; readonly stepKey: string };
type HistoryState = { activeStack: RevisionEntry[]; eventCount: number; seenUndoTokens: Set<string> };

const isCreateToken = (token: string, bare: string) => token === bare || token === `${bare}:create`;

function parseUndoToken(token: string) {
  const match = UNDO_TOKEN_RE.exec(token);
  const version = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(version) || version < 1) return undefined;
  if (match[3] === undefined || match[3] === 'create') return { templateId: match[1]!, version };
  const fromVersion = Number(match[4]);
  return Number.isSafeInteger(fromVersion) && fromVersion >= 1 && fromVersion < version
    ? { templateId: match[1]!, version, fromVersion }
    : undefined;
}

function resolveSaveUndoToken(t: StudyMethodTemplate): string {
  const bare = tokenBase(t.templateId, t.version);
  if (t.replacesVersion !== undefined) {
    const expected = `${bare}:from-v${t.replacesVersion}`;
    if (t.undoToken !== undefined && t.undoToken !== expected) throw badTemplate('撤销令牌与版本链不匹配。');
    return expected;
  }
  if (t.undoToken !== undefined && !isCreateToken(t.undoToken, bare)) throw badTemplate('撤销令牌与版本链不匹配。');
  return t.undoToken ?? bare;
}

function undoTokenMatchesEntry(entry: RevisionEntry, token: string): boolean {
  if (entry.undoToken === token) return true;
  if (entry.template.replacesVersion !== undefined) return false;
  const bare = tokenBase(entry.template.templateId, entry.template.version);
  return isCreateToken(entry.undoToken, bare) && isCreateToken(token, bare);
}

async function replayHistories(tx: ReadTransaction, ownerId: string) {
  const rows = (await listEffectReceipts(tx, { ownerKind: 'session', ownerId, labels: [APPEND_LABEL, UNDO_LABEL] }))
    .filter(r => r.state === 'done')
    .reverse();
  const histories = new Map<string, HistoryState>();
  const ensure = (id: string) => {
    let state = histories.get(id);
    if (!state) {
      state = { activeStack: [], eventCount: 0, seenUndoTokens: new Set() };
      histories.set(id, state);
    }
    return state;
  };
  for (const row of rows) {
    const payload = record(row.result);
    if (row.label === APPEND_LABEL) {
      const template = parseStudyMethodTemplate(payload.template);
      const state = ensure(template.templateId);
      state.activeStack.push({ template, undoToken: resolveSaveUndoToken(template), stepKey: row.step_key });
      state.eventCount += 1;
      continue;
    }
    const token = typeof payload.undoToken === 'string' ? payload.undoToken : '';
    const parsed = parseUndoToken(token);
    if (!parsed) continue;
    const state = ensure(parsed.templateId);
    state.seenUndoTokens.add(token);
    state.eventCount += 1;
    const top = state.activeStack.at(-1);
    const targetStepKey = typeof payload.targetStepKey === 'string' ? payload.targetStepKey : undefined;
    if (top && (targetStepKey !== undefined ? top.stepKey === targetStepKey : undoTokenMatchesEntry(top, token))) state.activeStack.pop();
  }
  return histories;
}

async function readReplay(tx: ReadTransaction, ownerId: string, requestId: string | undefined, label: string, digest: string, msg: string) {
  if (requestId === undefined) return undefined;
  const saved = await readEffectReceipt(tx, { ownerKind: 'session', ownerId, stepKey: `req:${requestId}`, label });
  if (!saved) return undefined;
  if (saved.input_digest !== digest) throw conflict(msg, 'duplicate_request_conflict');
  return saved.result;
}

const recordEffect = (tx: DbTransaction, ownerId: string, stepKey: string, label: string, input: unknown, result: unknown) =>
  tx.withLearnerWrite(tick =>
    recordCompletedEffect(tx, tick, {
      ownerKind: 'session',
      ownerId,
      stepKey,
      label,
      input: canonicalizeJson(input as Json, { omitUndefined: true }),
      result: canonicalizeJson(result as Json, { omitUndefined: true }),
    }),
  );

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
  const template =
    [...stack].reverse().find(e => e.template.version === version)?.template ?? (builtIn?.version === version ? builtIn : undefined);
  return template ? instantiateStudyMethodPlan(template, { instanceId, instantiatedAtIso }) : undefined;
}

async function saveTemplate(tx: DbTransaction, ownerId: string, raw: unknown) {
  const row = record(raw);
  assertAllowedKeys(row, SAVE_FIELDS, '学法模板保存请求');
  const { requestId: outerId, ...rest } = row;
  const rawTemplate = Object.hasOwn(row, 'steps') ? rest : row.template;
  const isObj = Boolean(rawTemplate && typeof rawTemplate === 'object' && !Array.isArray(rawTemplate));
  const { requestId: innerId, ...clean } = isObj ? (rawTemplate as Record<string, unknown>) : { requestId: undefined };
  let template: StudyMethodTemplate;
  try {
    template = parseStudyMethodTemplate(isObj ? clean : rawTemplate);
  } catch (error) {
    throw error instanceof StudyMethodInvariantError ? error : badTemplate(error instanceof Error ? error.message : '学法模板格式无效。');
  }
  if (outerId !== undefined && innerId !== undefined && outerId !== innerId) throw badTemplate('内外层请求标识不一致。');
  const requestId = optionalRequestId(outerId ?? innerId);
  const token = resolveSaveUndoToken(template);
  const normalized = parseStudyMethodTemplate({ ...template, undoToken: token });
  const input: Json = { template: normalized as unknown as Json };
  const replayed = await readReplay(tx, ownerId, requestId, APPEND_LABEL, digestOf(input), '同一请求标识已用于不同的学法模板内容。');
  if (replayed !== undefined) {
    const res = record(replayed);
    return { template: parseStudyMethodTemplate(res.template), undoToken: text(res.undoToken, '撤销令牌') };
  }
  const history = (await replayHistories(tx, ownerId)).get(template.templateId);
  const activeEntry = history?.activeStack.at(-1);
  const activeVersion = activeEntry?.template.version ?? builtInOf(template.templateId)?.version;
  if (activeEntry && activeEntry.template.version === template.version) {
    if (canonicalJson({ ...activeEntry.template, undoToken: undefined }) === canonicalJson({ ...normalized, undoToken: undefined }))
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
  await recordEffect(tx, ownerId, stepKey, APPEND_LABEL, input, receipt);
  return receipt;
}

async function undoTemplate(tx: DbTransaction, ownerId: string, raw: unknown) {
  const row = record(raw);
  assertAllowedKeys(row, UNDO_FIELDS, '撤销请求');
  const undoToken = text(row.undoToken, '撤销令牌');
  if (!undoToken.startsWith('undo:method-template:')) throw badTemplate('撤销令牌格式无效。');
  const requestId = optionalRequestId(row.requestId);
  const parsed = parseUndoToken(undoToken);
  if (!parsed) throw notFound('找不到对应的学法模板版本。');
  const replayed = await readReplay(tx, ownerId, requestId, UNDO_LABEL, digestOf({ undoToken }), '同一请求标识已用于不同的撤销内容。');
  if (replayed !== undefined) {
    const r = record(replayed);
    return {
      status: 'undone' as const,
      templateId: text(r.templateId, '模板标识'),
      restoredVersion: typeof r.restoredVersion === 'number' ? r.restoredVersion : null,
      template: r.template == null ? null : parseStudyMethodTemplate(r.template),
    };
  }
  const history = (await replayHistories(tx, ownerId)).get(parsed.templateId);
  const top = history?.activeStack.at(-1);
  if (!top) {
    if (history?.seenUndoTokens.has(undoToken)) throw conflict('此撤销令牌已被使用，请携带原请求标识重放。');
    if (builtInOf(parsed.templateId)) throw conflict('内置学法模板不可撤销。');
    throw notFound('找不到对应的学法模板版本。');
  }
  if (!undoTokenMatchesEntry(top, undoToken)) {
    if (history!.activeStack.some(e => undoTokenMatchesEntry(e, undoToken)) || history!.seenUndoTokens.has(undoToken))
      throw conflict('此版本已不再是当前活跃版本，无法撤销。');
    throw notFound('撤销令牌与已保存版本链不一致。');
  }
  const previous = history!.activeStack.at(-2)?.template ?? builtInOf(parsed.templateId) ?? null;
  const receipt = Object.freeze({
    status: 'undone' as const,
    templateId: parsed.templateId,
    restoredVersion: previous ? previous.version : null,
    template: previous ? parseStudyMethodTemplate(previous) : null,
  });
  const storedResult = { ...receipt, undoToken, ...(requestId === undefined ? { targetStepKey: top.stepKey } : {}) };
  await recordEffect(
    tx,
    ownerId,
    requestId !== undefined ? `req:${requestId}` : `undo:${top.stepKey}`,
    UNDO_LABEL,
    requestId !== undefined ? { undoToken } : { undoToken, targetStepKey: top.stepKey },
    storedResult,
  );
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
        data: await saveTemplate(tx, studyMethodTemplateOwnerId, {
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
    (run: (tx: DbTransaction, ownerId: string, body: unknown) => Promise<unknown>) =>
    async (
      { deletionWatermark, ...body }: Record<string, unknown>,
      _params: readonly string[],
      req: { headers: Record<string, unknown> },
    ) => {
      if (deletionWatermark !== undefined && typeof deletionWatermark !== 'string') throw requestError(400, '删除水位格式无效。');
      const header = req.headers['x-deletion-watermark'];
      return host.writeAtWatermark(typeof header === 'string' ? header : deletionWatermark, tx =>
        run(tx, studyMethodTemplateOwnerId, body),
      );
    };
  return kit => {
    kit.get('/api/study-method-templates', () =>
      host.readGuarded(async tx => {
        const merged = new Map<string, StudyMethodTemplate>(builtInStudyMethodTemplates.map(t => [t.templateId, t]));
        for (const [id, history] of await replayHistories(tx, studyMethodTemplateOwnerId)) {
          const top = history.activeStack.at(-1);
          if (top) merged.set(id, top.template);
          else if (!builtInOf(id)) merged.delete(id);
        }
        return { templates: Object.freeze([...merged.values()].sort((a, b) => a.templateId.localeCompare(b.templateId))) };
      }),
    );
    kit.post('/api/study-method-templates', templateWrite(saveTemplate));
    kit.post('/api/study-method-templates/undo', templateWrite(undoTemplate));
  };
}

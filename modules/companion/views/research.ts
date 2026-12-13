import { requireObj, parseRevision } from '../facts/shared/values.ts';
import { derivationId, factId, parseFactRevisionBasis, type FactRevisionBasis, type ReadContext } from '@mangekyo/kernel';

export const researchPurpose = 'background-research';
export const researchSettingsType = 'companion.researchSettings';
export const researchWorksheetType = 'companion.researchWorksheet';
export const retentionReviewPermissionType = 'companion.retentionReviewPermission';
export const allowRetentionReview = 'companion.allowRetentionReview';
export const configureResearch = 'companion.configureResearch';
export const restoreResearchSettingsCommand = 'companion.restoreResearchSettings';
export const publishWorksheet = 'companion.publishWorksheet';

export const researchPaces = ['gentle', 'standard', 'active'] as const;
export type ResearchPace = typeof researchPaces[number];
export const defaultResearchPace: ResearchPace = 'standard';
export const defaultResearchRetentionDays = 30;
export const researchRetentionChoices = [0, 7, 30, 90] as const;

export class ResearchBasisChanged extends Error {}

export const worksheetProfiles = ['heavy_tutor_prep', 'deep_analyst', 'question_author'] as const;
export type WorksheetProfile = typeof worksheetProfiles[number];
export function isWorksheetProfile(value: unknown): value is WorksheetProfile {
  return worksheetProfiles.some(profile => value === profile);
}

const object = (value: unknown) => requireObj(value, '教研记录格式无效。');

export function researchEnabled(value: unknown) {
  if (typeof value !== 'boolean') throw new Error('教研开关格式无效。');
  return value;
}

export const researchRevision = (value: unknown, minimum = 1) => parseRevision(value, minimum, '教研记录版本无效。');

export function retentionReviewPermission(value: unknown) {
  const { key, resultId, allowed } = object(value);
  return { key: factId(String(key)), resultId: derivationId(String(resultId)), allowed: researchEnabled(allowed) };
}

export function researchPace(value: unknown): ResearchPace {
  if (researchPaces.some(pace => pace === value)) return value as ResearchPace;
  throw new Error('后台整理频率无效。');
}

export function researchRetentionDays(value: unknown): number {
  if (researchRetentionChoices.some(days => days === value)) return value as number;
  throw new Error('后台分析资料保留期无效。');
}

export function researchDailyBudgetUsd(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 &&
      Math.round(value * 10_000) / 10_000 === value) return value;
  throw new Error('请输入 0 到 100 美元的每日上限，最多保留四位小数。');
}

export function researchSettings(value: unknown, defaults = { retentionDays: defaultResearchRetentionDays, jitPrep: true }) {
  const { enabled, coordinatorRef, pace, retentionDays, jitPrep, dailyBudgetUsd } = object(value);
  if (typeof coordinatorRef !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(coordinatorRef))
    throw new Error('教研协调器标识无效。');
  return {
    enabled: researchEnabled(enabled),
    coordinatorRef,
    pace: pace === undefined ? defaultResearchPace : researchPace(pace),
    retentionDays: retentionDays === undefined ? defaults.retentionDays : researchRetentionDays(retentionDays),
    jitPrep: jitPrep === undefined ? defaults.jitPrep : researchEnabled(jitPrep),
    ...(dailyBudgetUsd !== undefined && { dailyBudgetUsd: researchDailyBudgetUsd(dailyBudgetUsd) }),
  };
}

function researchSource(value: unknown) {
  const { attemptId, revision, accessEpoch, questionId } = object(value);
  if (typeof accessEpoch !== 'string' || !/^(0|[1-9][0-9]*)$/.test(accessEpoch) ||
      typeof questionId !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(questionId))
    throw new Error('教研来源标识无效。');
  return { attemptId: factId(String(attemptId)), revision: researchRevision(revision), accessEpoch, questionId };
}

export function researchOrder(value: unknown) {
  const { settingsId, settingsRevision, source } = object(value);
  return {
    settingsId: factId(String(settingsId)),
    settingsRevision: researchRevision(settingsRevision),
    source: researchSource(source),
  };
}
export type ResearchOrder = ReturnType<typeof researchOrder>;

export async function readResearchSource(read: ReadContext, source: ResearchOrder['source']) {
  const attempt = await read.fact(source.attemptId, { mode: 'following' });
  if (!attempt.purpose.includes(researchPurpose) ||
      attempt.ref.rev !== source.revision || attempt.accessEpoch !== source.accessEpoch)
    throw new ResearchBasisChanged('原作或使用权限已变更。');
  return attempt;
}

export async function readResearchBasis(read: ReadContext, order: ResearchOrder) {
  const settings = await read.fact(order.settingsId, { mode: 'following' });
  if (settings.ref.rev !== order.settingsRevision || !researchSettings(settings.value).enabled)
    throw new ResearchBasisChanged('后台教研设置已变更。');
  return readResearchSource(read, order.source);
}

function text(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit ||
      !value.isWellFormed() || value.includes('\0')) throw new Error('复习单正文无效。');
  return value;
}

export function worksheetDraft(value: unknown) {
  const { title, steps } = object(value);
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 6)
    throw new Error('复习单需要一到六个步骤。');
  return { title: text(title, 120), steps: steps.map(step => text(step, 1000)) };
}

export function worksheetBilling(value: unknown) {
  const {method, actualUsdMicros, references} = object(value);
  if (!isWorksheetProfile(method)) return {};
  if (!(actualUsdMicros === null || typeof actualUsdMicros === 'number' && Number.isSafeInteger(actualUsdMicros) && actualUsdMicros >= 0) ||
      !Array.isArray(references) || references.length !== (method === 'deep_analyst' ? 1 : 0))
    throw new Error('模型复习单缺少费用或来源见证。');
  return {actualUsdMicros, references:references.map(raw => {
    const {id,revision,accessEpoch,anchor} = object(raw);
    const ref = researchSource({attemptId:id,revision,accessEpoch,questionId:anchor});
    return {id:ref.attemptId,revision:ref.revision,accessEpoch:ref.accessEpoch,anchor:ref.questionId};
  })};
}

export function parseWorksheetAttachmentBasis(value: unknown): readonly FactRevisionBasis[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) throw new Error('复习单附件依据无效。');
  const seen = new Set<string>();
  const entries: FactRevisionBasis[] = [];
  for (const item of value) {
    const parsed = parseFactRevisionBasis(item);
    if (seen.has(parsed.id)) throw new Error('复习单附件依据重复。');
    seen.add(parsed.id);
    entries.push(parsed);
  }
  return entries.length ? entries : undefined;
}

export function researchWorksheet(value: unknown) {
  const { orderId, todoId, source, draft, method, deliveredAt, digest, attachmentBasis } = object(value);
  if ((method !== 'deterministic-v1' && method !== 'local-agent' && !isWorksheetProfile(method)) ||
      typeof deliveredAt !== 'string' || !Number.isFinite(Date.parse(deliveredAt)))
    throw new Error('复习单交付记录无效。');
  const parsedBasis = parseWorksheetAttachmentBasis(attachmentBasis);
  const body = {
    ...worksheetBilling(value),
    draft: worksheetDraft(draft),
    method,
    deliveredAt,
    ...(parsedBasis ? { attachmentBasis: parsedBasis } : {}),
  };
  return todoId === undefined
    ? { ...body, orderId: factId(String(orderId)) }
    : { ...body, todoId: factId(String(todoId)), source: researchSource(source), digest: text(digest, 160) };
}

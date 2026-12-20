import { factId } from '@mangekyo/kernel';
import { compact, opt } from '@mangekyo/module-content/views/parse';
import { classroomTurn } from './classroom-values.ts';
import { isSourceFactId } from './source-values.ts';
import { isInt32Revision, isPositiveRevision, isTick, utcTimestamp, parseUniqueList, patternParser, textValue } from './validation.ts';
import { object } from './study-values.ts';

export const turnResearchPurpose = 'background-research';
export const studyTurnType = 'activity.studyTurn';
export const submitOfflinePack = 'activity.submitOfflinePack';
export const studyRecordType = 'activity.studyRecord';
export const studyCaseIds = ['independent', 'workedExample', 'companion'] as const;
export type StudyCaseId = (typeof studyCaseIds)[number];

export const field = (input: Record<string, unknown>, key: string, limit = 4000): string =>
  textValue(input[key], () => new Error('记录字段无效'), { limit, preserveWhitespace: true, storable: false });

const invalidTool = () => new Error('MCP 工具选择无效。');
const toolName = patternParser(/^.{1,256}$/s, invalidTool);
export function studyMcpGrants(input: unknown) {
  if (input === undefined) return [];
  return parseUniqueList(input, 32, item => {
    const server = object(item);
    const id = field(server, 'id', 100);
    const url = field(server, 'url', 2000);
    const allowedTools = parseUniqueList(server.allowedTools, 128, toolName, n => n, invalidTool, invalidTool, false).sort();
    return { id, url, allowedTools };
  }, s => s.id, () => new Error('MCP 服务选择无效。'), invalidTool).sort((a, b) => a.id.localeCompare(b.id));
}

export function studyCurrentObjectSelection(input: unknown) {
  const { kind, id, rev, itemId } = object(input);
  if ((kind !== 'attempt' && kind !== 'page' && kind !== 'material') || !isSourceFactId(id) || !isInt32Revision(rev)) {
    throw new Error('当前学习对象须包含类型、ID 和版本。');
  }
  if (itemId !== undefined && (kind !== 'attempt' || typeof itemId !== 'string' || !itemId.trim() || itemId.length > 200)) {
    throw new Error('当前作答的题位无效。');
  }
  return { kind, id, rev: rev as number, ...(itemId !== undefined && { itemId }) };
}
export type StudyCurrentObjectSelection = ReturnType<typeof studyCurrentObjectSelection>;

function studyCurrentObject(input: unknown) {
  const selection = studyCurrentObjectSelection(input);
  const basisDigest = field(object(input), 'basisDigest', 64);
  if (!/^[0-9a-f]{64}$/.test(basisDigest)) throw new Error('当前学习对象的读取见证无效。');
  return { ...selection, basisDigest };
}

export function textbookAskTarget(input: unknown) {
  const { pageId, rev, accessEpoch, kind, blockId, purpose, question } = object(input);
  const badQuestion = question !== undefined &&
    (typeof question !== 'string' || !question.trim() || question.length > 4000);
  if (purpose !== 'learning' || !isSourceFactId(pageId) || !isInt32Revision(rev) || !isTick(accessEpoch) ||
      (kind !== 'ink_ask' && kind !== 'voice_ask' && kind !== 'text_ask') || typeof blockId !== 'string' || !blockId.trim() ||
      blockId.length > 200 || badQuestion) {
    throw new Error('教材追问位置无效。');
  }
  const cleanQuestion = typeof question === 'string' ? question.trim() : undefined;
  return {
    pageId: factId(pageId), rev, accessEpoch, kind, blockId, purpose,
    ...(cleanQuestion ? { question: cleanQuestion } : {}),
  } as const;
}

function textbookAsk(input: unknown) {
  const occurredAt = utcTimestamp(object(input).occurredAt, () => new Error('教材追问时间无效。'), true);
  return { ...textbookAskTarget(input), occurredAt };
}

const accountRevisionOf = patternParser(/^[0-9a-f-]{36}$/, () => new Error('模型账户代次无效。'));
const turnSensitivities = new Set(['none', 'low', 'normal', 'learning', 'medium', 'high', 'unknown']);
const turnEmotionalWeights = new Set(['none', 'low', 'neutral', 'medium', 'high', 'unknown']);
type TurnSensitivity = 'none' | 'low' | 'normal' | 'learning' | 'medium' | 'high' | 'unknown';
type TurnEmotionalWeight = 'none' | 'low' | 'neutral' | 'medium' | 'high' | 'unknown';
function optionalSafetyToken<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  label: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.has(value)) throw new Error(`${label}无效。`);
  return value as T;
}
const persistentTurnFields = [
  'textbookAsk', 'classroom', 'jitContextVersion', 'workspaceRevision', 'currentObject', 'memoryVersion',
  'learningToolsVersion', 'agentVersion', 'mcpGrants', 'mcpRevision',
];
function studyTurnAccess(value: Record<string, unknown>) {
  const answer = value.answer === null ? null : field(value, 'answer');
  const caseId = field(value, 'caseId', 120);
  const { allowBackgroundUnderstanding: optedIn } = value;
  const companionAnswer = caseId === 'companion' && answer !== null;
  if (optedIn !== undefined && (optedIn !== true || !companionAnswer)) throw new Error('本轮后台理解授权无效。');
  const accountRevision = opt(value.accountRevision, accountRevisionOf);
  const attachment = opt(value.attachment, studyAttachment);
  const hasBasis = typeof value.attachmentBasis === 'string' && /^[a-f0-9]{64}$/.test(value.attachmentBasis);
  if (attachment?.inquiry) {
    const isolated = attachment.inquiry.scope === 'selection-only';
    if (!companionAnswer || value.parentId !== null || !accountRevision || !hasBasis ||
        value.accountConfirmation !== 1 || value.turnOnly || value.classroom || optedIn ||
        (isolated && persistentTurnFields.some(key => value[key]))) {
      throw new Error('原文追问的发送范围无效。');
    }
  }
  if (attachment?.exploration && value.turnOnly !== true) throw new Error('共探仅限本轮。');
  if (attachment?.selection?.once && value.turnOnly !== true) throw new Error('选段只可用于本轮。');
  if (value.turnOnly !== undefined && (
    value.turnOnly !== true || !companionAnswer || value.parentId !== null || attachment?.mode !== 'ask' ||
    !accountRevision || value.accountConfirmation !== 1 || optedIn || persistentTurnFields.some(key => value[key]) ||
    !hasBasis
  )) throw new Error('仅本轮材料需要单独确认模型账户，并在本轮关闭持续学习和外部工具。');
  return { answer, caseId, allowBackgroundUnderstanding: optedIn, accountRevision, attachment, turnOnly: value.turnOnly } as const;
}

export function studyTurn(input: unknown) {
  const value = object(input);
  const { answer, caseId, allowBackgroundUnderstanding, accountRevision, attachment, turnOnly } = studyTurnAccess(value);
  if (value.textbookAsk !== undefined && (caseId !== 'companion' || !answer || attachment || value.classroom)) {
    throw new Error('教材追问只可标注普通同伴提问。');
  }
  const ask = opt(value.textbookAsk, textbookAsk);
  const { jitContextVersion, agentVersion } = value;
  if (jitContextVersion !== undefined && jitContextVersion !== 1) throw new Error('首轮教学资料版本无效。');
  const optField = (key: string, limit: number) => value[key] === undefined ? undefined : field(value, key, limit);
  return compact({
    sessionId: factId(field(value, 'sessionId')), caseId,
    ...(typeof value.submittedAtMs === 'number' && Number.isSafeInteger(value.submittedAtMs) &&
      value.submittedAtMs > 0 && value.submittedAtMs <= 8.64e15 && { submittedAtMs: value.submittedAtMs }),
    // 由已校验的位置派生查询键，教材只需读取本页的追问。
    textbookAsk: ask, textbookPageId: ask?.pageId,
    parentId: value.parentId === null ? null : factId(field(value, 'parentId')), answer,
    allowBackgroundUnderstanding, classroom: opt(value.classroom, classroomTurn),
    learningToolsVersion: value.learningToolsVersion === 1 ? 1 as const : undefined,
    memoryVersion: value.memoryVersion === 1 ? 1 as const : undefined,
    ...(jitContextVersion === 1 ? { jitContextVersion: 1 as const, jitCounterId: field(value, 'jitCounterId', 100) } : {}),
    ...(agentVersion === 1 || agentVersion === 2 ? { agentVersion, allowSearch: value.allowSearch === true } : {}),
    workspaceRevision: optField('workspaceRevision', 80), attachment, turnOnly, attachmentBasis: optField('attachmentBasis', 64),
    currentObject: opt(value.currentObject, studyCurrentObject), accountRevision,
    accountConfirmation: value.accountConfirmation === 1 && accountRevision ? 1 as const : undefined,
    providerId: optField('providerId', 100), protocol: optField('protocol', 32), mcpRevision: optField('mcpRevision', 64),
    mcpGrants: opt(value.mcpGrants, studyMcpGrants),
    sensitivity: optionalSafetyToken<TurnSensitivity>(value.sensitivity, turnSensitivities, '记录敏感度'),
    emotionalWeight: optionalSafetyToken<TurnEmotionalWeight>(
      value.emotionalWeight, turnEmotionalWeights, '记录情绪权重',
    ),
    model: field(value, 'model', 200), reasoningEffort: optField('reasoningEffort', 40), baseUrl: field(value, 'baseUrl', 2000),
  });
}

function explorationIntent(value: Record<string, unknown>) {
  if (value.exploration === undefined) return {};
  if (value.exploration !== true || value.mode !== 'ask') throw new Error('共探需要仅本轮提问。');
  return { exploration: true as const };
}

function inquiryOf(value: Record<string, unknown>) {
  if (value.inquiry === undefined) return;
  const { scope, start, materialRev, intakeRev } = object(value.inquiry);
  if (value.mode !== 'ask' || value.selection !== undefined || value.exploration !== undefined ||
      (scope !== 'selection-only' && scope !== 'authorized') || typeof start !== 'number' ||
      !Number.isSafeInteger(start) || start < 0 || !isPositiveRevision(materialRev) ||
      (intakeRev !== undefined && !isPositiveRevision(intakeRev))) throw new Error('追问选段无效。');
  return { scope, start, materialRev, ...(intakeRev !== undefined && { intakeRev }) } as const;
}

export function studyAttachment(input: unknown) {
  const value = object(input);
  if (value.mode !== 'ask' && value.mode !== 'prepare') throw new Error('材料使用方式无效');
  const inquiry = inquiryOf(value);
  const selection = value.selection === undefined ? undefined : object(value.selection);
  if (selection && (!isPositiveRevision(selection.materialRev) || !isPositiveRevision(selection.intakeRev) || (selection.once !== undefined && selection.once !== true))) {
    throw new Error('选段版本无效');
  }
  return {
    id: factId(field(value, 'id')),
    title: inquiry?.scope === 'selection-only' ? '原文选段' : field(value, 'title', 240),
    text: field(value, 'text', 16_000),
    mode: value.mode as 'ask' | 'prepare',
    ...(inquiry && { inquiry }),
    ...explorationIntent(value),
    ...(selection ? { selection: { materialRev: selection.materialRev as number, intakeRev: selection.intakeRev as number, ...(selection.once === true ? { once: true as const } : {}) } } : {}),
  };
}

export function studyAttachmentRequest(input: unknown) {
  const value = object(input);
  if (value.mode !== 'ask' && value.mode !== 'prepare') throw new Error('材料使用方式无效');
  return value.title === undefined && value.text === undefined && value.inquiry === undefined
    ? { id: factId(field(value, 'id')), mode: value.mode as 'ask' | 'prepare', ...explorationIntent(value) }
    : studyAttachment(input);
}

export function offlinePackRecord(input: unknown) {
  const value = object(input);
  const id = field(value, 'id', 120);
  const { rev, choice, result } = value;
  if (!/^pack\/[a-z-]+$/.test(id) || !isPositiveRevision(rev) || typeof choice !== 'number' || !Number.isSafeInteger(choice) || choice < 0 || (result !== 'correct' && result !== 'incorrect')) {
    throw new Error('内置活动提交无效。');
  }
  return { id, rev, choice, result };
}

export const studyRecord = (input: unknown) => {
  const value = object(input);
  return { title: field(value, 'title', 240), text: field(value, 'text') };
};
export const studyRecordFact = (input: unknown) => {
  const value = object(input);
  return {
    ...studyRecord(value),
    ...(value.offlinePack === undefined ? {} : { offlinePack: offlinePackRecord(value.offlinePack), submittedAt: new Date(field(value, 'submittedAt', 40)).toISOString() }),
  };
};

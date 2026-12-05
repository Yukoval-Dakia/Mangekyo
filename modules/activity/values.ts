import { factId, type FactSnapshot } from '@mangekyo/kernel';
import { classroomTurn } from './classroom.ts';
import { isSourceFactId } from './source-values.ts';
import { recordParser, textValue } from './validation.ts';

export const turnResearchPurpose = 'background-research';
export const studyTurnType = 'activity.studyTurn';

export function object(input: unknown): Record<string, unknown> {
  return parseRecord(input);
}

const parseRecord = recordParser(() => new Error('记录格式无效'));
function field(input: Record<string, unknown>, key: string, limit = 4000): string {
  return textValue(input[key], () => new Error('记录字段无效'), { limit, preserveWhitespace: true, storable: false });
}
export function studyMcpGrants(input: unknown) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 32) throw new Error('MCP 服务选择无效。');
  const ids = new Set<string>();
  return input.map(item => {
    const server = object(item);
    const id = field(server, 'id', 100);
    const url = field(server, 'url', 2000);
    const names = server.allowedTools;
    if (ids.has(id) || !Array.isArray(names) || !names.length || names.length > 128 ||
        !names.every((name): name is string => typeof name === 'string' && name.length > 0 && name.length <= 256) ||
        new Set(names).size !== names.length) throw new Error('MCP 工具选择无效。');
    ids.add(id);
    return {id, url, allowedTools: [...names].sort()};
  }).sort((a,b) => a.id.localeCompare(b.id));
}
export function studyCurrentObjectSelection(input: unknown) {
  const { kind, id, rev } = object(input);
  if ((kind !== 'attempt' && kind !== 'page') || !isSourceFactId(id) ||
      typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 || rev > 2_147_483_647) {
    throw new Error('当前学习对象须包含类型、ID 和版本。');
  }
  return { kind, id, rev };
}
export type StudyCurrentObjectSelection = ReturnType<typeof studyCurrentObjectSelection>;

export const studyCaseIds = ['independent', 'workedExample', 'companion', 'riding'] as const;
export type StudyCaseId = (typeof studyCaseIds)[number];

export function isStudyCaseId(value: unknown): value is StudyCaseId {
  return studyCaseIds.includes(value as StudyCaseId);
}

export function studyCurrentObjectRequest(input: unknown) {
  if (input === undefined) return undefined;
  try {
    const selection = studyCurrentObjectSelection(input);
    if (Object.keys(input as object).length === 3) return selection;
  } catch {
    // Browser requests may contain only the stable selection fields.
  }
  return null;
}

export function requestedStudyBackgroundUnderstanding(input: unknown) {
  return input === true;
}

function studyCurrentObject(input: unknown) {
  const selection = studyCurrentObjectSelection(input);
  const basisDigest = field(object(input), 'basisDigest', 64);
  if (!/^[0-9a-f]{64}$/.test(basisDigest)) throw new Error('当前学习对象的读取见证无效。');
  return { ...selection, basisDigest };
}
export function studyTurn(input: unknown) {
  const value = object(input);
  const answer = value.answer === null ? null : field(value, 'answer');
  const caseId = field(value, 'caseId', 120);
  const optedIn = value.allowBackgroundUnderstanding;
  if (optedIn !== undefined && (optedIn !== true || caseId !== 'companion' || answer === null))
    throw new Error('本轮后台理解授权无效。');
  const accountRevision = value.accountRevision;
  if (accountRevision !== undefined && (typeof accountRevision !== 'string' || !/^[0-9a-f-]{36}$/.test(accountRevision)))
    throw new Error('模型账户代次无效。');
  const attachment = value.attachment === undefined ? undefined : studyAttachment(value.attachment);
  if (attachment?.selection?.once && value.turnOnly !== true) throw new Error('选段只可用于本轮。');
  if (value.turnOnly !== undefined && (value.turnOnly !== true || caseId !== 'companion' || value.parentId !== null ||
      answer === null || attachment?.mode !== 'ask' || !accountRevision || value.accountConfirmation !== 1 ||
      optedIn || value.classroom || value.jitContextVersion || value.workspaceRevision || value.currentObject ||
      value.memoryVersion || value.learningToolsVersion || value.agentVersion || value.mcpGrants || value.mcpRevision ||
      typeof value.attachmentBasis !== 'string' || !/^[a-f0-9]{64}$/.test(value.attachmentBasis))) {
    throw new Error('仅本轮材料需要单独确认模型账户，并在本轮关闭持续学习和外部工具。');
  }
  if (value.jitContextVersion !== undefined && value.jitContextVersion !== 1)
    throw new Error('首轮教学资料版本无效。');
  return {
    sessionId: factId(field(value, 'sessionId')),
    caseId,
    parentId: value.parentId === null ? null : factId(field(value, 'parentId')),
    answer,
    ...(optedIn === true ? {allowBackgroundUnderstanding: true as const} : {}),
    ...(value.classroom === undefined ? {} : {classroom: classroomTurn(value.classroom)}),
    ...(value.learningToolsVersion === 1 ? {learningToolsVersion:1 as const} : {}),
    ...(value.memoryVersion === 1 ? {memoryVersion: 1 as const} : {}),
    ...(value.jitContextVersion === 1 ? {jitContextVersion: 1 as const, jitCounterId: field(value, 'jitCounterId', 100)} : {}),
    ...(value.agentVersion === 1 || value.agentVersion === 2 ? {agentVersion: value.agentVersion, allowSearch: value.allowSearch === true} : {}),
    ...(value.workspaceRevision === undefined ? {} : {workspaceRevision: field(value, 'workspaceRevision', 80)}),
    ...(attachment ? { attachment } : {}),
    ...(value.turnOnly === true ? { turnOnly: true as const } : {}),
    ...(value.attachmentBasis === undefined ? {} : {attachmentBasis: field(value, 'attachmentBasis', 64)}),
    ...(value.currentObject === undefined ? {} : { currentObject: studyCurrentObject(value.currentObject) }),
    ...(accountRevision ? {accountRevision} : {}),
    ...(value.accountConfirmation === 1 && accountRevision ? {accountConfirmation:1 as const} : {}),
    ...(value.providerId === undefined ? {} : {providerId: field(value, 'providerId', 100)}),
    ...(value.protocol === undefined ? {} : {protocol: field(value, 'protocol', 32)}),
    ...(value.mcpRevision === undefined ? {} : {mcpRevision: field(value, 'mcpRevision', 64)}),
    ...(value.mcpGrants === undefined ? {} : {mcpGrants: studyMcpGrants(value.mcpGrants)}),
    model: field(value, 'model', 200),
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: field(value, 'reasoningEffort', 40) }),
    baseUrl: field(value, 'baseUrl', 2000),
  };
}
/** Follow-ups need the root's route, without its private prompt or attachment. */
export function studyTurnForRouting(turn: ReturnType<typeof studyTurn>) {
  if (!turn.turnOnly) return turn;
  const { turnOnly: _private, attachment: _attachment, attachmentBasis: _basis, ...route } = turn;
  return { ...route, answer: null };
}

export type StudyTurnReplay = {
  selected?: string; session: string; parent: string | null; answer: string | null;
  attachment?: ReturnType<typeof studyAttachmentRequest> | undefined;
  grants: ReturnType<typeof studyMcpGrants>; currentObject: StudyCurrentObjectSelection | undefined;
  allowBackgroundUnderstanding: boolean;
};

export function matchesStudyTurnReplay(existing: ReturnType<typeof studyTurn>, request: StudyTurnReplay) {
  const { selected, session, parent, answer, attachment, grants, currentObject, allowBackgroundUnderstanding } = request;
  return existing.sessionId === session && existing.parentId === parent && existing.answer === answer &&
    (!selected || existing.caseId === selected) &&
    JSON.stringify(existing.mcpGrants ?? []) === JSON.stringify(grants) &&
    existing.currentObject?.kind === currentObject?.kind &&
    existing.currentObject?.id === currentObject?.id &&
    existing.currentObject?.rev === currentObject?.rev &&
    (existing.turnOnly && attachment && !('text' in attachment)
      ? existing.attachment?.id === attachment.id && existing.attachment.mode === attachment.mode
      : JSON.stringify(existing.attachment) === JSON.stringify(attachment)) &&
    (existing.allowBackgroundUnderstanding ?? false) === allowBackgroundUnderstanding;
}

export function turnAllowsBackgroundUnderstanding(fact: FactSnapshot) {
  return fact.type === 'activity.studyTurn' && fact.purpose.includes(turnResearchPurpose) &&
    studyTurn(fact.value).allowBackgroundUnderstanding === true;
}
export const turnResearchAccess = (fact: FactSnapshot) => ({
  allowed: turnAllowsBackgroundUnderstanding(fact), rev: fact.ref.rev, accessEpoch: fact.accessEpoch,
});
export function studyAttachment(input: unknown) {
  const value = object(input);
  if (value.mode !== 'ask' && value.mode !== 'prepare') throw new Error('材料使用方式无效');
  const selection = value.selection === undefined ? undefined : object(value.selection);
  const materialRev = selection?.materialRev;
  const intakeRev = selection?.intakeRev;
  if (selection && (typeof materialRev !== 'number' || !Number.isSafeInteger(materialRev) || materialRev < 1 ||
      typeof intakeRev !== 'number' || !Number.isSafeInteger(intakeRev) || intakeRev < 1 ||
      (selection.once !== undefined && selection.once !== true))) throw new Error('选段版本无效');
  return {
    id: factId(field(value, 'id')), title: field(value, 'title', 240), text: field(value, 'text', 16_000),
    mode: value.mode as 'ask' | 'prepare',
    ...(selection ? { selection: { materialRev: materialRev as number, intakeRev: intakeRev as number,
      ...(selection.once === true ? { once: true as const } : {}) } } : {}),
  };
}
export function studyAttachmentRequest(input: unknown) {
  const value = object(input);
  if (value.mode !== 'ask' && value.mode !== 'prepare') throw new Error('材料使用方式无效');
  if (value.title === undefined && value.text === undefined)
    return { id: factId(field(value, 'id')), mode: value.mode as 'ask' | 'prepare' };
  return studyAttachment(input);
}
export const submitOfflinePack = 'activity.submitOfflinePack';
export const studyRecordType = 'activity.studyRecord';

export function offlinePackRecord(input: unknown) {
  const value = object(input);
  const id = field(value, 'id', 120);
  const { rev, choice, result } = value;
  if (!/^pack\/[a-z-]+$/.test(id) || typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 ||
      typeof choice !== 'number' || !Number.isSafeInteger(choice) || choice < 0 ||
      (result !== 'correct' && result !== 'incorrect')) throw new Error('内置活动提交无效。');
  return { id, rev, choice, result };
}

export function studyRecord(input: unknown) {
  const value = object(input);
  return { title: field(value, 'title', 240), text: field(value, 'text') };
}
export function studyRecordFact(input: unknown) {
  const value = object(input);
  return {
    ...studyRecord(value),
    ...(value.offlinePack === undefined ? {} : {
      offlinePack: offlinePackRecord(value.offlinePack),
      submittedAt: new Date(field(value, 'submittedAt', 40)).toISOString(),
    }),
  };
}
export function creation<T>(value: (data: unknown) => T) {
  return {
    parse(input: unknown) {
      const record = object(input);
      return { id: factId(field(record, 'id')), data: value(record.data) };
    },
  };
}

import { derivationId, factId, type DerivationId, type FactId } from '@mangekyo/kernel';
import { parseStudyMethodPlanInstance, type StudyMethodPlanInstance } from '@mangekyo/module-content/views/study-method-template';
import { classroomConceptIds, parseHandoutDocument, type HandoutDocument } from './classroom-handout.ts';
import { factIdParser, int32Revision, isPositiveRevision, parseEnum, textValue } from './validation.ts';
import { object } from './study-values.ts';
import { studyCurrentObjectSelection, type StudyCurrentObjectSelection } from './turn-values.ts';

export const classroomType = 'activity.classroom';
export const classroomCommand = 'activity.writeClassroom';
export const classroomOperations = ['adjust', 'advance', 'skip', 'finish', 'archive'] as const;
export type ClassroomOperation = (typeof classroomOperations)[number];
export type Step = { id: string; title: string; status: 'pending' | 'active' | 'presented' | 'skipped'; turnId?: FactId };
export type Classroom = {
  conceptIds?: readonly string[];
  version?: 2; topic: string; minutes: number; sessionId: FactId; status: 'active' | 'finished' | 'archived';
  finishedAt?: string;
  firstLesson?: true;
  prepRationale?: string;
  currentObject?: StudyCurrentObjectSelection;
  steps: Step[]; plans: { turnId: FactId; derivationId: DerivationId }[]; lastTurnId: FactId;
  studyMethodPlan?: StudyMethodPlanInstance; handout?: HandoutDocument;
  pending?: { turnId: FactId; kind: 'start' | 'adjust' };
};
export type ClassroomEvidence = { mountId: FactId; stateRev: number; assessmentId?: DerivationId | null };

const boundedText = (value: unknown, limit: number) =>
  textValue(value, () => new Error('课堂文字无效。'), { limit, preserveWhitespace: false, storable: false });
const idField = factIdParser(() => new Error('课堂引用无效。'));

export function classroomStart(raw: Record<string, unknown>) {
  const { topic, minutes = 20, currentObject, studyMethodTemplateId: templateId, studyMethodTemplateVersion: templateVersion } = raw;
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 3 || minutes > 90) throw new Error('课堂时长须为 3 到 90 分钟。');
  if (currentObject !== undefined && Object.keys(object(currentObject)).some(k => !['kind', 'id', 'rev', 'itemId'].includes(k)))
    throw new Error('当前学习对象须包含类型、ID 和版本。');
  if ((templateId === undefined) !== (templateVersion === undefined)) throw new Error('学法模板标识与版本必须同时提供。');
  if (templateId !== undefined && (typeof templateId !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(templateId) || !isPositiveRevision(templateVersion))) {
    throw new Error('学法模板选择无效。');
  }
  return {
    topic: boundedText(topic, 300), minutes, ...classroomConceptIds(raw),
    ...(raw.rationale === undefined ? {} : { rationale: boundedText(raw.rationale, 320) }),
    ...(currentObject === undefined ? {} : { currentObject: studyCurrentObjectSelection(currentObject) }),
    ...(templateId === undefined ? {} : { studyMethodTemplateId: templateId, studyMethodTemplateVersion: templateVersion as number }),
  };
}

// V2 以讲义为准。旧课堂可能只推进了 steps，且编排生成的 ID 与讲义 ID 不同。
export function withHandout(state: Classroom, doc: HandoutDocument): Classroom {
  const prior = new Map(state.steps.map(s => [s.id, s]));
  const legacy = !doc.activeBlockId && state.status === 'active';
  const position = state.steps.findIndex(s => s.status === 'active');
  const blocks = doc.blocks.map((block, i) => {
    if (!legacy || block.status === 'answered' || block.status === 'skipped') return block;
    const step = prior.get(block.id) ?? state.steps[i];
    if (step?.status === 'skipped') return { ...block, status: 'skipped' as const };
    if (step?.turnId && block.status === 'unpresented' && step.status !== 'pending')
      return { ...block, status: 'presented' as const, frozenAtRev: doc.rev };
    return block;
  });
  const active = state.status === 'active'
    ? doc.activeBlockId ?? blocks.find(b => b.id === state.steps[position]?.id)?.id
      ?? blocks[position]?.id ?? blocks.find(b => b.status === 'presented' || b.status === 'answered')?.id
    : undefined;
  const steps = blocks.map((b, i): Step => {
    const status = b.status === 'unpresented' || b.readingState === 'visible' ? 'pending' : b.status === 'skipped' ? 'skipped'
      : b.id === active ? 'active' : 'presented';
    const turnId = prior.get(b.id)?.turnId ?? (legacy ? state.steps[i]?.turnId : undefined) ?? state.lastTurnId;
    return { id: b.id, title: b.title, status,
      ...((status === 'active' || status === 'presented') && { turnId }) };
  });
  const { activeBlockId: _, ...rest } = doc;
  return { ...state, version: 2, steps, handout: { ...rest, blocks, ...(active && { activeBlockId: active }) } };
}

export function classroomFact(input: unknown): Classroom {
  const raw = object(input);
  const status = parseEnum(raw.status, ['active', 'finished', 'archived'] as const, () => new Error('课堂状态无效。'));
  if (!Array.isArray(raw.plans) || !Array.isArray(raw.steps)) throw new Error('课堂编排无效。');
  const steps = raw.steps.map((entry): Step => {
    const { id, title, status: stepStatus, turnId } = object(entry);
    const parsedStatus = parseEnum(stepStatus, ['pending', 'active', 'presented', 'skipped'] as const, () => new Error('课堂步骤状态无效。'));
    if ((parsedStatus === 'active' || parsedStatus === 'presented') && turnId === undefined) throw new Error('缺少课堂步骤回合。');
    return {
      id: boundedText(id, 64), title: boundedText(title, 180), status: parsedStatus,
      ...(turnId === undefined ? {} : { turnId: idField(turnId) }),
    };
  });
  const plans = raw.plans.map(entry => {
    const plan = object(entry);
    if (typeof plan.derivationId !== 'string') throw new Error('缺少课堂编排见证。');
    return { turnId: idField(plan.turnId), derivationId: derivationId(plan.derivationId) };
  });
  const pending = raw.pending === undefined ? undefined : object(raw.pending);
  const { topic, minutes, currentObject } = classroomStart(raw);
  const state: Classroom = {
    ...classroomConceptIds(raw),
    ...(raw.firstLesson === true && { firstLesson: true as const }),
    ...(raw.version === 2 ? { version: 2 as const } : {}), topic, minutes, status, steps, plans,
    ...(raw.prepRationale === undefined ? {} : { prepRationale: boundedText(raw.prepRationale, 320) }),
    ...(currentObject === undefined ? {} : { currentObject }),
    ...(typeof raw.finishedAt === 'string' && Number.isFinite(Date.parse(raw.finishedAt)) ? { finishedAt: raw.finishedAt } : {}),
    sessionId: idField(raw.sessionId), lastTurnId: idField(raw.lastTurnId),
    ...(raw.studyMethodPlan === undefined ? {} : { studyMethodPlan: parseStudyMethodPlanInstance(raw.studyMethodPlan) }),
    ...(raw.handout === undefined ? {} : { handout: parseHandoutDocument(raw.handout) }),
  };
  const current = state.handout ? withHandout(state, state.handout) : state;
  if (!pending) return current;
  if (status !== 'active' || (pending.kind !== 'start' && pending.kind !== 'adjust')) throw new Error('课堂编排状态无效。');
  return { ...current, pending: { turnId: idField(pending.turnId), kind: pending.kind } };
}

export function classroomRoute(raw: unknown) {
  if (raw === undefined) return;
  const route = object(raw);
  const { accountRevision } = route;
  if (accountRevision !== undefined && (typeof accountRevision !== 'string' || !/^[0-9a-f-]{36}$/i.test(accountRevision))) {
    throw new Error('模型账户代次无效。');
  }
  return {
    providerId: boundedText(route.providerId, 100), protocol: boundedText(route.protocol, 32),
    baseUrl: boundedText(route.baseUrl, 2000), model: boundedText(route.model, 200),
    reasoningEffort: boundedText(route.reasoningEffort, 40),
    ...(accountRevision === undefined ? {} : { accountRevision }),
  };
}

export function classroomMutation(raw: Record<string, unknown>, op: ClassroomOperation) {
  const expectedRev = int32Revision(raw.expectedRev, () => new Error('请指定当前课堂版本。'));
  if (raw.note !== undefined && op !== 'adjust') throw new Error('只有调整课堂可附说明。');
  return { expectedRev, ...(raw.note === undefined ? {} : { note: boundedText(raw.note, 500) }) };
}

export function classroomReply(raw: string) {
  const { message, steps } = object(JSON.parse(raw));
  if (!Array.isArray(steps) || steps.length > 8 || !steps.length) throw new Error('生成的课堂编排无效。');
  return { message: boundedText(message, 8000), steps: steps.map(t => boundedText(t, 180)) };
}

export function classroomTurn(value: unknown) {
  const { mode, evidence, evidenceTurn, noteOnly, blockId, handoutRev } = object(value);
  const parsedMode = parseEnum(mode, ['start', 'adjust', 'advance', 'chat', 'prepared'] as const, () => new Error('课堂回合无效。'));
  if (
    !Array.isArray(evidence) || evidence.length > 16 ||
    (noteOnly !== undefined && (noteOnly !== true || parsedMode !== 'adjust' || evidence.length !== 0)) ||
    (parsedMode === 'adjust' ? !evidence.length && noteOnly !== true : evidence.length !== 0)
  ) throw new Error('课堂证据无效。');
  if (parsedMode === 'adjust' && typeof evidenceTurn !== 'string') throw new Error('缺少课堂证据回合。');
  const parsedBlockId = typeof blockId === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(blockId) ? blockId : undefined;
  if (handoutRev !== undefined && (!isPositiveRevision(handoutRev) || parsedMode !== 'chat' || !parsedBlockId))
    throw new Error('课堂讲义版本无效。');
  return {
    ...(isPositiveRevision(handoutRev) && { handoutRev }),
    mode: parsedMode, ...(noteOnly === true ? { noteOnly } : {}), ...(parsedBlockId ? { blockId: parsedBlockId } : {}),
    ...(typeof evidenceTurn === 'string' ? { evidenceTurn: factId(evidenceTurn) } : {}),
    evidence: evidence.map((item): ClassroomEvidence => {
      const { mountId, stateRev, assessmentId } = object(item);
      if (typeof mountId !== 'string' || !isPositiveRevision(stateRev)) throw new Error('课堂证据版本无效。');
      if (assessmentId !== undefined && assessmentId !== null && typeof assessmentId !== 'string') throw new Error('课堂评估见证无效。');
      return { mountId: factId(mountId), stateRev, ...(assessmentId === undefined ? {} : { assessmentId: assessmentId === null ? null : derivationId(assessmentId) }) };
    }),
  };
}

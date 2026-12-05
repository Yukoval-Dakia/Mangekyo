import { derivationId, factId, type DerivationId, type FactId, type Revision } from '@mangekyo/kernel';
import { parseStudyMethodPlanInstance, type StudyMethodPlanInstance } from '@mangekyo/module-content/facts/study-method-template';
import {
  buildFallbackHandout, ClassroomConflict, freezeHandoutArchive, parseHandoutDocument,
  type HandoutDocument,
} from './classroom-handout.ts';
import { factIdParser, textValue } from './validation.ts';
import { object, studyCurrentObjectSelection } from './values.ts';

export { ClassroomConflict };
export const classroomType = 'activity.classroom';
export const classroomCommand = 'activity.writeClassroom';
export const classroomOperations = ['adjust', 'advance', 'skip', 'finish', 'archive'] as const;
export type ClassroomOperation = typeof classroomOperations[number];
type Step = {id: string; title: string; status: 'pending' | 'active' | 'presented' | 'skipped'; turnId?: FactId};
export type Classroom = {
  version?: 2;
  topic: string; minutes: number; sessionId: FactId; status: 'active' | 'finished' | 'archived'; steps: Step[];
  plans: {turnId: FactId; derivationId: DerivationId}[]; lastTurnId: FactId; studyMethodPlan?: StudyMethodPlanInstance;
  handout?: HandoutDocument;
  pending?: {turnId: FactId; kind: 'start' | 'adjust'};
};
export type ClassroomEvidence = {mountId: FactId; stateRev: number; assessmentId?: DerivationId | null};

function boundedText(value: unknown, limit: number) {
  return textValue(value, () => new Error('课堂文字无效。'), { limit, preserveWhitespace: false, storable: false });
}

export function classroomStart(raw: Record<string, unknown>) {
  const {topic, minutes = 20, currentObject} = raw;
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 5 || minutes > 90)
    throw new Error('课堂时长须为 5 到 90 分钟。');
  if (currentObject !== undefined && Object.keys(object(currentObject)).length !== 3)
    throw new Error('当前学习对象须包含类型、ID 和版本。');
  const templateId = raw.studyMethodTemplateId, templateVersion = raw.studyMethodTemplateVersion;
  if ((templateId === undefined) !== (templateVersion === undefined))
    throw new Error('学法模板标识与版本必须同时提供。');
  if (templateId !== undefined &&
      (typeof templateId !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(templateId) ||
       typeof templateVersion !== 'number' || !Number.isSafeInteger(templateVersion) || templateVersion < 1))
    throw new Error('学法模板选择无效。');
  return {topic: boundedText(topic, 300), minutes,
    ...(currentObject === undefined ? {} : {currentObject: studyCurrentObjectSelection(currentObject)}),
    ...(templateId === undefined ? {} : {studyMethodTemplateId: templateId, studyMethodTemplateVersion: templateVersion as number})};
}

const idField = factIdParser(() => new Error('课堂引用无效。'));

export function classroomFact(input: unknown): Classroom {
  const raw = object(input);
  const {status} = raw;
  if (status !== 'active' && status !== 'finished' && status !== 'archived')
    throw new Error('课堂状态无效。');
  if (!Array.isArray(raw.plans) || !Array.isArray(raw.steps)) throw new Error('课堂编排无效。');
  const steps = raw.steps.map((entry): Step => {
    const {id,title,status,turnId} = object(entry);
    if (status !== 'pending' && status !== 'active' && status !== 'presented' && status !== 'skipped')
      throw new Error('课堂步骤状态无效。');
    if ((status === 'active' || status === 'presented') && turnId === undefined)
      throw new Error('缺少课堂步骤回合。');
    return {id:boundedText(id,32),title:boundedText(title,180),status,
      ...(turnId === undefined ? {} : {turnId:idField(turnId)})};
  });
  const plans = raw.plans.map(entry => {
    const plan = object(entry);
    if (typeof plan.derivationId !== 'string') throw new Error('缺少课堂编排见证。');
    return {turnId:idField(plan.turnId),derivationId:derivationId(plan.derivationId)};
  });
  const pending = raw.pending === undefined ? undefined : object(raw.pending);
  const {topic,minutes} = classroomStart(raw);
  const state: Classroom = {
    ...(raw.version === 2 ? { version: 2 as const } : {}),
    topic, minutes, status, steps, plans, sessionId: idField(raw.sessionId), lastTurnId: idField(raw.lastTurnId),
    ...(raw.studyMethodPlan === undefined ? {} : { studyMethodPlan: parseStudyMethodPlanInstance(raw.studyMethodPlan) }),
    ...(raw.handout === undefined ? {} : { handout: parseHandoutDocument(raw.handout) }),
  };
  if (!pending) return state;
  if (status !== 'active' || (pending.kind !== 'start' && pending.kind !== 'adjust'))
    throw new Error('课堂编排状态无效。');
  return {...state,pending:{turnId:idField(pending.turnId),kind:pending.kind}};
}

export function classroomRoute(raw: unknown) {
  if (raw === undefined) return;
  const route = object(raw);
  const {accountRevision} = route;
  if (accountRevision !== undefined && (typeof accountRevision !== 'string' || !/^[0-9a-f-]{36}$/i.test(accountRevision)))
    throw new Error('模型账户代次无效。');
  return {providerId:boundedText(route.providerId,100), protocol:boundedText(route.protocol,32),
    baseUrl:boundedText(route.baseUrl,2000), model:boundedText(route.model,200), reasoningEffort:boundedText(route.reasoningEffort,40),
    ...(accountRevision === undefined ? {} : {accountRevision})};
}

export function classroomMutation(raw: Record<string, unknown>, op: ClassroomOperation) {
  const {expectedRev, note} = raw;
  if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 1 || expectedRev > 2147483647)
    throw new Error('请指定当前课堂版本。');
  if (note !== undefined && op !== 'adjust') throw new Error('只有调整课堂可附说明。');
  return {expectedRev: expectedRev as Revision, ...(note === undefined ? {} : {note: boundedText(note, 500)})};
}

export function classroomReply(raw: string) {
  const {message, steps} = object(JSON.parse(raw));
  if (!Array.isArray(steps) || steps.length > 8 || !steps.length)
    throw new Error('生成的课堂编排无效。');
  return {message: boundedText(message, 8000), steps: steps.map(title => boundedText(title, 180))};
}

export function seedClassroom(
  start: ReturnType<typeof classroomStart>,
  sessionId: FactId,
  plan?: StudyMethodPlanInstance,
  handout?: HandoutDocument,
): Classroom {
  if (handout) {
    const steps: Step[] = handout.blocks.map((block, index) => ({
      id: block.id,
      title: block.title,
      status: index === 0 ? 'active' : 'pending',
      ...(index === 0 ? { turnId: sessionId } : {}),
    }));
    return {
      version: 2,
      topic: start.topic,
      minutes: start.minutes,
      sessionId,
      status: 'active',
      steps,
      plans: [],
      lastTurnId: sessionId,
      handout,
      ...(plan === undefined ? {} : { studyMethodPlan: plan }),
    };
  }
  return {
    version: 2,
    topic: start.topic,
    minutes: start.minutes,
    sessionId,
    status: 'active',
    steps: [],
    plans: [],
    lastTurnId: sessionId,
    ...(plan === undefined ? {} : { studyMethodPlan: plan }),
    pending: { turnId: sessionId, kind: 'start' },
  };
}

export function classroomPlan(
  state: Classroom,
  titles: readonly string[],
  derivationId: DerivationId,
  handout?: HandoutDocument,
): Classroom {
  const {pending, ...base} = state;
  if (!pending) return state;
  const frozen = state.steps.filter(step => step.status !== 'pending');
  const steps = titles.map((title, index): Step => {
    const id = pending.turnId + '-' + (index + 1);
    return pending.kind === 'start' && index === 0
      ? {id,title,status:'active',turnId:pending.turnId}
      : {id,title,status:'pending'};
  });
  const nextHandout = pending.kind === 'start'
    ? (handout ?? state.handout ?? (state.version === 2 ? buildFallbackHandout(state.topic, titles, state.studyMethodPlan) : undefined))
    : state.handout;
  return {
    ...base,
    steps: [...frozen, ...steps],
    plans: [...base.plans, { turnId: pending.turnId, derivationId }],
    ...(nextHandout ? { version: 2 as const, handout: nextHandout } : {}),
  };
}

export function recoverClassroomAdjustment(state: Classroom, previous: FactId): Classroom {
  const {pending, ...base} = state;
  if (pending?.kind !== 'adjust') throw new Error('缺少待恢复的课堂调整。');
  return {...base,lastTurnId:previous};
}

export function activeClassroomStep(state: Classroom) {
  return state.steps.find(step => step.status === 'active');
}

export function transitionClassroom(state: Classroom, op: ClassroomOperation, turnId: FactId): Classroom {
  const active = activeClassroomStep(state);
  if (op === 'archive' && (state.status === 'finished' || state.status === 'active')) {
    const { pending: _pending, ...base } = state;
    const frozenHandout = state.handout ? freezeHandoutArchive(state.handout, new Date().toISOString()) : undefined;
    return {
      ...base,
      status: 'archived',
      ...(frozenHandout ? { handout: frozenHandout } : {}),
    };
  }
  if (state.status !== 'active' || op === 'archive') throw new ClassroomConflict('课堂状态不支持此操作。');
  if (state.pending && op !== 'finish') throw new ClassroomConflict('请先等课堂编排完成。');
  if (!active && op !== 'finish') throw new ClassroomConflict('本课堂还没有可操作的步骤。');
  if (op === 'adjust') {
    if (!active || !state.steps.some(step => step.status === 'pending'))
      throw new ClassroomConflict('调整需要当前步骤及尚未呈现的内容。');
    return {...state,lastTurnId:turnId,pending:{turnId,kind:'adjust'}};
  }
  const next = op === 'finish' ? undefined : state.steps.find(step => step.status === 'pending');
  const {pending: _pending, ...base} = state;
  return {...base,...(next ? {lastTurnId:turnId} : {}),status:next ? 'active' : 'finished',steps:state.steps.map(step => {
    if (step.id === next?.id) return {...step,status:'active',turnId};
    if (step === active) return {...step,status:op === 'skip' ? 'skipped' : 'presented'};
    if (!next && step.status === 'pending') return {...step,status:'skipped'};
    return step;
  })};
}

export function classroomPrompt(mode: 'start' | 'adjust' | 'advance', state: Classroom, note?: string) {
  const topic = JSON.stringify(state.topic);
  const active = activeClassroomStep(state);
  if (mode === 'advance') return `继续课堂 ${topic}，只呈现当前步骤 ${JSON.stringify(active?.title)}。按教学需要挂载统一 GenUI 2.0 交互作品。不要提前呈现后续步骤。`;
  const format = '最终仅返回 JSON {"message":"给学生的开场简述","steps":["块标题"],"handout":{"blocks":[{"id":"blk-1","kind":"explanation","title":"标题","markdown":"讲解正文"},{"id":"blk-2","kind":"question","title":"嵌入式真题","snapshot":{"prompt":"题干","kind":"short-answer"},"gradingKey":{"expected":"参考答案","explanation":"解析要点"}},{"id":"blk-3","kind":"artifact","title":"直观交互","view":{"version":2,"id":"art-1","revision":"r1","title":"标题","fallback":"纯文本回退","sections":[...]}}]}}，steps 与 blocks 最多八个，禁止向未作答题目泄露答案，交互块严禁包含 assessment_contract。';
  if (mode === 'start') {
    const plan = state.studyMethodPlan;
    const constraint = plan === undefined ? '一次编排完整活讲义骨架（有序组合 explanation 讲解块、question 嵌入式题目块与按需 GenUI 2.0 artifact 交互块）'
      : `严格按照冻结学法「${plan.templateName}」v${plan.templateVersion} 一次编排完整活讲义骨架，依次落实：${JSON.stringify(plan.steps.map(step => step.title))}。` +
        `凡 blocksSpoiler 步骤（含独立检查与迁移检验）在学生提交作答前绝不呈现答案、解析或提示`;
    return `正式开课：主题 ${topic}，约 ${state.minutes} 分钟。${constraint}。讲解块用大白话讲透直觉与反例；按需嵌入真题块（供学生原位作答）或统一 GenUI 2.0 交互图解块（遵循顿悟契约，≤2 滑块、关键临界点配 detents）。不要强制塞入变式题或多余微探针，学生理解到位可随时收课归档。${format}`;
  }
  return `调整课堂 ${topic}。当前已呈现与已作答块严格冻结保持原样。现有未呈现内容：${JSON.stringify(state.steps.filter(step => step.status === 'pending').map(step => step.title))}。参考学习者说明及宿主提供的实际交互或评估，仅调整尚未呈现的后续块。作品证据为空时只按学习者说明安排，勿推断掌握情况，勿把有提示作答当独立掌握。${note ? ' 学习者说明：' + JSON.stringify(note) : ''}${format}`;
}

export function classroomTurn(value: unknown) {
  const {mode, evidence, evidenceTurn, noteOnly, blockId} = object(value);
  if (mode !== 'start' && mode !== 'adjust' && mode !== 'advance' && mode !== 'chat') throw new Error('课堂回合无效。');
  if (!Array.isArray(evidence) || evidence.length > 16 ||
      (noteOnly !== undefined && (noteOnly !== true || mode !== 'adjust' || evidence.length !== 0)) ||
      (mode === 'adjust' ? !evidence.length && noteOnly !== true : evidence.length !== 0))
    throw new Error('课堂证据无效。');
  if (mode === 'adjust' && typeof evidenceTurn !== 'string') throw new Error('缺少课堂证据回合。');
  const parsedBlockId = typeof blockId === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(blockId) ? blockId : undefined;
  return {
    mode,
    ...(noteOnly === true ? { noteOnly } : {}),
    ...(parsedBlockId ? { blockId: parsedBlockId } : {}),
    ...(typeof evidenceTurn === 'string' ? { evidenceTurn: factId(evidenceTurn) } : {}),
    evidence: evidence.map((item): ClassroomEvidence => {
      const {mountId, stateRev, assessmentId} = object(item);
      if (typeof mountId !== 'string' || typeof stateRev !== 'number' || !Number.isSafeInteger(stateRev) || stateRev < 1)
        throw new Error('课堂证据版本无效。');
      if (assessmentId !== undefined && assessmentId !== null && typeof assessmentId !== 'string')
        throw new Error('课堂评估见证无效。');
      return {
        mountId: factId(mountId),
        stateRev,
        ...(assessmentId === undefined ? {} : { assessmentId: assessmentId === null ? null : derivationId(assessmentId) }),
      };
    }),
  };
}

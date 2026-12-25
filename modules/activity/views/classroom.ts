import { listFactIds, type DerivationId, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import type { StudyMethodPlanInstance } from '@mangekyo/module-content/views/study-method-template';
import { classroomType, withHandout, type Classroom, type classroomStart, type Step } from './classroom-values.ts';
import {
  buildFallbackHandout, buildHandoutFromDrafts, ClassroomConflict, ClassroomValidationError, type HandoutDocument,
} from './classroom-handout.ts';
import { validateMkxIllustration } from '@mangekyo/presentation-runtime/mkx';

export { ClassroomConflict };

export const firstLessonSettings = { minutes: 3 } as const;

export async function isFirstClassroom(tx: ReadTransaction) {
  const prior = await Promise.all(['finished', 'archived'].map(status =>
    listFactIds(tx, { types: [classroomType], purpose: 'teaching', jsonField: ['status', status], limit: 1 }),
  ));
  return prior.every(ids => !ids.length);
}

// 只读推断首课。自带讲义及后续的三分钟课堂均不触发次日回访。
export async function day1Classrooms(tx: ReadTransaction) {
  const ids = await listFactIds(tx, { types: [classroomType], purpose: 'teaching', order: 'created_desc' });
  return ids.slice(-1);
}

export const isIntroLesson = (state: Classroom) =>
  state.minutes === firstLessonSettings.minutes && state.handout?.source !== 'caller';

export const seedClassroom = (
  start: ReturnType<typeof classroomStart>, sessionId: FactId, plan?: StudyMethodPlanInstance, handout?: HandoutDocument,
): Classroom => {
  const state: Classroom = {
    ...(start.conceptIds && { conceptIds: start.conceptIds }),
    version: 2, topic: start.topic, minutes: start.minutes, sessionId, status: 'active', plans: [], lastTurnId: sessionId,
    steps: [], ...(plan && { studyMethodPlan: plan }),
    ...(start.rationale ? { prepRationale: start.rationale } : {}),
    ...(start.currentObject ? { currentObject: start.currentObject } : {}),
  };
  return handout ? withHandout(state, handout) : { ...state, pending: { turnId: sessionId, kind: 'start' } };
};

export function seedFirstLesson(
  state: Pick<Classroom, 'topic' | 'sessionId' | 'studyMethodPlan' | 'conceptIds'>, blocks: readonly unknown[] = [],
  preparedByJobId?: string, source: HandoutDocument['source'] = 'model',
): Classroom {
  const options = { presentFirst: true, ...(preparedByJobId ? { preparedByJobId } : {}) };
  let handout: HandoutDocument;
  try {
    handout = checkedLessonHandout(blocks, 3, { ...options, source });
  } catch (error) {
    if (!(error instanceof ClassroomValidationError)) throw error;
    handout = buildHandoutFromDrafts(buildDegradedHandoutBlocks(state.topic, undefined, undefined, true),
      { ...options, source: 'fallback' });
  }
  const first = seedClassroom({ topic: state.topic, ...(state.conceptIds && { conceptIds: [...state.conceptIds] }),
    ...firstLessonSettings }, state.sessionId, state.studyMethodPlan, handout);
  return { ...first, firstLesson: true };
}

export function classroomPlan(state: Classroom, titles: readonly string[], derivationId: DerivationId, handout?: HandoutDocument): Classroom {
  const { pending, ...base } = state;
  if (!pending) return state;
  const steps = titles.map((title, index): Step => {
    const id = `${pending.turnId}-${index + 1}`;
    return pending.kind === 'start' && index === 0 ? { id, title, status: 'active', turnId: pending.turnId } : { id, title, status: 'pending' };
  });
  const nextHandout = pending.kind === 'start'
    ? (handout ?? state.handout ?? (state.version === 2 ? buildFallbackHandout(state.topic, titles, state.studyMethodPlan) : undefined))
    : state.handout;
  const plans = [...base.plans, { turnId: pending.turnId, derivationId }];
  if (nextHandout) {
    if (pending.kind === 'start') return withHandout({ ...base, plans }, nextHandout);
    let i = 0;
    const blocks = nextHandout.blocks.map(b =>
      b.status === 'unpresented' ? { ...b, title: titles[i++] ?? b.title } : b);
    return withHandout({ ...base, plans }, { ...nextHandout, rev: nextHandout.rev + 1, blocks });
  }
  return { ...base, plans, steps: [...state.steps.filter(s => s.status !== 'pending'), ...steps] };
}

export function recoverClassroomAdjustment(state: Classroom, previous: FactId): Classroom {
  const { pending, ...base } = state;
  if (pending?.kind !== 'adjust') throw new Error('缺少待恢复的课堂调整。');
  return { ...base, lastTurnId: previous };
}

export const activeClassroomStep = (state: Classroom) => state.steps.find(step => step.status === 'active');

export const emptyClassroomStart = (state: Classroom) =>
  state.status === 'active' && state.pending?.kind === 'start' && state.pending.turnId === state.sessionId &&
  !state.handout && !state.steps.length && !state.plans.length && state.lastTurnId === state.sessionId;

export function classroomProgress(state: Classroom) {
  const blocks = state.handout?.blocks;
  const active = state.handout?.activeBlockId;
  const completedBlocks = blocks?.filter(block => {
    if (block.status === 'answered') return true;
    if (block.status !== 'presented' || block.kind === 'question') return false;
    if (block.readingState) return block.readingState === 'advanced';
    // Older handouts have no per-block navigation record. A frozen opening alone is insufficient.
    if (active && active !== block.id) return true;
    return blocks.some(other => other.readingState !== 'visible' && (other.frozenAtRev ?? 0) > (block.frozenAtRev ?? 0));
  }).length;
  const completedSteps = completedBlocks ?? state.steps.filter(step => step.status === 'presented').length;
  const started = completedSteps > 0 || state.lastTurnId !== state.sessionId ||
    state.steps.some(step => step.status === 'skipped') || Boolean(active && active !== blocks?.[0]?.id);
  return { started, completedSteps, ...(blocks && { blockCount: blocks.length, completedBlocks }) };
}

export function classroomPrompt(mode: 'start' | 'adjust' | 'advance', state: Classroom, note?: string) {
  const topic = JSON.stringify(state.topic);
  if (mode === 'advance') {
    return `继续课堂 ${topic}，只呈现当前步骤 ${JSON.stringify(activeClassroomStep(state)?.title)}。按教学需要挂载统一 GenUI 2.0 交互作品。不要提前呈现后续步骤。`;
  }
  if (mode === 'start') {
    const plan = state.studyMethodPlan;
    const steps = plan ? `，学法 ${plan.templateName} v${plan.templateVersion}，步骤 ${JSON.stringify(plan.steps.map(s => s.title))}` : '';
    return `正式开课：主题 ${topic}，约 ${state.minutes} 分钟${steps}。`;
  }
  const pending = state.steps.filter(s => s.status === 'pending').map(s => s.title);
  return `调整课堂 ${topic}。未呈现内容：${JSON.stringify(pending)}。学习者说明：${JSON.stringify(note ?? '')}`;
}

export function checkedLessonHandout(
  drafts: readonly unknown[], limit: number, options?: Parameters<typeof buildHandoutFromDrafts>[1],
) {
  if (!Number.isInteger(limit) || limit < 2 || limit > 8 || drafts.length < 2 || drafts.length > limit)
    throw new ClassroomValidationError(`讲义需要 2 至 ${limit} 个块，请在预算内重新安排，保留独立检验。`);
  let doc: HandoutDocument;
  try {
    doc = buildHandoutFromDrafts(drafts, options);
  } catch {
    throw new ClassroomValidationError('有讲义块无法呈现。请核对块标识、题干与图解格式。');
  }
  const prompts = new Set<string>();
  const oral = new Set(doc.blocks.flatMap(block => block.teachBack ? [block.teachBack.trim()] : []));
  for (const [index, block] of doc.blocks.entries()) {
    if (block.kind === 'mkx' && !validateMkxIllustration(block.source).ok)
      throw new ClassroomValidationError(`blocks[${index}] 图解无法交互，请核对控件绑定。`);
    if (block.kind !== 'question') continue;
    const { snapshot, gradingKey } = block;
    if (oral.has(snapshot.prompt.trim())) throw new ClassroomValidationError('口头复述不能兼作独立检验。');
    const signature = JSON.stringify([snapshot.prompt.trim(), snapshot.choices ?? []]);
    if (prompts.has(signature)) throw new ClassroomValidationError(`blocks[${index}] 重复了同一题，请更换情境。`);
    prompts.add(signature);
    if (!gradingKey?.explanation?.trim() || (snapshot.kind !== 'rubric' && !gradingKey.expected?.trim()))
      throw new ClassroomValidationError(`blocks[${index}].gradingKey 需要核对依据，客观题还须提供 expected。`);
    if (snapshot.kind === 'choice' && (!snapshot.choices || snapshot.choices.length < 2 ||
        new Set(snapshot.choices).size !== snapshot.choices.length)) {
      throw new ClassroomValidationError(`blocks[${index}].snapshot.choices 需要不同的备选项。`);
    }
  }
  if (!doc.blocks.some(b => b.kind === 'explanation' || b.kind === 'mkx') || !prompts.size)
    throw new ClassroomValidationError('讲义缺少讲解或独立检验。口头复述不占题位。');
  return doc;
}

const expBlock = (id: string, title: string, markdown: string, cid: Record<string, string>) => ({
  id, kind: 'explanation', title: title.slice(0, 180), markdown, ...cid,
});
const qBlock = (id: string, title: string, prompt: string, explanation: string, cid: Record<string, string>) => ({
  id, kind: 'question', title: title.slice(0, 180), snapshot: { prompt, kind: 'rubric', ...cid }, gradingKey: { explanation },
});

export function buildDegradedHandoutBlocks(
  topic: string, rationale?: string, conceptId?: string, isDay1FirstLesson = false,
): Record<string, unknown>[] {
  const focus = rationale ? `\n\n${rationale}` : '';
  const cid = conceptId ? { conceptId } : {};
  return [
    expBlock('blk-1', '先对照原题自查',
      `讲义暂时没准备好，可以先做一次自查。\n\n**${topic}**${focus}\n\n找出一个已知条件，写下它能帮你判断什么。`, cid),
    ...(!isDay1FirstLesson ? [expBlock('blk-2', '换个条件试试',
      '把刚才选的条件去掉。原来的判断还能成立吗？找一个例子试着推翻它。', cid)] : []),
    qBlock(isDay1FirstLesson ? 'blk-2' : 'blk-3', '写下你的判断',
      `回到「${topic}」，补全这句话：因为已知____，所以能推出____。如果还推不出，缺少什么信息？`,
      '请对照题目或材料自查：第一空能在原文中找到吗？从第一空到第二空用到了哪条规则？把还没把握的一步标出来。', cid),
  ];
}

import { listFactIds, type DerivationId, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import type { StudyMethodPlanInstance } from '@mangekyo/module-content/views/study-method-template';
import { classroomType, type Classroom, type classroomStart, type Step } from './classroom-values.ts';
import {
  buildFallbackHandout, buildHandoutFromDrafts, ClassroomConflict, type HandoutDocument,
} from './classroom-handout.ts';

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
): Classroom => ({
  version: 2, topic: start.topic, minutes: start.minutes, sessionId, status: 'active', plans: [], lastTurnId: sessionId,
  ...(plan === undefined ? {} : { studyMethodPlan: plan }),
  ...(handout
    ? {
        handout,
        steps: handout.blocks.map((block, index): Step => ({
          id: block.id, title: block.title, status: index === 0 ? 'active' : 'pending', ...(index === 0 ? { turnId: sessionId } : {}),
        })),
      }
    : { steps: [], pending: { turnId: sessionId, kind: 'start' } }),
});

export function seedFirstLesson(
  state: Pick<Classroom, 'topic' | 'sessionId' | 'studyMethodPlan'>, blocks: readonly unknown[] = [],
  preparedByJobId?: string, source: HandoutDocument['source'] = 'model',
): Classroom {
  const valid = blocks.filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object');
  const trimmed = trimDay1Blocks(valid);
  const drafts = trimmed.length ? trimmed : buildDegradedHandoutBlocks(state.topic, undefined, undefined, true);
  const handout = buildHandoutFromDrafts(drafts, {
    presentFirst: true, source: trimmed.length ? source : 'fallback', ...(preparedByJobId ? { preparedByJobId } : {}),
  });
  return seedClassroom({ topic: state.topic, ...firstLessonSettings }, state.sessionId, state.studyMethodPlan, handout);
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
  return {
    ...base, steps: [...state.steps.filter(s => s.status !== 'pending'), ...steps],
    plans: [...base.plans, { turnId: pending.turnId, derivationId }],
    ...(nextHandout ? { version: 2 as const, handout: nextHandout } : {}),
  };
}

export function recoverClassroomAdjustment(state: Classroom, previous: FactId): Classroom {
  const { pending, ...base } = state;
  if (pending?.kind !== 'adjust') throw new Error('缺少待恢复的课堂调整。');
  return { ...base, lastTurnId: previous };
}

export const activeClassroomStep = (state: Classroom) => state.steps.find(step => step.status === 'active');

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

export function trimDay1Blocks<T extends { readonly kind?: unknown }>(blocks: readonly T[], maxBlocks = 3): T[] {
  const explanation = blocks.find(b => b.kind === 'explanation');
  const question = blocks.find(b => b.kind === 'question');
  if (!explanation || !question) return [];
  const artifact = maxBlocks >= 3 ? blocks.find(b => b.kind === 'artifact' || b.kind === 'mkx') : undefined;
  if (!artifact) return [explanation, question];
  return blocks.indexOf(artifact) < blocks.indexOf(question) ? [explanation, artifact, question] : [explanation, question, artifact];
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

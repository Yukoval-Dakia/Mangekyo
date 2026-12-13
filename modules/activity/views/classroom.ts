import { listFactIds, type DerivationId, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import type { StudyMethodPlanInstance } from '@mangekyo/module-content/views/study-method-template';
import { classroomType, type Classroom, type classroomStart, type Step } from './classroom-values.ts';
import {
  buildFallbackHandout, buildHandoutFromDrafts, ClassroomConflict, type HandoutDocument,
} from './classroom-handout.ts';

export { ClassroomConflict };

export const firstLessonSettings = { minutes: 3, isDay1FirstLesson: true } as const;

export async function isFirstClassroom(tx: ReadTransaction) {
  const prior = await Promise.all(['finished', 'archived'].map(status =>
    listFactIds(tx, { types: [classroomType], purpose: 'teaching', jsonField: ['status', status], limit: 1 }),
  ));
  return prior.every(ids => !ids.length);
}

export const day1Classrooms = (tx: ReadTransaction) =>
  listFactIds(tx, { types: [classroomType], purpose: 'teaching', jsonField: ['isDay1FirstLesson', 'true'] });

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
  state: Pick<Classroom, 'topic' | 'sessionId' | 'studyMethodPlan'>, blocks: readonly unknown[] = [], preparedByJobId?: string,
): Classroom {
  const valid = blocks.filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object');
  const trimmed = trimDay1Blocks(valid);
  const drafts = trimmed.length ? trimmed : buildDegradedHandoutBlocks(state.topic, undefined, undefined, true);
  const handout = buildHandoutFromDrafts(drafts, {
    presentFirst: true, ...(preparedByJobId ? { preparedByJobId } : {}),
  });
  return {
    ...seedClassroom({ topic: state.topic, minutes: firstLessonSettings.minutes }, state.sessionId, state.studyMethodPlan, handout),
    ...firstLessonSettings,
  };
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
  const format =
    '最终仅返回 JSON {"message":"给学生的开场简述","steps":["块标题"],"handout":{"blocks":[{"id":"blk-1","kind":"explanation","title":"标题","markdown":"讲解正文"},{"id":"blk-2","kind":"question","title":"嵌入式真题","snapshot":{"prompt":"题干","kind":"short-answer"},"gradingKey":{"expected":"参考答案","explanation":"解析要点"}},{"id":"blk-3","kind":"artifact","title":"直观交互","view":{"version":2,"id":"art-1","revision":"r1","title":"标题","fallback":"纯文本回退","sections":[...]}}]}}，steps 与 blocks 最多八个，禁止向未作答题目泄露答案，交互块严禁包含 assessment_contract。';
  if (mode === 'start') {
    const plan = state.studyMethodPlan;
    const constraint = plan === undefined
      ? '一次编排完整活讲义骨架（有序组合 explanation 讲解块、question 嵌入式题目块与按需 GenUI 2.0 artifact 交互块）'
      : `严格按照冻结学法「${plan.templateName}」v${plan.templateVersion} 一次编排完整活讲义骨架，依次落实：${JSON.stringify(plan.steps.map(s => s.title))}。凡 blocksSpoiler 步骤（含独立检查与迁移检验）在学生提交作答前绝不呈现答案、解析或提示`;
    const rules = state.isDay1FirstLesson ? DAY1_PREP_RULES : '';
    return [
      `正式开课：主题 ${topic}，约 ${state.minutes} 分钟。${constraint}。`,
      '讲解块用大白话讲透直觉与反例；按需嵌入真题块（供学生原位作答）或统一 GenUI 2.0 交互图解块（遵循顿悟契约，≤2 滑块、关键临界点配 detents）。',
      '不要强制塞入变式题或多余微探针，学生理解到位可随时收课归档。', format, rules,
    ].join('');
  }
  const pendingTitles = JSON.stringify(state.steps.filter(s => s.status === 'pending').map(s => s.title));
  const learnerNote = note ? ` 学习者说明：${JSON.stringify(note)}` : '';
  return [
    `调整课堂 ${topic}。当前已呈现与已作答块严格冻结保持原样。现有未呈现内容：${pendingTitles}。`,
    '参考学习者说明及宿主提供的实际交互或评估，仅调整尚未呈现的后续块。',
    '作品证据为空时只按学习者说明安排，勿推断掌握情况，勿把有提示作答当独立掌握。',
    `${learnerNote}${format}`,
  ].join('');
}

const DAY1_TOMORROW_HOOK = '今天这块已经打通了，明天我会挑一道换了场景的小题，花 1 分钟帮你验一下稳不稳。';
export const DAY1_PREP_RULES = [
  '【首日首课 · 3 分钟单点顿悟微课约束（isDay1FirstLesson=true）】',
  '硬裁剪为 ≤3 块、目标时长 3 分钟（explanation + 唯一 1 道同骨架 question + 可选 0–1 轻 artifact）；零 15 题摸底考、零导览气泡墙、零寒暄。',
  '第 1 步（30s）：直奔学习者眼前 1 个真卡点，用 1 个横向直觉画面或极限特例点破最糊涂的一层纸（复用 master-teacher-craft）。',
  '第 2 步（60s）：在讲解末尾抛 1 句极轻反问（≤2 句节制），请学习者用自己的话把刚亮起来的逻辑顺一遍，完成无感自述核对。',
  '第 3 步（90s）：仅出唯一 1 道同骨架轻量小题验真（严禁多题卷），并在 gradingKey.explanation 末尾平静收尾并埋下明日钩子：' +
    `「${DAY1_TOMORROW_HOOK}」。`,
].join('\n');

export function trimDay1Blocks<T extends { readonly kind?: unknown }>(blocks: readonly T[], maxBlocks = 3): T[] {
  const explanation = blocks.find(b => b.kind === 'explanation');
  const question = blocks.find(b => b.kind === 'question');
  if (!explanation || !question) return [];
  const artifact = maxBlocks >= 3 ? blocks.find(b => b.kind === 'artifact') : undefined;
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
  const focus = rationale ? `\n\n> 本次聚焦：${rationale}` : '';
  const cid = conceptId ? { conceptId } : {};
  if (isDay1FirstLesson) {
    return [
      expBlock('blk-1', `直奔卡点：${topic}`,
        `### ${topic}\n\n先用一个极简特例点破最容易糊涂的一层纸。${focus}\n\n用你自己的话，一句话顺一遍刚才最关键的判断条件。`, cid),
      qBlock('blk-2', `同骨架试手：${topic}`,
        `只做这一道轻量同骨架小题：围绕「${topic}」，直接写出最关键的一步判断。`,
        `核对要点：抓住「${topic}」成立的关键前提即可。${DAY1_TOMORROW_HOOK}`, cid),
    ];
  }
  return [
    expBlock('blk-1', `核心直觉与条件：${topic}`,
      `### ${topic}\n\n先抓核心对象与成立条件，再区分最容易混淆的边界情形。${focus}`, cid),
    expBlock('blk-2', `典型边界与自查：${topic}`,
      `围绕 **${topic}** 梳理判断路径：1) 确认前提条件是否满足；2) 画出关键对应关系或特例；3) 用反例排除常见误判。`, cid),
    qBlock('blk-3', `随堂检验：${topic}`,
      `围绕「${topic}」，请写出最核心的判定条件，并举一个能区分边界的正/反例。`,
      `核对要点：1) 准确说出「${topic}」成立的关键前提；2) 所举正/反例能清晰击中易错边界。`, cid),
  ];
}

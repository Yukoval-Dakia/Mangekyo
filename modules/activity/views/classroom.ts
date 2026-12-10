import { type DerivationId, type FactId } from '@mangekyo/kernel';
import type { StudyMethodPlanInstance } from '@mangekyo/module-content/views/study-method-template';
import { type Classroom, type ClassroomOperation, type classroomStart, type Step } from './classroom-values.ts';
import {
  buildFallbackHandout, ClassroomConflict, freezeHandoutArchive, type HandoutDocument,
} from './classroom-handout.ts';

export { ClassroomConflict };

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

export function transitionClassroom(state: Classroom, op: ClassroomOperation, turnId: FactId): Classroom {
  const active = activeClassroomStep(state);
  if (op === 'archive' && (state.status === 'finished' || state.status === 'active')) {
    const { pending: _p, ...base } = state;
    const frozenHandout = state.handout ? freezeHandoutArchive(state.handout, new Date().toISOString()) : undefined;
    return { ...base, status: 'archived', ...(frozenHandout ? { handout: frozenHandout } : {}) };
  }
  if (state.status !== 'active' || op === 'archive') throw new ClassroomConflict('课堂状态不支持此操作。');
  if (state.pending && op !== 'finish') throw new ClassroomConflict('请先等课堂编排完成。');
  if (!active && op !== 'finish') throw new ClassroomConflict('本课堂还没有可操作的步骤。');
  if (op === 'adjust') {
    if (!active || !state.steps.some(s => s.status === 'pending')) throw new ClassroomConflict('调整需要当前步骤及尚未呈现的内容。');
    return { ...state, lastTurnId: turnId, pending: { turnId, kind: 'adjust' } };
  }
  const next = op === 'finish' ? undefined : state.steps.find(s => s.status === 'pending');
  const { pending: _p, ...base } = state;
  return {
    ...base, ...(next ? { lastTurnId: turnId } : {}), status: next ? 'active' : 'finished',
    steps: state.steps.map(step =>
      step.id === next?.id ? { ...step, status: 'active', turnId }
        : step === active ? { ...step, status: op === 'skip' ? 'skipped' : 'presented' }
        : !next && step.status === 'pending' ? { ...step, status: 'skipped' } : step,
    ),
  };
}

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
    return `正式开课：主题 ${topic}，约 ${state.minutes} 分钟。${constraint}。讲解块用大白话讲透直觉与反例；按需嵌入真题块（供学生原位作答）或统一 GenUI 2.0 交互图解块（遵循顿悟契约，≤2 滑块、关键临界点配 detents）。不要强制塞入变式题或多余微探针，学生理解到位可随时收课归档。${format}`;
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

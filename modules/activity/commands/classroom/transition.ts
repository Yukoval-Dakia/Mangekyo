import type { FactId } from '@mangekyo/kernel';
import { ClassroomConflict } from '../../views/classroom.ts';
import type { Classroom, ClassroomOperation } from '../../views/classroom-values.ts';
import { freezeHandoutArchive as freezeArchive } from './handout.ts';

export function transitionClassroom(state: Classroom, op: ClassroomOperation, turnId: FactId): Classroom {
  const active = state.steps.find(step => step.status === 'active');
  if (op === 'archive' && (state.status === 'finished' || state.status === 'active')) {
    const { pending: _pending, ...base } = state;
    const now = new Date().toISOString();
    const frozenHandout = state.handout ? freezeArchive(state.handout, now) : undefined;
    return { ...base, status: 'archived', finishedAt: state.finishedAt ?? now, ...(frozenHandout ? { handout: frozenHandout } : {}) };
  }
  if (state.status !== 'active' || op === 'archive') throw new ClassroomConflict('课堂状态不支持此操作。');
  if (state.pending && op !== 'finish') throw new ClassroomConflict('请先等课堂编排完成。');
  if (!active && op !== 'finish') throw new ClassroomConflict('本课堂还没有可操作的步骤。');
  if (op === 'adjust') {
    if (!active || !state.steps.some(s => s.status === 'pending')) throw new ClassroomConflict('调整需要当前步骤及尚未呈现的内容。');
    return { ...state, lastTurnId: turnId, pending: { turnId, kind: 'adjust' } };
  }
  const next = op === 'finish' ? undefined : state.steps.find(s => s.status === 'pending');
  const { pending: _pending, ...base } = state;
  return {
    ...base, ...(next ? { lastTurnId: turnId } : {}), status: next ? 'active' : 'finished',
    ...(!next ? { finishedAt: new Date().toISOString() } : {}),
    steps: state.steps.map(step =>
      step.id === next?.id ? { ...step, status: 'active', turnId }
        : step === active ? { ...step, status: op === 'skip' ? 'skipped' : 'presented' }
        : !next && step.status === 'pending' ? { ...step, status: 'skipped' } : step,
    ),
  };
}

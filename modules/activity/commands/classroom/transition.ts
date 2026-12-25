import type { FactId } from '@mangekyo/kernel';
import { ClassroomConflict } from '../../views/classroom.ts';
import { withHandout, type Classroom, type ClassroomOperation } from '../../views/classroom-values.ts';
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
  if (state.handout) {
    const rev = state.handout.rev + 1;
    const blocks = state.handout.blocks.map(b => {
      if (b.id === next?.id) {
        const { readingState: _, ...selected } = b;
        return { ...selected, status: 'presented' as const, frozenAtRev: b.frozenAtRev ?? rev };
      }
      if (b.id === active?.id && b.kind !== 'question' && op !== 'skip')
        return { ...b, readingState: 'advanced' as const };
      if (b.status !== 'answered' && ((op === 'skip' && b.id === active?.id) || (!next && b.status === 'unpresented')))
        return { ...b, status: 'skipped' as const };
      return b;
    });
    return withHandout(next ? base : { ...base, status: 'finished', finishedAt: new Date().toISOString() },
      { ...state.handout, rev, blocks, ...(next && { activeBlockId: next.id }) });
  }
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

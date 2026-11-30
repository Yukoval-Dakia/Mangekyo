import type { Activity, FactId, FactSnapshot, Revision, Tick } from '@mangekyo/kernel';
import { parseMicroDrillStudyRecord } from './micro-drill-host.ts';

export type UnifiedActivityModality =
  | 'workbook'
  | 'posttest'
  | 'recall'
  | 'classroom'
  | 'micro_drill';

export type UnifiedActivityItem = {
  readonly id: string;
  readonly prompt: string;
  readonly kind: string;
  readonly sourceQuestionRef?: { readonly id: string; readonly rev: number };
};

export type UnifiedActivityProjection = Activity<UnifiedActivityItem, UnifiedActivityModality> & {
  readonly ref: { readonly id: FactId; readonly rev: Revision };
  readonly accessEpoch: Tick;
  readonly title: string;
};

function stringOf(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function projectUnifiedActivity(snapshot: FactSnapshot): UnifiedActivityProjection | undefined {
  const raw = snapshot.value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const data = raw as Record<string, unknown>;

  if (snapshot.type === 'activity.workbookPaper' || snapshot.type === 'activity.retentionPaper') {
    const questions = Array.isArray(data.questions) ? data.questions : [];
    const items: UnifiedActivityItem[] = questions
      .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === 'object'))
      .map((q, idx) => {
        const src = q.sourceQuestionRef as { id?: unknown; rev?: unknown } | undefined;
        return {
          id: stringOf(q.id, `item-${idx + 1}`),
          prompt: stringOf(q.prompt, `第 ${idx + 1} 题`),
          kind: stringOf(q.kind, 'rubric'),
          ...(typeof src?.id === 'string' && typeof src?.rev === 'number'
            ? { sourceQuestionRef: { id: src.id, rev: src.rev } }
            : {}),
        };
      });
    return {
      modality: snapshot.type === 'activity.retentionPaper' ? 'posttest' : 'workbook',
      items,
      ref: { id: snapshot.ref.id, rev: snapshot.ref.rev },
      accessEpoch: snapshot.accessEpoch,
      title: stringOf(data.title, snapshot.type === 'activity.retentionPaper' ? '保持后测' : '练习卷'),
    };
  }

  if (snapshot.type === 'activity.retentionPosttest') {
    const itemId = stringOf(data.itemId, 'posttest-item');
    return {
      modality: 'posttest',
      items: [{ id: itemId, prompt: stringOf(data.prompt, '独立保持后测'), kind: 'posttest' }],
      ref: { id: snapshot.ref.id, rev: snapshot.ref.rev },
      accessEpoch: snapshot.accessEpoch,
      title: stringOf(data.title, '独立保持后测'),
    };
  }

  if (snapshot.type === 'activity.recallIssuance') {
    const cards = Array.isArray(data.items) ? data.items : [];
    const items: UnifiedActivityItem[] = cards
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c, idx) => ({
        id: stringOf(c.itemId, `card-${idx + 1}`),
        prompt: stringOf(c.prompt ?? c.question, `回忆卡 ${idx + 1}`),
        kind: 'recall_card',
      }));
    return {
      modality: 'recall',
      items,
      ref: { id: snapshot.ref.id, rev: snapshot.ref.rev },
      accessEpoch: snapshot.accessEpoch,
      title: stringOf(data.title, '主动回忆'),
    };
  }

  if (snapshot.type === 'activity.classroom') {
    const steps = Array.isArray(data.steps) ? data.steps : [];
    const items: UnifiedActivityItem[] = steps
      .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
      .map((s, idx) => ({
        id: stringOf(s.id, `step-${idx + 1}`),
        prompt: stringOf(s.title ?? s.goal, `课堂步骤 ${idx + 1}`),
        kind: stringOf(s.kind, 'classroom_step'),
      }));
    return {
      modality: 'classroom',
      items,
      ref: { id: snapshot.ref.id, rev: snapshot.ref.rev },
      accessEpoch: snapshot.accessEpoch,
      title: stringOf(data.topic, '学习课堂'),
    };
  }

  if (snapshot.type === 'activity.studyRecord' && typeof data.text === 'string') {
    const drill = parseMicroDrillStudyRecord(data.text);
    if (!drill) return undefined;
    return {
      modality: 'micro_drill',
      items: [{ id: drill.taskId, prompt: stringOf(data.title, '微练'), kind: drill.kind }],
      ref: { id: snapshot.ref.id, rev: snapshot.ref.rev },
      accessEpoch: snapshot.accessEpoch,
      title: stringOf(data.title, '单概念微练'),
    };
  }

  return undefined;
}

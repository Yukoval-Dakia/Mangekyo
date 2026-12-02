import { api, ApiError, remember, remembered } from './api';

export interface ClassroomStep {
  id: string;
  title: string;
  kind?: string;
  status: 'pending' | 'active' | 'presented' | 'skipped';
  turnId?: string;
}

export interface Classroom {
  id: string;
  rev: number;
  topic: string;
  minutes: number;
  status: 'active' | 'finished' | 'archived';
  generation?: 'pending' | 'ready' | 'failed';
  adjustmentFailed?: true;
  carePause?: true;
  sessionId: string;
  steps: ClassroomStep[];
  activeStepId: string | null;
  studyMethodPlan?: { steps?: readonly { stepId?: string; title?: string; kind?: string }[] };
}

export const roomPath = (id: string) => '/classroom/' + encodeURIComponent(id);
export const roomApi = (id: string) => '/classrooms/' + encodeURIComponent(id);
const recentKey = 'recent-classrooms';
const roomId = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export type RecentRoom = { readonly id: string; readonly topic: string };

/** 兼容旧版只存 ID 列表的记录：没有主题时 topic 为空串。 */
export function recentRooms(): RecentRoom[] {
  try {
    const stored: unknown = JSON.parse(remembered(recentKey) ?? '[]');
    if (!Array.isArray(stored)) return [];
    return stored.flatMap(entry => {
      if (typeof entry === 'string' && roomId.test(entry)) return [{ id: entry, topic: '' }];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const { id, topic } = entry as { id?: unknown; topic?: unknown };
        if (typeof id === 'string' && roomId.test(id) && typeof topic === 'string') return [{ id, topic }];
      }
      return [];
    });
  } catch { return []; }
}

export function rememberRoom(id: string, topic = '') {
  remember(recentKey, JSON.stringify([{ id, topic }, ...recentRooms().filter(other => other.id !== id)].slice(0, 12)));
}

export function sameClassroom(a: Classroom | undefined, b: Classroom): boolean {
  if (!a || a.id !== b.id || a.rev !== b.rev || a.topic !== b.topic || a.minutes !== b.minutes ||
    a.status !== b.status || a.generation !== b.generation || a.activeStepId !== b.activeStepId ||
    a.adjustmentFailed !== b.adjustmentFailed || a.carePause !== b.carePause ||
    a.sessionId !== b.sessionId || a.steps.length !== b.steps.length) return false;
  return a.steps.every((s, i) => {
    const o = b.steps[i]!;
    return s.id === o.id && s.title === o.title && s.status === o.status && s.turnId === o.turnId;
  });
}

export type ClassroomWrite = { path: string; body: { requestId: string } & Record<string, unknown> };
export const writeRoom = (operation: ClassroomWrite) => api<Classroom>(operation.path, { method: 'POST', body: operation.body });
export const rejected = (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500;

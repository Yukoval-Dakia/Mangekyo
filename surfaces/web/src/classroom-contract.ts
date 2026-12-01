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
  studyMethodPlan?: {
    steps?: readonly { stepId?: string; title?: string; kind?: string }[];
  };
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
      if (
        entry && typeof entry === 'object' && !Array.isArray(entry) &&
        typeof (entry as { id?: unknown }).id === 'string' && roomId.test((entry as { id: string }).id) &&
        typeof (entry as { topic?: unknown }).topic === 'string'
      ) return [{ id: (entry as { id: string }).id, topic: (entry as { topic: string }).topic }];
      return [];
    });
  } catch {
    return [];
  }
}

export function rememberRoom(id: string, topic = '') {
  remember(
    recentKey,
    JSON.stringify(
      [{ id, topic }, ...recentRooms().filter(other => other.id !== id)].slice(0, 12),
    ),
  );
}

export type ClassroomWrite = { path: string; body: {requestId: string} & Record<string, unknown> };
export async function writeRoom(operation: ClassroomWrite) {
  return api<Classroom>(operation.path, {method: 'POST', body: operation.body});
}

export function rejected(error: unknown) {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

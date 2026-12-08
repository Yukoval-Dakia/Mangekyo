import { useEffect, useRef } from 'react';
import { api, ApiError, remember, remembered, requestId } from './api';
import type { MasterFirst30sWire } from './workbook-v2/MasterCraftPanel.tsx';

export interface ClassroomStep {
  id: string; title: string; kind?: string; status: 'pending' | 'active' | 'presented' | 'skipped'; turnId?: string;
}

export type HandoutBlockStatus = 'unpresented' | 'presented' | 'answered' | 'skipped';

export interface HandoutQuestionSnapshot {
  prompt: string; kind: 'choice' | 'short-answer' | 'rubric'; choices?: readonly string[];
  conceptId?: string; masterFirst30s?: MasterFirst30sWire;
}

export interface HandoutQuestionAnswerState {
  answer: string; result: 'correct' | 'incorrect' | 'partial' | 'self-check';
  expected?: string; explanation?: string; submittedAt: string;
}

type HandoutBlockBase = {
  id: string; title: string; status: HandoutBlockStatus; frozenAtRev?: number; updatedByAiRev?: number;
};

export type HandoutBlock =
  | (HandoutBlockBase & { kind: 'explanation'; markdown: string; conceptId?: string; distilledToPageId?: string })
  | (HandoutBlockBase & {
      kind: 'question'; questionRef: { id: string; rev: number; source: 'iqdb' | 'work' | 'inline' };
      snapshot: HandoutQuestionSnapshot; submissionRef?: { id: string; rev: number };
      answerState?: HandoutQuestionAnswerState; helpExposed?: boolean;
    })
  | (HandoutBlockBase & {
      kind: 'artifact'; view: Record<string, unknown>; mountId?: string;
      bridgeState?: Readonly<Record<string, unknown>>; distilledToPageId?: string;
    });

export interface HandoutDocument {
  version: 2; rev: number; preparedByJobId?: string; blocks: HandoutBlock[];
  archivedSnapshot?: { frozenAt: string; rev: number };
}

export type HandoutPatchOp =
  | { op: 'insert'; afterBlockId?: string; block: Record<string, unknown> }
  | { op: 'replace'; targetBlockId: string; block: Record<string, unknown> }
  | { op: 'delete' | 'skip'; targetBlockId: string };

export interface Classroom {
  id: string; rev: number; version?: 2; topic: string; minutes: number;
  status: 'active' | 'finished' | 'archived'; generation?: 'pending' | 'ready' | 'failed';
  adjustmentFailed?: true; carePause?: true; sessionId: string; steps: ClassroomStep[];
  activeStepId: string | null; handout?: HandoutDocument;
  studyMethodPlan?: { steps?: readonly { stepId?: string; title?: string; kind?: string }[] };
}

export const ROOM_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const CLASSROOM_STATUS_LABEL: Record<Classroom['status'], string> = {
  active: '上课中', finished: '已结课', archived: '已归档',
};
export const CLASSROOM_STEP_STATUS: Record<ClassroomStep['status'], string> = {
  pending: '待学', active: '当前步骤', presented: '已学习', skipped: '已跳过',
};
export const roomPath = (id: string) => '/classroom/' + encodeURIComponent(id);
export const roomApi = (id: string) => '/classrooms/' + encodeURIComponent(id);
export const sameJson = <T>(a: T | undefined, b: T) => a !== undefined && JSON.stringify(a) === JSON.stringify(b);

const RECENT_KEY = 'recent-classrooms';
export type RecentRoom = { readonly id: string; readonly topic: string };

export function recentRooms(): RecentRoom[] {
  try {
    const stored: unknown = JSON.parse(remembered(RECENT_KEY) ?? '[]');
    if (!Array.isArray(stored)) return [];
    return stored.flatMap(entry => {
      if (typeof entry === 'string' && ROOM_ID_RE.test(entry)) return [{ id: entry, topic: '' }];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const { id, topic } = entry as { id?: unknown; topic?: unknown };
        if (typeof id === 'string' && ROOM_ID_RE.test(id) && typeof topic === 'string') return [{ id, topic }];
      }
      return [];
    });
  } catch { return []; }
}

export const rememberRoom = (id: string, topic = '') =>
  remember(RECENT_KEY, JSON.stringify([{ id, topic }, ...recentRooms().filter(other => other.id !== id)].slice(0, 12)));

export type ClassroomWrite = { path: string; body: { requestId: string } & Record<string, unknown> };
export const writeRoom = (op: ClassroomWrite) => api<Classroom>(op.path, { method: 'POST', body: op.body });
export const rejected = (err: unknown) => err instanceof ApiError && err.status >= 400 && err.status < 500;

const postBlock = <T>(id: string, blockId: string, suffix: string, body: Record<string, unknown>) =>
  api<T>(`${roomApi(id)}/blocks/${encodeURIComponent(blockId)}/${suffix}`, { method: 'POST', body: { requestId: requestId(), ...body } });

export const submitHandoutBlock = (id: string, blockId: string, answer: string, helpExposed = false) =>
  postBlock<{ classroom: Classroom; submissionId: string }>(id, blockId, 'submit', { answer, helpExposed });

export const saveHandoutBlockState = (id: string, blockId: string, patch: Readonly<Record<string, unknown>>) =>
  postBlock<Classroom>(id, blockId, 'state', { patch });

export const distillHandoutBlock = (id: string, blockId: string, targetPageId?: string) =>
  postBlock<{ pageId: string; rev: number; blockId: string; href: string; classroom?: Classroom }>(
    id, blockId, 'distill', targetPageId ? { targetPageId } : {},
  );

export const patchClassroomHandout = (id: string, expectedRev: number, operations: readonly HandoutPatchOp[]) =>
  api<Classroom & { changedBlockIds: string[] }>(`${roomApi(id)}/handout-patch`, {
    method: 'POST', body: { requestId: requestId(), expectedRev, operations },
  });

export const chatClassroom = (id: string, message: string, blockId?: string) =>
  api<{ classroom: Classroom; turnId: string }>(`${roomApi(id)}/chat`, {
    method: 'POST', body: { requestId: requestId(), message, ...(blockId ? { blockId } : {}) },
  });

export const prepClassroom = (input: { topic: string; minutes?: number }) =>
  api<{ mode: 'queued' | 'ready'; classroom?: Classroom; job?: { id: string; status: string } }>('/classrooms/prep', {
    method: 'POST', body: { requestId: requestId(), ...input },
  });

export function useClassroomPoll<T>(
  path: string,
  opts: {
    reloadKey?: number; skip?: () => boolean; onSyncStart?: () => void;
    onData: (data: T) => Classroom | null; onError: (error: unknown) => void;
  },
) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const seqRef = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll(interactive: boolean) {
      clearTimeout(timer);
      const seq = ++seqRef.current;
      if (document.hidden || optsRef.current.skip?.()) return;
      if (interactive) optsRef.current.onSyncStart?.();
      try {
        const data = await api<T>(path, { signal: controller.signal, cache: 'no-store' });
        if (controller.signal.aborted || seq !== seqRef.current) return;
        const room = optsRef.current.onData(data);
        if (!controller.signal.aborted && room?.status === 'active') {
          timer = setTimeout(() => void poll(false), room.generation === 'pending' ? 3000 : 12_000);
        }
      } catch (error) {
        if (!controller.signal.aborted && seq === seqRef.current) optsRef.current.onError(error);
      }
    }
    const onResume = () => { if (!document.hidden) void poll(true); };
    void poll(false);
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('pageshow', onResume);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('pageshow', onResume);
    };
  }, [path, opts.reloadKey]);

  return () => { seqRef.current += 1; };
}

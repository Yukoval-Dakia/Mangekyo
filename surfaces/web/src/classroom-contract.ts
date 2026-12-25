import type { CurrentObject } from './current-record';
import type { Route } from './model-route';
import type { ExampleContrasts } from '@mangekyo/presentation-runtime/worked-example';
import type { Body } from './textbook/contract';
import type { PacingWire } from './shell/dialogue-pacing';
import { api, ApiError, remember, remembered, requestId, type DurableJobRecord } from './api';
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
  readingState?: 'visible' | 'advanced';
  teachBack?: string;
};

export type HandoutBlock =
  | (HandoutBlockBase & Extract<Body, { kind: 'mkx' }> & { distilledToPageId?: string })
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

// 跳过也会写 updatedByAiRev，作答还会揭示额外解析。只绑定块本身和可提问的内容。
export function handoutDraftKey(block: HandoutBlock, handout: HandoutDocument | undefined): string {
  const identity = [handout?.source, handout?.preparedByJobId, block.id, block.kind, block.title];
  switch (block.kind) {
    case 'question': {
      const { id, rev, source } = block.questionRef;
      const { kind, prompt, choices, conceptId } = block.snapshot;
      return JSON.stringify([...identity, id, rev, source, kind, prompt, choices, conceptId]);
    }
    case 'explanation': return JSON.stringify([...identity, block.markdown, block.conceptId]);
    case 'mkx': return JSON.stringify([...identity, block.source, block.fallback]);
    case 'artifact': return JSON.stringify([...identity, block.mountId, block.view]);
  }
}

export interface HandoutDocument {
  source?: HandoutStatus['handoutSource'];
  version: 2; rev: number; preparedByJobId?: string; blocks: HandoutBlock[];
  archivedSnapshot?: { frozenAt: string; rev: number };
}

export type HandoutPatchOp =
  | { op: 'insert'; afterBlockId?: string; block: Record<string, unknown> }
  | { op: 'replace'; targetBlockId: string; block: Record<string, unknown> }
  | { op: 'delete' | 'skip'; targetBlockId: string };

export interface HandoutStatus {
  started?: boolean;
  completedBlocks?: number;
  handoutSource?: 'caller' | 'model' | 'fallback';
  handoutReady?: boolean;
  handoutDegraded?: boolean;
}

export const handoutReady = (room: HandoutStatus) => room.handoutReady === true && !room.handoutDegraded;
export const DRAFT_LABEL = '自查草稿 · 可重新备讲义';

export interface Classroom extends HandoutStatus {
  material?: {
    title: string; rev: number; content: string; truncated: boolean;
    parts?: readonly { start: number; end: number; text: string }[];
    quote?: { start: number; end: number }; totalChars?: number;
  };
  readonly exampleContrasts?: ExampleContrasts;
  isDay1FirstLesson?: true;
  curiosityEcho?: import('./CuriosityEcho').Echo | null;
  id: string; rev: number; version?: 2; topic: string; minutes: number;
  status: 'active' | 'finished' | 'archived'; generation?: 'pending' | 'ready' | 'failed';
  adjustmentFailed?: true; canRetryStart?: true; carePause?: true; sessionId: string; steps: ClassroomStep[];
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
export const reprepareHandout = (id: string, expectedRev: number) => writeRoom({
  path: roomApi(id) + '/reprepare-handout', body: { requestId: requestId(), expectedRev },
});
export const rejected = (err: unknown) => err instanceof ApiError && err.status >= 400 && err.status < 500;

const postBlock = <T>(id: string, blockId: string, suffix: string, body: Record<string, unknown>) =>
  api<T>(`${roomApi(id)}/blocks/${encodeURIComponent(blockId)}/${suffix}`, { method: 'POST', body: { requestId: requestId(), ...body } });

export const submitHandoutBlock = (id: string, blockId: string, answer: string, helpExposed = false) =>
  postBlock<{ classroom: Classroom; checkId: string }>(id, blockId, 'submit', { answer, helpExposed });

export const distillHandoutBlock = (id: string, blockId: string, targetPageId?: string) =>
  postBlock<{ pageId: string; rev: number; blockId: string; href: string; classroom?: Classroom }>(
    id, blockId, 'distill', targetPageId ? { targetPageId } : {},
  );

export const patchClassroomHandout = (id: string, expectedRev: number, operations: readonly HandoutPatchOp[]) =>
  api<Classroom & { changedBlockIds: string[] }>(`${roomApi(id)}/handout-patch`, {
    method: 'POST', body: { requestId: requestId(), expectedRev, operations },
  });

export const chatClassroom = (id: string, message: string, blockId?: string, pacing?: PacingWire) =>
  api<{ classroom: Classroom; turnId: string }>(`${roomApi(id)}/chat`, {
    method: 'POST', body: { requestId: requestId(), message, ...(pacing && { pacing }), ...(blockId ? { blockId } : {}) },
  });

export type ClassroomSelection = {
  currentObject?: CurrentObject; route?: Route; studyMethodTemplateId?: string; studyMethodTemplateVersion?: number;
};
export type PreparedRoom = Pick<Classroom, 'id' | 'topic' | 'minutes' | 'carePause' | 'handoutReady' | 'handoutDegraded'>;

export const prepClassroom = (
  input: ClassroomSelection & { topic: string; minutes?: number; rationale?: string; retryOf?: string },
  id = requestId(), signal?: AbortSignal,
) =>
  api<{ mode: 'queued' | 'ready'; classroom?: Classroom; job?: DurableJobRecord<PreparedRoom> }>('/classrooms/prep', {
    method: 'POST', body: { requestId: id, ...input }, ...(signal && { signal }),
  });

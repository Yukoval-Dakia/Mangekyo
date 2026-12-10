import { factId, type FactId, type Revision } from '@mangekyo/kernel';
import { instant, integer, record, text } from './memory-evidence.ts';

export const CURIOSITY_PURPOSE = 'curiosity' as const;
export const openQuestionType = 'learner.openQuestion' as const;
export const manageOpenQuestionCommand = 'learner.manageOpenQuestion' as const;

export type OpenQuestionStatus = 'active' | 'archived';
export type OpenQuestion = {
  readonly question: string;
  readonly domain?: string;
  readonly notes?: string;
  readonly status: OpenQuestionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
};
export type ManageOpenQuestionInput =
  | { readonly action: 'add'; readonly id: FactId; readonly question: string; readonly domain?: string; readonly notes?: string; readonly now: string }
  | { readonly action: 'update'; readonly id: FactId; readonly expectedRev: Revision; readonly question?: string; readonly domain?: string; readonly notes?: string; readonly now: string }
  | { readonly action: 'archive'; readonly id: FactId; readonly expectedRev: Revision; readonly now: string };

function optionalQuestionMeta(raw: Record<string, unknown>) {
  const domain = raw.domain === undefined ? undefined : text(raw.domain, 80).trim();
  const notes = raw.notes === undefined ? undefined : text(raw.notes, 600).trim();
  return { ...(domain ? { domain } : {}), ...(notes ? { notes } : {}) };
}

export function parseOpenQuestion(value: unknown): OpenQuestion {
  const raw = record(value);
  const status = raw.status === 'active' || raw.status === 'archived' ? raw.status : undefined;
  if (!status) throw new Error('常伴问题状态必须是 active 或 archived。');
  return {
    question: text(raw.question, 240).trim(),
    ...optionalQuestionMeta(raw),
    status,
    createdAt: instant(raw.createdAt),
    updatedAt: instant(raw.updatedAt),
  };
}

export function parseManageOpenQuestionInput(value: unknown): ManageOpenQuestionInput {
  const raw = record(value);
  const id = factId(text(raw.id, 26));
  const now = instant(raw.now);
  if (raw.action === 'add') {
    return { action: 'add', id, question: text(raw.question, 240).trim(), ...optionalQuestionMeta(raw), now };
  }
  const expectedRev = integer(raw.expectedRev, 1) as Revision;
  if (raw.action === 'archive') return { action: 'archive', id, expectedRev, now };
  if (raw.action === 'update') {
    const question = raw.question === undefined ? undefined : text(raw.question, 240).trim();
    const meta = optionalQuestionMeta(raw);
    if (!question && !meta.domain && !meta.notes) throw new Error('更新常伴问题至少需要一个变更字段。');
    return { action: 'update', id, expectedRev, ...(question ? { question } : {}), ...meta, now };
  }
  throw new Error('常伴问题操作必须是 add、update 或 archive。');
}

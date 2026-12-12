import { factId, type Revision } from '@mangekyo/kernel';
import { integer, isValidIsoDay, object as record } from './validation.ts';

export const organizerTaskType = 'activity.organizerTask';
export const createOrganizerTask = 'activity.organizerCreateTask';
export const setOrganizerTaskDone = 'activity.organizerSetTaskDone';

const titleLimit = 240;

export type OrganizerTask = {
  readonly title: string;
  readonly date: string;
  readonly done: boolean;
};

function text(input: Record<string, unknown>, key: string, limit: number, label: string): string {
  const value = input[key];
  if (typeof value !== 'string' || !value.trim() || value.length > limit || !value.isWellFormed() || value.includes('\0')) {
    throw new Error(`${label}无效。`);
  }
  return value;
}

function calendarDate(input: Record<string, unknown>): string {
  const value = text(input, 'date', 10, '日期');
  if (!isValidIsoDay(value) || value < '1900-01-01' || value > '2200-12-31') throw new Error('请选择有效日期。');
  return value;
}

export function organizerTask(input: unknown): OrganizerTask {
  const value = record(input);
  const done = value.done;
  if (typeof done !== 'boolean') throw new Error('完成状态无效。');
  return { title: text(value, 'title', titleLimit, '标题').trim(), date: calendarDate(value), done };
}

export function organizerTaskDraft(input: unknown): OrganizerTask {
  return organizerTask({ ...record(input), done: false });
}

export function organizerTaskDoneInput(input: unknown) {
  const value = record(input);
  if (typeof value.id !== 'string') throw new Error('任务标识无效。');
  if (typeof value.done !== 'boolean') throw new Error('完成状态无效。');
  return {
    id: factId(value.id),
    expectedRev: integer(value.expectedRev, 1, Number.MAX_SAFE_INTEGER, '版本号无效。') as Revision,
    done: value.done,
  };
}

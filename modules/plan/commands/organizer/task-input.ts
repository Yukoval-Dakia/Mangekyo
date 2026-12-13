import { factId, type Revision } from '@mangekyo/kernel';
import task from '../../facts/organizer-task.ts';
import { object as record } from '../../facts/common/fields.ts';
import { integer } from '../../views/validation.ts';

export function organizerTaskCreateInput(input: unknown) {
  if (!input || typeof input !== 'object' || !('id' in input) || typeof input.id !== 'string') throw new Error('任务标识无效。');
  if (!('data' in input)) throw new Error('任务内容无效。');
  return { id: factId(input.id), data: task.schema.parse({ ...record(input.data), done: false }) };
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

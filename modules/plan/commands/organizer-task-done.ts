import { defineCommand } from '@mangekyo/kernel';
import task from '../facts/organizer-task.ts';
import { organizerTaskDoneInput } from './organizer/task-input.ts';

export default defineCommand({
  type: 'activity.organizerSetTaskDone',
  destructive: true,
  schema: { parse: organizerTaskDoneInput },
  async write(ctx, { id, expectedRev, done }) {
    const current = await ctx.read.fact(id, { mode: 'following' });
    const data = task.schema.parse(current.value);
    return [{ kind: 'correct', id, expectedRev, data: { ...data, done } }];
  },
});

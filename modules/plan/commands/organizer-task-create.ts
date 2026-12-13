import { defineCommand } from '@mangekyo/kernel';
import task from '../facts/organizer-task.ts';
import { organizerTaskCreateInput } from './organizer/task-input.ts';

export default defineCommand({
  type: 'activity.organizerCreateTask',
  destructive: false,
  schema: { parse: organizerTaskCreateInput },
  write: (_ctx, { id, data }) => [
    { kind: 'create', id, factType: task.type, data, purpose: ['storage'] },
  ],
});

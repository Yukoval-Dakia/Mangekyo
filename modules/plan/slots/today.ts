import { defineSlot } from '@mangekyo/kernel';
import goal from '../facts/goal.ts';
import task from '../facts/organizer-task.ts';
import rule from '../facts/rule.ts';

export default defineSlot({
  type: 'plan.today',
  key: (input: { day: string; mode: string }) => JSON.stringify([input.day, input.mode]),
  triggers: [goal.type, rule.type, task.type].map((factType) => ({ kind: 'fact', factType })),
  policy: 'lazy',
});

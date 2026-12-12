import { defineSlot } from '@mangekyo/kernel';
import { acceptInterventionLift, interventionLiftKey, interventionLiftType } from '../views/intervention-lift.ts';

// The flywheel schedules recomputation and enforces v2 on new outcomes.
// The lazy slot also accepts sealed history.
export default defineSlot({
  type: interventionLiftType,
  key: (input: { playbookId: string; version: number }) => interventionLiftKey(input.playbookId, input.version),
  policy: 'lazy',
  triggers: [],
  accept: (_ctx, candidate) => acceptInterventionLift(candidate, 'history'),
});

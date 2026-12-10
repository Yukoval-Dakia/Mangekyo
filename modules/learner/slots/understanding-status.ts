// V1 compatibility projection slot. This is a read-only projection of the
// v2 lift outcome for legacy consumers; it is not a promotion gate and has
// no weekly expiry. Lazy policy: only recompute when a reader follows it —
// cadence ownership belongs to the flywheel.
import { defineSlot } from '@mangekyo/kernel';
import { liftType, playbookType, understandingStatusType } from '../views/playbook.ts';

export default defineSlot({
  type: understandingStatusType, key: (key: {playbookId: string}) => key.playbookId,
  policy: 'lazy', triggers: [{kind: 'fact', factType: playbookType}, {kind: 'slot', slotType: liftType}],
});

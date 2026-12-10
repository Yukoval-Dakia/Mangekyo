import { defineSlot } from '@mangekyo/kernel';
import { interventionLiftType } from '../views/intervention-lift.ts';
import { playbookLiftSlotKey } from '../views/playbook.ts';

// lazy + eventless on purpose: the evidence inventory is stream-fed and the
// recompute cadence is owned by the flywheel orchestrator probing
// readyForLiftRecompute. Acceptance rejects any pre-v2 sealed weekly shape so
// a stale candidate can never inherit the retired Monday-reset pipeline.
export default defineSlot({
  type: interventionLiftType,
  key: (input: { playbookId: string; version: number }) => playbookLiftSlotKey(input.playbookId, input.version),
  policy: 'lazy',
  triggers: [],
  accept(_ctx, candidate) {
    if (candidate.kind === 'unknown') return { ok: true };
    const value = candidate.value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const summary = record.summary;
      if (summary && typeof summary === 'object' && !Array.isArray(summary) &&
          'verdict' in (summary as Record<string, unknown>)) return { ok: true };
      // Legacy v1-shaped sealed outcomes stay admissible for backward
      // compatibility; they are read-only history and never gate promotion in
      // the v2 engine.
      if ('verdict' in record && 'pairedMean' in record && 'interval' in record) return { ok: true };
    }
    return { ok: false, reason: '实证结论缺少判定摘要。' };
  },
});

import { expect, it } from 'vitest';
import { mergeCognitionOverviewForecast } from '../memory-overview.ts';

const existing = {
  beliefState: 'observed' as const, priorBelief: null, retrievability: 0.82, stabilityDays: 12.5,
  crossingAt: '2026-12-10T00:00:00.000Z', masteryInterval: [0.7, 0.9] as const, fitStatus: 'prior_locked' as const,
};
const node = (overrides: Partial<Parameters<typeof mergeCognitionOverviewForecast>[1]> = {}) => ({
  conceptId: 'c1', status: 'solid' as const, retrievability: 0.82, independentAttempts: 2,
  lastEvidenceAt: null, recentEvidenceRefs: [], ...overrides,
});

it('memory overview keeps verified persisted metrics only for authorized fallback nodes', () => {
  const weak = node({ status: 'weak', retrievability: null });
  const cleared = { retrievability: null, stabilityDays: null, crossingAt: null };
  expect(mergeCognitionOverviewForecast(existing, node(), true)).toEqual({ ...existing, fallbackStatus: 'steady' });
  expect(mergeCognitionOverviewForecast(existing, weak, true)).toEqual({
    ...cleared, fallbackStatus: 'fragile', beliefState: 'observed', priorBelief: null,
  });
  const missing = mergeCognitionOverviewForecast(undefined, weak, true);
  expect(missing).toMatchObject({ ...cleared, fallbackStatus: 'fragile' });
  const revised = node({ retrievability: 0.61 });
  expect(mergeCognitionOverviewForecast(existing, revised, true)).toMatchObject({ ...cleared, retrievability: 0.61 });
});

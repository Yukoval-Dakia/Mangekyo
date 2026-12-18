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
  expect(mergeCognitionOverviewForecast(existing, node(), true)).toEqual({
    ...existing, retrievability: 0.82, stabilityDays: 12.5, fallbackStatus: 'steady',
  });
  expect(mergeCognitionOverviewForecast(existing, node({ status: 'weak', retrievability: null }), true)).toEqual({
    beliefState: 'observed', priorBelief: null, retrievability: null, fallbackStatus: 'fragile',
    stabilityDays: null, crossingAt: null,
  });
  expect(mergeCognitionOverviewForecast(existing, node({ retrievability: 0.61 }), true)).toMatchObject({
    retrievability: 0.61, stabilityDays: null, crossingAt: null,
  });
  expect(mergeCognitionOverviewForecast(undefined, node({ status: 'weak', retrievability: null }), true))
    .toMatchObject({
    retrievability: null, stabilityDays: null, fallbackStatus: 'fragile',
  });
});

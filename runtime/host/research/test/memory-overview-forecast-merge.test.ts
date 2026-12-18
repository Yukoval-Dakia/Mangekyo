import { expect, it } from 'vitest';
import { mergeCognitionOverviewForecast } from '../memory-overview.ts';

it('memory overview keeps verified persisted forecast metrics during cognition degradation', () => {
  const existing = {
    beliefState: 'observed' as const, priorBelief: null, retrievability: 0.82, stabilityDays: 12.5,
    crossingAt: '2026-12-10T00:00:00.000Z', masteryInterval: [0.7, 0.9] as const, fitStatus: 'prior_locked' as const,
  };
  const node = {
    conceptId: 'c1', status: 'weak' as const, retrievability: null, independentAttempts: 2,
    lastEvidenceAt: null, recentEvidenceRefs: [], crammingRisk: true,
  };
  expect(mergeCognitionOverviewForecast(existing, node, true)).toEqual({
    ...existing, fallbackStatus: 'fragile', crammingRisk: true,
  });
  expect(mergeCognitionOverviewForecast(undefined, node, true)).toMatchObject({
    retrievability: null, stabilityDays: null, fallbackStatus: 'fragile',
  });
});

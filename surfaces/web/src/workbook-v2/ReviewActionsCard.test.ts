import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ReviewActionsCard } from './ReviewActionsCard.tsx';
import type { AppealView } from './types.ts';

it('shows the earlier ruling while the same submission is reviewed again and after a new ruling', () => {
  const submission = {
    reason: '请核对步骤', submittedAt: '2026-11-30T01:00:00.000Z',
    priorAssessmentSnapshot: { verdict: 'incorrect', feedback: '原判零分', attemptRef: { id: 'attempt', rev: 2 } },
  };
  const first = {
    ...submission, status: 'resolved',
    resolution: { outcome: 'upheld', verdict: 'incorrect', rationale: '第一轮结论', resolvedAt: '2026-11-30T01:00:01.000Z', model: 'test' },
  } as const satisfies AppealView['history'][number];
  const pending = { ...submission, status: 'pending', stale: false, history: [first] } as const;
  const second = { ...first, resolution: { ...first.resolution, rationale: '第二轮结论', resolvedAt: '2026-11-30T01:00:02.000Z' } };
  const render = (appeal: AppealView) => renderToStaticMarkup(createElement(ReviewActionsCard, {
    paperId: 'paper', attemptId: 'attempt', itemId: 'item', suggestPartial: false, appeal, onSelf() {}, onAppeal() {},
  }));

  const whilePending = render(pending);
  expect(whilePending).toContain('待复核');
  expect(whilePending).toContain('维持原判 · 第一轮结论');

  const afterRuling = render({ ...second, stale: false, history: [first, second] });
  expect(afterRuling).toContain('维持原判 · 第一轮结论');
  expect(afterRuling.match(/第二轮结论/g)).toHaveLength(1);
});

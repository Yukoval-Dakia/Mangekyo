import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import { assessmentConsentFor, readDraft } from './sitting-draft.ts';

const bank = { id: 'q1', kind: 'bank' as const, prompt: '(1) 简析', responseSchema: [], requiresAssessmentConsent: true as const };

it('sends only the explicitly consented bank item ids', () => {
  expect(assessmentConsentFor([], new Set())).toBeUndefined();
  expect(assessmentConsentFor(['q1'], new Set())).toBeUndefined();
  expect(assessmentConsentFor(['q1'], new Set(['q1']))).toEqual(['q1']);
  expect(assessmentConsentFor(['q1', 'q2'], new Set(['q1', 'other']))).toEqual(['q1']);
  expect(assessmentConsentFor(['q1', 'q2'], new Set(['q1', 'q2']))).toEqual(['q1','q2']);
});

it('renders an explicit opt-in checkbox naming everything that leaves the device, and locks it once frozen', () => {
  const render = (props: Partial<Parameters<typeof FocusedQuestionCard>[0]>) => renderToStaticMarkup(createElement(FocusedQuestionCard, {
    paperId: 'p', index: 0, total: 1, question: bank, answer: '', onAnswer: () => {}, submitted: false, ...props,
  }));
  const unchecked = render({ assessmentConsent: false, onAssessmentConsent: () => {} });
  expect(unchecked).toContain('type="checkbox"');
  expect(unchecked).not.toMatch(/type="checkbox"[^>]*checked/);
  for (const word of ['题面与公共阅读材料', '评分标准', '我的作答', '手写附件']) expect(unchecked).toContain(word);
  const checked = render({ assessmentConsent: true, onAssessmentConsent: () => {} });
  expect(checked).toMatch(/type="checkbox"[^>]*checked/);
  const frozen = render({ assessmentConsent: true, onAssessmentConsent: () => {}, disabled: true });
  expect(frozen).toMatch(/type="checkbox"[^>]*disabled/);
  expect(frozen).toContain('本次作答已冻结');
  const unhandled = render({});
  expect(unhandled).toMatch(/type="checkbox"[^>]*disabled/);
  const noConsentFlag = renderToStaticMarkup(createElement(FocusedQuestionCard, {
    paperId: 'p', index: 0, total: 1, question: { id: 'q2', kind: 'bank', prompt: 'x', responseSchema: [] }, answer: '', onAnswer: () => {}, submitted: false,
  }));
  expect(noConsentFlag).not.toContain('wbv2-consent');
});

it('restores the same consented answer before and after freezing a submission', () => {
  vi.stubGlobal('localStorage', { getItem: () => null });
  try {
    const paper = { id: 'paper', title: '', questions: [bank] };
    for (const frozen of [false, true]) {
      const draft = { requestId: 'restore-q1', revision: null, frozen, currentId: 'q1', flaggedIds: [], focusIds: [],
        items: { q1: { answer: '42', confidence: null } }, consentedIds: ['q1'] };
      expect(readDraft(JSON.stringify(draft), paper)).toEqual(draft);
      expect(readDraft(JSON.stringify({ ...draft, consentedIds: ['other'] }), paper)).toBeNull();
    }
  } finally { vi.unstubAllGlobals(); }
});

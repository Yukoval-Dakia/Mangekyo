import { expect, it } from 'vitest';
import { renderStudyFolio } from '../../research/study-folio.ts';
import { conversationTitleSkill, fallbackConversationTitle } from '../sessions.ts';

it('projects human text before session title and folio truncation, leaving the original record intact', () => {
  const fallback = '速度差越大，电动势越大';
  const text = ['```mkx fallback="' + fallback + '"', '<Stage>' + 'secret'.repeat(100) + '</Stage>', '```'].join('\n');
  expect(fallbackConversationTitle(text)).toBe(fallback);
  const title = JSON.stringify(conversationTitleSkill.buildPrompt({ question: '磁通量', reply: text }));
  const note = { author: 'learner', purpose: ['teaching'], value: {}, text };
  const folio = renderStudyFolio({
    notes: [note], methods: [], directives: [], anthology: { asOf: '2026-12-13', quarters: [], totalEntries: 0 },
  });
  for (const value of [title, folio.markdown]) {
    expect(value).toContain(fallback);
    expect(value).not.toMatch(/mkx|Stage|secret/);
  }
  expect(note.text).toBe(text);
});

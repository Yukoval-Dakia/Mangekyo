import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import type { TopologyInput } from './types.ts';

it.each(['diagram', 'circuit'] as const)('restores a %s draft into the native workbook controls', kind => {
  const input: TopologyInput = { slotId: 'work', path: '', kind };
  const value = kind === 'diagram'
    ? { kind, segments: [{ from: [0.2, 0.4], to: [0.8, 0.4], style: 'dashed' }] }
    : { kind, components: [{ id: 'R1', type: '电阻', pins: ['a', 'b'] }], wires: [] };
  const html = renderToStaticMarkup(createElement(FocusedQuestionCard, {
    paperId: 'p', index: 0, total: 1, answer: JSON.stringify([{ slotId: 'work', path: '', value: { kind: 'structured', value } }]),
    onAnswer: () => {}, submitted: false,
    question: { id: 'q1', kind: 'bank', prompt: '补全拓扑。', topologyInputs: [input],
      responseSchema: [{ slotId: 'work', fields: [{ path: '', kind: 'structured' }] }] },
  }));
  if (kind === 'diagram') {
    expect(html).toMatch(/<line[^>]*data-dashed="true"[^>]*x1="20"[^>]*y1="40"[^>]*x2="80"[^>]*y2="40"/);
    expect(html).toContain('aria-label="编辑线段 1"');
  } else {
    expect(html).toMatch(/<textarea[^>]*>R1 电阻 a b<\/textarea>/);
    expect(html).toMatch(/<textarea[^>]*placeholder="R1 a R2 b"/);
  }
});

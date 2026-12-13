import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { normalizeMathDelimiters } from '../math-blocks.ts';
import { BodyView } from './blocks.tsx';

const normalize = (text: string) => normalizeMathDelimiters(text, true);
const render = (text: string) => renderToStaticMarkup(createElement(BodyView, { body: { kind: 'text', text } }));

it('整段裸公式只进入一次 KaTeX，也能修复单独解释的下标变量', () => {
  const expression = String.raw`Y_i = \tau_i + C + \varepsilon_i`;
  expect(normalize(expression)).toBe('$' + expression + '$');
  expect(render(expression)).toBe(render('$' + expression + '$'));
  expect(render(expression)).toContain('class="katex"');
  expect(normalize('其中 Y_i 是读数，\\tau_i 是偏差。')).toBe('其中 $Y_i$ 是读数，$\\tau_i$ 是偏差。');
});

it.each([
  'tau', 'tau_i', 'varepsilon', 'varepsilon_i', 'alpha', 'beta', 'gamma', 'Delta', 'sigma',
  'mu', 'lambda', 'theta', 'frac{a}{b}', 'sqrt{x_i}', 'frac{1}{\\sqrt{x}}',
])('识别完整命令 %s', command => {
  const raw = '\\' + command;
  expect(normalize(raw)).toBe('$' + raw + '$');
  expect(render(raw)).toContain('class="katex"');
});

it('保留代码、链接、反斜杠转义和已有定界符', () => {
  const lines = [
    '`\\tau_i` 和 ``\\alpha``', '```tex', '\\tau_i', '```', '~~~', '\\sqrt{x}', '~~~', '    \\alpha',
    String.raw`https://example.org/\tau_i [链接](./\beta) C:\tau\alpha \\tau_i \alphabet`,
    String.raw`$\tau_i$ 和 $$\varepsilon_i$$`,
  ].join('\n');
  expect(normalize(lines)).toBe(lines);
  expect(normalize(String.raw`\(\tau_i\)`)).toBe(String.raw`$\tau_i$`);
  expect(normalize(String.raw`\[\beta\]`).trim()).toBe('$$\n\\beta\n$$');
  expect(render('```tex\n\\tau_i\n```')).not.toContain('katex');
});

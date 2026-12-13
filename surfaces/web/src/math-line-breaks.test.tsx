import katex from 'katex';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { foldTexEscapes, normalizeMathDelimiters, normalizeMathLineBreaks } from './math-blocks.ts';
import MathText, { MathLabel } from './math-text.tsx';
import { mathOptions } from './presentation/math-options.ts';
import { hydrateCanvasMarkupMath } from './presentation/MicroCanvasFrame.tsx';
import { MkxBlock } from './presentation/mkx/MkxBlock.tsx';
import { BodyView } from './textbook/blocks.tsx';

const charge = '[Na^+]+[H^+]=[HCO_3^-]+2[CO_3^{2-}]+[OH^-]';
const mass = '[Na^+]=[H_2CO_3]+[HCO_3^-]+[CO_3^{2-}]';
const proton = '[H^+]+[H_2CO_3]=[CO_3^{2-}]+[OH^-]';
const hydroxide = '[OH^-]=[H^+]+[H_2CO_3]-[CO_3^{2-}]';
const rows = [charge, mass, proton];
const original = rows.join('\\\\');

function expectChemistry(html: string) {
  expect(html).not.toContain('katex-error');
  expect(html).toContain('<math');
  for (const ion of ['Na', 'HCO', 'OH']) expect(html).toContain(ion);
}

describe('MAN-291 浙江化学三大守恒式', () => {
  it('保留顶层 display 公式的三行及离子浓度', () => {
    const tex = normalizeMathLineBreaks(original);
    expect(tex).toBe(rows.join('\\\\{}'));
    expect(normalizeMathLineBreaks(tex)).toBe(tex);
    const html = katex.renderToString(tex, { ...mathOptions, displayMode: true });
    expectChemistry(html);
    expect(html.match(/class="mspace newline"/g)).toHaveLength(2);
  });

  it.each([original, [charge, mass, hydroxide].join('\\\\')])('活教材、mkx 和微画布渲染 %s', latex => {
    expectChemistry(renderToStaticMarkup(<BodyView body={{ kind: 'formula', latex }} />));
    expectChemistry(renderToStaticMarkup(<MkxBlock source={'<Formula expr="' + latex + '" />'} />));
    expectChemistry(hydrateCanvasMarkupMath('<div data-tex-block="' + latex + '"></div>'));
  });

  it.each([
    '$$\n%s\n$$', '$$%s$$', '$%s$', '\\[%s\\]', '$$\n\\begin{aligned}%s\\end{aligned}\n$$',
    '$$\n\\begin{cases}%s\\end{cases}\n$$', '~~~math\n%s\n~~~',
  ])('Markdown 公式 %s', wrapper => {
    const text = wrapper.replace('%s', [original, hydroxide].join('\\\\'));
    expectChemistry(renderToStaticMarkup(<MathText text={text} />));
  });

  it('处理星号及换行后的空白，保留行首换行与连续反斜杠', () => {
    expect(normalizeMathLineBreaks('a\\\\*  [H^+]\\\\\n [OH^-]')).toBe('a\\\\*{}[H^+]\\\\{}[OH^-]');
    for (const tex of ['\\\\ x', '\\\\', 'x\n\\\\ y', '\\\\\\\\[Na^+]', 'x\\\\\\\\[H^+]', '\\[x+1\\]']) {
      expect(normalizeMathLineBreaks(tex)).toBe(tex);
    }
  });

  it('合法行距原样保留', () => {
    for (const size of ['4pt', '+2pt', '+ 2pt', '0.5em', '-2pt', '- 0.5em', ' 1.5ex ', '.5em', '2. cm', '1MU']) {
      const tex = 'a\\\\[' + size + ']b\\\\* [' + size + ']c';
      expect(normalizeMathLineBreaks(tex)).toBe(tex);
    }
    const tex = 'a\\\\[4pt]b\\\\[+2pt]c\\\\[+ 2pt]d\\\\[- 0.5em]e';
    const html = renderToStaticMarkup(<MathText text={'$$\n' + tex + '\n$$'} />);
    expect(html).toContain(tex);
    expect(html).not.toContain('katex-error');
    expect(html.match(/class="mspace newline"/g)).toHaveLength(4);
  });

  it('定界符照常转换，普通代码中的 TeX 保持原样', () => {
    expect(normalizeMathDelimiters('\\[x+1\\]')).toBe('\n\n$$\nx+1\n$$\n\n');
    const code = '~~~tex\n' + original + '\n~~~';
    expect(renderToStaticMarkup(<MathText text={code} />)).toContain(original);
  });

  it('MathLabel 与 foldTexEscapes 保留多行 TeX 换行符并仅折叠传输重复转义', () => {
    const aligned = '$$\\begin{aligned}a&=b\\\\c&=d\\end{aligned}$$';
    const doubledAligned = '$$\\\\begin{aligned}a&=b\\\\\\\\c&=d\\\\end{aligned}$$';
    expect(foldTexEscapes(aligned)).toBe(aligned);
    expect(foldTexEscapes(doubledAligned)).toBe(aligned);
    expect(foldTexEscapes('$$a=b\\\\c=d$$')).toBe('$$a=b\\\\c=d$$');
    expect(foldTexEscapes(`$$${original}$$`)).toBe(`$$${original}$$`);
    expect(foldTexEscapes('$\\\\text{Na}_2\\\\text{CO}_3$')).toBe('$\\text{Na}_2\\text{CO}_3$');
    expect(foldTexEscapes('\\\\frac{a}{b} + \\\\(\\\\text{x}\\\\)')).toBe('\\frac{a}{b} + \\(\\text{x}\\)');
    for (const text of [aligned, doubledAligned, `$$${original}$$`]) {
      const html = renderToStaticMarkup(<MathLabel text={text} />);
      expect(html).toContain('katex');
      expect(html).not.toContain('katex-error');
    }
  });
});

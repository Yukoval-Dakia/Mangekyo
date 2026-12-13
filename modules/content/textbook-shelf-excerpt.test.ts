import { describe, expect, it } from 'vitest';
import { textbookShelfPage } from './views/textbook-view.ts';

describe('MAN-154 textbookShelfPage shelfExcerpt sanitization', () => {
  it('strips <span data-sym> and unwraps \\htmlData{...}{content} before truncating', () => {
    const summary = textbookShelfPage({
      title: '物理 · 斜面静摩擦力',
      tags: ['live-textbook', '物理'],
      blocks: [
        {
          id: 'b1',
          parentId: null,
          body: {
            kind: 'text',
            text: '当 <span data-sym="theta">斜面倾角 θ</span> 增大时，公式 $f_s = \\mu \\htmlData{sym=theta}{\\cos\\theta} mg$ 中的法向力减小，最终导致物体滑动。',
          },
        },
      ],
    });
    expect(summary.excerpt).toBeTruthy();
    expect(summary.excerpt).not.toContain('<span');
    expect(summary.excerpt).not.toContain('</spa');
    expect(summary.excerpt).not.toContain('data-sym');
    expect(summary.excerpt).not.toContain('\\htmlData');
    expect(summary.excerpt).toContain('斜面倾角 θ');
    expect(summary.excerpt).toContain('\\cos\\theta');
  });

  it('strips nested spans and nested TeX groups before applying the shelf character limit', () => {
    const prefix = '文'.repeat(70);
    const label = '<SPAN title="a > b" DATA-SYM = "x">角<span data-sym-value=theta>θ</span></SPAN>';
    const latex = '\\htmlData{sym=x}{\\cos{\\htmlData{sym=theta}{\\theta}}}';
    const text = prefix + label + latex + '的变化规律';
    const summary = textbookShelfPage({
      title: '斜面',
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text } }],
    });
    expect(summary.excerpt).toBe(prefix + '角θ\\cos{\\theta}的变化…');
  });

  it('unwraps nested braces inside \\htmlData in formula blocks', () => {
    const summary = textbookShelfPage({
      title: '数学 · 导数定义',
      tags: ['live-textbook'],
      blocks: [
        {
          id: 'b1',
          parentId: null,
          body: {
            kind: 'formula',
            latex: 'f\'(x) = \\lim_{h\\to 0} \\htmlData{sym=slope}{\\frac{f(x+h)-f(x)}{h}}',
          },
        },
      ],
    });
    expect(summary.excerpt).toBe("f'(x) = \\lim_{h\\to 0} \\frac{f(x+h)-f(x)}{h}");
    expect(summary.excerpt).not.toContain('\\htmlData');
  });
});

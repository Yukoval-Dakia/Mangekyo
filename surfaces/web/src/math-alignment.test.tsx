// @vitest-environment happy-dom
/// <reference types="node" />
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { mountComponent, type MountedHarness } from './__tests__/dom-harness.ts';
import MathText from './math-text.tsx';
import { BodyView } from './textbook/blocks.tsx';

const cssSource = (file: string) => readFileSync(join(import.meta.dirname, file), 'utf8');
let mounted: MountedHarness;

beforeAll(() => {
  // happy-dom skips @layer blocks. Apply the real rules in cascade order.
  const sheet = document.createElement('style');
  const layer = (file: string, name: string) => {
    const css = cssSource(file);
    const header = `@layer ${name} {`;
    return css.slice(css.indexOf(header) + header.length, css.lastIndexOf('}'));
  };
  sheet.textContent = layer('./textbook/textbook.css', 'surfaces') + layer('./styles/index.css', 'overrides');
  document.head.append(sheet);
  return () => sheet.remove();
});

afterEach(async () => { await mounted?.unmount(); });

it('全站样式不再用元素独子选择器推断独行公式', () => {
  expect(cssSource('styles/index.css')).toContain('p[data-standalone-math="true"]');
  for (const file of globSync('**/*.css', { cwd: import.meta.dirname })) {
    expect(cssSource(file), file).not.toMatch(/\.katex:only-child/);
  }
});

it.each(['formatted-reply', 'turn-message', 'tb-blocks'])('%s 中仅独行公式居中放大', async className => {
  const prose = [
    '安培力冲量 $-BLq$ 配合动量定理', '把 $L_1v_1=L_2v_2$ 与广义守恒联立', '$E = BLv$。', '已知 $E$',
    '$E$ **注**', '$$E$$ 和 $$v$$', '$E$ 和 $v$',
  ];
  const text = [...prose, '  $E = BLv$  '].join('\n\n');
  mounted = await mountComponent(<div className={className} style={{ textAlign: 'left' }}><MathText text={text} /></div>);
  const paragraphs = [...mounted.container.querySelectorAll('p')];
  expect(paragraphs).toHaveLength(prose.length + 1);
  const control = paragraphs.at(-2)!;
  expect(control.querySelectorAll('.katex')).toHaveLength(2);
  const inlineSize = getComputedStyle(control.querySelector('.katex')!).fontSize;
  for (const p of paragraphs.slice(0, -1)) {
    expect(p.hasAttribute('data-standalone-math')).toBe(false);
    expect(getComputedStyle(p).textAlign).toBe('left');
    expect(getComputedStyle(p.querySelector('.katex')!).fontSize).toBe(inlineSize);
  }
  const standalone = paragraphs.at(-1)!;
  expect(standalone.dataset.standaloneMath).toBe('true');
  expect(getComputedStyle(standalone).textAlign).toBe('center');
  const size = getComputedStyle(standalone.querySelector('.katex')!).fontSize;
  expect(parseFloat(size)).toBeGreaterThan(parseFloat(inlineSize));
});

it.each(['$$E = BLv$$', '$$\nE = BLv\n$$', '\\[E = BLv\\]'])('块级公式 %s 由 KaTeX 居中', async text => {
  mounted = await mountComponent(<MathText text={text} />);
  expect(mounted.container.querySelector('[data-standalone-math]')).toBeNull();
  const display = mounted.container.querySelector('.katex-display')!;
  expect(display.querySelector(':scope > .katex')).toBeTruthy();
  expect(getComputedStyle(display).textAlign).toBe('center');
});

it('随读微检验的行内与块级分式均铺满选项余宽并左对齐', async () => {
  const text = '> [!check] 选择分式\n> - [x] $\\frac{1}{2}$\n> - [ ] $$\\frac{2}{3}$$';
  mounted = await mountComponent(<div className="tb-blocks"><BodyView body={{ kind: 'text', text }} /></div>);
  const choices = mounted.container.querySelectorAll('.tb-choice-text');
  expect(choices).toHaveLength(2);
  expect(choices[0]!.querySelector('p[data-standalone-math="true"] .mfrac')).toBeTruthy();
  expect(choices[1]!.querySelector('.katex-display .mfrac')).toBeTruthy();
  for (const choice of choices) {
    expect(getComputedStyle(choice).flexGrow).toBe('1');
    const formula = choice.querySelector('.katex')!;
    expect(getComputedStyle(formula.parentElement!).textAlign).toBe('left');
    expect(getComputedStyle(formula).textAlign).toBe('left');
  }
});

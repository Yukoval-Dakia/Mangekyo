// @vitest-environment happy-dom
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { mountComponent, setInputValue } from '../../surfaces/web/src/__tests__/dom-harness.ts';
import { MkxBlock } from '../../surfaces/web/src/presentation/mkx/MkxBlock.tsx';
import { TurnArtifacts } from '../../surfaces/web/src/presentation/TurnArtifact.tsx';
import MathText from '../../surfaces/web/src/math-text.tsx';
import { mkxSummary } from '../../packages/presentation-runtime/mkx/index.ts';

const { createElement } = createRequire(resolve('surfaces/web/package.json'))('react');
const sample = process.env.MANGEKYO_EVAL_DISPLAY ? JSON.parse(process.env.MANGEKYO_EVAL_DISPLAY) : {
  blocks: [{ kind: 'explanation', markdown: '3 × 4' }, { kind: 'mkx', fallback: '3 × 4',
    source: '<State name="x" initial={3}/><Stack><Slider bind="x" min={1} max={5}/><Metric value={4*x}/></Stack>' }],
  slider: true,
};

function figure(article) {
  const copy = article.cloneNode(true);
  for (const control of copy.querySelectorAll('label, input, button, h3, [hidden], .visually-hidden')) control.remove();
  return [copy.textContent.trim(), ...Array.from(copy.querySelectorAll('svg'), el => el.outerHTML)].join('');
}

it('MAN-569 展示块可读，图解能精简回退，拖动后图或读数真正改变', async () => {
  let changed = false;
  expect(sample.blocks.length).toBeGreaterThan(0);
  for (const b of sample.blocks) {
    const element = b.kind === 'drawing' ? createElement(TurnArtifacts, { mounts: b.mounts })
      : b.kind === 'mkx' ? createElement(MkxBlock, b) : createElement(MathText, { text: b.markdown });
    const view = await mountComponent(element);
    try {
      if (b.kind === 'drawing') {
        const lines = Array.from(view.container.querySelectorAll('svg polyline'));
        expect(view.container.querySelectorAll('figure')).toHaveLength(1);
        expect(lines.map(line => line.dataset.stroke)).toEqual(b.mounts.map(m => m.mountId));
        const points = b.points.map(ps => ps.map(p => p.x + ',' + p.y).join(' '));
        expect(lines.map(line => line.getAttribute('points'))).toEqual(points);
        continue;
      }
      if (b.kind !== 'mkx') {
        expect(view.container.textContent.trim()).toBeTruthy();
        continue;
      }
      const article = view.container.querySelector('article.mkx');
      expect(figure(article)).toBeTruthy();
      if (sample.slider) for (const input of article.querySelectorAll('label input[type=range]:not(:disabled)')) {
        const before = figure(article);
        await setInputValue(input, input.value === input.max ? input.min : input.max);
        changed ||= figure(article) !== before;
      }
      if (b.fallback) {
        await view.rerender(createElement(MkxBlock, { ...b, visualMode: 'simple' }));
        expect(view.container.querySelector('.mkx-fallback')?.textContent).toBe(mkxSummary(b.fallback));
      }
    } finally { await view.unmount(); }
  }
  if (sample.slider) expect(changed).toBe(true);
});

// @vitest-environment happy-dom
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { mountComponent, setInputValue } from '../../surfaces/web/src/__tests__/dom-harness.ts';
import { MkxBlock } from '../../surfaces/web/src/presentation/mkx/MkxBlock.tsx';
import { TurnArtifacts } from '../../surfaces/web/src/presentation/TurnArtifact.tsx';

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

it('MAN-569 笔迹按挂载标识还原，拖动后图或读数真正改变', async () => {
  let changed = false;
  for (const b of sample.blocks) {
    if (b.kind === 'drawing') {
      const view = await mountComponent(createElement(TurnArtifacts, { mounts: b.mounts }));
      try {
        const lines = Array.from(view.container.querySelectorAll('svg polyline'));
        expect(lines.map(line => line.dataset.stroke)).toEqual(b.mounts.map(m => m.mountId));
        expect(lines.map(line => line.getAttribute('points'))).toEqual(b.points.map(ps => ps.map(p => p.x + ',' + p.y).join(' ')));
      } finally { await view.unmount(); }
      continue;
    }
    if (b.kind !== 'mkx') continue;
    const view = await mountComponent(createElement(MkxBlock, b));
    try {
      const article = view.container.querySelector('article.mkx');
      expect(figure(article)).toBeTruthy();
      if (sample.slider) for (const input of article.querySelectorAll('label input[type=range]:not(:disabled)')) {
        const before = figure(article);
        await setInputValue(input, input.value === input.max ? input.min : input.max);
        changed ||= figure(article) !== before;
      }
    } finally { await view.unmount(); }
  }
  if (sample.slider) expect(changed).toBe(true);
});

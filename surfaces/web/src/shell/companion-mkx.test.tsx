// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { companionMarkdown, splitCompanionTurn } from '@mangekyo/presentation-runtime';
import { clickElement, mountComponent, setInputValue, type MountedHarness } from '../__tests__/dom-harness';
import { ReadReply } from '../message';
import { syncVisualModeFromServer } from '../presentation/visual-mode';
import { InterleavedTurnBody } from './CompanionThreadParts';

vi.mock('../shared/SpeechControls', async importOriginal => ({
  ...await importOriginal<typeof import('../shared/SpeechControls')>(),
  SpeechReadAloudButton: ({ text }: { text: string }) => <button data-tts={text} />,
}));

const head = '```mkx id="rod" title="双杆" fallback="相对速度决定电动势"';
const source = [
  '<State name="v" initial={2}/><Derive name="emf" expr={3*v}/>',
  '<Stage viewBox="0 0 100 80"><Line sym="emf" x1={0} y1={0} x2={emf} y2={50}/></Stage>',
  '<Slider bind="v" min={0} max={10}/><Formula expr="E=3v" syms={{emf:"E"}}/>',
].join('\n');
const block = [head, source, '```'].join('\n');
const reply = ['<Sym id="emf">电动势</Sym>', block, '当前 <SymVal id="emf" fallback="6" /> V'].join('\n');
const plain = '电动势\n相对速度决定电动势\n当前 6 V';
let mounted: MountedHarness;
const turn = (message: string, streaming = false) => (
  <ReadReply.Provider value>
    <InterleavedTurnBody message={message} streaming={streaming} live={streaming} sessionId="s" mounts={[]} />
  </ReadReply.Provider>
);

afterEach(async () => {
  await mounted?.unmount();
  localStorage.clear();
});

it('shares prose, formula and SVG state and downgrades the whole reply for speech, copy and simple mode', async () => {
  mounted = await mountComponent(turn(reply));
  const root = mounted.container;
  expect(root.querySelector('.mkx')?.getAttribute('data-sym-scope')).toBe('turn:s');
  await clickElement(root.querySelector('.katex [data-sym]')!);
  for (const selector of ['.turn-message [data-sym]', 'line', '.katex [data-sym]', '[data-sym-value]']) {
    expect(root.querySelector(selector)?.getAttribute('data-sym-active')).toBe('true');
  }
  await setInputValue(root.querySelector('input')!, '4');
  expect(root.querySelector('line')?.getAttribute('x2')).toBe('12');
  expect(root.querySelector('[data-sym-value]')?.textContent).toBe('12');
  expect(root.querySelector('[data-tts]')?.getAttribute('data-tts')).toBe(plain);
  expect(companionMarkdown(reply + '\n[[artifact:v2]]')).toBe(plain);
  await act(async () => { syncVisualModeFromServer('simple'); });
  expect(root.querySelector('.mkx, svg, input')).toBeNull();
  expect(root.textContent).toContain('相对速度决定电动势');
  expect(root.textContent).not.toMatch(/mkx|Stage|Sym|Slider|initial/);
  await mounted.rerender(turn(head + '\n<Stage origin={[40,', true));
  expect(root.textContent).toBe('相对速度决定电动势');
  expect(root.querySelector('[data-tts]')).toBeNull();
  for (let i = 1; i <= reply.length; i++) {
    await mounted.rerender(turn(reply.slice(0, i), true));
    expect(root.textContent).not.toMatch(/[`<>]|mkx|State|Stage|Slider|Formula|initial=|bind=/);
  }
});

it('keeps fenced anchors opaque, strips retired anchors and falls back after two diagrams per turn', async () => {
  const first = [head, '<Card>[[artifact:v2]]</Card>', '```'].join('\n');
  const message = [first, '正文', '[[artifact:v2]]', block, block, '收尾'].join('\n');
  const parts = splitCompanionTurn(message).filter(p => p.kind !== 'text' || p.text.trim());
  expect(parts[1]).toMatchObject({ text: expect.stringMatching(/^\s*正文\s*$/) });
  expect(parts.map(p => p.kind)).toEqual(['mkx', 'text', 'mkx', 'text', 'text']);
  expect(parts[0]).toMatchObject({ source: '<Card>[[artifact:v2]]</Card>\n' });
  expect(parts[3]).toMatchObject({ text: '相对速度决定电动势' });
  mounted = await mountComponent(turn([block, block, block].join('\n')));
  expect(mounted.container.querySelectorAll('.mkx')).toHaveLength(2);
  expect(mounted.container.textContent).toContain('相对速度决定电动势');
});

it('renders an unfinished stage before closure without ever showing fence or JSX fragments', async () => {
  mounted = await mountComponent(turn('', true));
  const root = mounted.container;
  for (let i = 1; i <= reply.length; i++) {
    await mounted.rerender(turn(reply.slice(0, i), true));
    expect(root.textContent).not.toMatch(/[`<>]|mkx|State|Stage|origin|Slider|Formula|initial=|bind=/);
    if (i === reply.indexOf('</Stage>')) expect(root.querySelector('line')).toBeTruthy();
  }
});

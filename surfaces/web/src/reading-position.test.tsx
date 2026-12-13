// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from './__tests__/dom-harness';
import type { IntakeMetadata } from './intake';
import { numberParagraphs } from './workbook-v2/reading-passage';
import { ReadingText } from './reading-position';
import { SavedMaterial } from './workspace';

const id = '01KF0000000000000000000169';
const fullText = `动量是矢量。\n\n${'第二段讨论系统。'.repeat(540)}\n\n第三段讨论守恒条件。`;
const preview = fullText.slice(0, 4000);
const expectedAnchor = numberParagraphs(fullText, { scope: `${id}-` })[1]!.anchor;
const path = `/api/materials/${id}/reading-position`;

const metadata: IntakeMetadata = {
  id, title: '动量讲义', text: preview, fullText, revision: 1, purposePreset: 'save_only',
  characterCount: fullText.length, truncated: true,
  extraction: { method: 'utf8', error: null, warnings: [], status: 'ok', pages: null, truncated: true, characterCount: fullText.length },
  original: { name: '讲义.txt', mediaType: 'text/plain', size: fullText.length, sha256: 'a'.repeat(64) },
  corrected: false, intakeStatus: 'ready', canRetryVision: false,
};

function setup({ temporary = false, paused = false, long = false } = {}) {
  const posts: { paragraphAnchor: string }[] = [];
  let position: { paragraphAnchor: string } | null = null;
  let originalReady: Promise<void> | undefined;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === path && init?.method === 'POST') {
      position = JSON.parse(String(init.body));
      posts.push(position!);
      return Response.json({ saved: true });
    }
    if (url === path) return Response.json({ position, canSave: !temporary && !paused });
    if (url === `/api/materials/${id}`) {
      await originalReady;
      return Response.json({ ...metadata, characterCount: long ? fullText.length : 100 });
    }
    return Response.json({}, { status: 404 });
  });
  const render = () => mountComponent(<SavedMaterial id={id} library={{
    data: { materials: [{ id, title: metadata.title, text: preview }], goal: null }, error: false, reload: () => {},
  }} />);
  function delayOriginal() {
    let release!: () => void;
    originalReady = new Promise(resolve => { release = resolve; });
    return release;
  }
  return { fetch, posts, render, delayOriginal };
}

async function select(paragraph: HTMLElement) {
  const child = paragraph.querySelector('p')!.firstChild!;
  const range = document.createRange();
  range.setStart(child, 0);
  range.setEnd(child, 3);
  const selection = document.getSelection()!;
  await act(async () => {
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
}

const paragraphIn = (node: HTMLElement) => node.querySelector<HTMLElement>(`[id="${expectedAnchor}"]`);
const resumeIn = (node: HTMLElement) => node.querySelector<HTMLButtonElement>('.reading-resume');
const openTextIn = (node: HTMLElement) =>
  [...node.querySelectorAll('button')].find(button => button.textContent?.startsWith('完整文字'));

beforeAll(async () => { await import('./intake'); });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.getSelection()?.removeAllRanges();
});

it('reopens the long original at the numbered paragraph after one selection save', async () => {
  const { posts, render, fetch, delayOriginal } = setup({ long: true });
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
  const first = await render();
  await vi.waitFor(() => expect(openTextIn(first.container)).toBeDefined());
  expect(resumeIn(first.container)).toBeNull();
  await clickElement(openTextIn(first.container)!);
  const paragraph = paragraphIn(first.container)!;
  await select(paragraph);
  expect(posts).toHaveLength(0);
  const callsBeforeHide = fetch.mock.calls.length;
  await act(async () => { window.dispatchEvent(new Event('pagehide')); });
  expect(fetch.mock.calls[callsBeforeHide]?.[0]).toBe(path);
  expect(fetch.mock.calls[callsBeforeHide]?.[1]).toMatchObject({ method: 'POST', keepalive: true });
  expect(fetch.mock.calls.some(([url]) => url === '/api/care/support')).toBe(false);
  await first.unmount();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ paragraphAnchor: expectedAnchor });
  const releaseOriginal = delayOriginal();
  const second = await render();
  try {
    await vi.waitFor(() => expect(resumeIn(second.container)?.textContent).toBe('上次读到第 2 段 · 从那里继续'));
    expect(paragraphIn(second.container)).toBeNull();
    expect(second.container.textContent).not.toMatch(/已读|%|剩余/u);
    expect(second.container.querySelector('[role="progressbar"], progress')).toBeNull();
    await clickElement(resumeIn(second.container)!);
    await act(async () => { releaseOriginal(); });
    await vi.waitFor(() => expect(paragraphIn(second.container)).not.toBeNull());
    await vi.waitFor(() => expect(scroll.mock.instances).toContain(paragraphIn(second.container)));
    expect(openTextIn(second.container)?.getAttribute('aria-expanded')).toBe('true');
    expect(fetch.mock.calls.filter(([url, options]) => url === path && !options?.method)).toHaveLength(2);
  } finally {
    await second.unmount();
  }
});

it.each([{ elapsed: 7999, sent: 0 }, { elapsed: 8000, sent: 1 }])('uses an eight-second dwell threshold (%o)', async ({ elapsed, sent }) => {
  const observe = markVisibleForReading();
  const interval = vi.spyOn(globalThis, 'setInterval');
  const { fetch, posts, render } = setup();
  const view = await render();
  await vi.waitFor(() => expect(observe).toHaveBeenCalledWith(paragraphIn(view.container)));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await act(async () => {
    window.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(7999);
    window.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(elapsed);
  });
  expect(posts).toHaveLength(0);
  expect(fetch.mock.calls.filter(([url]) => url === path)).toHaveLength(1);
  await view.unmount();
  expect(posts).toHaveLength(sent);
  if (sent) expect(posts[0]).toMatchObject({ paragraphAnchor: expectedAnchor });
  expect(interval).not.toHaveBeenCalled();
});

function markVisibleForReading() {
  const observe = vi.fn();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Pick<IntersectionObserverEntry, 'target' | 'isIntersecting'>[]) => void) {}
    observe(target: HTMLElement) {
      observe(target);
      if (target.id === expectedAnchor) {
        this.callback([{ target, isIntersecting: true }]);
      }
    }
    unobserve() {}
    disconnect() {}
  });
  return observe;
}

it.each([{ temporary: true }, { paused: true }])('keeps selection local when writing is unavailable (%o)', async options => {
  const { fetch, posts, render } = setup(options);
  const view = await render();
  await vi.waitFor(() => expect(paragraphIn(view.container)).not.toBeNull());
  await select(paragraphIn(view.container)!);
  await view.unmount();
  expect(posts).toEqual([]);
  expect(fetch.mock.calls.filter(([url]) => url === path)).toHaveLength(1);
});

it('keeps multi-line TeX display math blocks intact across blank lines', async () => {
  const rendered: string[] = [];
  const tex = '引言\n\n\\[\nx^2\n\ny^2\n\\]\n\n结论';
  const view = await mountComponent(
    <ReadingText text={tex} scope={`${id}-`} render={block => { rendered.push(block); return <p>{block}</p>; }} />,
  );
  try {
    expect(rendered).toEqual(['引言', '\\[\nx^2\n\ny^2\n\\]', '结论']);
  } finally {
    await view.unmount();
  }
});

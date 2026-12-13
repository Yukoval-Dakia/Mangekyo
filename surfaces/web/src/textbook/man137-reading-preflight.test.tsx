// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { ClassroomHandoutPane } from '../ClassroomHandoutPane.tsx';
import type { Classroom } from '../classroom-contract.ts';
import { latestKey } from '../deletion-watermark.ts';
import { TextbookWorkspace } from './TextbookWorkspace.tsx';

const patch = {
  prereqId: 'velocity', blockId: 'first', label: '速度', definition: '速度是位移对时间的变化率。',
  boundary: '上次在规范表达与作答上失分，核对单位。', href: '/textbooks/page#textbook=old&rev=1&block=definition',
};
const paragraphs = [
  { id: 'intro', text: '观察运动。' }, { id: 'first', text: '用速度求位移。' }, { id: 'again', text: '速度方向不变。' },
];
const room: Classroom = {
  id: 'room', rev: 1, status: 'active', sessionId: 'session', steps: [], activeStepId: null, topic: '运动', minutes: 20,
  handout: {
    version: 2, rev: 1, blocks: paragraphs.map(({ id, text }) => ({
      id, title: '运动', kind: 'explanation', markdown: text, status: 'unpresented', conceptId: 'motion',
    })),
  },
};
const update = vi.fn();
const pane = (room: Classroom) => (
  <ClassroomHandoutPane room={room} focusedBlockId={null} onFocusBlock={update} onRoomUpdated={update}
    archiving={false} onArchive={async () => true} />
);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each(['book', 'room'])('MAN-137 %s expands in place with no test, navigation or mutation', async surface => {
  const request = vi.fn(async (url: string) => {
    if (url.includes('/bus/reading-aids')) return Response.json({
      comparison: null, prerequisites: [], hasPreReadingQuiz: false, neverWritesMastery: true, prereqMicroPatches: [patch],
    });
    if (url.endsWith('/proposals')) return Response.json({ proposals: [] });
    if (url.includes('/textbooks/book')) return Response.json({
      id: 'book', title: '运动', rev: 1, kind: 'textbook', purpose: ['storage', 'teaching'],
      blocks: paragraphs.map(({ id, text }) => ({ id, parentId: null, body: { kind: 'text', text } })),
    });
    return Response.json({ patterns: [] });
  });
  vi.stubGlobal('fetch', request);
  const book = surface === 'book';
  const view = await mountComponent(book ? <TextbookWorkspace pages={[{ id: 'book', title: '运动' }]} /> : pane(room));
  try {
    const note = view.container.querySelector(book ? '#tb-first .reading-patch' : '#handout-block-first .reading-patch');
    expect(view.container.querySelectorAll('.reading-patch')).toHaveLength(1);
    expect(note?.textContent).toBe('30 秒垫一下前置 · 《速度》');
    const toggle = note!.querySelector('button')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const locationBefore = location.href;
    const calls = request.mock.calls.length;
    await clickElement(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const body = note!.querySelector('.reading-patch-body')!;
    expect(body.textContent).toBe(patch.definition + patch.boundary + '完整看旧页');
    expect(body.querySelector('a')?.getAttribute('href')).toBe(patch.href);
    expect(body.querySelector('button,input,textarea,form,dialog,[role="radiogroup"]')).toBeNull();
    await clickElement(toggle);
    expect(note!.querySelector('.reading-patch-body')).toBeNull();
    expect(location.href).toBe(locationBefore);
    expect(request).toHaveBeenCalledTimes(calls);
    expect(update).not.toHaveBeenCalled();
    if (book) await act(async () => { window.dispatchEvent(new Event(latestKey)); });
    else await view.rerender(pane({ ...room, carePause: true }));
    expect(view.container.querySelector('.reading-patch')).toBeNull();
  } finally {
    await view.unmount();
  }
});

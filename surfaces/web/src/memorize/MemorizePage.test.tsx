// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness';
import { withClientLock } from '../offline/client-store';
import { memorizeSessionSnapshotKey } from './session-model';
import * as api from './api';
import { MemorizePage } from './MemorizePage';

vi.mock('../offline/offline-outbox', () => ({ synchronizeQueue: async () => ({ sent: 0 }) }));
it('MAN-420 订正只推进，回队不重复计分，下一张仍按首答判定', async ({ onTestFinished }) => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers().restoreAllMocks().unstubAllGlobals(); });
  const cards = ['alpha', 'beta'].map((head): api.SessionCard => ({
    head, key: head, gloss: head, example: `pick ${head}`, lang: 'en', origin: 'personal', mode: 'cloze',
  }));
  vi.spyOn(api, 'fetchMemorizeSession').mockResolvedValue({
    cards, day: '2026-01-01', source: { kind: 'today', label: 'test' },
  });
  const post = vi.spyOn(api, 'postVocabEncounter').mockResolvedValue({ key: '', level: 0, dueDay: '' });
  const view = await mountComponent(<MemorizePage search="" />);
  onTestFinished(() => view.unmount());
  const click = (selector: string) => clickElement(view.container.querySelector(selector)!);
  const pick = (word: string) => clickElement(Array.from(view.container.querySelectorAll('.recite-chunk'))
    .find(el => el.textContent === word)!);
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const ready = () => act(() => withClientLock(memorizeSessionSnapshotKey(), async () => {}));
  await ready();
  await tick(180);
  await pick('pick');
  await view.rerender(<MemorizePage key="resume" search="" />);
  await ready();
  await click('.recite-reveal .text-button');
  for (let i = 0; i < 2; i++) await click('.recite-main > .text-button');
  await pick('alpha');
  expect(post).not.toHaveBeenCalled();
  await tick(600);
  await click('.recite-hint');
  await pick('beta');
  await tick(600);
  await pick('alpha');
  await tick(600);
  expect(post.mock.calls.map(([p]) => p.signal)).toMatchObject([
    { outcome: 'incorrect', hintUsed: false, latencyMs: 180 },
    { outcome: 'correct', hintUsed: true, latencyMs: 0 },
  ]);
});

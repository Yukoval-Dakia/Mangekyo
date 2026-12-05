import { afterEach, expect, it, vi } from 'vitest';
import { startWorryDumpSession } from './exam-taper-worry-session';

class Page extends EventTarget { hidden = false; }
afterEach(() => vi.useRealTimers());

it.each(['expiry', 'hide', 'close'] as const)('erases the only input buffer on %s', reason => {
  vi.useFakeTimers();
  const page = new Page(), input = { value: '' }, onDiscard = vi.fn();
  const close = startWorryDumpSession(input, page, onDiscard);
  input.value = 'only-on-this-page';
  vi.advanceTimersByTime(179_999);
  expect(input.value).toBe('only-on-this-page');
  if (reason === 'expiry') vi.advanceTimersByTime(1);
  if (reason === 'hide') { page.hidden = true; page.dispatchEvent(new Event('visibilitychange')); }
  if (reason === 'close') close();
  expect(input.value).toBe('');
  expect(onDiscard.mock.calls).toEqual(reason === 'close' ? [] : [[]]);
});

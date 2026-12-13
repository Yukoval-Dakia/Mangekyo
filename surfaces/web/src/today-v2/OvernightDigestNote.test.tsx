// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { GreenLightInkBadge, OvernightDigestNote, type OvernightDigestItem } from './OvernightDigestNote.tsx';

const item = (id: string, title: string): OvernightDigestItem => ({
  id, title, did: '备好了一章活教材', basis: '依据你近期的学习记录与已授权资料整理',
  href: `/textbooks/page#textbook=${id}`, rev: 1, undoToken: `cmd-${id}`, changedAt: new Date().toISOString(),
});
const ITEMS = [item('01J00000000000000000000001', '极限讲义'), item('01J0000000000000000000000002', '导数速查')];

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

type Call = { readonly url: string; readonly method: string; readonly body: Record<string, unknown> };
type ApiOverrides = { readonly outcomes?: readonly OvernightDigestItem[]; readonly paused?: boolean; readonly spentUsd?: number };
function stubApi(overrides: ApiOverrides = {}) {
  const calls: Call[] = [];
  let settings = { revision: 3, enabled: !overrides.paused, pace: 'standard', retentionDays: 30, jitPrep: true };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ url, method, body });
    if (url.endsWith('/api/research/overnight-digest/undo')) return jsonResponse({ status: 'undone' });
    if (url.endsWith('/api/research/overnight-digest')) {
      return jsonResponse({
        asOf: new Date().toISOString(), outcomes: overrides.outcomes ?? ITEMS,
        spentUsd: overrides.spentUsd ?? 0.03, paused: !settings.enabled,
      });
    }
    if (url.endsWith('/api/research/settings')) {
      if (method === 'PUT') settings = { ...settings, enabled: Boolean(body.enabled), revision: settings.revision + 1 };
      return jsonResponse(settings);
    }
    return jsonResponse({});
  }));
  return calls;
}

const text = (view: { container: HTMLDivElement }) => view.container.textContent ?? '';
const button = (view: { container: HTMLDivElement }, label: string) =>
  [...view.container.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;

describe('MAN-112 OvernightDigestNote quiet note', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  afterEach(() => vi.useRealTimers());

  it.each([
    [new Date(2026, 11, 10, 23, 59), '昨晚'],
    [new Date(2026, 11, 11, 0, 3), '稍早'],
    [new Date(2026, 11, 11, 0, 9), '刚刚'],
  ] as const)('按最新一项的本地日期显示时间 %s', async (date, prefix) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 11, 0, 10));
    stubApi({ outcomes: [
      { ...ITEMS[0]!, changedAt: new Date(2026, 11, 10, 23, 0).toISOString() },
      { ...ITEMS[1]!, changedAt: date.toISOString() },
    ] });
    const view = await mountComponent(<OvernightDigestNote />);
    await flushMicrotasks(8);
    expect(text(view)).toContain(prefix + '教研团替你备好了');
    await view.unmount();
  });

  it('renders nothing when the off-screen period produced no substantive outcomes', async () => {
    stubApi({ outcomes: [] });
    const view = await mountComponent(<OvernightDigestNote />);
    await flushMicrotasks(8);
    expect(view.container.querySelector('.overnight-digest-note')).toBeNull();
    expect(text(view)).toBe('');
    await view.unmount();
  });

  it('renders nothing when a partial digest response omits outcomes', async () => {
    const fetchDigest = vi.fn(async () => jsonResponse({ spentUsd: 0.03 }));
    vi.stubGlobal('fetch', fetchDigest);
    const view = await mountComponent(<OvernightDigestNote />);
    await flushMicrotasks(8);
    expect(fetchDigest).toHaveBeenCalled();
    expect(view.container.childElementCount).toBe(0);
    await view.unmount();
  });

  it('ignores malformed items and keeps care pause independent of the research setting', async () => {
    const outcomes = [null, {}, { ...ITEMS[0], title: {} }, ITEMS[1]];
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ outcomes, carePaused: true, paused: true })));
    const view = await mountComponent(<OvernightDigestNote />);
    await flushMicrotasks(8);
    expect(text(view)).toContain('备好了 1 件事');
    expect(text(view)).toContain('安心暂停期间');
    expect(button(view, '已暂停，随时恢复')).toBeUndefined();
    await view.unmount();
  });

  it('collapses to a single quiet line with real spend, zero red dots, and expands to at most 2 items', async () => {
    stubApi({ outcomes: [...ITEMS, item('01J00000000000000000000003', '第三章')] });
    const view = await mountComponent(<OvernightDigestNote />);
    await flushMicrotasks(8);
    const note = view.container.querySelector('.overnight-digest-note')!;
    expect(note).not.toBeNull();
    expect(view.container.querySelectorAll('[aria-label="教研小记"]')).toHaveLength(1);
    expect(text(view)).toContain('刚刚教研团替你备好了 2 件事 · 用去后台额度 $0.03（展开查看）');
    expect(note.querySelector('.m3e-disclosure-trigger')).not.toBeNull();
    expect(note.querySelector('[data-open="true"]')).toBeNull();
    // 零红点 / 零未读角标
    expect(view.container.querySelectorAll('[aria-label="未读更新"], .tb-unread-dot, .m3-badge, [data-tone="danger"]')).toHaveLength(0);
    await clickElement(note.querySelector('.m3e-disclosure-trigger')!);
    await flushMicrotasks(2);
    expect(note.querySelectorAll('.overnight-digest-item')).toHaveLength(2);
    expect(text(view)).toContain('极限讲义');
    expect(text(view)).toContain('依据你近期的学习记录与已授权资料整理');
    expect(text(view)).not.toContain('第三章');
    await view.unmount();
  });

  it('restores an outcome in place through the persisted undo token and drops it from the note', async () => {
    const calls = stubApi();
    const view = await mountComponent(<OvernightDigestNote />);
    await flushMicrotasks(8);
    await clickElement(view.container.querySelector('.m3e-disclosure-trigger')!);
    await flushMicrotasks(2);
    await clickElement(button(view, '一键还原'));
    await flushMicrotasks(6);
    const undo = calls.find(c => c.url.endsWith('/api/research/overnight-digest/undo'))!;
    expect(undo).toBeDefined();
    expect(undo.body.undo_token).toBe('cmd-01J00000000000000000000001');
    expect(typeof undo.body.requestId).toBe('string');
    expect(view.container.querySelectorAll('.overnight-digest-item')).toHaveLength(1);
    expect(text(view)).toContain('导数速查');
    expect(text(view)).not.toContain('极限讲义');
    await view.unmount();
  });

  it('keeps the single pause key visible while collapsed, and toggles pause/resume', async () => {
    const calls = stubApi();
    const view = await mountComponent(<OvernightDigestNote />);
    await flushMicrotasks(8);
    // 折叠态底角即常驻暂停键，无需先展开。
    expect(button(view, '先暂停后台教研')).toBeDefined();
    await clickElement(button(view, '先暂停后台教研'));
    await flushMicrotasks(8);
    const put = calls.find(c => c.url.endsWith('/api/research/settings') && c.method === 'PUT')!;
    expect(put.body).toMatchObject({ revision: 3, enabled: false, requestId: expect.any(String) });
    expect(button(view, '已暂停，随时恢复')).toBeDefined();
    await clickElement(button(view, '已暂停，随时恢复'));
    await flushMicrotasks(8);
    const resumed = calls.filter(c => c.method === 'PUT').at(-1)!;
    expect(resumed.body).toMatchObject({ revision: 4, enabled: true });
    expect(button(view, '先暂停后台教研')).toBeDefined();
    await view.unmount();
  });
});

describe('MAN-112 GreenLightInkBadge in-place ink', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('caps at 2 badges per viewport, folds the rest into one line, and fades after “知道了”', async () => {
    const view = await mountComponent(<GreenLightInkBadge items={[...ITEMS, item('01J00000000000000000000003', '第三章')]} />);
    await flushMicrotasks(2);
    expect(view.container.querySelectorAll('.green-light-ink-badge')).toHaveLength(2);
    expect(text(view)).toContain('另有 1 处后台微调');
    expect(view.container.querySelectorAll('[aria-label="未读更新"], .tb-unread-dot')).toHaveLength(0);
    const first = view.container.querySelector('.green-light-ink-badge')!;
    expect(first.querySelector('summary')!.textContent).toContain('极限讲义');
    await clickElement(button(view, '知道了'));
    await flushMicrotasks(2);
    expect(view.container.querySelectorAll('.green-light-ink-badge')).toHaveLength(2);
    expect(text(view)).toContain('第三章');
    expect(text(view)).not.toContain('极限讲义');
    expect(localStorage.getItem('mangekyo:overnight-known:')).toContain(ITEMS[0]!.id);
    await view.unmount();
  });

  it('restores in place from an ink badge via the same persisted undo endpoint', async () => {
    const calls = stubApi();
    const reload = vi.fn();
    const view = await mountComponent(<GreenLightInkBadge items={ITEMS} onUndone={reload} />);
    await flushMicrotasks(2);
    const details = view.container.querySelector('.green-light-ink-badge')!;
    expect(details.querySelector('p')!.textContent).toBe(ITEMS[0]!.basis);
    await clickElement(button(view, '一键还原'));
    await flushMicrotasks(6);
    const undo = calls.find(c => c.url.endsWith('/api/research/overnight-digest/undo'))!;
    expect(undo.body.undo_token).toBe(ITEMS[0]!.undoToken);
    expect(reload).toHaveBeenCalledOnce();
    expect(view.container.querySelectorAll('.green-light-ink-badge')).toHaveLength(1);
    expect(text(view)).not.toContain('极限讲义');
    await view.unmount();
  });

  it('keeps faded across remounts once acknowledged and renders nothing when all are known', async () => {
    localStorage.setItem('mangekyo:overnight-known:', JSON.stringify(ITEMS.map(i => i.id)));
    const view = await mountComponent(<GreenLightInkBadge items={ITEMS} />);
    await flushMicrotasks(2);
    expect(view.container.querySelector('.green-light-ink-badge')).toBeNull();
    expect(text(view)).toBe('');
    await view.unmount();
  });
});

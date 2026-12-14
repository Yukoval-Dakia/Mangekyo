// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, type MountedHarness } from '../__tests__/dom-harness.ts';
import { ClassroomHandoutPane } from '../ClassroomHandoutPane.tsx';
import { BlockTree } from './blocks.tsx';

const text = '> [!example] 位移\n> 向左运动。\n> [!step]\n> 取向右为正方向。\n> ---step---\n> 位移为 $-vt$。';
const example = {
  lines: ['速率为 $v$。', '速度总是正的，取 $+v$。', '所以位移为 $vt$。'],
  slipIndex: 1, intuition: '把速率当成了速度。', check: '向右为正，向左的速度是 $-v$。',
};
let mounted: MountedHarness;
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
});

for (const surface of ['教材', '讲义']) {
  const view = (enabled: boolean) => {
    const extra = enabled ? { exampleContrasts: { example } } : {};
    const ids = ['example', 'unrelated'];
    return surface === '教材' ? (
      <BlockTree editable={false} pinned={false} stage={vi.fn()} page={{
        ...extra, id: 'book', title: '运动', rev: 1, blocks: ids.map(id => ({ id, parentId: null, body: { kind: 'text', text } })),
      }} />
    ) : (
      <ClassroomHandoutPane room={{
        ...extra, id: 'room', topic: '运动', rev: 1, sessionId: 's', minutes: 20, status: 'active', steps: [], activeStepId: null,
        handout: { version: 2, rev: 1, blocks: ids.map(id => ({
          id, title: '运动', status: 'presented', kind: 'explanation', markdown: text, conceptId: id,
        })) },
      }} focusedBlockId={null} onFocusBlock={vi.fn()} onRoomUpdated={vi.fn()} onArchive={async () => false} archiving={false} />
    );
  };

  it(surface + ' · 未附带对照时只保留原有渐进解法', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ patterns: [] })));
    mounted = await mountComponent(view(false));
    const root = mounted.container;
    expect(root.querySelectorAll('.tb-callout--example')).toHaveLength(2);
    expect(root.textContent).not.toMatch(/常见滑坡对照|洁净解法|正方向/);
    await clickElement(root.querySelector('.tb-step-controls button')!);
    expect(root.textContent).toContain('取向右为正方向');
  });

  it(surface + ' · 轻点各行原位拆解，切回时保留展开进度，全程无提交', async () => {
    const request = vi.fn(async () => Response.json({ patterns: [] }));
    vi.stubGlobal('fetch', request);
    mounted = await mountComponent(view(true));
    await flushMicrotasks(6);
    request.mockClear();
    expect(mounted.container.querySelectorAll('.tb-example-switch')).toHaveLength(1);
    const root = mounted.container.querySelector('.tb-callout--example')!;
    const [clean, compare] = root.querySelectorAll<HTMLButtonElement>('.tb-example-switch button');
    expect(clean?.textContent).toBe('洁净解法');
    expect(clean?.getAttribute('aria-pressed')).toBe('true');
    expect(compare?.textContent).toBe('常见滑坡对照');
    expect(root.textContent).not.toMatch(/速率|正方向/);
    await clickElement(root.querySelector('.tb-step-controls button')!);
    await clickElement(compare!);
    expect(root.querySelector('.tb-steps')).toBeNull();
    expect(root.querySelector('input, textarea, select, form, [role="radio"]')).toBeNull();
    const lines = root.querySelectorAll<HTMLButtonElement>('.tb-contrast button');
    expect(lines).toHaveLength(3);
    const status = root.querySelector('[role="status"]')!;
    expect(status.textContent).toBe('');
    for (const [i, line] of [...lines].entries()) {
      expect(line.querySelector('.katex')).toBeTruthy();
      expect(line.type).toBe('button');
      expect(line.disabled).toBe(false);
      line.focus();
      expect(document.activeElement).toBe(line);
      await clickElement(line);
      expect(line.getAttribute('aria-pressed')).toBe('true');
      expect(status.children).toHaveLength(2);
      expect(status.textContent).toContain(['再往下看', '从这一行', '往前看'][i]);
      expect(status.textContent).toContain(example.intuition);
      expect(status.querySelector('.katex')).toBeTruthy();
      expect(root.textContent).not.toMatch(/答对|答错|得分|[✓✗]|dominant|plausible|misconception/);
    }
    await clickElement(clean!);
    expect(root.querySelector('.tb-contrast')).toBeNull();
    expect(root.textContent).toContain('取向右为正方向');
    expect(request).not.toHaveBeenCalled();
    await mounted.rerender(view(false));
    expect(root.textContent).not.toContain('常见滑坡对照');
  });
}

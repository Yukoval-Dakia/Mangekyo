// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { SessionStage } from './SessionStage';
import type { CompressionReceiptView, MemorizeOutcome, SessionCard } from './api';

type Session = ReturnType<typeof import('./useMemorizeSession').useMemorizeSession>;

function makeDoneSession(overrides: Partial<Session> = {}): Session {
  const card: SessionCard = { key: 'k1', head: '动量守恒综合', lang: 'zh', gloss: 'g', origin: 'imported', mode: 'recall' };
  return {
    load: { state: 'ready' as const },
    card: undefined,
    cards: [card],
    index: 1,
    progress: new Map(),
    done: true,
    total: 1,
    day: '2026-12-09',
    source: { kind: 'deck', label: '高三物理' },
    reportError: '',
    stoppingLine: null,
    compressionReceipt: undefined,
    compressionFallback: undefined,
    settle: vi.fn<(outcome: MemorizeOutcome) => void>(),
    useHint: vi.fn(),
    retryReports: vi.fn(),
    reload: vi.fn(),
    ...overrides,
  };
}

describe('MAN-124 FIRe 压缩回执：完成页 1 行平静回执可展开完整名单', () => {
  it('答对母题后原位浮现平静回执，点开可看到全部顺带稳住的基础点', async () => {
    const receipt: CompressionReceiptView = {
      headline: '这道综合题顺带稳住了 4 个关联基础点，它们这周都不用单独复习了',
      stabilizedCount: 4,
      points: [
        { prereqConceptId: 'p1', label: '配方法' },
        { prereqConceptId: 'p2', label: '判别式' },
        { prereqConceptId: 'p3', label: '因式分解' },
        { prereqConceptId: 'p4', label: '顶点式' },
      ],
      priorBeliefOnly: true,
      promotesToObserved: false,
    };
    const session = makeDoneSession({ compressionReceipt: receipt });
    const mounted = await mountComponent(
      <SessionStage session={session} onExit={vi.fn()} fromHref="/today" />,
    );
    await flushMicrotasks();
    const card = mounted.container.querySelector('.recite-compression-receipt');
    expect(card).toBeTruthy();
    const toggle = card!.querySelector('.recite-compression-toggle')!;
    expect(toggle.textContent).toContain('顺带稳住了 4 个关联基础点');
    expect(card!.querySelector('details')).toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(card!.querySelectorAll('li')).toHaveLength(0);
    await clickElement(toggle);
    await flushMicrotasks();
    const items = [...card!.querySelectorAll('li')].map(li => li.textContent);
    expect(items).toEqual(['配方法', '判别式', '因式分解', '顶点式']);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await clickElement(toggle);
    expect(card!.querySelectorAll('li')).toHaveLength(0);
    mounted.unmount();
  });

  it('无压缩回执时完成页不渲染额外区域', async () => {
    const session = makeDoneSession();
    const mounted = await mountComponent(
      <SessionStage session={session} onExit={vi.fn()} fromHref="/today" />,
    );
    await flushMicrotasks();
    expect(mounted.container.querySelector('.recite-compression-receipt')).toBeNull();
    expect(mounted.container.textContent).toContain('这一组完成了');
    mounted.unmount();
  });
});

// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped } from '../__tests__/dom-harness';
import { CARE_PAUSE_CHANGED_EVENT } from '../research';
import { DataSovereigntyPanel } from './DataSovereigntyPanel';
import { ModelBudgetPanel } from './ModelBudgetPanel';
import { SilentActionReceipts } from './SilentActionReceipts';

const calls: string[] = [];

beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:folio');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (url.startsWith('/api/export?')) {
      const opted = new URL(url, 'http://localhost').searchParams.get('includePersonalTakeaways') === '1';
      const md = opted
        ? '# 学习手账 · 2026-05-12\n\n> 先配平 CO\\_2\n'
        : '# 学习手账\n\n这里留给我想反复读的几句话。\n';
      const name = opted ? '学习手账-2026-05-12.md' : '学习手账.md';
      return new Response(md, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="study-folio.md"; filename*=UTF-8''${encodeURIComponent(name)}`,
        },
      });
    }
    if (url === '/api/data/export') {
      return new Response(JSON.stringify({
        exportedAt: '2026-05-20T00:00:00Z', deletionWatermark: '0', summary: { factCount: 1, derivationCount: 0 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ items: [], receipts: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MAN-609 DataSovereigntyPanel 手账显式许可开关', () => {
  it('默认不勾选；勾选前后下载与打印共用同一开关且不改变 JSON 归档', async () => {
    const printed: string[] = [];
    const origPrint = window.print;
    window.print = vi.fn(() => {
      printed.push(document.querySelector('.study-folio-print')?.textContent ?? '');
    });
    try {
      await using view = scoped(await mountComponent(<DataSovereigntyPanel />));
      const card = view.container.querySelector('[aria-labelledby="me-v2-export"]')!;
      const box = card.querySelector<HTMLInputElement>('.me-v2-export-optin input[type="checkbox"]')!;
      const [archiveBtn, folioBtn] = [...card.querySelectorAll<HTMLButtonElement>('.me-v2-export-actions button')];
      const printBtn = () => card.querySelector<HTMLButtonElement>('.m3-banner button');

      expect(box.checked).toBe(false);
      await clickElement(folioBtn!);
      await flushMicrotasks();
      expect(calls.filter(u => u.startsWith('/api/export'))).toEqual(['/api/export?format=folio']);
      await clickElement(printBtn()!);
      await flushMicrotasks();
      expect(calls.filter(u => u.startsWith('/api/export'))).toEqual([
        '/api/export?format=folio', '/api/export?format=folio',
      ]);
      expect(printed.at(-1)).not.toContain('CO_2');

      await clickElement(box);
      expect(box.checked).toBe(true);
      expect(printBtn()).toBeNull();
      await clickElement(folioBtn!);
      await flushMicrotasks();
      await clickElement(printBtn()!);
      await flushMicrotasks();
      expect(calls.filter(u => u.startsWith('/api/export')).slice(-2)).toEqual([
        '/api/export?format=folio&includePersonalTakeaways=1',
        '/api/export?format=folio&includePersonalTakeaways=1',
      ]);
      expect(printed.at(-1)).toContain('CO_2');

      await clickElement(archiveBtn!);
      await flushMicrotasks();
      expect(calls).toContain('/api/data/export');

      await clickElement(box);
      expect(box.checked).toBe(false);
      await clickElement(folioBtn!);
      await flushMicrotasks();
      expect(calls.filter(u => u.startsWith('/api/export')).at(-1)).toBe('/api/export?format=folio');
    } finally {
      window.print = origPrint;
    }
  });
});

describe('MAN-555 最近模型调用可读性与周报折叠分隔', () => {
  it('按可信标签显示任务类型、仅在有真实时间时显示本地时间，不把逻辑 tick 或敏感标识泄露给学生', async () => {
    let activityCalls: Record<string, unknown>[] = [
      {
        id: 'c1', label: 'teaching-model', model: 'deepseek-chat', state: 'done',
        cacheHitRate: 0.625, startedTick: '990001', occurredAt: '2026-12-20T09:30:00.000Z',
      },
      {
        id: 'c2', label: 'vision-ocr', model: 'gpt-4o', state: 'done', startedTick: '990002',
      },
      {
        id: 'c3', label: 'tool:exa_search', model: 'Bearer sk-secret-123',
        requestedModel: 'sk-leak-999', fallbackHop: 1, startedTick: '990003', occurredAt: '990003',
      },
      {
        id: 'c4', label: '学生原文敏感片段', route: '01JABC1234567890ABCDEFGHJK', state: 'started',
      },
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === '/api/ai/activity') {
        return new Response(JSON.stringify({
          asOf: '2026-12-20T10:00:00.000Z', running: [], handoffs: [], recentTools: [], pendingProposals: [],
          usage: { currency: 'USD_MICROS', spentMicros: 0, recentCalls: activityCalls },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    await using view = scoped(await mountComponent(<ModelBudgetPanel />));
    await flushMicrotasks(8);
    const rows = [...view.container.querySelectorAll('ol.me-v2-routes li')];
    expect(rows).toHaveLength(4);
    expect(rows[0]!.querySelector('strong')?.textContent).toBe('同伴对话');
    expect(rows[0]!.querySelector('time')?.getAttribute('datetime')).toBe('2026-12-20T09:30:00.000Z');
    expect(rows[1]!.querySelector('strong')?.textContent).toBe('试卷视觉识题');
    expect(rows[1]!.querySelector('time')).toBeNull();
    expect(rows[1]!.textContent).not.toContain('990002');
    expect(rows[2]!.querySelector('strong')?.textContent).toBe('模型调用');
    expect(rows[2]!.querySelector('time')).toBeNull();
    expect(rows[2]!.textContent).not.toMatch(/tool:exa_search|sk-secret|sk-leak|990003/);
    expect(rows[3]!.querySelector('strong')?.textContent).toBe('模型调用');
    expect(rows[3]!.textContent).not.toMatch(/学生原文|01JABC1234567890ABCDEFGHJK/);

    activityCalls = [];
    await using empty = scoped(await mountComponent(<ModelBudgetPanel />));
    await flushMicrotasks(8);
    expect(empty.container.querySelector('ol.me-v2-routes')).toBeNull();
  });

  it('周报折叠标题与数量明确分隔，并正确覆盖空数据与暂停态', async () => {
    let payload = {
      receipts: [], totalCount: 0, paused: false, carePaused: false, researchDisabled: false, lastSilentDaysAgo: null,
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await using view = scoped(await mountComponent(<SilentActionReceipts />));
    await flushMicrotasks(8);
    const trigger = () => view.container.querySelector<HTMLButtonElement>('.m3e-disclosure-trigger')!;
    expect(trigger().textContent).toContain(' · 0 项');
    await clickElement(trigger());
    expect(view.container.querySelector('.me-v2-empty-inline')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new CustomEvent(CARE_PAUSE_CHANGED_EVENT, { detail: true }));
    });
    await flushMicrotasks(4);
    expect(trigger().textContent).toContain('已暂停 · ');

    payload = { ...payload, totalCount: 3, paused: false };
    await using active = scoped(await mountComponent(<SilentActionReceipts />));
    await flushMicrotasks(8);
    expect(active.container.querySelector('.m3e-disclosure-trigger')?.textContent).toContain(' · 3 项');
  });
});

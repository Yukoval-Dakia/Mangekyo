// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped } from '../__tests__/dom-harness';
import { DataSovereigntyPanel } from './DataSovereigntyPanel';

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

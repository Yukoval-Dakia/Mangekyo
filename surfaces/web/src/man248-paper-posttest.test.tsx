// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from './__tests__/dom-harness';
import IssuedPapers from './issued-papers';
import { RetentionPosttests } from './retention-posttests';
import issued from './issued-papers.tsx?raw';
import upload from './issued-papers-upload.tsx?raw';
import retention from './retention-posttests.tsx?raw';

const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const other = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const source = { id: other, rev: 1 };
const paper = { title: '代数 ' + id, issuanceId: id, pageCount: 2 };
const list = '/api/capture/papers';
const writes: { url: string; body: Record<string, unknown> }[] = [];
const headers = { 'X-Deletion-Watermark': '0' };
const button = (label: string, root: ParentNode = document) =>
  [...root.querySelectorAll('button, a')].find(el => el.textContent?.trim() === label)!;
const checkDom = (root: HTMLElement) => {
  expect(root.querySelector('select, input[type="datetime-local"]')).toBeNull();
  expect(root.innerHTML).not.toMatch(/[0-9A-HJKMNP-TV-Z]{26}/);
  expect(root.textContent).not.toMatch(/[0-9A-HJKMNP-TV-Z]{26}/);
};

afterEach(() => {
  vi.doUnmock('jsqr');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  writes.length = 0;
});

it('移除后测时间表单和纸卷下拉框', () => {
  expect(retention).not.toContain('datetime-local');
  expect(issued).not.toContain('<select');
  expect(upload).not.toContain('<select');
});

it.each([['3 天后顺手复测（推荐）', 3], ['一周后再看', 7], ['先不安排', 0]] as const)('%s', async (label, days) => {
  vi.setSystemTime(new Date(2026, 11, 30, 21, 15));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      writes.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ state: 'pending' });
    }
    if (url.includes('/posttests?')) return Response.json({ items: [
      { forecastKey: id, title: '代数', state: 'submitted', reconciliationKey: other },
    ] });
    return Response.json({ state: 'current', value: {
      status: 'matched', observation: { result: 'correct', exposure: { kind: 'independent' } },
    } });
  });
  const view = await mountComponent(createElement(RetentionPosttests, { selected: id }));
  try {
    checkDom(view.container);
    const action = button(label);
    if (!days) {
      expect(action.getAttribute('href')).toBe('/today');
      action.addEventListener('click', event => event.preventDefault());
    }
    await clickElement(action);
    expect(writes).toEqual(days ? [{
      url: '/api/retention/' + other + '/followup',
      body: { scheduledAt: new Date(2026, 11, 30 + days, 19).toISOString(), requestId: expect.any(String) },
    }] : []);
    if (days) expect(view.container.textContent).toContain('已收到后测安排');
  } finally {
    await view.unmount();
  }
});

async function papers() {
  const catalog = {
    sources: [{ title: '新卷', source, epoch: '0' }],
    issued: [{ ...paper, issuanceId: other, issuedAt: '2026-03-01T10:00:00Z' }, paper],
    returns: [{ title: '原图', source, originals: [{ name: id + '.jpg', index: 0 }] }],
  };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === list) return Response.json(catalog);
    if (url.endsWith('/process')) return Response.json({ pages: [{
      state: 'ready', width: 595, height: 842, sourceId: other, page: 1,
      assessment: { steps: [], grader_audit: [], clarification: [] },
      slots: [{ number: '1', itemId: id, slotId: other, inkMaskRef: '/api/papers/return-pdf/' + id, redInkRef: '/red.png' }],
    }] });
    if (url.endsWith('/original')) return new Response('photo');
    if (url.endsWith('/lifecycle')) return Response.json({ watermark: '0', tombstones: [] }, { headers });
    const body = init.body instanceof FormData ? Object.fromEntries(init.body) : JSON.parse(String(init.body));
    writes.push({ url, body });
    if (url.endsWith('/intake')) return Response.json({
      ...paper, intent: 'paper-return', id: other, source, revision: 1, rev: 1, page: Number(body.page),
      original: 0, independence: 'unknown', runId: body.retryId ?? other, created: true,
    }, { status: 201, headers });
    if (url.endsWith('/issue')) {
      const fresh = { ...paper, issuanceId: 'A'.repeat(26) };
      catalog.issued.unshift(fresh);
      return Response.json({ ...fresh, pages: [{ number: 1, pieces: [] }], presentation: null });
    }
    return Response.json({
      ...paper, pages: [{ number: 1, pieces: [{ itemId: null, text: '核对序列 ACGTACGTACGTACGTACGTACGTACGT' }] }], presentation: null,
    });
  });
  const view = await mountComponent(createElement(IssuedPapers));
  const card = view.container.querySelectorAll('article')[1]!;
  checkDom(view.container);
  return { ...view, card };
}

it('重名纸卷直接导出和重印，保留发卷入口与日期，卷面不显示卷号', async () => {
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const { card, container, unmount } = await papers();
  try {
    expect(container.textContent).toContain(new Date('2026-03-01T10:00:00Z').toLocaleDateString('zh-CN'));
    expect(card.textContent).toContain('2 页 · 第 1 份');
    await clickElement(button('导出锚定 PDF', card));
    await clickElement(button('重印', card));
    expect(writes).toEqual([
      { url: '/api/papers/export-pdf', body: { issuanceId: id } },
      { url: list + '/reprint', body: { issuanceId: id } },
    ]);
    expect(container.textContent).toContain('第 1 / 1 页');
    expect(container.querySelector('.issued-line')?.textContent).toBe('核对序列 ACGTACGTACGTACGTACGTACGTACGT');
    expect(container.innerHTML).not.toContain(id);
    expect(container.innerHTML).not.toContain(other);
    checkDom(container.querySelector('.issued-sheets header')!);
    await clickElement(button('新卷 · 1'));
    await clickElement(button('发行纸卷'));
    expect(writes.at(-1)).toMatchObject({ url: list + '/issue', body: { source, epoch: '0' } });
    expect(container.textContent).toContain(new Date().toLocaleDateString('zh-CN') + ' 发行');
    checkDom(container);
  } finally {
    await unmount();
  }
});

async function pick(card: Element) {
  const camera = card.querySelector<HTMLInputElement>('input[capture]')!;
  Object.defineProperty(camera, 'files', { configurable: true, value: [new File(['photo'], id + '.jpg', { type: 'image/jpeg' })] });
  await act(async () => { camera.dispatchEvent(new Event('change', { bubbles: true })); });
}

it('未知页码仅在选图后出现，单击即回收并保留用途和另一次作答', async () => {
  const { card, container, unmount } = await papers();
  try {
    await clickElement(button('拍照交回', card));
    await clickElement(button('开始另一次作答', card));
    expect(button('第 1 页')).toBeUndefined();
    await pick(card);
    checkDom(container);
    expect(button('第 1 页')).toBeDefined();
    await clickElement(button('用于学习'));
    expect(writes).toHaveLength(0);
    await clickElement(button('第 2 页'));
    await act(async () => { await vi.waitFor(() => expect(writes).toHaveLength(1)); });
    expect(writes[0]).toMatchObject({
      url: '/api/intake', body: { page: '2', issuanceId: id, retryId: expect.any(String), purpose: 'learning' },
    });
    expect(container.textContent).toContain('已回收第 2 页');
    checkDom(container);
  } finally {
    await unmount();
  }
});

it('既有原图仍可按页回收', async () => {
  const { card, container, unmount } = await papers();
  try {
    await clickElement(button('拍照交回', card));
    await clickElement(card.querySelector('details button')!);
    await clickElement(button('第 1 页'));
    expect(writes).toEqual([{ url: list + '/collect', body: { page: 1, source, issuanceId: id, original: 0 } }]);
    checkDom(container);
  } finally {
    await unmount();
  }
});

it('匹配的定位标记跳过页码选择，错卷不能交回', async () => {
  const { card, container, unmount } = await papers();
  try {
    let code = `MK1.${id}.${other}.1.2.${'A'.repeat(64)}.0`;
    vi.stubGlobal('createImageBitmap', async () => ({ width: 200, height: 200, close() {} }));
    const context = { drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray() }) };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    vi.doMock('jsqr', () => ({ default: () => ({ data: code }) }));
    await clickElement(button('拍照交回', card));
    await pick(card);
    expect(button('第 1 页')).toBeUndefined();
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(card.textContent).toContain('交回第 2 页');
    expect(writes).toHaveLength(0);
    await clickElement(button('交回第 2 页'));
    await act(async () => { await vi.waitFor(() => expect(writes).toHaveLength(1)); });
    expect(writes[0]?.body).toMatchObject({ page: '2', purpose: 'storage', issuanceId: id });
    code = code.replace(id, other);
    await pick(card);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(card.textContent).toContain('照片与这份纸卷不符');
    expect(button('交回第 2 页')).toBeUndefined();
    expect(button('第 1 页')).toBeUndefined();
    checkDom(container);
  } finally {
    await unmount();
  }
});

// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, setInputValue, type MountedHarness } from '../__tests__/dom-harness';
import { IntakeQuestionCards } from '../IntakeQuestionCards';
import { UnifiedCaptureSheet } from './UnifiedCaptureSheet';
import { SavedMaterial } from '../workspace';

const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const href = '/materials/saved/' + id;
const address = 'https://example.org/lesson#topic';
const json = (value: object, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'X-Deletion-Watermark': '0' } });
const post = vi.fn<(form: FormData) => Response | Promise<Response>>();
let view: MountedHarness;
const submit = () => view.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const input = () => view.container.querySelector('textarea')!;
const button = (name: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes(name))!;
const saved = { id, title: '笔记', revision: 1, purposePreset: 'save_only', original: { mediaType: 'text/uri-list' } };
const send = async () => {
  await clickElement(submit());
  await flushMicrotasks();
};

beforeEach(async () => {
  localStorage.clear();
  post.mockReset();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (url === '/api/lifecycle') return json({ watermark: '0', tombstones: [] });
    expect(url).toBe('/api/intake');
    return post(init?.body as FormData);
  });
  view = await mountComponent(<UnifiedCaptureSheet embedded />);
});
afterEach(async () => { await view.unmount(); vi.restoreAllMocks(); });

it('预览链接域名，只交入地址，失败或取消后保留草稿与同一提交标识', async () => {
  post.mockReturnValueOnce(new Promise<Response>(() => {})).mockReturnValueOnce(json({ error: '未能保存' }, 400))
    .mockReturnValueOnce(json({ ...saved, kind: 'url', text: address }));
  await setInputValue(input(), address);
  expect(view.container.querySelector('.m3-capture-preview')?.textContent).toContain('公开链接example.org');
  expect(post).not.toHaveBeenCalled();
  await send();
  await clickElement(button('停止等待'));
  expect(submit().disabled).toBe(false);
  await send();
  expect(input().value).toBe(address);
  expect(submit().disabled).toBe(false);
  await send();
  expect(new Set(post.mock.calls.map(([form]) => form.get('requestId'))).size).toBe(1);
  const file = post.mock.calls[2]![0].get('file') as File;
  expect(file.type).toBe('text/uri-list');
  expect(await file.text()).toBe(address);
  expect(input().value).toBe('');
  expect(view.container.textContent).toContain('公开链接已保存，未读取网页');
  expect(view.container.querySelector('a')?.getAttribute('href')).toBe(href);
  expect(view.container.textContent).not.toContain('正在交入');
});

it('阅后即焚不误存地址，切回仅保存后可继续交入', async () => {
  await setInputValue(input(), address);
  await clickElement(view.container.querySelector('.purpose-capsule-trigger')!);
  await clickElement(button('阅后即焚'));
  expect(submit().disabled).toBe(true);
  expect(view.container.textContent).toContain('阅后即焚不读取网页');
  expect(post).not.toHaveBeenCalled();
  await clickElement(button('只我自己存着'));
  expect(submit().disabled).toBe(false);
});

it('本地图片识别失败时提醒补字，保留查看材料入口', async () => {
  post.mockReturnValue(json({
    ...saved, purposePreset: 'turn_only', original: { mediaType: 'image/png' },
    extraction: { status: 'failed', characterCount: 0, method: 'vision' },
  }));
  const photos = ['试卷1.png', '试卷2.png'].map(name => new File(['png'], name, { type: 'image/png' }));
  await act(async () => {
    const e = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'clipboardData', { value: { files: photos } });
    input().dispatchEvent(e);
  });
  expect(view.container.querySelectorAll('.m3-capture-pill img')).toHaveLength(2);
  expect(view.container.querySelector('.m3-capture-preview .m3-chip')?.textContent).toBe('照片');
  await clickElement(view.container.querySelector('[aria-label="上移第 2 页"]')!);
  expect(view.container.querySelector('.m3-capture-pill')?.textContent).toContain('试卷2.png');
  await clickElement(view.container.querySelector('[aria-label="移除文件"]')!);
  await clickElement(view.container.querySelector('.purpose-capsule-trigger')!);
  await clickElement(button('只聊这一轮'));
  await send();
  expect(post.mock.calls[0]![0].get('extraction')).toBe('local');
  expect(view.container.textContent).toContain('原件已保存，但未能自动识别出文字');
  expect(view.container.textContent).toContain('手动补充文字');
  expect(view.container.textContent).not.toContain('视觉模型');
  expect(view.container.querySelector('a')?.textContent).toBe('查看材料');
});

it('明确切换学习用途，显示题卡与原件的独立入口', async () => {
  post.mockReturnValue(json({ ...saved, purposePreset: 'learning', questionCards: [{ id: 'one' }] }));
  await clickElement(button('交给教研团一起学'));
  await setInputValue(input(), '错题笔记：求导');
  expect(view.container.querySelector('.m3-capture-preview .m3-chip')?.textContent).toBe('文字');
  await send();
  expect(post.mock.calls[0]![0].get('purposePreset')).toBe('learning');
  expect([...view.container.querySelectorAll('a')].map(a => [a.textContent, a.getAttribute('href')])).toEqual([
    ['开始作答', href + '#intake-question-cards'], ['查看材料', href],
  ]);
});

it('组卷和入库复核只适用于勾选的题位和当前原件版本', async () => {
  const card = {
    draftId: 'q1', number: '1', kind: 'calculation', stem: '1+1', options: [],
    studentAnswer: { status: 'absent' }, redPenMark: { verdict: 'wrong', marks: [], correction: null },
    unclearNotice: 'x', isRedPenError: true,
  };
  const questionCards = [
    card, { ...card, draftId: 'q2', number: '2', unclearNotice: null },
    { ...card, draftId: 'q3', number: '3', bankIneligible: true, isRedPenError: false },
  ];
  const sent: unknown[] = [];
  let rev = 1;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === '/api/lifecycle') return json({ watermark: '0', tombstones: [] });
    if (url === '/api/materials/' + id + '/question-cards') {
      return json({ materialId: id, materialRev: rev, intakeRev: rev, questionCards });
    }
    expect(url).toBe('/api/materials/' + id + '/confirm-drafts');
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    return body.mode === 'workbook' ? json({ paperId: id }) : json({ kind: 'bank', savedCount: 2 });
  });
  const render = async () => {
    await view.rerender(<IntakeQuestionCards materialId={id} materialRev={rev} materialTitle="Q" initialCards={[]} />);
    await flushMicrotasks();
  };
  await render();
  const blocked = () => {
    expect(button('收进题库').disabled).toBe(true);
    expect(button('微卷').disabled).toBe(true);
  };
  blocked();
  await clickElement(view.container.querySelector('input[name="clarificationConfirmed"]')!);
  for (const [label, mode] of [['生成错题微卷', 'workbook'], ['收进题库', 'bank']] as const) {
    await clickElement(button(label));
    await flushMicrotasks();
    expect(sent.at(-1)).toMatchObject({
      mode, expectedIntakeRev: 1,
      items: [{ draftId: 'q1', clarificationConfirmed: true }, { draftId: 'q2' }],
    });
    expect(sent.at(-1)).not.toHaveProperty('items.1.clarificationConfirmed');
  }
  rev++;
  await render();
  blocked();
  await clickElement(view.container.querySelector('input[name="clarificationConfirmed"]')!);
  await clickElement(view.container.querySelector('input[aria-label="选择第 3 题"]')!);
  blocked();
});

it('全局交入使用响应式弹层，拖入讲义直接预览文件信息', async () => {
  await view.rerender(<UnifiedCaptureSheet />);
  const dialog = document.querySelector('dialog[open][data-variant="modal"][data-mobile-mode="bottom-sheet"]')!;
  expect(dialog).toBeTruthy();
  await act(async () => {
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    const files = [new File(['pdf'], '力学讲义.pdf', { type: 'application/pdf' })];
    Object.defineProperty(drop, 'dataTransfer', { value: { files } });
    dialog.querySelector('form')!.dispatchEvent(drop);
  });
  expect(dialog.querySelector('.m3-capture-preview .m3-chip')?.textContent).toBe('PDF');
  expect(dialog.querySelector('.m3-capture-pill')?.textContent).toContain('力学讲义.pdf');
  expect(post).not.toHaveBeenCalled();
});

it('仅保存链接详情页支持改为学习使用并刷新状态后读取链接，仅本轮链接不展示升级按钮', async () => {
  await view.unmount();
  const reload = vi.fn();
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (inputUrl, init) => {
    const url = String(inputUrl);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, ...(body ? { body } : {}) });
    if (url === `/api/materials/${id}` && method === 'GET') {
      return json({ ...saved, kind: 'url', text: address, captureReceipt: { state: 'saved_only', canUpgradeToLearning: true } });
    }
    if (url === `/api/materials/${id}/enable-learning` && method === 'POST') {
      return json({ ...saved, kind: 'url', text: address, revision: 2, purposePreset: 'learning', teaching: true });
    }
    if (url === `/api/materials/${id}/public-link` && method === 'POST') {
      return json({ result: { status: 'readable', text: '网页正文内容' } });
    }
    if (url.includes('/reading-position')) return json({ position: null });
    return json({});
  });
  const linkMat = { id, title: '课堂链接', text: address, kind: 'url' as const, revision: 1, learningUse: false };
  const renderLink = (material = linkMat) =>
    <SavedMaterial id={id} library={{ data: { materials: [material], goal: null }, error: false, reload }} />;
  view = await mountComponent(renderLink());
  expect(view.container.textContent).toContain('仅保存地址，未读取网页。');
  await clickElement(button('改为学习使用'));
  await view.rerender(renderLink({ ...linkMat, revision: 2, learningUse: true }));
  expect(calls.find(c => c.url === `/api/materials/${id}/enable-learning`)?.body).toBe(JSON.stringify({ expectedRev: 1 }));
  expect(reload).toHaveBeenCalled();
  expect(view.container.querySelector('section > [role="status"].reading-plain-text')).toBeTruthy();
  await clickElement(button('读取链接'));
  await flushMicrotasks();
  expect(calls.some(c => c.url === `/api/materials/${id}/public-link`)).toBe(true);
  expect(view.container.textContent).toContain('网页正文内容');

  await view.unmount();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async inputUrl => {
    const url = String(inputUrl);
    if (url === `/api/materials/${id}`) return json({ ...saved, kind: 'url', text: address, purposePreset: 'turn_only' });
    return json({});
  });
  view = await mountComponent(renderLink());
  expect(view.container.textContent).toContain('仅本轮对话可用，未读取网页。');
  expect(button('改为学习使用')).toBeUndefined();
});

it('MAN-500 · 折叠预览完整渲染跨 72 字公式并安全回退，展开不改勾选', async () => {
  const base = { kind: 'calculation', options: [], isRedPenError: true,
    studentAnswer: { status: 'present', text: 'ANS_SECRET' },
    redPenMark: { verdict: 'wrong', marks: ['RED_NOTE'], correction: 'CORR_SECRET' } };
  const cross = `${'小车在平直轨道上运动并经过光电门且间距已知，'.repeat(3)}$v_0=12\\text{ m/s},a=2\\text{ m/s}^2$`;
  const cards = [
    { ...base, draftId: 'm1', number: '1', pageNumber: 1, stem: `${cross}，求位移。` },
    { ...base, draftId: 'm2', number: '2', stem: '热量 \\[Q=mc\\Delta t\\]' },
    { ...base, draftId: 'm3', number: '3', stem: '纯文字题干' }, { ...base, draftId: 'm4', number: '4', stem: '   ' },
    { ...base, draftId: 'm5', number: '5', stem: '坏 $\\frac{1$ 式' },
  ];
  vi.mocked(fetch).mockImplementation(async url => url === '/api/lifecycle'
    ? json({ watermark: '0', tombstones: [] })
    : json({ materialId: id, materialRev: 1, intakeRev: 1, questionCards: cards }));
  await view.rerender(<IntakeQuestionCards materialId={id} materialRev={1} materialTitle="物理" initialCards={[]} />);
  await flushMicrotasks();
  const items = [...view.container.querySelectorAll('.intake-card-item')];
  const [p0, p1, p2, p3, p4] = items.map(el => el.querySelector<HTMLButtonElement>('.intake-card-compact-preview')!);
  const vis = (el: Element) => {
    const c = el.cloneNode(true) as Element; c.querySelectorAll('.katex-mathml').forEach(n => n.remove());
    return (c.textContent ?? '').replace(/[\s\u200b]/g, '');
  };
  expect([cross.indexOf('$') < 72, cross.lastIndexOf('$') > 72]).toEqual([true, true]);
  expect([p0!.querySelector('p, .katex-error'), Boolean(p0!.querySelector('.katex'))]).toEqual([null, true]);
  expect(vis(p0!)).toContain('12m/s,a=2m/s2');
  expect(vis(p0!)).not.toMatch(/\$|\\text|ANS_SECRET|RED_NOTE|CORR_SECRET/);
  expect([Boolean(p1!.querySelector('.katex')), /\\\[|\\\]|\$/.test(vis(p1!))]).toEqual([true, false]);
  expect([p2!.querySelector('.katex'), p2!.textContent]).toEqual([null, '纯文字题干']);
  expect([p3!.querySelector('.katex'), Boolean(p3!.textContent?.trim())]).toEqual([null, true]);
  expect(p4!.querySelector('.katex-error')).toBeTruthy();
  const check = items[0]!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const before = check.checked;
  await clickElement(p0!);
  expect([check.checked, items[0]!.textContent?.includes('P1')]).toEqual([before, true]);
  const copy = items[0]!.querySelector('.intake-card-copy')?.textContent ?? '';
  expect(copy).toMatch(/ANS_SECRET[\s\S]*RED_NOTE[\s\S]*CORR_SECRET/);
  await clickElement(items[0]!.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!);
  expect(check.checked).toBe(before);
});

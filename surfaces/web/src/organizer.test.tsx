// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped, setInputValue } from './__tests__/dom-harness';
import { Organizer, type OrganizerMaterial, type OrganizerNote } from './organizer';
const MAT: OrganizerMaterial = { id: 'mat-1', title: '讲义甲', text: 'A' };
const src = { id: MAT.id, title: MAT.title };
const noteOf = (rev: number, patch: Partial<OrganizerNote> = {}): OrganizerNote => ({
  id: 'n1', rev, title: `标题v${rev}`, markdown: `正文v${rev}`, source: src,
  versions: Array.from({ length: rev }, (_, i) => (
    { rev: i + 1, title: `标题v${i + 1}`, markdown: `正文v${i + 1}`, source: src })), ...patch,
});
const qBtn = (root: ParentNode, text: string) =>
  [...root.querySelectorAll('button')].find(el => el.textContent?.includes(text))!;
const banners = (root: ParentNode, tone: string) =>
  [...root.querySelectorAll(`.m3-banner[data-tone="${tone}"]`)].map(el => el.textContent ?? '').join(' ');
const click = async (el: Element) => { await clickElement(el); await flushMicrotasks(8); };
const tap = async (c: ParentNode, text: string) => click(qBtn(c, text));
const setField = (c: ParentNode, sel: string, val: string) => setInputValue(c.querySelector(sel)!, val);
async function open(
  handler: (body: Record<string, unknown>) => Response | Promise<Response>, get: () => OrganizerNote[],) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/organizer') && (!init?.method || init.method === 'GET')) return Response.json({ notes: get() });
    if (url.endsWith('/organizer/notes') && init?.method === 'POST') return handler(JSON.parse(String(init.body)));
    return new Response('not found', { status: 404 });
  }));
  const view = scoped(await mountComponent(<Organizer materials={[MAT]} />));
  await flushMicrotasks(8);
  return view;
}
beforeEach(() => { sessionStorage.clear(); localStorage.clear(); history.replaceState(null, '', '/notes?id=n1'); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.innerHTML = ''; });
it('MAN-483 · 保存后改标题/正文/来源立即撤下已保存提示，阅读态与回退准确', async () => {
  let cur = noteOf(1);
  await using view = await open(body => {
    const rev = cur.rev + 1;
    const { title, markdown, materialId } = body;
    const ver = { rev, title: String(title), markdown: String(markdown), source: materialId ? src : null };
    cur = { ...cur, ...ver, versions: [...cur.versions, ver] };
    return Response.json({ id: 'n1', rev });
  }, () => [cur]);
  const c = view.container;
  await tap(c, '编辑笔记'); await setField(c, 'input', '标题v2'); await setField(c, 'textarea', '正文v2');
  await tap(c, '保存新版本');
  expect(banners(c, 'sage')).toContain('已保存修改');
  await tap(c, '编辑笔记'); await setField(c, 'input', '标题草稿');
  expect(banners(c, 'sage')).toBe(''); expect(banners(c, 'amber')).toContain('已暂留本标签页');
  await tap(c, '阅读笔记');
  expect(banners(c, 'amber')).toContain('另有未提交草稿');
  await tap(c, '编辑笔记'); await setField(c, 'input', '标题v2');
  expect(banners(c, 'amber')).toBe(''); expect(banners(c, 'info')).toContain('与已保存第 2 版一致');
  await setField(c, 'textarea', '正文草稿'); expect(banners(c, 'amber')).toContain('未提交草稿'); await tap(c, '保存新版本');
  expect(banners(c, 'sage')).toContain('已保存修改');
  await tap(c, '编辑笔记'); await clickElement(c.querySelector(`button[aria-label="移除 ${MAT.title}"]`)!);
  expect(banners(c, 'sage')).toBe(''); expect(banners(c, 'amber')).toContain('未提交草稿');
});
it('MAN-483 · 保存中、409/500 与本机写失败不误报成功且不误清警告', async () => {
  let cur = noteOf(1);
  let mode: 'pending' | '409' = 'pending';
  let release!: (res: Response) => void;
  await using view = await open(() => {
    if (mode === 'pending') return new Promise<Response>(r => { release = r; });
    cur = noteOf(2);
    return Response.json({ error: 'conflict' }, { status: 409 });
  }, () => [cur]);
  const c = view.container;
  await tap(c, '编辑笔记'); await setField(c, 'input', '待提交'); await clickElement(qBtn(c, '保存新版本'));
  expect(banners(c, 'info')).toContain('正在保存'); expect(banners(c, 'sage')).toBe('');
  await act(async () => { release(Response.json({ error: 'fail' }, { status: 500 })); });
  await flushMicrotasks(8); expect(banners(c, 'danger')).toContain('操作暂时无法完成');
  await setField(c, 'input', '失败后再改');
  expect(banners(c, 'danger')).toContain('操作暂时无法完成');
  mode = '409'; await tap(c, '保存新版本');
  expect(banners(c, 'danger')).toContain('已在别处更新'); expect(banners(c, 'amber')).toContain('原笔记已有更新');
  await setField(c, 'input', '冲突后再改');
  expect(banners(c, 'danger')).toContain('已在别处更新'); expect(banners(c, 'sage')).toBe('');
  const key = 'mangekyo:note-draft:n1'; const prev = sessionStorage.getItem(key);
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => (k === key ? prev : null),
    setItem: () => { throw new Error('quota'); }, removeItem: () => {}, key: () => null,
    clear: () => {}, length: prev ? 1 : 0 });
  await setField(c, 'input', '本地写失败'); expect(banners(c, 'danger')).toContain('暂时无法在本标签页保留草稿');
  expect(banners(c, 'danger')).toContain('已在别处更新');
  expect(banners(c, 'amber')).not.toContain('已暂留本标签页');
});
it('MAN-483 · 恢复历史与新建成功后再次编辑立即撤下旧成功提示', async () => {
  let cur = noteOf(2);
  let created = false;
  await using view = await open(body => {
    if (body.restoreRev) {
      cur = noteOf(3, { title: '标题v1', markdown: '正文v1' });
      return Response.json({ id: 'n1', rev: 3 });
    }
    created = true;
    return Response.json({ id: 'n2', rev: 1 });
  }, () => (created ? [cur, noteOf(1, { id: 'n2', title: '新笔记' })] : [cur]));
  const c = view.container;
  await tap(c, '来源与历史记录'); await clickElement(qBtn(c, '预览历史 #1'));
  await click(qBtn(document.body, '确认恢复 #1'));
  expect(banners(c, 'sage')).toContain('已将历史 #1 恢复为第 3 版');
  await tap(c, '编辑笔记'); await setField(c, 'input', '恢复后再改');
  expect(banners(c, 'sage')).toBe('');
  await tap(c, '全部笔记'); await setField(c, 'input', '新笔记'); await setField(c, 'textarea', '新正文');
  await tap(c, '创建笔记');
  expect(banners(c, 'sage')).toContain('已创建笔记');
  await tap(c, '编辑笔记'); await setField(c, 'input', '新建后再改');
  expect(banners(c, 'sage')).toBe('');
});

// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped, setInputValue } from '../__tests__/dom-harness.ts';
import { createAuthSession, isAuthRequired, notifyAuthRequired } from '../api';
import { notifyAccessChange } from '../deletion-watermark';
import { CITE_TO_COMPANION_EVENT, type CompanionCitationPayload } from '../shell/AppShell';
import {
  clearPendingCompanionDraft, consumePendingCompanionDraft, OPEN_DESK_LENS_EVENT, type OpenDeskLensDetail,
} from '../shell/desk-lens-events';
import StudioCritiqueSurface from './StudioCritiqueSurface';
import { CreateProjectFormPanel, type CreateProjectForm } from './StudioCritiquePanels';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

type ProjectFixture = {
  rev: number;
  id: string;
  title: string;
  kind: 'essay' | 'code' | 'research' | 'project';
  stage: 'brief' | 'spine' | 'draft';
  brief: { goal: string };
  spine: { thesisOrGoal: string; structureNodes: string[] } | null;
  drafts: {
    version: number;
    body: string;
    critiqueLayer?: string;
    critiqueSource?: 'llm' | 'fallback';
    annotations: { id: string; layer: string; quote: string; observation: string; promptQuestion: string }[];
  }[];
  activeLens: 'reviewer' | 'layperson' | 'future_maintainer' | null;
  summaryMarkdown: string;
  allowedNextLayers?: string[];
  latestDiff: { summary: string } | null;
};

const makeProject = (patch: Partial<ProjectFixture> = {}): ProjectFixture => ({
  rev: 3, id: 'p1', title: '排序作品', kind: 'essay', stage: 'draft',
  brief: { goal: '主目标' }, spine: { thesisOrGoal: '核心主线', structureNodes: ['点一', '点二'] },
  drafts: [{ version: 0, body: '第一段正文。', annotations: [] }],
  activeLens: null, summaryMarkdown: '摘要', allowedNextLayers: ['macro'], latestDiff: null,
  ...patch,
});

const fetchLog: { url: string; init?: RequestInit | undefined }[] = [];
let reply: (url: string, init: RequestInit | undefined) => Response | Promise<Response> = () => json({}, 503);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  fetchLog.length = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    fetchLog.push({ url, init });
    return reply(url, init);
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const posts = () => fetchLog
  .filter(c => c.url.endsWith('/studio-critique/projects') && c.init?.method === 'POST')
  .map(c => JSON.parse(String(c.init?.body)) as Record<string, unknown>);
const byText = (root: ParentNode, text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes(text));
const tabs = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>('.sc-tabs [role=tab]')];

describe('StudioCritiqueSurface MAN-440 / MAN-441 / MAN-443', () => {
  it('MAN-440 展示读者视角追问并防错绑/旧请求晚到，区分本地检查与模型精评并支持手动重评', async () => {
    const p1 = makeProject({ id: 'p1', title: '稿件甲', rev: 3 });
    const p2 = makeProject({ id: 'p2', title: '无稿乙', rev: 1, stage: 'brief', spine: null, drafts: [] });
    const projects = [p1, p2];
    const slowLens = Promise.withResolvers<Response>();
    let lensCall = 0;
    let critiqueMode: 'unauth' | 'unknown' | 'llm' = 'unauth';
    reply = (url, init) => {
      if (url.includes('/curiosity/wilderness?')) return json({ notes: [], echo: null });
      if (url.endsWith('/studio-critique/projects') && !init?.method) return json({ projects });
      if (url.endsWith('/studio-critique/projects') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const target = projects.find(p => p.id === body.id)!;
        if (body.op === 'lens') {
          lensCall++;
          target.rev += 1;
          target.activeLens = body.lens as ProjectFixture['activeLens'];
          if (!target.drafts.length) return json({ project: { ...target } }, 201);
          if (lensCall === 1) return slowLens.promise;
          return json({
            project: { ...target }, skillSource: 'llm', degraded: false,
            readerLensNote: `LLM-NOTE-${body.lens}`, readerLensDraftVersion: 0, readerLens: body.lens,
          }, 201);
        }
        if (body.op === 'critique') {
          target.rev += 1;
          const layer = typeof body.layer === 'string' ? body.layer : 'macro';
          const isLlm = critiqueMode === 'llm';
          const ann = {
            id: isLlm ? `llm-${layer}-1` : `fallback-${layer}-1`, layer,
            quote: '第一段正文。', observation: isLlm ? '模型观察' : '本地观察', promptQuestion: '追问？',
          };
          target.drafts = [{
            ...target.drafts[0]!,
            critiqueLayer: layer,
            critiqueSource: isLlm ? 'llm' : 'fallback',
            annotations: [ann],
          }];
          target.allowedNextLayers = ['macro', 'meso'];
          return json({
            project: { ...target }, skillSource: isLlm ? 'llm' : 'fallback', degraded: !isLlm,
            ...(isLlm ? {} : { degradedCode: critiqueMode === 'unauth' ? 'not_authorized' : 'unknown' }),
          }, 201);
        }
      }
      return json({});
    };

    await using view = scoped(await mountComponent(<StudioCritiqueSurface />));
    const chips = () => [...view.container.querySelectorAll<HTMLButtonElement>('.m3-chip--interactive')];
    // Fire lens 1 (slow) then lens 2 immediately -> slow response must not overwrite newer lens note.
    await clickElement(chips()[0]!);
    await clickElement(chips()[1]!);
    await act(async () => {
      slowLens.resolve(json({
        project: { ...p1, rev: 4, activeLens: 'reviewer' }, skillSource: 'fallback', degraded: true,
        degradedCode: 'not_configured', readerLensNote: 'STALE-LENS-1',
        readerLensDraftVersion: 0, readerLens: 'reviewer',
      }, 201));
    });
    await flushMicrotasks(8);
    const lensCard = () => view.container.querySelector('[data-lens-source]');
    expect(lensCard()?.getAttribute('data-lens-source')).toBe('llm');
    expect(lensCard()?.textContent).toContain('LLM-NOTE-layperson');
    expect(lensCard()?.textContent).not.toContain('STALE-LENS-1');

    // Switch to draftless project -> previous project's note disappears, lens switch does not fabricate note.
    await clickElement(view.container.querySelectorAll('[aria-label="选择开放作品"] button')[1]!);
    expect(lensCard()).toBeNull();
    await clickElement(chips()[0]!);
    expect(lensCard()).toBeNull();

    // Back to p1 -> critique fallback (not_authorized -> settings link) -> unknown (no settings link) -> manual llm.
    await clickElement(view.container.querySelectorAll('[aria-label="选择开放作品"] button')[0]!);
    await clickElement(byText(view.container, '请求结构批注')!);
    expect(view.container.querySelector('[data-critique-source="fallback"]')).not.toBeNull();
    expect(view.container.querySelector('a[href="/me?section=models"]')).not.toBeNull();

    critiqueMode = 'unknown';
    await clickElement(byText(view.container, '重评结构批注')!);
    expect(view.container.querySelector('[data-critique-source="fallback"]')).not.toBeNull();
    expect(view.container.querySelector('a[href="/me?section=models"]')).toBeNull();

    critiqueMode = 'llm';
    await clickElement(byText(view.container, '重评结构批注')!);
    expect(view.container.querySelector('[data-critique-source="llm"]')).not.toBeNull();
    expect(p1.drafts).toHaveLength(1);

    // Server refresh updating critiqueSource to 'llm' overrides stale local 'fallback' cache.
    critiqueMode = 'unauth';
    await clickElement(byText(view.container, '请求段落批注')!);
    expect(view.container.querySelector('[data-critique-source="fallback"]')).not.toBeNull();
    expect(view.container.querySelector('a[href="/me?section=models"]')).not.toBeNull();
    p1.rev += 1;
    p1.drafts = [{
      ...p1.drafts[0]!,
      critiqueLayer: 'meso',
      critiqueSource: 'llm',
      annotations: [{
        id: 'llm-meso-remote', layer: 'meso',
        quote: '第一段正文。', observation: '远端模型观察', promptQuestion: '追问？',
      }],
    }];
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await flushMicrotasks(8);
    expect(view.container.querySelector('[data-critique-source="llm"]')).not.toBeNull();
    expect(view.container.querySelector('[data-critique-source="fallback"]')).toBeNull();
    expect(view.container.querySelector('a[href="/me?section=models"]')).toBeNull();
    expect(byText(view.container, '重评段落批注')).toBeUndefined();
  });

  it('MAN-441 支持四类作品与可编辑目标，不按标题猜类，取消/IME 不误写，同题写作与代码引导分轨', async () => {
    const projects: ProjectFixture[] = [];
    reply = (url, init) => {
      if (url.includes('/curiosity/wilderness?')) return json({ notes: [], echo: null });
      if (url.endsWith('/studio-critique/projects') && !init?.method) return json({ projects });
      if (url.endsWith('/studio-critique/projects') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const created = makeProject({
          id: `p-${projects.length + 1}`, rev: 1, title: String(body.title),
          kind: body.kind as ProjectFixture['kind'], stage: 'brief',
          brief: { goal: String(body.goal) }, spine: null, drafts: [],
        });
        projects.push(created);
        return json({ project: created }, 201);
      }
      return json({});
    };

    await using view = scoped(await mountComponent(<StudioCritiqueSurface />));
    await clickElement(byText(view.container, '新建作品')!);
    const titleInput = () => view.container.querySelector<HTMLInputElement>('input[aria-label="作品标题"]')!;
    const goalInput = () => view.container.querySelector<HTMLInputElement>('input[aria-label="作品目标"]')!;
    const kindBtn = (label: string) =>
      [...view.container.querySelectorAll<HTMLButtonElement>('[aria-label="作品类型"] button')]
        .find(b => b.textContent === label)!;

    // Typing code-like title does NOT auto-change kind; IME Enter & Escape cancel write nothing.
    await setInputValue(titleInput(), 'Python 快速排序');
    expect(kindBtn('写作').getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      titleInput().dispatchEvent(new Event('compositionstart', { bubbles: true }));
      titleInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      titleInput().dispatchEvent(new Event('compositionend', { bubbles: true }));
      titleInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(posts()).toHaveLength(0);

    // Create essay then code with identical title and custom goal.
    await clickElement(byText(view.container, '新建作品')!);
    await clickElement(view.container.querySelector('.sc-create-extra-toggle')!);
    const essayDefaultGoal = goalInput().value;
    expect(essayDefaultGoal.length).toBeGreaterThan(0);
    await setInputValue(titleInput(), '分治策略');
    await clickElement(byText(view.container, '确认创建')!);
    await clickElement(byText(view.container, '新建作品')!);
    await clickElement(kindBtn('代码'));
    await clickElement(view.container.querySelector('.sc-create-extra-toggle')!);
    expect(goalInput().value).not.toBe(essayDefaultGoal);
    await setInputValue(titleInput(), '分治策略');
    await setInputValue(goalInput(), '控制递归栈深度与边界');
    await clickElement(byText(view.container, '确认创建')!);

    expect(posts().map(p => ({ title: p.title, kind: p.kind, goal: p.goal }))).toEqual([
      { title: '分治策略', kind: 'essay', goal: essayDefaultGoal },
      { title: '分治策略', kind: 'code', goal: '控制递归栈深度与边界' },
    ]);
    // Active is code project -> spine editor & hint bind to code kind; switching back binds to essay.
    const editor = () => view.container.querySelector('#studio-editor');
    const spineHint = () => view.container.querySelector('#studio-spine-hint');
    const codeLabel = editor()?.getAttribute('aria-label');
    const codeHint = spineHint()?.textContent;
    expect(editor()?.getAttribute('data-project-kind')).toBe('code');
    expect(spineHint()?.getAttribute('data-project-kind')).toBe('code');
    await clickElement(view.container.querySelectorAll('[aria-label="选择开放作品"] button')[0]!);
    expect(editor()?.getAttribute('data-project-kind')).toBe('essay');
    expect(spineHint()?.getAttribute('data-project-kind')).toBe('essay');
    expect(editor()?.getAttribute('aria-label')).not.toBe(codeLabel);
    expect(spineHint()?.textContent).not.toBe(codeHint);
  });

  it('MAN-443 区分加载/真空态/首错/刷新失败并独立重试，保护未交稿、409 重读失败与撤权清态', async () => {
    let projStatus = 503;
    let wildStatus = 503;
    const p1 = makeProject({ id: 'p1', title: '一号', rev: 2 });
    const p2 = makeProject({ id: 'p2', title: '二号', rev: 2 });
    let projects: ProjectFixture[] = [p1, p2];
    let notes = [{ id: 'n1', topic: '灵感一', excerpt: '摘录' }];
    let postStatus = 409;
    const lateProj = Promise.withResolvers<Response>();
    let projGets = 0;

    reply = (url, init) => {
      if (url.endsWith('/studio-critique/projects') && !init?.method) {
        projGets++;
        if (projGets === 3) return lateProj.promise;
        return projStatus === 200 ? json({ projects }) : json({}, projStatus);
      }
      if (url.includes('/curiosity/wilderness?')) {
        return wildStatus === 200 ? json({ notes, echo: null }) : json({}, wildStatus);
      }
      if (url.endsWith('/studio-critique/projects') && init?.method === 'POST') {
        return json({}, postStatus);
      }
      return json({});
    };

    // Dual-side initial 503 -> neither shows true empty state.
    await using view = scoped(await mountComponent(<StudioCritiqueSurface />));
    expect(view.container.querySelector('[data-read-state="failed"]')).not.toBeNull();
    expect(view.container.querySelector('[data-empty-state="projects"]')).toBeNull();
    await clickElement(tabs(view.container)[1]!);
    expect(view.container.querySelector('[data-read-state="failed"]')).not.toBeNull();
    expect(view.container.querySelector('[data-empty-state="curiosity"]')).toBeNull();

    // Independent curiosity recovery while projects stay failed -> zero POSTs; empty array shows true empty state.
    wildStatus = 200;
    notes = [];
    await clickElement(byText(view.container, '重试读取灵感')!);
    expect(view.container.querySelector('[data-empty-state="curiosity"]')).not.toBeNull();
    expect(posts()).toHaveLength(0);

    // Independent projects recovery, then out-of-order late failure ignored.
    await clickElement(tabs(view.container)[0]!);
    projStatus = 200;
    await clickElement(byText(view.container, '重试读取作品')!);
    expect(view.container.querySelector('[data-read-state="failed"]')).toBeNull();
    expect(posts()).toHaveLength(0);

    // Edit second project, then refresh fails -> edit stays bound to p2 and stale banner shows.
    await clickElement(view.container.querySelectorAll('[aria-label="选择开放作品"] button')[1]!);
    await setInputValue(view.container.querySelector('#studio-editor')!, '二号未交修改');
    await act(async () => { window.dispatchEvent(new Event('focus')); }); // projGets === 3 (slow)
    projStatus = 503;
    await act(async () => { window.dispatchEvent(new Event('focus')); }); // projGets === 4 (503)
    expect(view.container.querySelector('[data-read-state="stale"]')).not.toBeNull();
    expect(view.container.querySelector<HTMLTextAreaElement>('#studio-editor')!.value).toBe('二号未交修改');
    await act(async () => { lateProj.resolve(json({ projects: [p1] })); });
    expect(view.container.querySelector<HTMLTextAreaElement>('#studio-editor')!.value).toBe('二号未交修改');

    // 409 followed by failed reload blocks submit; retry-read sends GET only and never POSTs.
    await clickElement(byText(view.container, '提交新稿')!);
    expect(byText(view.container, '提交合并稿')).toBeUndefined();
    const postCountBeforeRetry = posts().length;
    await clickElement(byText(view.container, '重试读取')!);
    expect(posts()).toHaveLength(postCountBeforeRetry);

    // Revocation clears stale snapshot completely and refuses to show old content when reload fails.
    await act(notifyAccessChange);
    expect(view.container.textContent).not.toContain('二号');
    expect(view.container.textContent).not.toContain('二号未交修改');
    await act(() => { notifyAuthRequired(); });
    expect(view.container.innerHTML).toBe('');
    if (isAuthRequired()) {
      reply = () => json({ authenticated: true, required: false });
      await act(async () => { await createAuthSession('reset'); });
    }
  });

  it('MAN-491 跳过回声同步清除父层状态，防切签闪回与迟到读取复活，失败可重试且不删抽屉原题', async () => {
    const p1 = makeProject({ id: 'p1', title: '紫藤散文', rev: 2 });
    const p2 = makeProject({ id: 'p2', title: '电磁笔记', rev: 2 });
    const echo1 = {
      sourceKind: 'open_question' as const, purpose: ['curiosity'] as const,
      noteId: '01J11111111111111111111111', rev: 1, topic: '紫藤为何向右缠绕', prompt: '旧日回声 · 紫藤为何向右缠绕',
    };
    const echo2 = {
      sourceKind: 'open_question' as const, purpose: ['curiosity'] as const,
      noteId: '01J22222222222222222222222', rev: 2, topic: '楞次定律与能量守恒', prompt: '旧日回声 · 楞次定律与能量守恒',
    };
    const notes = [
      { id: echo1.noteId, topic: echo1.topic, excerpt: '观察记录' },
      { id: echo2.noteId, topic: echo2.topic, excerpt: '' },
    ];
    let serverEcho: typeof echo1 | null = echo1;
    let dismissMode: 'fail' | 'pending' | 'ok' = 'fail';
    const pendingDismiss = Promise.withResolvers<Response>();
    const lateWilderness = Promise.withResolvers<Response>();
    let holdNextWilderness = false;
    const archivedBodies: Record<string, unknown>[] = [];

    reply = (url, init) => {
      if (url.endsWith('/studio-critique/projects') && !init?.method) return json({ projects: [p1, p2] });
      if (url.includes('/curiosity/wilderness?')) {
        if (holdNextWilderness) {
          holdNextWilderness = false;
          return lateWilderness.promise;
        }
        return json({ notes, echo: serverEcho });
      }
      if (url.endsWith('/curiosity/echo/dismiss') && init?.method === 'POST') {
        if (dismissMode === 'fail') return json({}, 503);
        if (dismissMode === 'pending') return pendingDismiss.promise;
        return json({ at: '2026-12-20T10:00:00.000Z' });
      }
      if (url.endsWith('/me/open-questions') && init?.method === 'POST') {
        archivedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return json({ state: 'done' }, 201);
      }
      return json({});
    };

    await using view = scoped(await mountComponent(<StudioCritiqueSurface />));
    await clickElement(tabs(view.container)[1]!);
    expect(view.container.querySelector('.curiosity-echo')).not.toBeNull();

    // Failure allows retry and does not suppress echo across tab round-trip.
    await clickElement(byText(view.container, '先留着')!);
    expect(view.container.querySelector('.curiosity-echo [role="alert"]')).not.toBeNull();
    await clickElement(tabs(view.container)[0]!);
    await clickElement(tabs(view.container)[1]!);
    expect(view.container.querySelector('.curiosity-echo [role="alert"]')).not.toBeNull();

    // Start a pre-dismiss GET, then click dismiss (pending) and switch tab away & back: no flashback.
    holdNextWilderness = true;
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    dismissMode = 'pending';
    await clickElement(byText(view.container, '先留着')!);
    await clickElement(tabs(view.container)[0]!);
    await clickElement(tabs(view.container)[1]!);
    expect(view.container.querySelector('.curiosity-echo')).toBeNull();

    // Dismiss resolves -> echo stays gone across tab round-trip; original question remains in drawer.
    serverEcho = null;
    await act(async () => { pendingDismiss.resolve(json({ at: '2026-12-20T10:00:00.000Z' })); });
    await flushMicrotasks(8);
    expect(view.container.querySelector('.curiosity-echo')).toBeNull();
    expect(view.container.textContent).toContain(echo1.topic);

    // Late pre-dismiss GET arriving with old echo must NOT resurrect it.
    await act(async () => { lateWilderness.resolve(json({ notes, echo: echo1 })); });
    await flushMicrotasks(8);
    expect(view.container.querySelector('.curiosity-echo')).toBeNull();

    // Project switch during cooldown keeps echo hidden; after server cooldown expires, fresh echo renders.
    await clickElement(tabs(view.container)[0]!);
    await clickElement(view.container.querySelectorAll('[aria-label="选择开放作品"] button')[1]!);
    await clickElement(tabs(view.container)[1]!);
    expect(view.container.querySelector('.curiosity-echo')).toBeNull();

    serverEcho = echo2;
    await clickElement(tabs(view.container)[0]!);
    await clickElement(view.container.querySelectorAll('[aria-label="选择开放作品"] button')[0]!);
    await clickElement(tabs(view.container)[1]!);
    expect(view.container.querySelector('.curiosity-echo')).not.toBeNull();

    // Title opt-in resets after one turn, and independent archive removes only that note.
    const optIn = view.container.querySelector<HTMLInputElement>('.curiosity-echo input[type="checkbox"]')!;
    await clickElement(optIn);
    expect(optIn.checked).toBe(true);
    await clickElement(byText(view.container, '和同伴聊两句')!);
    expect(optIn.checked).toBe(false);
    await clickElement(byText(view.container, '这个问题我想通了')!);
    expect(archivedBodies).toEqual([expect.objectContaining({ action: 'archive', id: echo2.noteId, expectedRev: 2 })]);
    expect(view.container.textContent).toContain(echo1.topic);
    expect(view.container.textContent).not.toContain(echo2.topic);
  });

  it('MAN-555 精修工作室长作品切换条支持多行展示、键盘可达并保留未交稿', async () => {
    const longTitle = '关于高二物理电磁感应综合题解题框架与常见误区系统梳理以及边界条件汇总';
    const projects = [
      makeProject({ id: 'p1', title: '一号短题', rev: 2 }),
      makeProject({ id: 'p2', title: longTitle, rev: 2 }),
      makeProject({ id: 'p3', title: '三号项目', rev: 2 }),
    ];
    reply = (url, init) => {
      if (url.endsWith('/studio-critique/projects') && !init?.method) return json({ projects });
      if (url.includes('/curiosity/wilderness?')) return json({ notes: [], echo: null });
      return json({});
    };

    await using view = scoped(await mountComponent(<StudioCritiqueSurface />));
    const switcher = view.container.querySelector<HTMLElement>('.sc-project-switcher')!;
    const buttons = [...switcher.querySelectorAll<HTMLButtonElement>('button[role="radio"]')];
    expect(buttons).toHaveLength(3);
    expect(buttons[1]!.textContent).toContain(longTitle);

    await setInputValue(view.container.querySelector('#studio-editor')!, '一号未交草稿');
    await act(async () => {
      buttons[0]!.focus();
      buttons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    expect(buttons[1]!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(buttons[1]);

    await act(async () => {
      buttons[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    });
    expect(buttons[2]!.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      buttons[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    });
    expect(buttons[0]!.getAttribute('aria-checked')).toBe('true');
    expect(buttons[0]!.textContent).toContain('未提交');
    expect(view.container.querySelector<HTMLTextAreaElement>('#studio-editor')!.value).toBe('一号未交草稿');
  });

  it('MAN-491 跳过在途遇项目列表失效不卡死 saving/saving_hidden，旧 GET 不复活且可刷新重试', async () => {
    const p1 = makeProject({ id: 'p1', title: '甲', rev: 1 });
    const p2 = makeProject({ id: 'p2', title: '乙', rev: 1 });
    const p3 = makeProject({ id: 'p3', title: '丙', rev: 1 });
    let projects = [p1, p2, p3];
    const mkEcho = (noteId: string, topic: string) => ({
      sourceKind: 'open_question' as const, purpose: ['curiosity'] as const, noteId, rev: 1, topic, prompt: topic,
    });
    const echo1 = mkEcho('01J33333333333333333333333', '回声一');
    const echo2 = mkEcho('01J44444444444444444444444', '回声二');
    let serverEcho: typeof echo1 | null = echo1;
    let dismissCalls = 0;
    let holdGet = false;
    const d1 = Promise.withResolvers<Response>();
    const d2 = Promise.withResolvers<Response>();
    const d3 = Promise.withResolvers<Response>();
    const staleGet = Promise.withResolvers<Response>();
    const settle = async (fn: () => void) => {
      await act(async () => { fn(); });
      await flushMicrotasks(8);
    };
    reply = (url, init) => {
      if (url.endsWith('/studio-critique/projects') && !init?.method) return json({ projects });
      if (url.includes('/curiosity/wilderness?')) {
        if (!holdGet) return json({ notes: [], echo: serverEcho });
        holdGet = false;
        return staleGet.promise;
      }
      if (url.endsWith('/curiosity/echo/dismiss') && init?.method === 'POST') {
        dismissCalls++;
        return dismissCalls === 1 ? d1.promise : dismissCalls === 2 ? d2.promise : d3.promise;
      }
      return json({});
    };

    await using view = scoped(await mountComponent(<StudioCritiqueSurface />));
    const dismissBtn = () => view.container.querySelectorAll<HTMLButtonElement>('.curiosity-echo button')[1];
    await clickElement(tabs(view.container)[1]!);
    await clickElement(dismissBtn()!);
    await clickElement(tabs(view.container)[0]!); // saving_hidden
    projects = [p1, p3];
    holdGet = true;
    await settle(() => { window.dispatchEvent(new Event('focus')); });
    await clickElement(tabs(view.container)[1]!);
    expect(view.container.querySelector('.sc-panel > [role="status"]')).toBeNull();
    await settle(() => { d1.resolve(json({ at: '2026-12-20T10:00:00.000Z' })); });
    await settle(() => { staleGet.resolve(json({ notes: [], echo: echo1 })); });
    expect(view.container.querySelector('.curiosity-echo')).toBeNull();

    serverEcho = echo2;
    await settle(() => { window.dispatchEvent(new Event('focus')); });
    expect(dismissBtn()?.disabled).toBe(false);
    await clickElement(dismissBtn()!); // saving (no tab switch)
    expect(dismissBtn()?.disabled).toBe(true);
    projects = [p1];
    await settle(() => { window.dispatchEvent(new Event('focus')); });
    expect(dismissBtn()?.disabled).toBe(false);
    await clickElement(dismissBtn()!); // retry while stale d2 is still in flight
    await settle(() => { d2.resolve(json({}, 503)); });
    expect(dismissBtn()?.disabled).toBe(true);
    expect(view.container.querySelector('.curiosity-echo [role="alert"]')).toBeNull();
    await settle(() => { d3.resolve(json({ at: '2026-12-20T10:05:00.000Z' })); });
    expect(dismissCalls).toBe(3);
    expect(view.container.querySelector('.curiosity-echo')).toBeNull();
  });

  it('新建作品保留三类芯片、折叠补充要求并支持一键呼出 Copilot 理思路', async () => {
    clearPendingCompanionDraft();
    reply = (url, init) => {
      if (url.endsWith('/studio-critique/projects') && !init?.method) return json({ projects: [] });
      if (url.includes('/curiosity/wilderness?')) return json({ notes: [], echo: null });
      return json({});
    };
    const cited: CompanionCitationPayload[] = [];
    const opened: OpenDeskLensDetail[] = [];
    const onCite = (e: Event) => cited.push((e as CustomEvent<CompanionCitationPayload>).detail);
    const onOpen = (e: Event) => opened.push((e as CustomEvent<OpenDeskLensDetail>).detail);
    window.addEventListener(CITE_TO_COMPANION_EVENT, onCite);
    window.addEventListener(OPEN_DESK_LENS_EVENT, onOpen);
    try {
      await using view = scoped(await mountComponent(<StudioCritiqueSurface />));
      await clickElement(byText(view.container, '新建作品')!);
      const extraToggle = () => view.container.querySelector<HTMLButtonElement>('.sc-create-extra-toggle')!;
      expect(extraToggle().getAttribute('aria-expanded')).toBe('false');
      expect(view.container.querySelector('input[aria-label="作品目标"]')).toBeNull();
      const kindBtns = [...view.container.querySelectorAll<HTMLButtonElement>('[aria-label="作品类型"] button')];
      expect(kindBtns.map(b => b.textContent)).toEqual(['写作', '代码', '研究', '项目']);
      const perspective = () => view.container.querySelector('.sc-create-perspective')?.textContent ?? '';
      const essayLens = perspective();
      await clickElement(kindBtns[1]!);
      expect(kindBtns[1]!.getAttribute('aria-checked')).toBe('true');
      expect(perspective()).not.toBe(essayLens);
      await clickElement(kindBtns[2]!);
      expect(kindBtns[2]!.getAttribute('aria-checked')).toBe('true');

      await clickElement(extraToggle());
      expect(extraToggle().getAttribute('aria-expanded')).toBe('true');
      const goalInput = () => view.container.querySelector<HTMLInputElement>('input[aria-label="作品目标"]');
      expect(goalInput()).not.toBeNull();
      await setInputValue(goalInput()!, '');
      expect(extraToggle().getAttribute('aria-expanded')).toBe('true');
      await setInputValue(goalInput()!, '聚');
      expect(goalInput()?.value).toBe('聚');
      expect(extraToggle().getAttribute('aria-expanded')).toBe('true');

      const titleInput = view.container.querySelector<HTMLInputElement>('input[aria-label="作品标题"]')!;
      await setInputValue(titleInput, '热力学第二定律反例辨析');
      await clickElement(byText(view.container, 'Copilot')!);
      const draft = consumePendingCompanionDraft();
      expect(draft?.topic).toBe('热力学第二定律反例辨析');
      expect(draft?.draft).toContain('热力学第二定律反例辨析');
      expect(cited.at(-1)).toMatchObject({ title: draft?.title, topic: '热力学第二定律反例辨析' });
      expect(opened.at(-1)?.slot).toBe('companion');
      expect(posts()).toHaveLength(0);
    } finally {
      window.removeEventListener(CITE_TO_COMPANION_EVENT, onCite);
      window.removeEventListener(OPEN_DESK_LENS_EVENT, onOpen);
      clearPendingCompanionDraft();
    }

    let formState: CreateProjectForm = { title: '热力学', kind: 'essay', goal: '默认目标', goalTouched: false };
    const noop = () => undefined;
    const renderPanel = (form: CreateProjectForm) => (
      <CreateProjectFormPanel
        form={form}
        creating={false}
        composing={false}
        canSubmit={Boolean(form.title.trim() && form.goal.trim())}
        onKindChange={noop}
        onTitleChange={noop}
        onGoalChange={goal => { formState = { ...formState, goal, goalTouched: true }; }}
        onCompositionStart={noop}
        onCompositionEnd={noop}
        onKeyDown={noop}
        onSubmit={noop}
        onCancel={noop}
      />
    );
    await using panel = scoped(await mountComponent(renderPanel(formState)));
    const toggle = () => panel.container.querySelector<HTMLButtonElement>('.sc-create-extra-toggle')!;
    const input = () => panel.container.querySelector<HTMLInputElement>('input[aria-label="作品目标"]');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(input()).toBeNull();
    formState = { ...formState, goal: '' };
    await panel.rerender(renderPanel(formState));
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(input()).not.toBeNull();
    await setInputValue(input()!, '聚');
    await panel.rerender(renderPanel(formState));
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(input()?.value).toBe('聚');
  });
});

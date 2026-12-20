// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped, setInputValue } from '../__tests__/dom-harness.ts';
import { notifyAuthRequired } from '../api';
import { notifyAccessChange } from '../deletion-watermark';
import StudioCritiqueSurface from './StudioCritiqueSurface';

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
    const essayDefaultGoal = goalInput().value;
    expect(essayDefaultGoal.length).toBeGreaterThan(0);
    await setInputValue(titleInput(), '分治策略');
    await clickElement(byText(view.container, '确认创建')!);
    await clickElement(byText(view.container, '新建作品')!);
    await clickElement(kindBtn('代码'));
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
  });
});

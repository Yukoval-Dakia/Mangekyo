// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clickElement, flushMicrotasks, mountComponent, pressKey, scoped, setInputValue,
} from './__tests__/dom-harness.ts';
import { SaveCuriosity } from './CuriosityEcho';
import { ConceptEvolutionCard } from './knowledge-graph/ConceptEvolutionCard';
import type { ConceptEvolutionCompression } from './knowledge-graph/types';
import { Organizer } from './organizer';
import { CITE_TO_COMPANION_EVENT, type CompanionCitationPayload } from './shell/AppShell';
import {
  clearPendingCompanionDraft, consumePendingCompanionDraft, OPEN_DESK_LENS_EVENT, type OpenDeskLensDetail,
} from './shell/desk-lens-events';
import StudioTextbooks from './textbook/StudioTextbooks';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let reply: (url: string, init: RequestInit | undefined) => Response | Promise<Response> = () => json({});
let cited: CompanionCitationPayload[] = [];
let opened: OpenDeskLensDetail[] = [];
const onCite = (e: Event) => cited.push((e as CustomEvent<CompanionCitationPayload>).detail);
const onOpen = (e: Event) => opened.push((e as CustomEvent<OpenDeskLensDetail>).detail);
const findBtn = (root: ParentNode, text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes(text))!;

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); history.replaceState(null, '', '/');
  clearPendingCompanionDraft(); cited = []; opened = []; reply = () => json({});
  window.addEventListener(CITE_TO_COMPANION_EVENT, onCite);
  window.addEventListener(OPEN_DESK_LENS_EVENT, onOpen);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
    reply(String(input instanceof Request ? input.url : input), init));
});

afterEach(() => {
  window.removeEventListener(CITE_TO_COMPANION_EVENT, onCite);
  window.removeEventListener(OPEN_DESK_LENS_EVENT, onOpen);
  clearPendingCompanionDraft(); vi.restoreAllMocks();
});

describe('Wave 3 去表单化交互行为', () => {
  it('CuriosityEcho 核对窗默认折叠空补充框、按需展开，有 notes 时自动展开且清空后收起', async () => {
    await using emptyView = scoped(await mountComponent(<SaveCuriosity text={'为什么光速不变\uD800'} />));
    await clickElement(emptyView.container.querySelector('button')!);
    expect(emptyView.container.querySelectorAll('textarea')).toHaveLength(1);
    const toggle = emptyView.container.querySelector<HTMLButtonElement>('.curiosity-notes-toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await clickElement(toggle);
    expect(emptyView.container.querySelectorAll('textarea')).toHaveLength(2);

    await using filledView = scoped(await mountComponent(
      <SaveCuriosity text={`${'背景摘录\n'.repeat(300)}\n为什么熵增加不可逆？`} />,
    ));
    await clickElement(filledView.container.querySelector('button')!);
    const fields = () => [...filledView.container.querySelectorAll('textarea')];
    expect(fields()).toHaveLength(2);
    expect(fields()[1]!.value).toContain('背景摘录');
    await clickElement(findBtn(filledView.container, '清空补充'));
    expect(fields()).toHaveLength(1);
    expect(filledView.container.querySelector('.curiosity-notes-toggle')).not.toBeNull();
  });

  it('StudioTextbooks 意图卡片支持主题芯片、Copilot 联动、速查提交与 busy 态禁用', async () => {
    const created: Record<string, unknown>[] = [];
    const generated: Record<string, unknown>[] = [];
    const pendingGen = Promise.withResolvers<Response>();
    reply = (url, init) => {
      if (url.includes('/textbooks?shelf=1')) {
        return json({ pages: [], enabled: true, recommendedTopics: [{ id: 'c-1', title: '拉格朗日中值定理' }] });
      }
      if (url.includes('/durable-jobs')) return json({ jobs: [] });
      if (url.endsWith('/textbooks') && init?.method === 'POST') {
        created.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return json({ id: 'tb-new' }, 201);
      }
      if (url.endsWith('/jobs') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { input?: Record<string, unknown> };
        if (body.input) generated.push(body.input);
        return pendingGen.promise;
      }
      return json({});
    };

    await using view = scoped(await mountComponent(<StudioTextbooks editor={false} active={false} />));
    await flushMicrotasks(6);
    const input = view.container.querySelector<HTMLInputElement>('.tb-intent-input')!;
    const chips = () => [...view.container.querySelectorAll<HTMLButtonElement>('.tb-intent-chips button')];
    const shapes = () => [...view.container.querySelectorAll<HTMLButtonElement>('[aria-label="章节形态"] button')];
    expect(chips().length).toBeGreaterThanOrEqual(4);
    await clickElement(chips()[0]!);
    expect(input.value).toBe('拉格朗日中值定理');

    await clickElement(findBtn(view.container, 'Copilot'));
    const draft = consumePendingCompanionDraft();
    expect(draft?.topic).toBe('拉格朗日中值定理');
    expect(draft?.draft).toContain('拉格朗日中值定理');
    expect(cited.at(-1)?.topic).toBe('拉格朗日中值定理');
    expect(opened.at(-1)?.slot).toBe('companion');

    await clickElement(chips().at(-1)!);
    await setInputValue(input, '电磁感应速记框架');
    const submitBtn = view.container.querySelector<HTMLButtonElement>('.tb-intent-actions button[type="submit"]')!;
    await clickElement(submitBtn);
    await flushMicrotasks(6);
    expect((created[0]?.page as { title?: string })?.title).toBe('电磁感应速记框架');

    await using genView = scoped(await mountComponent(<StudioTextbooks editor={false} active={false} />));
    await flushMicrotasks(6);
    const gInput = genView.container.querySelector<HTMLInputElement>('.tb-intent-input')!;
    const gChips = () => [...genView.container.querySelectorAll<HTMLButtonElement>('.tb-intent-chips button')];
    const gShapes = () => [...genView.container.querySelectorAll<HTMLButtonElement>('[aria-label="章节形态"] button')];
    await clickElement(gChips()[0]!);
    await clickElement(gShapes()[1]!);
    expect(gShapes()[1]!.getAttribute('aria-checked')).toBe('true');
    await clickElement(genView.container.querySelector<HTMLButtonElement>('.tb-intent-actions button[type="submit"]')!);
    await flushMicrotasks(6);
    expect(generated[0]).toMatchObject({ topic: '拉格朗日中值定理', mode: 'cheatsheet' });
    expect(generated[0]?.conceptId).toBeUndefined();
    expect(gChips().every(b => b.disabled && b.getAttribute('aria-disabled') === 'true')).toBe(true);
    expect(gShapes().every(b => b.disabled)).toBe(true);
    await clickElement(gChips()[1]!);
    await clickElement(gShapes()[0]!);
    expect(gInput.value).toBe('拉格朗日中值定理');
    pendingGen.resolve(json({ error: 'cancelled' }, 400));
    await flushMicrotasks(6);
  });

  it('Organizer 免填标题直存、保护正负号首句、标签取消保缩进与 IME ⌘+Enter 防误提交', async () => {
    const saved: Record<string, unknown>[] = [];
    reply = (url, init) => {
      if (url.endsWith('/organizer') && !init?.method) return json({ notes: [] });
      if (url.endsWith('/organizer/notes') && init?.method === 'POST') {
        saved.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return json({ id: `note-${saved.length}`, rev: 1 }, 201);
      }
      return json({});
    };
    await using view = scoped(await mountComponent(<Organizer materials={[]} />));
    await flushMicrotasks(6);
    const box = view.container.querySelector<HTMLTextAreaElement>('.organizer-quick-input')!;
    const saveBtn = view.container.querySelector<HTMLButtonElement>('.organizer-editor-actions .primary-button')!;
    const metaChips = () => [...view.container.querySelectorAll<HTMLButtonElement>('.organizer-meta-chips .m3-chip')];
    expect(saveBtn.disabled).toBe(true);
    expect(view.container.querySelector('input[aria-label="笔记标题"]')).toBeNull();

    await setInputValue(box, '楞次定律的核心是阻碍磁通量变化而非阻止');
    expect(saveBtn.disabled).toBe(false);
    await clickElement(metaChips()[0]!);
    expect(box.value).toContain('#易错点');
    await clickElement(findBtn(view.container, '自定义标题'));
    const titleInput = view.container.querySelector<HTMLInputElement>('input[aria-label="笔记标题"]')!;
    for (const [md, expected] of [
      ['2026年高考压轴题', '2026年高考压轴题'], ['-3.5 < x < 2', '-3.5 < x < 2'],
      ['+5V 供电不稳定', '+5V 供电不稳定'], ['3.14159 是圆周率', '3.14159 是圆周率'],
      ['## > - 1. 嵌套标题', '嵌套标题'],
    ] as const) {
      await setInputValue(box, md);
      expect(titleInput.placeholder).toBe(expected);
    }

    const indented = '首段说明\n\n    const x = -3.5;\n      return x;';
    await setInputValue(box, indented);
    await clickElement(metaChips()[0]!);
    expect(box.value).toBe(`${indented}\n#易错点`);
    await clickElement(metaChips()[0]!);
    expect(box.value).toBe(indented);
    await setInputValue(box, '  - 含标签行 #易错点\n\n    keepIndent();');
    await clickElement(metaChips()[0]!);
    expect(box.value).toBe('  - 含标签行\n\n    keepIndent();');

    await setInputValue(box, '-3.5 < x < 2\n\n    verify();');
    await clickElement(metaChips()[0]!);
    await clickElement(view.container.querySelector<HTMLButtonElement>('.organizer-editor-actions .tonal-button')!);
    expect(consumePendingCompanionDraft()?.topic).toContain('-3.5');
    expect(cited.at(-1)?.text).toContain('-3.5');
    expect(opened.at(-1)?.slot).toBe('companion');
    await pressKey(box, 'Enter', { metaKey: true, isComposing: true });
    await pressKey(box, 'Enter', { ctrlKey: true, keyCode: 229 });
    await flushMicrotasks(4);
    expect(saved).toHaveLength(0);
    await pressKey(box, 'Enter', { metaKey: true });
    await flushMicrotasks(6);
    expect(saved[0]).toMatchObject({ title: '-3.5 < x < 2', markdown: expect.stringContaining('#易错点') });
  });

  it('ConceptEvolutionCard 快捷演进芯片支持直达 Copilot 与微调框起手填充', async () => {
    const card: Extract<ConceptEvolutionCompression, { mode: 'compressed' }> = {
      mode: 'compressed',
      idea: {
        text: null, canEditInPlace: true,
        target: { id: 'tb-1', title: '极值与拐点', kind: 'textbook', blockId: 'b-1', rev: 1 },
      },
      steps: [{ kind: 'scope', month: '2026-12', text: '注意闭区间端点', refs: [] }],
      active: [], settled: [],
    };
    reply = () => json({ id: 'tb-1', rev: 1, title: '极值与拐点', blocks: [] });
    await using view = scoped(await mountComponent(
      <ConceptEvolutionCard card={card} onNavigate={undefined} onSaved={undefined} />,
    ));
    const viewChips = [...view.container.querySelectorAll<HTMLButtonElement>('.kg-evolution-intents button')];
    expect(viewChips).toHaveLength(3);
    await clickElement(viewChips[1]!);
    expect(consumePendingCompanionDraft()?.topic).toBe('极值与拐点');
    expect(cited.at(-1)?.text).toContain('注意闭区间端点');
    expect(opened.at(-1)?.slot).toBe('companion');

    await clickElement(findBtn(view.container, '微调'));
    const pinInput = view.container.querySelector<HTMLInputElement>('input[aria-label="微调我的理解"]')!;
    expect(pinInput.value).toBe('');
    await clickElement(view.container.querySelectorAll<HTMLButtonElement>('.kg-evolution-intents button')[2]!);
    expect(pinInput.value.length).toBeGreaterThan(0);
    await clickElement(findBtn(view.container, 'Copilot'));
    expect(consumePendingCompanionDraft()?.topic).toBe('极值与拐点');
  });
});

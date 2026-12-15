// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue, type MountedHarness } from '../__tests__/dom-harness';
import { TurnArtifact } from '../presentation/TurnArtifact';
import type { ArtifactSnapshotV1 } from '../presentation/session-artifacts';
import * as transport from '../api';
import { exploreCuriosity } from '../CuriosityEcho';
import { CompanionCorePane, UnifiedDeskLens, type UnifiedDeskLensProps } from './DeskLens';
import StudioCritiqueSurface from '../studio-critique/StudioCritiqueSurface';
import { CARE_PAUSE_CHANGED_EVENT } from './care-pause';
import { OPEN_DESK_LENS_EVENT, type DeskLensSlot } from './desk-lens-events';

const evidence = {
  title: '碰撞错题',
  conceptId: 'c/1',
  conceptTitle: '动量守恒',
  paperId: 'p/1',
  mistakeSummary: '没有检查外力',
  anchorText: '合外力为零',
  summary: '先选取系统',
};

function lensProps(): UnifiedDeskLensProps {
  return {
    open: true,
    slot: 'backtrace',
    route: '/today',
    pageLabel: '今天',
    settings: {
      activeProviderId: 'p1', model: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1/v1',
      reasoningEffort: 'low', hasKey: true, hasExaKey: false, allowSearch: false, mcpServers: [], providers: [],
    },
    chats: { data: [], error: false, reload: vi.fn() },
    onSlotChange: vi.fn(),
    onNavigate: vi.fn(),
    onClose: vi.fn(),
    onOpenSettings: vi.fn(),
    onNavigateOriginal: vi.fn(),
    onReturnNavigate: vi.fn(),
    onAskFromBacktrace: vi.fn(),
    onInspectBacktraceReference: vi.fn(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

const scoped = (view: MountedHarness) => ({ ...view, [Symbol.asyncDispose]: view.unmount });

function button(panel: Element, text: string) {
  return [...panel.querySelectorAll('button')].find(item => item.textContent === text)!;
}

it('MAN-437 过期稿保留输入，核对后仍按所见修订写入，再冲突须重新核对', async () => {
  const writes: object[] = [];
  let rev = 3;
  vi.spyOn(transport, 'api').mockImplementation(async (path, init) => {
    if (!path.endsWith('/projects')) return {};
    if (init?.body) {
      writes.push(init.body);
      rev++;
      throw new transport.ApiError(409);
    }
    return { projects: [{
      id: 'A', title: 'A', rev, stage: 'draft', brief: { goal: 'goal' }, summaryMarkdown: '',
      drafts: [{ version: rev - 3, body: String(rev), annotations: [] }],
    }] };
  });
  await using view = scoped(await mountComponent(<StudioCritiqueSurface />));
  const field = view.container.querySelector('textarea')!;
  const save = () => view.container.querySelector<HTMLButtonElement>('.pressure-editor + div .m3-btn--filled')!;
  const check = () => view.container.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  await setInputValue(field, 'local');
  await clickElement(save());
  expect(field.value).toBe('local');
  expect(view.container.querySelector<HTMLTextAreaElement>('textarea[readonly]')?.value).toBe('4');
  expect(save().disabled).toBe(true);
  await clickElement(check());
  await setInputValue(field, 'local + 4');
  await clickElement(save());
  expect(writes).toEqual([
    { op: 'draft', id: 'A', expectedRev: 3, body: 'local' },
    { op: 'draft', id: 'A', expectedRev: 4, body: 'local + 4' },
  ]);
  expect(check().checked).toBe(false);
  expect(field.value).toBe('local + 4');
  expect(view.container.querySelectorAll('.sc-history')).toHaveLength(1);
});

it('MAN-438 接写旧版只改本件，刷新保留输入及起稿修订，重新认证清空未交稿', async () => {
  const writes: object[] = [];
  let rev = 4;
  vi.spyOn(transport, 'api').mockImplementation(async (path, init) => {
    if (!path.endsWith('/projects')) return {};
    if (init?.body) writes.push(init.body);
    return { projects: ['A', 'B'].map(id => ({
      id, title: id, rev, stage: 'draft', brief: { goal: id }, summaryMarkdown: '',
      drafts: [0, 1].map(version => ({ version, body: id + version, annotations: [] })),
    })) };
  });
  await using view = scoped(await mountComponent(<StudioCritiqueSurface />));
  const field = () => view.container.querySelector('textarea')!;
  const resume = () => view.container.querySelector<HTMLButtonElement>('.sc-history button')!;
  const pick = (index: number) => clickElement(view.container.querySelectorAll('[role=radio]')[index]!);
  await setInputValue(view.container.querySelector('select')!, '0');
  expect(field().value).toBe('A1');
  await clickElement(resume());
  expect(field().value).toBe('A0');
  await setInputValue(field(), 'edited');
  await pick(1);
  expect(field().value).toBe('B1');
  rev++;
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await pick(0);
  expect(resume().disabled).toBe(true);
  expect(field().value).toBe('edited');
  expect(writes).toEqual([]);
  await clickElement(view.container.querySelector('.pressure-editor + div .m3-btn--filled')!);
  expect(writes).toEqual([{ op: 'draft', id: 'A', expectedRev: 4, body: 'edited' }]);
  await act(async () => { window.dispatchEvent(new Event(transport.AUTH_RESTORED_EVENT)); });
  expect(field().value).toBe('A1');
});

it('MAN-400 演练切页和照护变更只刷新建议，求助只打开同伴槽', async () => {
  let blockedReason: string | null = null;
  const api = vi.spyOn(transport, 'api').mockImplementation(async path => path.startsWith('/learner/autonomy-readiness?timeZone=') ? {
    decision: { calmLabel: '带练' }, craftFirst: { enabled: false }, selfCheckLens: [],
    soloFlight: { state: blockedReason ? 'blocked' : 'candidate', blockedReason },
  } : {});
  const view = await mountComponent(<StudioCritiqueSurface />);
  const open = vi.fn();
  window.addEventListener(OPEN_DESK_LENS_EVENT, open);
  try {
    const tabs = view.container.querySelectorAll('[role=tab]');
    const status = () => view.container.querySelector('[role=status]')?.textContent;
    await clickElement(tabs[2]!);
    expect(status()).toContain('带练');
    await clickElement(tabs[0]!);
    blockedReason = 'tired_night';
    await clickElement(tabs[2]!);
    expect(status()).toContain('夜间');
    blockedReason = 'care_paused';
    await act(async () => { window.dispatchEvent(new CustomEvent(CARE_PAUSE_CHANGED_EVENT, { detail: true })); });
    expect(status()).toContain('照护');
    expect(open).not.toHaveBeenCalled();
    const actions = view.container.querySelectorAll('.sc-panel button');
    expect(actions).toHaveLength(1);
    await clickElement(actions[0]!);
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: { slot: 'companion' } }));
    expect(api.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
  } finally {
    window.removeEventListener(OPEN_DESK_LENS_EVENT, open);
    await view.unmount();
  }
});

it('MAN-381 提交提示和按钮共同遵循宿主授权，本地探索没有提交入口', async () => {
  const snapshot: ArtifactSnapshotV1 = {
    version: 1, sessionId: 's', turnId: 't', mountId: 'm', viewSeq: 1, stateRev: 0,
    saved: [], commandId: null, submitted: false, predicting: false, prediction: null, unavailable: {},
    view: { version: 1, id: 'demo', revision: 'r1', title: '比例', fallback: '观察读数',
      sections: [{ id: 'main', layout: 'stack', title: '读数', nodes: [
        { kind: 'range', id: 'scale', label: '比例', unit: '倍', values: [1, 2], initial: 0 },
        { kind: 'action', id: 'send', label: '提交', intent: 'submit', inputs: ['scale'] },
      ] }] },
  };
  const render = (s: ArtifactSnapshotV1) => <TurnArtifact snapshot={s} apply={vi.fn()} />;
  await using view = scoped(await mountComponent(render(snapshot)));
  const submit = () => view.container.querySelector<HTMLButtonElement>('.artifact-controls .primary-button');
  const hint = () => view.container.querySelector('.artifact-role-hint');
  expect(submit()?.disabled).toBe(false);
  expect(hint()).toBeTruthy();
  await view.rerender(render({ ...snapshot, unavailable: { send: 'locked' } }));
  expect(submit()?.disabled).toBe(true);
  expect(hint()).toBeNull();
  if (snapshot.view.version !== 1) throw Error();
  const section = snapshot.view.sections[0]!;
  await view.rerender(render({ ...snapshot, viewSeq: 2, view: { ...snapshot.view,
    sections: [{ ...section, nodes: section.nodes.slice(0, 1) }] } }));
  expect(view.container.querySelector('input[type=range]')).toBeTruthy();
  expect(submit()).toBeNull();
  expect(hint()).toBeNull();
});

it.each(['page', 'lens'] as const)('MAN-354 %s 在 ask_learner 待答时保留活动徽章和用户原文', async mode => {
  const session: transport.Session = {
    id: 'session', currentTurnId: 't1', caseId: 'companion', status: 'pending', turns: [],
    pendingAnswer: '[活动：我来教同伴]\n我来讲讲化学平衡移动',
  };
  const prompt = {
    checkId: 'probe', promptMkx: '<InputSlot inputKind="text" label="你的判断" bindSlot="s"/>', fallback: '升温会怎样？',
    slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }], skippable: false,
  };
  const stream = Object.assign(new EventTarget(), { close() {} });
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(stream as unknown as EventSource);
  vi.spyOn(transport, 'api').mockResolvedValue(session);
  vi.spyOn(transport, 'apiFetch').mockResolvedValue(new Response('{}'));
  await using view = scoped(await mountComponent(<CompanionCorePane mode={mode} settings={lensProps().settings} initial={session} />));
  await act(async () => {
    const progress = { session, phase: 'checking' };
    stream.dispatchEvent(new MessageEvent('progress', { lastEventId: 't1:1', data: JSON.stringify(progress) }));
    stream.dispatchEvent(new MessageEvent('interaction_prompt', { lastEventId: 't1:1', data: JSON.stringify({ ...progress, prompt }) }));
  });
  expect(view.container.querySelector('.mkx-interaction')).toBeTruthy();
  const turn = view.container.querySelector('.chat-thread > li, .drawer-thread > li');
  expect(turn?.className).toBe(mode === 'page' ? 'turn' : 'drawer-turn');
  expect(turn?.querySelector('span')?.textContent).toBe(mode === 'page' ? '你 · 我来教同伴' : '我来教同伴');
  expect(turn?.querySelector('p')?.textContent).toBe('我来讲讲化学平衡移动');
  expect(view.container.textContent).not.toContain('[活动：我来教同伴]');
});

it('双轨溯源从空槽更新为两条证据，跳转编码标识，提问和预览保留完整上下文', async () => {
  vi.spyOn(transport, 'api').mockResolvedValue({});
  const props = lensProps();
  await using view = scoped(await mountComponent(<UnifiedDeskLens {...props} />));
  const panel = view.container.querySelector('[role=tabpanel][aria-label="来源对照"]')!;
  expect(panel.textContent).toContain('来源对照');
  expect(panel.querySelector('button')).toBeNull();
  await view.rerender(<UnifiedDeskLens {...props} backtrace={evidence} />);
  expect(panel.querySelector('[aria-label="错题与作答轨"]')?.textContent).toContain(evidence.mistakeSummary);
  expect(panel.querySelector('blockquote')?.textContent).toBe(evidence.anchorText);
  expect(panel.querySelector('[aria-label="教材与概念轨"]')?.textContent).toContain(evidence.summary);
  await clickElement(button(panel, '带着来源问同伴'));
  await clickElement(button(panel, '在参考槽预览'));
  expect(props.onAskFromBacktrace).toHaveBeenCalledWith(evidence);
  expect(props.onInspectBacktraceReference).toHaveBeenCalledWith(evidence);
  await clickElement(button(panel, '跳至教材概念 ↗'));
  await clickElement(button(panel, '打开原卷'));
  expect(props.onNavigate).toHaveBeenNthCalledWith(1, '/materials?concept=c%2F1');
  expect(props.onNavigate).toHaveBeenNthCalledWith(2, '/papers/p%2F1');
});

it('MAN-399 窄屏首次探索绑定单轮引用，换题和普通引用隔离草稿', async () => {
  const api = vi.spyOn(transport, 'api').mockResolvedValue({});
  vi.spyOn(window, 'matchMedia').mockReturnValue(Object.assign(new EventTarget(), { matches: false }) as MediaQueryList);
  transport.remember('draft:drawer:new', 'draft');
  exploreCuriosity({ topic: 'alpha' }, 'source');
  const props = lensProps();
  await using view = scoped(await mountComponent(<UnifiedDeskLens {...props} slot="companion" />));
  const form = () => document.querySelector<HTMLFormElement>('.companion-drawer-composer')!;
  const quote = () => form().querySelector('.companion-quote-chip')?.textContent;
  expect(quote()).toContain('alpha');
  expect(quote()).toContain('source');
  expect(form().dataset.purposeMode).toBe('turn_only');
  expect(form().querySelector('textarea')!.value).toBe('');
  await setInputValue(form().querySelector('textarea')!, 'private');
  await act(() => exploreCuriosity({ topic: 'beta' }));
  expect(quote()).toContain('beta');
  expect(quote()).not.toContain('source');
  expect(quote()).not.toContain('alpha');
  await view.rerender(<UnifiedDeskLens {...props} slot="companion" pendingCitation={{ seq: 1, title: 'ref', text: 'gamma' }} />);
  expect(quote()).toContain('gamma');
  expect(form().dataset.purposeMode).toBeUndefined();
  expect(form().querySelector('textarea')!.value).toBe('draft');
  expect(api.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
});

it('切槽保留同伴输入，溯源引用可解除聚焦、移除，重复序号不重新插入', async () => {
  const api = vi.spyOn(transport, 'api').mockResolvedValue({});
  const props = lensProps();
  function Lens() {
    const [slot, setSlot] = useState<DeskLensSlot>('companion');
    const [citation, setCitation] = useState<UnifiedDeskLensProps['pendingCitation']>();
    return <UnifiedDeskLens {...props} slot={slot} onSlotChange={setSlot} backtrace={evidence}
      pendingCitation={citation && { ...citation }} onAskFromBacktrace={payload => {
        setCitation({ title: payload.title, text: payload.mistakeSummary!, seq: 1 });
        setSlot('companion');
      }} />;
  }
  await using view = scoped(await mountComponent(<Lens />));
  const tabs = view.container.querySelector('[role=tablist][aria-label="同伴侧栏选项"]')!;
  const panel = view.container.querySelector<HTMLElement>('[role=tabpanel][aria-label="同伴"]')!;
  const draft = panel.querySelector('textarea')!;
  await setInputValue(draft, '怎么选系统？');
  await clickElement(button(tabs, '参考材料'));
  expect(panel.hidden).toBe(true);
  expect(button(tabs, '参考材料').getAttribute('aria-selected')).toBe('true');
  await clickElement(button(tabs, '来源对照'));
  await clickElement(button(view.container, '带着来源问同伴'));
  expect(panel.hidden).toBe(false);
  expect(button(tabs, '同伴').getAttribute('aria-selected')).toBe('true');
  expect(panel.querySelector('textarea')).toBe(draft);
  expect(draft.value).toBe('怎么选系统？');
  expect(panel.textContent).toContain('聚焦：碰撞错题');
  expect(panel.querySelector('.companion-quote-chip')?.textContent).toContain(evidence.mistakeSummary);
  await clickElement(panel.querySelector('[aria-label="取消聚焦"]')!);
  expect(panel.textContent).toContain('当前：今天');
  await clickElement(panel.querySelector('[aria-label="移除引用"]')!);
  await clickElement(button(tabs, '来源对照'));
  await clickElement(button(tabs, '同伴'));
  expect(panel.querySelector('.companion-quote-chip')).toBeNull();
  expect(draft.value).toBe('怎么选系统？');
  for (const [, options] of api.mock.calls) {
    expect(options?.method ?? 'GET').toBe('GET');
  }
});

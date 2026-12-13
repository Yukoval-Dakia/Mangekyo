// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness';
import * as transport from '../api';
import { CompanionLensSlot } from '../shell/DeskLens';
import { clearPendingCompanionBacktrace } from '../shell/desk-lens-events';
import { MotifFooter } from '../textbook/MotifFooter';
import { MotifConstellationPanel } from './MotifContrastWidgets';

const edgeId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const turnId = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const card = {
  motifKey: 'one', edgeIds: [edgeId], sharedSkeleton: '指数趋近稳态', analogyBreakdown: '激素存在饱和阈值',
  disciplines: ['物理', '生物'],
  members: [
    { nodeId: 'phy', title: '电容充电', discipline: '物理', evidenceSummary: '本人笔记' },
    { nodeId: 'bio', title: '血糖调节', discipline: '生物', evidenceSummary: '独立作答' },
  ],
};
const note = '受体饱和后，提高激素浓度也不能按比例增强响应。';
const offer = {
  edgeId, day: '2026-12-09', title: '拆类比边界', prompt: 'boundary-probe\n失效参考：' + card.analogyBreakdown,
  skeletonLine: '共享骨架：' + card.sharedSkeleton, inviteLine: '试着举个反例。',
};
const settings: transport.Settings = {
  activeProviderId: 'p', model: 'test', protocol: 'openai', baseUrl: 'http://localhost', reasoningEffort: 'low',
  hasKey: true, hasExaKey: false, allowSearch: false, mcpServers: [], providers: [],
};
const button = (root: Element, label: string) => [...root.querySelectorAll('button')].find(b => b.textContent?.includes(label));
const lens = <CompanionLensSlot open route="/materials" pageLabel="材料" settings={settings}
  chats={{ data: [], error: false, reload() {} }} onOpenCompanion={() => {}} onOpenSettings={() => {}} />;
const panel = <MotifConstellationPanel motifs={[card]} />;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearPendingCompanionBacktrace();
  localStorage.clear();
});

function mockStudio(revoked = false) {
  let canOffer = true;
  let saved = false;
  vi.stubGlobal('IntersectionObserver', undefined);
  const events = Object.assign(new EventTarget(), { close: vi.fn() });
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(events as unknown as EventSource);
  return vi.spyOn(transport, 'api').mockImplementation(async (path, options) => {
    if (path.includes('motif-notes')) return {
      pairs: [{ edgeId, members: card.members }], notes: saved ? [{ id: 'proof', edgeId, text: note }] : [], canOffer,
    };
    if (path.endsWith('motif-prompt')) {
      canOffer = false;
      return offer;
    }
    if (path.endsWith('motif-probe')) {
      if (revoked) throw new Error('撤权');
      return offer;
    }
    if (path === '/sessions') {
      const answer = (options?.body as { question: string }).question;
      return {
        id: turnId, currentTurnId: turnId, caseId: 'companion', status: 'ready',
        turns: [{
          turnId, answer, message: '饱和打破了线性条件。', motif: { learnerQuote: note }, action: 'companion_reply',
          model: 'test', reads: [], evidenceIds: [], rationale: '',
        }],
      };
    }
    if (path.endsWith('motif-evidence')) {
      saved = true;
      return { edgeId, evidenceId: 'proof' };
    }
    return {};
  });
}

it.each(['图谱', '精读页脚'])('从%s进入同伴，用原对话共创，确认后回读且不会再次邀请', async source => {
  const api = mockStudio();
  const view = await mountComponent(source === '图谱' ? panel : <MotifFooter pageId="page-1" />);
  try {
    const root = view.container;
    if (source === '图谱') {
      expect(root.textContent).not.toContain(offer.inviteLine);
      await clickElement(button(root, '拆类比边界')!);
    }
    expect(root.querySelector('input,textarea,select,form')).toBeNull();
    expect(root.querySelectorAll('[aria-label="跨域边界共创引子"] p')).toHaveLength(2);
    expect(root.textContent).toContain(offer.skeletonLine);
    await clickElement(button(root, '和同伴举反例')!);
    const desk = await mountComponent(lens);
    try {
      const chip = desk.container.querySelector('.companion-quote-chip')!;
      expect(chip.textContent).toContain(card.analogyBreakdown);
      await setInputValue(desk.container.querySelector('textarea')!, note);
      await clickElement(desk.container.querySelector('button[type=submit]')!);
      expect(api.mock.calls.find(([path]) => path === '/sessions')?.[1]?.body).toMatchObject({
        question: `【拆类比边界】\n${offer.prompt}\n\n${note}`,
      });
      expect(api.mock.calls.some(([path]) => path.endsWith('motif-evidence'))).toBe(false);
      expect(desk.container.querySelector('[aria-label="确认跨域边界笔记"] .mc-text')?.textContent).toBe(note);
      await clickElement(button(desk.container, '记入这条跨域边界笔记')!);
      expect(api.mock.calls.find(([path]) => path.endsWith('motif-evidence'))?.[1]?.body).toMatchObject({
        edgeId, turnId, confirmed: true,
      });
      expect(root.textContent).toContain(note);
      expect(button(root, '和同伴举反例')).toBeUndefined();
    } finally { await desk.unmount(); }
    await view.rerender(<MotifFooter key="other" pageId="page-2" />);
    expect(root.textContent).toContain(note);
    expect(api.mock.calls.filter(([path]) => path.endsWith('motif-prompt'))).toHaveLength(1);
  } finally { await view.unmount(); }
});

it('撤权后不发送旧引子，也不提供笔记确认', async () => {
  const api = mockStudio(true);
  const view = await mountComponent(<>{panel}{lens}</>);
  try {
    await clickElement(button(view.container, '拆类比边界')!);
    await clickElement(button(view.container, '和同伴举反例')!);
    await clickElement(view.container.querySelector('button[type=submit]')!);
    expect(view.container.textContent).toContain('本轮没有发送');
    expect(api.mock.calls.some(([path]) => path === '/sessions')).toBe(false);
    expect(button(view.container, '记入这条跨域边界笔记')).toBeUndefined();
  } finally { await view.unmount(); }
});

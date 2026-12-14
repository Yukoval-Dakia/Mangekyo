// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import type { Session, Settings, Turn } from '../api.ts';
import { providerDisplayName } from './companion-route';
import type { Route } from '../model-route';
import { CompanionCorePane } from './DeskLens.tsx';

const provider = {
  protocol: 'openai' as const, model: 'gpt-4o', reasoningEffort: 'low' as const, baseUrl: 'http://127.0.0.1/v1',
  hasKey: true, accountRevision: '00000000-0000-4000-8000-000000000001',
};
const settings: Settings = {
  ...provider, activeProviderId: 'p1', allowSearch: false, hasExaKey: false, mcpServers: [],
  providers: [{ ...provider, id: 'p1', label: '测试' }],
};
const turn: Turn = {
  turnId: 't1', action: 'companion_reply', message: '先看单位。', answer: '不会做', hintRung: 1,
  model: 'm', reads: [], evidenceIds: [], rationale: '',
};
function mount(mode: 'page' | 'lens', turns: Turn[], status: Session['status'] = 'ready') {
  const initial: Session = { id: 'session', currentTurnId: turns.at(-1)!.turnId!, caseId: 'companion', status, turns };
  return mountComponent(<CompanionCorePane mode={mode} settings={settings} initial={initial} active={false} />);
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each(['page', 'lens'] as const)('%s 只有最新受限回复可推进，点击只填草稿，不自动发送', async mode => {
  const api = vi.spyOn(transport, 'api').mockResolvedValue({});
  const view = await mount(mode, [turn]);
  try {
    const buttons = view.container.querySelectorAll<HTMLButtonElement>('.companion-half-step');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.textContent).toBe('再多给半步');
    expect(view.container.querySelector('input[type=range], [role=slider]')).toBeNull();
    expect(view.container.textContent).not.toMatch(/回复长度|严厉度/);
    await clickElement(buttons[0]!);
    const input = view.container.querySelector('textarea')!;
    expect(input.value).toBe('再多给半步');
    expect(document.activeElement).toBe(input);
    expect(api).not.toHaveBeenCalled();
    await setInputValue(input, '我的草稿');
    expect(view.container.querySelector('.companion-half-step')).toBeNull();
  } finally { await view.unmount(); }
});

it.each(['page', 'lens'] as const)('MAN-299 %s 追问用 MKX 作答，跳过不伪造聊天消息', async mode => {
  const session: Session = { id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [turn] };
  const stream = Object.assign(new EventTarget(), { close() {} });
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(stream as unknown as EventSource);
  const api = vi.spyOn(transport, 'api').mockResolvedValue(session);
  vi.spyOn(transport, 'apiFetch').mockResolvedValue(new Response('{}'));
  const post = vi.spyOn(transport, 'apiPost').mockResolvedValue({});
  const prompt = {
    checkId: 'probe', promptMkx: '<InputSlot inputKind="text" label="你的判断" bindSlot="s"/>', fallback: '速度减半会怎样？',
    slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }], skippable: mode === 'page',
  };
  localStorage.setItem('mangekyo:visual-mode', mode === 'page' ? 'simple' : 'rich');
  const view = await mountComponent(<CompanionCorePane mode={mode} settings={settings} initial={session} active />);
  try {
    await act(async () => {
      stream.dispatchEvent(new MessageEvent('delta', { data: JSON.stringify({ turnId: 't2', seq: 0, delta: '先想一下。' }) }));
      for (const name of ['progress', 'interaction_prompt']) stream.dispatchEvent(new MessageEvent(name, {
        lastEventId: 't2:1', data: JSON.stringify({ session, phase: 'checking', ...(name === 'interaction_prompt' && { prompt }) }),
      }));
    });
    const block = view.container.querySelector('.mkx[data-capture="prompt"]');
    expect(block).toBeTruthy();
    expect(view.container.querySelector<HTMLTextAreaElement>('textarea:not(.mkx textarea)')?.disabled).toBe(false);
    const buttons = [...view.container.querySelectorAll<HTMLButtonElement>('.mkx-interaction button')];
    const skip = buttons.find(b => b.textContent === '跳过');
    if (mode === 'page') {
      expect(block?.querySelector('.mkx-fallback')?.textContent).toContain(prompt.fallback);
      await clickElement(skip!);
      expect(post).toHaveBeenCalledWith('/interactions/probe/respond', { skipped: true });
    } else {
      expect(skip).toBeUndefined();
      await setInputValue(block!.querySelector<HTMLInputElement>('[aria-label="你的判断"]')!, '时间翻倍');
      await clickElement(buttons.find(b => b.textContent === '提交回答')!);
      expect(post).toHaveBeenCalledWith('/interactions/probe/respond', {
        answers: [{ slotId: 's', path: '', value: { kind: 'text', value: '时间翻倍' } }],
      });
    }
    expect(api.mock.calls.filter(([url]) => url.endsWith('/answers'))).toHaveLength(0);
    expect(view.container.querySelector('.mkx-interaction')).toBeNull();
    await act(async () => {
      stream.dispatchEvent(new MessageEvent('delta', { data: JSON.stringify({ turnId: 't2', seq: 0, delta: '续跑结论' }) }));
      await new Promise(resolve => setTimeout(resolve, 25));
    });
    expect(view.container.textContent).toContain('续跑结论');
  } finally { await view.unmount(); }
});

const route = {
  providerId: 'p1', model: 'm', protocol: 'openai', baseUrl: 'https://api.openai.example/v1', reasoningEffort: 'low',
} as const satisfies Route;

it.each(['[::1]', '[fd01::1]', '10.1.2.3', '172.31.1.2', '192.168.1.3', 'gateway.local', 'gateway', 'relay.example:3425'])(
  'MAN-341 内网或转发入口 %s 只展示可读模型名', host => {
    const target = { ...route, baseUrl: `http://${host}/v1`, model: 'auto/group/flash' };
    expect(providerDisplayName(undefined, target)).toBe('当前已配置的同伴模型（flash）');
    expect(providerDisplayName(undefined, { ...target, model: 'm' })).toBe('当前已配置的同伴模型');
  },
);

it.each([':3425', '127.0.0.1:3425/v1', 'localhost', '[::1]', 'host.docker.internal'])(
  'MAN-341 简写的服务地址 %s 也不显示内部路由', baseUrl => {
    expect(providerDisplayName(undefined, { ...route, baseUrl, model: 'group/flash' })).toBe('当前已配置的同伴模型（flash）');
  },
);

it('MAN-341 历史代理依次采用当前模型、已存模型、标签中的模型', () => {
  const provider = { ...settings.providers[0]!, vendorName: '本地代理', label: '旧服务 · group/flash', model: 'auto/pro' };
  const saved = { ...settings, providers: [provider] };
  expect(providerDisplayName(saved, { ...route, model: 'qwen2.5:14b' })).toBe('当前已配置的同伴模型（qwen2.5:14b）');
  expect(providerDisplayName(saved, route)).toBe('当前已配置的同伴模型（pro）');
  const legacy = { ...provider, vendorName: '', label: '本地代理 · group/flash', model: '' };
  expect(providerDisplayName({ ...settings, providers: [legacy] }, route)).toBe('当前已配置的同伴模型（flash）');
});

it('MAN-341 公网模型保留名称和服务商命名空间，只有模型标识时补上域名', () => {
  const display = (label: string) => providerDisplayName({ ...settings, providers: [{ ...settings.providers[0]!, label }] }, route);
  expect(display('OpenRouter · anthropic/claude-sonnet')).toBe('OpenRouter · anthropic/claude-sonnet');
  expect(display('DeepSeek · auto-deepseek')).toBe('DeepSeek · auto-deepseek');
  expect(display('auto/group/flash')).toBe('api.openai.example · flash');
});

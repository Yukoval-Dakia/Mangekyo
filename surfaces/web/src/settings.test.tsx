// @vitest-environment happy-dom
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from './__tests__/dom-harness.ts';
import type { Settings } from './api';
import { draftFromSettings, friendlyServiceHost } from './settings-draft.ts';
import { SettingsDialog } from './settings.tsx';

const settingsFixture = {
  activeProviderId: 'p1',
  providers: [
    {
      id: 'p1', vendorId: 'v1', vendorName: '本地代理', label: '本地代理 · m-pro',
      baseUrl: 'http://host.docker.internal:3425/v1', protocol: 'openai', model: 'm-pro',
      reasoningEffort: 'default', hasKey: true,
    },
  ],
  mcpServers: [],
  hasExaKey: false,
  allowSearch: false,
  visualMode: 'auto',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeAll(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/api/settings/models')) return jsonResponse({ models: [{ id: 'm-pro' }], sourceUrl: '', protocol: 'openai' });
    if (url.includes('/api/workspace/access/providers')) return jsonResponse({ providers: [] });
    if (url.includes('/api/settings')) return jsonResponse(settingsFixture);
    if (url.includes('/api/system/updates')) return jsonResponse({}, 503);
    return jsonResponse({ error: 'unavailable in test' }, 503);
  });
});

afterAll(() => vi.restoreAllMocks());

async function mountDialog() {
  const view = await mountComponent(createElement(SettingsDialog, { onClose() {}, onSave() {}, onOpenResearch() {} }));
  await new Promise(resolve => setTimeout(resolve, 30));
  await new Promise(resolve => setTimeout(resolve, 30));
  return view;
}

describe('SettingsDialog 减法（MAN-80）', () => {
  it('分场景路由默认折叠在「高级 · 分场景覆盖」内，展开后才出现', async () => {
    const view = await mountDialog();
    const text = view.container.textContent ?? '';
    expect(text).toContain('高级 · 分场景覆盖');
    expect(text).not.toContain('按场景分配模型与思考等级');

    const trigger = [...view.container.querySelectorAll('button')]
      .find(btn => btn.textContent?.includes('高级 · 分场景覆盖'));
    expect(trigger).toBeTruthy();
    expect(trigger!.getAttribute('aria-expanded')).toBe('false');
    await clickElement(trigger!);
    expect(trigger!.getAttribute('aria-expanded')).toBe('true');
    expect(view.container.textContent).toContain('跟随默认');
    await view.unmount();
  });

  it('主界面聚焦默认模型、授权状态与连接测试，不泄露内部网关地址', async () => {
    const view = await mountDialog();
    const text = view.container.textContent ?? '';
    expect(text).toContain('默认模型');
    expect(text).toContain('可用学习材料');
    expect(text).toContain('测试连接');
    expect(text).not.toContain('host.docker.internal');
    expect(text).not.toContain('3425');
    expect(text).toContain('本机 / 内网服务');
    await view.unmount();
  });

  it('MAN-341 为 3425 转发入口推断中性服务名，保留实际请求的路由', () => {
    const provider = { ...settingsFixture.providers[0]!, vendorName: undefined, model: 'auto/group/flash' };
    const draft = draftFromSettings({ ...settingsFixture, ...provider, providers: [provider] } as Settings);
    expect(draft.vendors[0]?.name).toBe('已配置服务');
    expect(draft.vendors[0]?.models[0]?.model).toBe('auto/group/flash');
  });

  it('friendlyServiceHost 对公网服务显示域名、对内网服务显示友好标签', () => {
    expect(friendlyServiceHost('https://api.deepseek.com/v1')).toBe('api.deepseek.com');
    expect(friendlyServiceHost('http://host.docker.internal:3425/v1')).toBe('本机 / 内网服务');
    expect(friendlyServiceHost('http://127.0.0.1:11434/v1')).toBe('本机 / 内网服务');
    expect(friendlyServiceHost('http://192.168.1.10:8080/v1')).toBe('本机 / 内网服务');
    expect(friendlyServiceHost('')).toBe('未填写地址');
  });
});
